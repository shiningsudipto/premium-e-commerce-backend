import { settings } from "../../contracts/settings.js";
import type { Actor, ActorRef } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { pageArgs, toPage, type CursorQuery } from "../../core/pagination.js";
import { Prisma, type Order, type OrderLine, type OrderStatus, type Payment } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { adjust, commitFulfilled, release, reserve } from "../inventory/inventory.service.js";
import { defaultLocationId } from "../markets/markets.service.js";
import { movePayment, paymentProvider, recordTransaction } from "../payments/payments.service.js";
import { fulfillmentStates, orderStates } from "./order.states.js";

type Tx = Prisma.TransactionClient;
type Who = Actor | ActorRef;

export async function formatOrderNumber(n: number, channelId?: string) {
  return `${await settings.get("orders.number_prefix", { channelId })}${n}`;
}

const statusEvent: Partial<Record<OrderStatus, string>> = {
  PAID: "order.paid",
  CANCELLED: "order.cancelled",
  PARTIALLY_FULFILLED: "order.partially_fulfilled",
  FULFILLED: "order.fulfilled",
  DELIVERED: "order.delivered",
  COMPLETED: "order.completed",
  ON_HOLD: "order.held",
};

const who = (w: Who) => ({ actorType: w.type, actorId: w.id ?? null });

export async function addOrderEvent(tx: Tx, orderId: string, w: Who, type: string, message: string, data: Record<string, unknown> = {}) {
  await tx.orderEvent.create({ data: { orderId, type, message, data: data as Prisma.InputJsonValue, ...who(w) } });
}

// Every order transition is checked against the table (spec §14.1), version-locked, added to
// the order timeline and written to the outbox.
async function moveOrder(tx: Tx, w: Who, order: Order, to: OrderStatus, extra: Prisma.OrderUpdateManyMutationInput = {}, data: Record<string, unknown> = {}) {
  orderStates.assert(order.status, to);
  // deliveredAt starts the return window and the affiliate hold period
  const stamp = to === "DELIVERED" ? { deliveredAt: new Date() } : {};
  const res = await tx.order.updateMany({
    where: { id: order.id, version: order.version },
    data: { ...extra, ...stamp, status: to, version: { increment: 1 } },
  });
  if (res.count === 0) throw new DomainError("VERSION_CONFLICT", "Order changed concurrently; reload and retry");
  await addOrderEvent(tx, order.id, w, "status_changed", `${order.status} → ${to}`, { from: order.status, to, ...data });
  await writeEvent(tx, statusEvent[to] ?? "order.status_changed", { orderId: order.id, number: order.number, from: order.status, to, ...data }, w);
  return tx.order.findUniqueOrThrow({ where: { id: order.id } });
}

async function lockOrder(tx: Tx, id: string) {
  // row lock: concurrent admin actions on one order run one after another
  await tx.$executeRaw`SELECT 1 FROM "Order" WHERE "id" = ${id} FOR UPDATE`;
  const order = await tx.order.findUnique({ where: { id }, include: { lines: true, payments: true, fulfillments: true } });
  if (!order) throw notFound("Order");
  return order;
}

const remaining = (l: OrderLine) => l.quantity - l.fulfilledQuantity - l.refundedQuantity;

const isPayLater = (payments: Payment[]) => payments.some((p) => !["FAILED", "VOIDED"].includes(p.status) && paymentProvider(p.provider).payLater);

// ── Reads ────────────────────────────────────────────────────────────────────

const detailInclude = {
  lines: true,
  events: { orderBy: { createdAt: "asc" } },
  payments: { include: { transactions: { orderBy: { createdAt: "asc" } } } },
  fulfillments: { include: { lines: true }, orderBy: { createdAt: "asc" } },
  refunds: { orderBy: { createdAt: "asc" } },
  customer: { select: { id: true, email: true, firstName: true, lastName: true } },
} satisfies Prisma.OrderInclude;

export async function adminOrder(id: string) {
  const order = await prisma.order.findUnique({ where: { id }, include: detailInclude });
  if (!order) throw notFound("Order");
  return {
    ...order,
    displayNumber: await formatOrderNumber(order.number, order.channelId),
    // margin per line (spec §6.4): sale price − store cost at purchase time
    lines: order.lines.map((l) => ({ ...l, marginMinor: l.costMinor === null ? null : l.totalMinor - l.costMinor * l.quantity })),
  };
}

export async function listAdminOrders(q: CursorQuery & { status?: OrderStatus; q?: string; customerId?: string; from?: Date; to?: Date }) {
  const number = q.q && /^\D*\d+$/.test(q.q) ? Number(q.q.replace(/\D/g, "")) : undefined;
  const rows = await prisma.order.findMany({
    ...pageArgs(q),
    where: {
      status: q.status,
      customerId: q.customerId,
      createdAt: q.from || q.to ? { gte: q.from, lte: q.to } : undefined,
      ...(q.q ? { OR: [...(number ? [{ number }] : []), { email: { contains: q.q, mode: "insensitive" as const } }] } : {}),
    },
    select: {
      id: true,
      number: true,
      status: true,
      email: true,
      currency: true,
      totalMinor: true,
      placedAt: true,
      createdAt: true,
      channelId: true,
      payments: { select: { status: true, provider: true } },
      _count: { select: { lines: true } },
    },
  });
  const prefix = await settings.get("orders.number_prefix");
  return toPage(
    rows.map(({ _count, payments, ...o }) => ({
      ...o,
      displayNumber: `${prefix}${o.number}`,
      lineCount: _count.lines,
      paymentStatus: payments[0]?.status ?? null,
      paymentProvider: payments[0]?.provider ?? null,
    })),
    q.limit,
  );
}

// Customer-facing view: no cost, margin, internal notes or staff identities.
async function storeOrderView(order: Prisma.OrderGetPayload<{ include: typeof detailInclude }>) {
  return {
    id: order.id,
    number: await formatOrderNumber(order.number, order.channelId),
    status: order.status,
    email: order.email,
    currency: order.currency,
    taxInclusive: order.taxInclusive,
    subtotalMinor: order.subtotalMinor,
    discountMinor: order.discountMinor,
    shippingMinor: order.shippingMinor,
    taxMinor: order.taxMinor,
    totalMinor: order.totalMinor,
    shippingAddress: order.shippingAddress,
    billingAddress: order.billingAddress,
    shippingMethod: order.shippingMethod,
    placedAt: order.placedAt,
    lines: order.lines.map((l) => ({
      id: l.id,
      variantId: l.variantId,
      title: l.titleSnapshot,
      variantTitle: l.variantTitle,
      sku: l.skuSnapshot,
      quantity: l.quantity,
      unitPriceMinor: l.unitPriceMinor,
      totalMinor: l.totalMinor,
      fulfilledQuantity: l.fulfilledQuantity,
      refundedQuantity: l.refundedQuantity,
    })),
    payments: order.payments.map((p) => ({ provider: p.provider, status: p.status, amountMinor: p.amountMinor, session: p.session })),
    fulfillments: order.fulfillments.map((f) => ({
      id: f.id,
      status: f.status,
      carrier: f.carrier,
      trackingNumber: f.trackingNumber,
      trackingUrl: f.trackingUrl,
      shippedAt: f.shippedAt,
      deliveredAt: f.deliveredAt,
      lines: f.lines.map((fl) => ({ orderLineId: fl.orderLineId, quantity: fl.quantity })),
    })),
    timeline: order.events
      .filter((e) => e.type === "status_changed" || e.type === "fulfillment")
      .map((e) => ({ type: e.type, message: e.message, data: e.data, createdAt: e.createdAt })),
  };
}

export async function listCustomerOrders(customerId: string, q: CursorQuery) {
  const rows = await prisma.order.findMany({
    ...pageArgs(q),
    where: { customerId },
    select: {
      id: true,
      number: true,
      status: true,
      currency: true,
      totalMinor: true,
      placedAt: true,
      createdAt: true,
      channelId: true,
      _count: { select: { lines: true } },
    },
  });
  const prefix = await settings.get("orders.number_prefix");
  return toPage(
    rows.map(({ _count, number, channelId: _c, ...o }) => ({ ...o, number: `${prefix}${number}`, lineCount: _count.lines })),
    q.limit,
  );
}

// Customers see their own orders; a guest sees the order their cart became (confirmation page).
export async function canShopperAccess(actor: Actor, order: { id: string; customerId: string | null }) {
  return (
    (actor.type === "customer" && order.customerId === actor.id) ||
    (actor.type === "guest" && (await prisma.cart.count({ where: { guestId: actor.id, completedOrderId: order.id } })) > 0)
  );
}

export async function shopperOrder(actor: Actor, id: string) {
  const order = await prisma.order.findUnique({ where: { id }, include: detailInclude });
  if (!order || !(await canShopperAccess(actor, order))) throw notFound("Order");
  return storeOrderView(order);
}

// Exchange (spec §6.5): a linked order for the replacement items, paid by the return, with
// stock reserved like any order. Prices are snapshotted at 0.
export async function createExchangeOrder(tx: Tx, w: Who, sourceOrderId: string, items: Array<{ variantId: string; quantity: number }>) {
  const source = await tx.order.findUniqueOrThrow({ where: { id: sourceOrderId } });
  const variants = await tx.variant.findMany({
    where: { id: { in: items.map((i) => i.variantId) } },
    include: { product: { select: { title: true, oversellPolicy: true } } },
  });
  const byId = new Map(variants.map((v) => [v.id, v]));
  if (variants.length !== new Set(items.map((i) => i.variantId)).size) throw new DomainError("BAD_REQUEST", "Unknown exchange variant");
  const order = await tx.order.create({
    data: {
      status: "PAID",
      customerId: source.customerId,
      email: source.email,
      currency: source.currency,
      taxInclusive: source.taxInclusive,
      subtotalMinor: 0,
      shippingMinor: 0,
      taxMinor: 0,
      totalMinor: 0,
      marketId: source.marketId,
      channelId: source.channelId,
      locale: source.locale,
      shippingAddress: source.shippingAddress as Prisma.InputJsonValue,
      billingAddress: source.billingAddress as Prisma.InputJsonValue,
      shippingMethod: { name: "Exchange", amountMinor: 0 },
      notes: `Exchange for order ${await formatOrderNumber(source.number, source.channelId)}`,
      tags: ["exchange"],
      placedAt: new Date(),
      lines: {
        create: items.map((i) => {
          const v = byId.get(i.variantId)!;
          return {
            productId: v.productId,
            variantId: v.id,
            titleSnapshot: v.product.title,
            variantTitle: v.title,
            skuSnapshot: v.sku,
            unitPriceMinor: 0,
            quantity: i.quantity,
            totalMinor: 0,
            costMinor: v.costMinor,
          };
        }),
      },
    },
  });
  await reserve(
    tx,
    w,
    items.map((i) => ({ variantId: i.variantId, quantity: i.quantity, policy: byId.get(i.variantId)!.product.oversellPolicy })),
    order.id,
  );
  await addOrderEvent(tx, order.id, w, "status_changed", "Exchange order created", { sourceOrderId, to: "PAID" });
  await writeEvent(
    tx,
    "order.placed",
    {
      orderId: order.id,
      number: order.number,
      customerId: order.customerId,
      email: order.email,
      totalMinor: 0,
      currency: order.currency,
      exchangeFor: sourceOrderId,
    },
    w,
  );
  return order;
}

// ── Payments ─────────────────────────────────────────────────────────────────

async function captureInTx(
  tx: Tx,
  w: Who,
  order: Order & { payments: Payment[] },
  payment: Payment,
  result: { providerRef?: string; raw?: Record<string, unknown> },
) {
  let p = payment;
  if (p.status === "PENDING") {
    p = await movePayment(tx, p, "AUTHORIZED");
    await recordTransaction(tx, p, "AUTHORIZE", "SUCCESS", p.amountMinor, result.providerRef, result.raw);
    await writeEvent(tx, "payment.authorized", { paymentId: p.id, orderId: order.id }, w);
  }
  p = await movePayment(tx, p, "CAPTURED", { capturedMinor: p.amountMinor, providerRef: result.providerRef ?? p.providerRef });
  await recordTransaction(tx, p, "CAPTURE", "SUCCESS", p.amountMinor, result.providerRef, result.raw);
  await writeEvent(tx, "payment.captured", { paymentId: p.id, orderId: order.id, amountMinor: p.amountMinor }, w);
  await addOrderEvent(tx, order.id, w, "payment", `Payment captured (${p.provider})`, { paymentId: p.id, amountMinor: p.amountMinor });
  // pay-later orders may already be fulfilled; only an awaiting order becomes PAID
  if (order.status === "PENDING_PAYMENT") await moveOrder(tx, w, order, "PAID");
  else await writeEvent(tx, "order.paid", { orderId: order.id, number: order.number, status: order.status }, w);
}

// Staff confirm a manual payment (cash on delivery collected, bank transfer received).
export async function markPaid(actor: Actor, orderId: string, input: { paymentId?: string; reference?: string }) {
  const pre = await prisma.order.findUnique({ where: { id: orderId }, include: { payments: true } });
  if (!pre) throw notFound("Order");
  const payment = pre.payments.find((p) => (input.paymentId ? p.id === input.paymentId : ["PENDING", "AUTHORIZED"].includes(p.status)));
  if (!payment) throw new DomainError("CONFLICT", "No payment awaiting capture");
  const result = await paymentProvider(payment.provider).capture({
    providerRef: payment.providerRef,
    amountMinor: payment.amountMinor,
    reference: input.reference,
  });
  return prisma
    .$transaction(async (tx) => {
      const order = await lockOrder(tx, orderId);
      const fresh = order.payments.find((p) => p.id === payment.id)!;
      await captureInTx(tx, actor, order, fresh, result);
      await recordAudit(tx, actor, {
        action: "order.payment_captured",
        entityType: "Order",
        entityId: orderId,
        after: { paymentId: payment.id, reference: input.reference },
      });
      return order.id;
    })
    .then(adminOrder);
}

// Inbound provider webhook already parsed and signature-checked by the adapter.
export async function applyPaymentWebhook(
  provider: string,
  event: { eventId: string; providerRef: string; type: string; amountMinor?: number; raw: Record<string, unknown> },
) {
  const sys: ActorRef = { type: "system", id: `webhook:${provider}` };
  await prisma.$transaction(async (tx) => {
    try {
      await tx.webhookReceipt.create({ data: { provider, eventId: event.eventId } });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return; // already processed
      throw err;
    }
    const payment = await tx.payment.findFirst({ where: { provider, providerRef: event.providerRef } });
    if (!payment) throw notFound("Payment");
    const order = await lockOrder(tx, payment.orderId);
    const fresh = order.payments.find((p) => p.id === payment.id)!;
    if (event.type === "captured" && fresh.status !== "CAPTURED") await captureInTx(tx, sys, order, fresh, { providerRef: event.providerRef, raw: event.raw });
    else if (event.type === "authorized" && fresh.status === "PENDING") {
      const p = await movePayment(tx, fresh, "AUTHORIZED");
      await recordTransaction(tx, p, "AUTHORIZE", "SUCCESS", p.amountMinor, event.providerRef, event.raw);
      await writeEvent(tx, "payment.authorized", { paymentId: p.id, orderId: order.id }, sys);
    } else if (event.type === "failed" && fresh.status === "PENDING") {
      const p = await movePayment(tx, fresh, "FAILED");
      await recordTransaction(tx, p, "AUTHORIZE", "FAILED", p.amountMinor, event.providerRef, event.raw);
      await writeEvent(tx, "payment.failed", { paymentId: p.id, orderId: order.id }, sys);
    }
  });
}

// ── Fulfillment ──────────────────────────────────────────────────────────────

async function syncFulfillmentStatus(tx: Tx, w: Who, orderId: string, data: Record<string, unknown> = {}) {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { lines: true } });
  const anyFulfilled = order.lines.some((l) => l.fulfilledQuantity > 0);
  const allDone = order.lines.every((l) => remaining(l) <= 0);
  if (!anyFulfilled) return order;
  const target: OrderStatus = allDone ? "FULFILLED" : "PARTIALLY_FULFILLED";
  if (order.status === target) {
    await writeEvent(tx, statusEvent[target]!, { orderId, number: order.number, ...data }, w);
    return order;
  }
  return moveOrder(tx, w, order, target, {}, data);
}

export async function fulfill(
  actor: Actor,
  orderId: string,
  input: {
    lines?: Array<{ orderLineId: string; quantity: number }>;
    status?: "PENDING" | "SHIPPED";
    carrier?: string;
    trackingNumber?: string;
    trackingUrl?: string;
  },
) {
  await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    const canShip = ["PAID", "PARTIALLY_FULFILLED"].includes(order.status) || (order.status === "PENDING_PAYMENT" && isPayLater(order.payments));
    if (!canShip) throw new DomainError("INVALID_STATE_TRANSITION", `An order in ${order.status} can't be fulfilled`);

    const requested = input.lines ?? order.lines.filter((l) => remaining(l) > 0).map((l) => ({ orderLineId: l.id, quantity: remaining(l) }));
    if (!requested.length) throw new DomainError("FULFILLMENT_EXCEEDS_REMAINING", "Nothing left to fulfill");
    for (const r of requested) {
      const line = order.lines.find((l) => l.id === r.orderLineId);
      if (!line) throw new DomainError("BAD_REQUEST", "Unknown order line");
      if (r.quantity <= 0 || r.quantity > remaining(line)) {
        throw new DomainError("FULFILLMENT_EXCEEDS_REMAINING", `Only ${remaining(line)} of ${line.skuSnapshot} left to fulfill`);
      }
    }

    const locationId = await defaultLocationId(tx);
    const status = input.status ?? "SHIPPED";
    const fulfillment = await tx.fulfillment.create({
      data: {
        orderId,
        locationId,
        status,
        carrier: input.carrier,
        trackingNumber: input.trackingNumber,
        trackingUrl: input.trackingUrl,
        shippedAt: status === "SHIPPED" ? new Date() : null,
        lines: { create: requested.map((r) => ({ orderLineId: r.orderLineId, quantity: r.quantity })) },
      },
    });
    for (const r of requested) await tx.orderLine.update({ where: { id: r.orderLineId }, data: { fulfilledQuantity: { increment: r.quantity } } });
    // stock leaves reserved and on-hand together when the fulfillment is created
    await commitFulfilled(
      tx,
      actor,
      requested.map((r) => ({ variantId: order.lines.find((l) => l.id === r.orderLineId)!.variantId, quantity: r.quantity })),
      orderId,
      locationId,
    );
    await addOrderEvent(tx, orderId, actor, "fulfillment", `Fulfillment created (${status})`, {
      fulfillmentId: fulfillment.id,
      trackingNumber: input.trackingNumber,
    });
    await syncFulfillmentStatus(tx, actor, orderId, { fulfillmentId: fulfillment.id });
    if (status === "SHIPPED") await writeEvent(tx, "fulfillment.shipped", { orderId, fulfillmentId: fulfillment.id }, actor);
    await recordAudit(tx, actor, {
      action: "order.fulfilled",
      entityType: "Order",
      entityId: orderId,
      after: { fulfillmentId: fulfillment.id, lines: requested },
    });
  });
  return adminOrder(orderId);
}

export async function updateFulfillment(
  actor: Actor,
  fulfillmentId: string,
  input: {
    status?: "PICKING" | "PACKED" | "SHIPPED" | "IN_TRANSIT" | "DELIVERED" | "FAILED_DELIVERY" | "RETURNED_TO_SENDER";
    carrier?: string;
    trackingNumber?: string;
    trackingUrl?: string;
  },
) {
  const orderId = await prisma.$transaction(async (tx) => {
    const f = await tx.fulfillment.findUnique({ where: { id: fulfillmentId } });
    if (!f) throw notFound("Fulfillment");
    await lockOrder(tx, f.orderId);
    if (input.status && input.status !== f.status) fulfillmentStates.assert(f.status, input.status);
    const res = await tx.fulfillment.updateMany({
      where: { id: f.id, version: f.version },
      data: {
        status: input.status,
        carrier: input.carrier,
        trackingNumber: input.trackingNumber,
        trackingUrl: input.trackingUrl,
        shippedAt: input.status === "SHIPPED" && !f.shippedAt ? new Date() : undefined,
        deliveredAt: input.status === "DELIVERED" ? new Date() : undefined,
        version: { increment: 1 },
      },
    });
    if (res.count === 0) throw new DomainError("VERSION_CONFLICT", "Fulfillment changed concurrently; retry");
    if (input.status && input.status !== f.status) {
      await addOrderEvent(tx, f.orderId, actor, "fulfillment", `Fulfillment ${f.status} → ${input.status}`, {
        fulfillmentId,
        from: f.status,
        to: input.status,
      });
      if (input.status === "SHIPPED") await writeEvent(tx, "fulfillment.shipped", { orderId: f.orderId, fulfillmentId }, actor);
      if (input.status === "DELIVERED") {
        const order = await tx.order.findUniqueOrThrow({ where: { id: f.orderId }, include: { fulfillments: true } });
        if (order.status === "FULFILLED" && order.fulfillments.every((x) => x.status === "DELIVERED")) await moveOrder(tx, actor, order, "DELIVERED");
      }
    }
    await recordAudit(tx, actor, { action: "fulfillment.updated", entityType: "Fulfillment", entityId: fulfillmentId, before: f, after: input });
    return f.orderId;
  });
  return adminOrder(orderId);
}

// ── Refunds, cancellation, holds ─────────────────────────────────────────────

// Amount a refund request comes to: as given, or each line's share of its total (+ tax when
// exclusive). Also used to decide whether a refund needs a second approver.
export function refundAmountFor(
  order: { taxInclusive: boolean; lines: OrderLine[] },
  input: { amountMinor?: number; lines?: Array<{ orderLineId: string; quantity: number }> },
) {
  const lineAmount = (input.lines ?? []).reduce((sum, r) => {
    const line = order.lines.find((l) => l.id === r.orderLineId);
    if (!line) throw new DomainError("BAD_REQUEST", "Unknown order line");
    if (r.quantity > line.quantity - line.refundedQuantity)
      throw new DomainError("BAD_REQUEST", `Only ${line.quantity - line.refundedQuantity} of ${line.skuSnapshot} can be refunded`);
    const gross = line.totalMinor + (order.taxInclusive ? 0 : line.taxMinor);
    return sum + Math.round((gross * r.quantity) / line.quantity);
  }, 0);
  return input.amountMinor ?? lineAmount;
}

export async function refund(
  actor: Actor,
  orderId: string,
  input: {
    amountMinor?: number;
    lines?: Array<{ orderLineId: string; quantity: number; restock: boolean }>;
    reason?: string;
    reference?: string;
    method?: "ORIGINAL" | "MANUAL";
  },
) {
  const pre = await prisma.order.findUnique({ where: { id: orderId }, include: { lines: true, payments: true } });
  if (!pre) throw notFound("Order");
  const payment = pre.payments.find((p) => ["CAPTURED", "PARTIALLY_REFUNDED"].includes(p.status));
  if (!payment) throw new DomainError("CONFLICT", "Nothing has been captured on this order; cancel it instead");

  const amountMinor = refundAmountFor(pre, input);
  if (amountMinor <= 0) throw new DomainError("BAD_REQUEST", "Refund amount must be positive");
  if (amountMinor > payment.capturedMinor - payment.refundedMinor) {
    throw new DomainError("REFUND_EXCEEDS_CAPTURED", "Refund is larger than the amount still captured", {
      refundable: payment.capturedMinor - payment.refundedMinor,
    });
  }

  const result = await paymentProvider(payment.provider).refund({ providerRef: payment.providerRef, amountMinor, reference: input.reference });

  await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    const p = order.payments.find((x) => x.id === payment.id)!;
    const refunded = p.refundedMinor + amountMinor;
    const moved = await movePayment(tx, p, refunded >= p.capturedMinor ? "REFUNDED" : "PARTIALLY_REFUNDED", { refundedMinor: refunded });
    await recordTransaction(tx, moved, "REFUND", "SUCCESS", amountMinor, result.providerRef, result.raw);
    const row = await tx.refund.create({
      data: {
        orderId,
        paymentId: p.id,
        amountMinor,
        currency: order.currency,
        method: input.method ?? "ORIGINAL",
        reason: input.reason,
        lines: (input.lines ?? []) as Prisma.InputJsonValue,
        createdById: actor.id,
      },
    });

    for (const r of input.lines ?? []) {
      const line = order.lines.find((l) => l.id === r.orderLineId)!;
      // refunded units that were never shipped come off the remaining-to-fulfill count first
      const unshipped = Math.min(r.quantity, remaining(line));
      const shipped = r.quantity - unshipped;
      await tx.orderLine.update({ where: { id: line.id }, data: { refundedQuantity: { increment: r.quantity } } });
      if (unshipped > 0) await release(tx, actor, [{ variantId: line.variantId, quantity: unshipped }], orderId);
      if (shipped > 0 && r.restock) await adjust(tx, actor, { variantId: line.variantId, delta: shipped, reason: "RETURN_RESTOCK", orderId });
    }
    await addOrderEvent(tx, orderId, actor, "refund", `Refunded ${amountMinor} ${order.currency}`, { refundId: row.id, reason: input.reason });
    await writeEvent(tx, "payment.refunded", { orderId, paymentId: p.id, refundId: row.id, amountMinor }, actor);
    await recordAudit(tx, actor, {
      action: "order.refunded",
      entityType: "Order",
      entityId: orderId,
      after: { refundId: row.id, amountMinor, lines: input.lines, reason: input.reason },
    });
    // removing unshipped units can complete a partially fulfilled order
    if (order.status === "PARTIALLY_FULFILLED") await syncFulfillmentStatus(tx, actor, orderId);
  });
  return adminOrder(orderId);
}

async function cancelInTx(tx: Tx, w: Who, orderId: string, reason: string) {
  const order = await lockOrder(tx, orderId);
  orderStates.assert(order.status, "CANCELLED");
  if (order.payments.some((p) => ["CAPTURED", "PARTIALLY_REFUNDED"].includes(p.status) && p.capturedMinor > p.refundedMinor)) {
    throw new DomainError("CONFLICT", "Refund the captured payment before cancelling");
  }
  await release(
    tx,
    w,
    order.lines.map((l) => ({ variantId: l.variantId, quantity: remaining(l) })),
    orderId,
  );
  for (const p of order.payments.filter((x) => ["PENDING", "AUTHORIZED"].includes(x.status))) {
    const voided = await movePayment(tx, p, "VOIDED");
    await recordTransaction(tx, voided, "VOID", "SUCCESS", 0);
  }
  return moveOrder(tx, w, order, "CANCELLED", { cancelReason: reason, cancelledAt: new Date() }, { reason });
}

// Cancel (spec §14.1). Captured money must be refunded first (or pass refund: true).
export async function cancel(actor: Actor, orderId: string, input: { reason: string; refund?: boolean }) {
  if (input.refund) {
    const order = await prisma.order.findUnique({ where: { id: orderId }, include: { payments: true } });
    const captured = order?.payments.find((p) => ["CAPTURED", "PARTIALLY_REFUNDED"].includes(p.status) && p.capturedMinor > p.refundedMinor);
    if (captured) await refund(actor, orderId, { amountMinor: captured.capturedMinor - captured.refundedMinor, reason: input.reason });
  }
  const pre = await prisma.order.findUnique({ where: { id: orderId }, include: { payments: true } });
  for (const p of pre?.payments.filter((x) => ["PENDING", "AUTHORIZED"].includes(x.status)) ?? []) {
    await paymentProvider(p.provider).void({ providerRef: p.providerRef });
  }
  await prisma.$transaction(async (tx) => {
    await cancelInTx(tx, actor, orderId, input.reason);
    await recordAudit(tx, actor, { action: "order.cancelled", entityType: "Order", entityId: orderId, reason: input.reason });
  });
  return adminOrder(orderId);
}

export async function hold(actor: Actor, orderId: string, reason: string) {
  await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    await moveOrder(tx, actor, order, "ON_HOLD", { holdPreviousStatus: order.status }, { reason });
    await recordAudit(tx, actor, { action: "order.held", entityType: "Order", entityId: orderId, reason });
  });
  return adminOrder(orderId);
}

export async function releaseHold(actor: Actor, orderId: string) {
  await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (order.status !== "ON_HOLD" || !order.holdPreviousStatus) throw new DomainError("INVALID_STATE_TRANSITION", "Order is not on hold");
    await moveOrder(tx, actor, order, order.holdPreviousStatus, { holdPreviousStatus: null });
    await recordAudit(tx, actor, { action: "order.released", entityType: "Order", entityId: orderId });
  });
  return adminOrder(orderId);
}

export async function complete(actor: Actor, orderId: string) {
  await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    await moveOrder(tx, actor, order, "COMPLETED");
    await recordAudit(tx, actor, { action: "order.completed", entityType: "Order", entityId: orderId });
  });
  return adminOrder(orderId);
}

export async function addNote(actor: Actor, orderId: string, note: string) {
  await prisma.$transaction(async (tx) => {
    if (!(await tx.order.findUnique({ where: { id: orderId }, select: { id: true } }))) throw notFound("Order");
    await addOrderEvent(tx, orderId, actor, "note", note);
    await recordAudit(tx, actor, { action: "order.note_added", entityType: "Order", entityId: orderId, after: { note } });
  });
  return adminOrder(orderId);
}

export async function setTags(actor: Actor, orderId: string, tags: string[]) {
  await prisma.$transaction(async (tx) => {
    const before = await tx.order.findUnique({ where: { id: orderId }, select: { tags: true } });
    if (!before) throw notFound("Order");
    await tx.order.update({ where: { id: orderId }, data: { tags } });
    await recordAudit(tx, actor, { action: "order.tags_set", entityType: "Order", entityId: orderId, before, after: { tags } });
  });
  return adminOrder(orderId);
}

// Worker job (D4): online-payment orders never paid within the TTL are cancelled and their
// stock released. Pay-later (manual/COD) orders are exempt.
export async function expirePendingOrders() {
  const ttl = await settings.get("orders.pending_payment_ttl_minutes");
  if (ttl <= 0) return 0;
  const stale = await prisma.order.findMany({
    where: { status: "PENDING_PAYMENT", createdAt: { lt: new Date(Date.now() - ttl * 60_000) } },
    select: { id: true, payments: true },
    take: 200,
  });
  let cancelled = 0;
  for (const o of stale) {
    if (isPayLater(o.payments)) continue;
    await prisma.$transaction((tx) => cancelInTx(tx, { type: "system", id: "expire-pending" }, o.id, "Payment not received in time"));
    cancelled++;
  }
  return cancelled;
}
