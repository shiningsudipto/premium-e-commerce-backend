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
  PROCESSING: "order.processing",
  SHIPPING: "order.shipping",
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
// `force` skips the table: staff setting a status by hand (setStatus) or releasing a hold back to
// a status that was itself set by hand.
async function moveOrder(
  tx: Tx,
  w: Who,
  order: Order,
  to: OrderStatus,
  extra: Prisma.OrderUpdateManyMutationInput = {},
  data: Record<string, unknown> = {},
  opts: { force?: boolean } = {},
) {
  if (!opts.force) orderStates.assert(order.status, to);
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

// Shipments that haven't left the store yet.
const NOT_SENT = new Set(["PENDING", "PICKING", "PACKED"]);

// Paid in full: nothing still waiting for its money, and something was captured.
const isSettled = (payments: Payment[]) =>
  !payments.some((p) => ["PENDING", "AUTHORIZED"].includes(p.status)) &&
  payments.some((p) => ["CAPTURED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(p.status));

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
  await autoComplete(tx, w, order.id);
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
  } else {
    await moveOrder(tx, w, order, target, {}, data);
  }
  return syncShipping(tx, w, orderId);
}

// An order the customer has received and paid for is done: DELIVERED -> COMPLETED (shown to
// staff as "Fulfilled"). Runs when the last shipment is delivered and when a payment is captured,
// so a cash-on-delivery order closes as soon as the cash is recorded.
async function autoComplete(tx: Tx, w: Who, orderId: string) {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { payments: true } });
  if (order.status !== "DELIVERED" || !isSettled(order.payments)) return order;
  return moveOrder(tx, w, order, "COMPLETED", {}, { automatic: true });
}

// Follows the shipments once everything is fulfilled: FULFILLED -> SHIPPING when every
// shipment has left the store, then -> DELIVERED when every one has arrived.
async function syncShipping(tx: Tx, w: Who, orderId: string) {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { fulfillments: true } });
  const shipments = order.fulfillments;
  if (!shipments.length || !["FULFILLED", "SHIPPING"].includes(order.status)) return order;
  if (shipments.every((f) => f.status === "DELIVERED")) {
    await moveOrder(tx, w, order, "DELIVERED");
    return autoComplete(tx, w, orderId);
  }
  if (order.status === "FULFILLED" && shipments.every((f) => !NOT_SENT.has(f.status))) return moveOrder(tx, w, order, "SHIPPING");
  return order;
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
    const canShip = ["PAID", "PROCESSING", "PARTIALLY_FULFILLED"].includes(order.status) || (order.status === "PENDING_PAYMENT" && isPayLater(order.payments));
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
      await syncShipping(tx, actor, f.orderId);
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

async function cancelInTx(tx: Tx, w: Who, orderId: string, reason: string, force = false) {
  const order = await lockOrder(tx, orderId);
  if (order.status === "CANCELLED") throw new DomainError("INVALID_STATE_TRANSITION", "The order is already cancelled");
  if (!force) orderStates.assert(order.status, "CANCELLED");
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
  return moveOrder(tx, w, order, "CANCELLED", { cancelReason: reason, cancelledAt: new Date(), holdPreviousStatus: null }, { reason, ...(force ? { manual: true } : {}) }, { force });
}

// Cancel (spec §14.1). Captured money must be refunded first (or pass refund: true).
export async function cancel(actor: Actor, orderId: string, input: { reason: string; refund?: boolean }, force = false) {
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
    await cancelInTx(tx, actor, orderId, input.reason, force);
    await recordAudit(tx, actor, { action: "order.cancelled", entityType: "Order", entityId: orderId, reason: input.reason });
  });
  return adminOrder(orderId);
}

// Staff confirmed the order and started preparing it. Like fulfilment, an unpaid order may
// only start when it's paid on delivery / by transfer.
export async function startProcessing(actor: Actor, orderId: string) {
  await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (order.status === "PENDING_PAYMENT" && !isPayLater(order.payments)) {
      throw new DomainError("INVALID_STATE_TRANSITION", "This order has to be paid before it can be processed");
    }
    await moveOrder(tx, actor, order, "PROCESSING");
    await recordAudit(tx, actor, { action: "order.processing", entityType: "Order", entityId: orderId });
  });
  return adminOrder(orderId);
}

// Everything has gone to the courier: shipments not sent yet are marked shipped and the order
// moves to SHIPPING (also for orders whose shipments were all sent before SHIPPING existed).
export async function markShipping(actor: Actor, orderId: string) {
  await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    orderStates.assert(order.status, "SHIPPING");
    const now = new Date();
    for (const f of order.fulfillments.filter((x) => NOT_SENT.has(x.status))) {
      await tx.fulfillment.update({ where: { id: f.id }, data: { status: "SHIPPED", shippedAt: f.shippedAt ?? now, version: { increment: 1 } } });
      await addOrderEvent(tx, orderId, actor, "fulfillment", `Fulfillment ${f.status} -> SHIPPED`, { fulfillmentId: f.id, from: f.status, to: "SHIPPED" });
      await writeEvent(tx, "fulfillment.shipped", { orderId, fulfillmentId: f.id }, actor);
    }
    const fresh = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
    await moveOrder(tx, actor, fresh, "SHIPPING");
    await recordAudit(tx, actor, { action: "order.shipping", entityType: "Order", entityId: orderId });
  });
  return adminOrder(orderId);
}

// ── Setting a status by hand ─────────────────────────────────────────────────

export type SettableStatus = Exclude<OrderStatus, "DRAFT">;

// How far along an order is, for "does this status mean it has shipped / been paid".
const STAGE: Partial<Record<OrderStatus, number>> = {
  PENDING_PAYMENT: 0,
  PAID: 1,
  PROCESSING: 2,
  PARTIALLY_FULFILLED: 3,
  FULFILLED: 4,
  SHIPPING: 5,
  DELIVERED: 6,
  COMPLETED: 7,
};
// what shipments look like at each status that means "everything is in a shipment"
const SHIPMENT_FOR: Partial<Record<OrderStatus, "PENDING" | "SHIPPED" | "DELIVERED">> = {
  FULFILLED: "PENDING",
  SHIPPING: "SHIPPED",
  DELIVERED: "DELIVERED",
  COMPLETED: "DELIVERED",
};

// Staff set any status directly from the order page, without waiting on the customer or the
// courier. Going forward, what the status implies is recorded with it so the order stays
// consistent: Paid / Fulfilled record the pending payment as received; Packed, Shipping,
// Delivered and Fulfilled put the items left into a shipment and move shipments along.
// Going back only changes the status. A cancelled order can't be reopened (its stock and
// payments were released).
export async function setStatus(actor: Actor, orderId: string, input: { status: SettableStatus; reason?: string; refund?: boolean }) {
  const to = input.status;
  const pre = await prisma.order.findUnique({ where: { id: orderId }, include: { payments: true } });
  if (!pre) throw notFound("Order");
  if (pre.status === to) throw new DomainError("BAD_REQUEST", "The order already has this status");
  if (pre.status === "CANCELLED") throw new DomainError("INVALID_STATE_TRANSITION", "A cancelled order can't be reopened");

  if (to === "CANCELLED") {
    if (!input.reason) throw new DomainError("BAD_REQUEST", "Give a reason for cancelling");
    return cancel(actor, orderId, { reason: input.reason, refund: input.refund }, true);
  }
  if (to === "ON_HOLD" && !input.reason) throw new DomainError("BAD_REQUEST", "Give a reason for the hold");

  // the payment first: providers are called outside the transaction, as in markPaid
  const recordsPayment = to === "PAID" || to === "COMPLETED";
  const captures: Array<{ paymentId: string; result: Awaited<ReturnType<ReturnType<typeof paymentProvider>["capture"]>> }> = [];
  if (recordsPayment) {
    for (const p of pre.payments.filter((x) => ["PENDING", "AUTHORIZED"].includes(x.status))) {
      captures.push({ paymentId: p.id, result: await paymentProvider(p.provider).capture({ providerRef: p.providerRef, amountMinor: p.amountMinor, reference: "Set by staff" }) });
    }
  }

  await prisma.$transaction(async (tx) => {
    let order = await lockOrder(tx, orderId);
    for (const c of captures) {
      const fresh = order.payments.find((p) => p.id === c.paymentId)!;
      await captureInTx(tx, actor, order, fresh, c.result);
      order = await lockOrder(tx, orderId);
    }

    const shipmentStatus = SHIPMENT_FOR[to];
    const forward = (STAGE[to] ?? -1) > (STAGE[order.status] ?? -1);
    if (shipmentStatus && forward) {
      const now = new Date();
      // what's left goes into one shipment
      const left = order.lines.filter((l) => remaining(l) > 0).map((l) => ({ orderLineId: l.id, quantity: remaining(l), variantId: l.variantId }));
      if (left.length) {
        const locationId = await defaultLocationId(tx);
        const fulfillment = await tx.fulfillment.create({
          data: {
            orderId,
            locationId,
            status: shipmentStatus,
            shippedAt: shipmentStatus === "PENDING" ? null : now,
            deliveredAt: shipmentStatus === "DELIVERED" ? now : null,
            lines: { create: left.map((r) => ({ orderLineId: r.orderLineId, quantity: r.quantity })) },
          },
        });
        for (const r of left) await tx.orderLine.update({ where: { id: r.orderLineId }, data: { fulfilledQuantity: { increment: r.quantity } } });
        await commitFulfilled(tx, actor, left.map((r) => ({ variantId: r.variantId, quantity: r.quantity })), orderId, locationId);
        await addOrderEvent(tx, orderId, actor, "fulfillment", `Fulfillment created (${shipmentStatus})`, { fulfillmentId: fulfillment.id, manual: true });
        if (shipmentStatus !== "PENDING") await writeEvent(tx, "fulfillment.shipped", { orderId, fulfillmentId: fulfillment.id }, actor);
      }
      // existing shipments catch up
      if (shipmentStatus !== "PENDING") {
        for (const f of order.fulfillments) {
          const behind =
            shipmentStatus === "SHIPPED" ? NOT_SENT.has(f.status) : !["DELIVERED", "RETURNED_TO_SENDER"].includes(f.status);
          if (!behind) continue;
          await tx.fulfillment.update({
            where: { id: f.id },
            data: {
              status: shipmentStatus,
              shippedAt: f.shippedAt ?? now,
              deliveredAt: shipmentStatus === "DELIVERED" ? now : undefined,
              version: { increment: 1 },
            },
          });
          await addOrderEvent(tx, orderId, actor, "fulfillment", `Fulfillment ${f.status} -> ${shipmentStatus}`, { fulfillmentId: f.id, from: f.status, to: shipmentStatus, manual: true });
          if (NOT_SENT.has(f.status)) await writeEvent(tx, "fulfillment.shipped", { orderId, fulfillmentId: f.id }, actor);
        }
      }
    }

    // capturing may already have moved it (pending payment -> paid)
    const current = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
    if (current.status !== to) {
      const extra: Prisma.OrderUpdateManyMutationInput =
        to === "ON_HOLD"
          ? { holdPreviousStatus: current.status }
          : { holdPreviousStatus: null, ...(to === "COMPLETED" && !current.deliveredAt ? { deliveredAt: new Date() } : {}) };
      await moveOrder(tx, actor, current, to, extra, { manual: true, ...(input.reason ? { reason: input.reason } : {}) }, { force: true });
    }
    await recordAudit(tx, actor, {
      action: "order.status_set",
      entityType: "Order",
      entityId: orderId,
      before: { status: pre.status },
      after: { status: to },
      reason: input.reason,
    });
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
    await moveOrder(tx, actor, order, order.holdPreviousStatus, { holdPreviousStatus: null }, {}, { force: true });
    await recordAudit(tx, actor, { action: "order.released", entityType: "Order", entityId: orderId });
  });
  return adminOrder(orderId);
}

export async function complete(actor: Actor, orderId: string) {
  await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    // "Fulfilled" means received and paid
    if (order.status === "DELIVERED" && !isSettled(order.payments)) {
      throw new DomainError("CONFLICT", "Record the payment before marking the order fulfilled");
    }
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
