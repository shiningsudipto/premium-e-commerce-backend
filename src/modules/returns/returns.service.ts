import { settings } from "../../contracts/settings.js";
import type { Actor, ActorRef } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { pageArgs, toPage, type CursorQuery } from "../../core/pagination.js";
import type { InspectionResult, Prisma, ReturnResolution, ReturnStatus } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { adjust } from "../inventory/inventory.service.js";
import { canShopperAccess, createExchangeOrder, refund } from "../orders/orders.service.js";
import { addEntry as addStoreCredit } from "../store-credit/store-credit.service.js";
import { returnStates } from "./returns.states.js";

type Tx = Prisma.TransactionClient;
type Who = Actor | ActorRef;

const include = { lines: true } satisfies Prisma.ReturnRequestInclude;

const RETURNABLE: string[] = ["PARTIALLY_FULFILLED", "FULFILLED", "SHIPPING", "DELIVERED", "COMPLETED"];

export type ReturnRequestInput = {
  resolution: ReturnResolution;
  lines: Array<{ orderLineId: string; quantity: number; reason: string; exchangeVariantId?: string }>;
  note?: string;
  photoUrls?: string[];
};

// Eligibility (spec §6.5): order shipped, inside the window, not final sale, and no more
// units than were shipped and not yet refunded or already in another return.
async function checkEligibility(orderId: string, input: ReturnRequestInput) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { lines: true, fulfillments: true, returns: { include: { lines: true } } } });
  if (!order) throw notFound("Order");
  if (!RETURNABLE.includes(order.status)) throw new DomainError("RETURN_NOT_ELIGIBLE", "This order hasn't shipped yet");

  const windowDays = await settings.get("returns.window_days", { marketId: order.marketId });
  const shippedAt = order.fulfillments
    .map((f) => f.shippedAt)
    .filter((d): d is Date => !!d)
    .sort((a, b) => b.getTime() - a.getTime())[0];
  const from = order.deliveredAt ?? shippedAt ?? order.placedAt ?? order.createdAt;
  if (Date.now() - from.getTime() > windowDays * 86400_000) throw new DomainError("RETURN_NOT_ELIGIBLE", `Returns are accepted within ${windowDays} days`);

  const finalSaleTag = await settings.get("returns.final_sale_tag");
  const products = await prisma.product.findMany({ where: { id: { in: order.lines.map((l) => l.productId) } }, select: { id: true, tags: true } });
  const finalSale = new Set(products.filter((p) => p.tags.includes(finalSaleTag)).map((p) => p.id));

  const inOpenReturns = new Map<string, number>();
  for (const r of order.returns.filter((x) => x.status !== "REJECTED")) {
    for (const l of r.lines) inOpenReturns.set(l.orderLineId, (inOpenReturns.get(l.orderLineId) ?? 0) + (l.acceptedQuantity ?? l.quantity));
  }
  for (const req of input.lines) {
    const line = order.lines.find((l) => l.id === req.orderLineId);
    if (!line) throw new DomainError("BAD_REQUEST", "Unknown order line");
    if (finalSale.has(line.productId)) throw new DomainError("RETURN_NOT_ELIGIBLE", `${line.titleSnapshot} is final sale`);
    const returnable =
      line.fulfilledQuantity - Math.max(0, line.refundedQuantity - (line.quantity - line.fulfilledQuantity)) - (inOpenReturns.get(line.id) ?? 0);
    if (req.quantity > returnable) throw new DomainError("RETURN_NOT_ELIGIBLE", `Only ${Math.max(0, returnable)} of ${line.titleSnapshot} can be returned`);
    if (input.resolution === "EXCHANGE" && !req.exchangeVariantId) throw new DomainError("VALIDATION_FAILED", "Choose the replacement for each exchanged item");
  }
  return order;
}

async function moveReturn(tx: Tx, w: Who, id: string, to: ReturnStatus, data: Prisma.ReturnRequestUpdateInput = {}) {
  const r = await tx.returnRequest.findUnique({ where: { id } });
  if (!r) throw notFound("Return");
  returnStates.assert(r.status, to);
  const res = await tx.returnRequest.updateMany({ where: { id, version: r.version }, data: { ...(data as object), status: to, version: { increment: 1 } } });
  if (!res.count) throw new DomainError("VERSION_CONFLICT", "Return changed concurrently; reload");
  const events: Partial<Record<ReturnStatus, string>> = {
    APPROVED: "return.approved",
    RECEIVED: "return.received",
    COMPLETED: "return.completed",
    PARTIALLY_ACCEPTED: "return.completed",
    REJECTED: "return.rejected",
  };
  if (events[to]) await writeEvent(tx, events[to]!, { returnId: id, orderId: r.orderId, status: to }, w);
  return tx.returnRequest.findUniqueOrThrow({ where: { id }, include });
}

export async function requestReturn(actor: Actor, orderId: string, input: ReturnRequestInput) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true, customerId: true } });
  if (!order || !(await canShopperAccess(actor, order))) throw notFound("Order");
  await checkEligibility(orderId, input);
  const autoApprove = await settings.get("returns.auto_approve");
  return prisma.$transaction(async (tx) => {
    const created = await tx.returnRequest.create({
      data: {
        orderId,
        customerId: order.customerId,
        resolution: input.resolution,
        customerNote: input.note,
        photoUrls: input.photoUrls ?? [],
        lines: {
          create: input.lines.map((l) => ({ orderLineId: l.orderLineId, quantity: l.quantity, reason: l.reason, exchangeVariantId: l.exchangeVariantId })),
        },
      },
    });
    await writeEvent(tx, "return.requested", { returnId: created.id, orderId }, actor);
    return autoApprove
      ? moveReturn(tx, { type: "system", id: "returns.auto-approve" }, created.id, "APPROVED")
      : tx.returnRequest.findUniqueOrThrow({ where: { id: created.id }, include });
  });
}

export async function shopperReturns(actor: Actor, orderId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true, customerId: true } });
  if (!order || !(await canShopperAccess(actor, order))) throw notFound("Order");
  return prisma.returnRequest.findMany({ where: { orderId }, include, orderBy: { createdAt: "desc" } });
}

// Every return on the customer's orders (including returns requested while checked out as a
// guest on an order now linked to them), newest first.
export async function customerReturns(customerId: string, q: CursorQuery) {
  const rows = await prisma.returnRequest.findMany({
    ...pageArgs(q),
    where: { order: { customerId } },
    include: { lines: true, order: { select: { number: true, currency: true } } },
  });
  const page = toPage(rows, q.limit);
  return { ...page, items: page.items.map(({ order, ...r }) => ({ ...r, orderNumber: order.number, orderCurrency: order.currency })) };
}

// ── Admin ────────────────────────────────────────────────────────────────────

export async function listReturns(q: CursorQuery & { status?: ReturnStatus }) {
  const rows = await prisma.returnRequest.findMany({
    ...pageArgs(q),
    where: { status: q.status },
    include: { lines: true, order: { select: { number: true, email: true } } },
  });
  return toPage(rows, q.limit);
}

export async function getReturn(id: string) {
  const r = await prisma.returnRequest.findUnique({ where: { id }, include: { lines: true, order: { include: { lines: true } } } });
  if (!r) throw notFound("Return");
  return r;
}

export async function decide(actor: Actor, id: string, to: "APPROVED" | "REJECTED", note?: string) {
  return prisma.$transaction(async (tx) => {
    const r = await moveReturn(tx, actor, id, to, { staffNote: note });
    await recordAudit(tx, actor, { action: `return.${to.toLowerCase()}`, entityType: "ReturnRequest", entityId: id, reason: note });
    return r;
  });
}

export async function updateShipping(
  actor: Actor,
  id: string,
  to: "LABEL_ISSUED" | "IN_TRANSIT" | "RECEIVED",
  input: { carrier?: string; trackingNumber?: string; labelUrl?: string },
) {
  return prisma.$transaction(async (tx) => {
    const r = await moveReturn(tx, actor, id, to, input);
    await recordAudit(tx, actor, { action: `return.${to.toLowerCase()}`, entityType: "ReturnRequest", entityId: id, after: input });
    return r;
  });
}

// Inspection: accepted units are restocked or written off; rejected units go back to the shopper.
export async function inspect(actor: Actor, id: string, input: { lines: Array<{ lineId: string; result: InspectionResult; acceptedQuantity: number }> }) {
  return prisma.$transaction(async (tx) => {
    const r = await tx.returnRequest.findUnique({ where: { id }, include: { lines: true, order: { include: { lines: true } } } });
    if (!r) throw notFound("Return");
    if (input.lines.length !== r.lines.length) throw new DomainError("VALIDATION_FAILED", "Inspect every line of the return");
    for (const i of input.lines) {
      const line = r.lines.find((l) => l.id === i.lineId);
      if (!line) throw new DomainError("BAD_REQUEST", "Unknown return line");
      const accepted = i.result === "REJECT" ? 0 : i.acceptedQuantity;
      if (accepted < 0 || accepted > line.quantity) throw new DomainError("VALIDATION_FAILED", "Accepted quantity is out of range");
      await tx.returnLine.update({ where: { id: line.id }, data: { inspection: i.result, acceptedQuantity: accepted } });
      if (i.result === "RESTOCK" && accepted > 0) {
        const orderLine = r.order.lines.find((l) => l.id === line.orderLineId)!;
        await adjust(tx, actor, { variantId: orderLine.variantId, delta: accepted, reason: "RETURN_RESTOCK", orderId: r.orderId, note: `Return #${r.number}` });
      }
    }
    const moved = await moveReturn(tx, actor, id, "INSPECTED");
    await recordAudit(tx, actor, { action: "return.inspected", entityType: "ReturnRequest", entityId: id, after: input });
    return moved;
  });
}

// Completion: refund, store credit (with the optional bonus, D7) or an exchange order.
export async function complete(actor: Actor, id: string, input: { reference?: string }) {
  const r = await prisma.returnRequest.findUnique({ where: { id }, include: { lines: true, order: { include: { lines: true } } } });
  if (!r) throw notFound("Return");
  if (r.status !== "INSPECTED") throw new DomainError("INVALID_STATE_TRANSITION", "Inspect the return before completing it");
  const accepted = r.lines.filter((l) => (l.acceptedQuantity ?? 0) > 0);
  const fully = r.lines.every((l) => l.acceptedQuantity === l.quantity);
  const to: ReturnStatus = fully ? "COMPLETED" : "PARTIALLY_ACCEPTED";
  const refundLines = accepted.map((l) => ({ orderLineId: l.orderLineId, quantity: l.acceptedQuantity!, restock: false }));

  if (r.resolution === "REFUND") {
    if (!refundLines.length) {
      return prisma.$transaction((tx) => moveReturn(tx, actor, id, to));
    }
    // stock was handled at inspection, so the refund doesn't restock again
    const after = await refund(actor, r.orderId, { lines: refundLines, reason: `Return #${r.number}`, reference: input.reference });
    const refundRow = after.refunds.at(-1);
    return prisma.$transaction((tx) => moveReturn(tx, actor, id, to, { refundId: refundRow?.id }));
  }

  return prisma.$transaction(async (tx) => {
    if (r.resolution === "STORE_CREDIT") {
      if (!r.customerId) throw new DomainError("BAD_REQUEST", "Store credit needs a customer account");
      const bonus = await settings.get("returns.store_credit_bonus_percent");
      const value = accepted.reduce((sum, l) => {
        const line = r.order.lines.find((x) => x.id === l.orderLineId)!;
        const gross = line.totalMinor + (r.order.taxInclusive ? 0 : line.taxMinor);
        return sum + Math.round((gross * l.acceptedQuantity!) / line.quantity);
      }, 0);
      const creditMinor = Math.round(value * (1 + bonus / 100));
      if (creditMinor > 0) {
        await addStoreCredit(tx, actor, {
          customerId: r.customerId,
          amountMinor: creditMinor,
          currency: r.order.currency,
          reason: "return",
          sourceType: "ReturnRequest",
          sourceId: r.id,
        });
        for (const l of accepted) await tx.orderLine.update({ where: { id: l.orderLineId }, data: { refundedQuantity: { increment: l.acceptedQuantity! } } });
      }
      return moveReturn(tx, actor, id, to, { creditMinor });
    }
    // EXCHANGE
    const exchange = accepted.length
      ? await createExchangeOrder(
          tx,
          actor,
          r.orderId,
          accepted.map((l) => ({ variantId: l.exchangeVariantId!, quantity: l.acceptedQuantity! })),
        )
      : null;
    return moveReturn(tx, actor, id, to, { exchangeOrderId: exchange?.id });
  });
}
