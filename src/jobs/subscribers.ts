import { env } from "../config/env.js";
import { diff } from "../core/audit.js";
import { formatMoney } from "../core/money.js";
import type { DomainEvent } from "../core/outbox.js";
import { prisma } from "../lib/prisma.js";
import { mongoReady } from "../mongo/connection.js";
import { AuditLogModel } from "../mongo/models.js";
import { sendTemplatedEmail } from "../modules/notifications/notifications.service.js";
import { formatOrderNumber } from "../modules/orders/orders.service.js";
import { manualPaymentProvider } from "../adapters/payment-manual.js";

// Outbox event subscribers (spec §11.1). Each runs as its own pg-boss queue with retries;
// the dispatcher dedupes by (subscriber, event id), so handlers may assume at-most-once
// success but must tolerate a retry after a partial failure.
export type Subscriber = {
  name: string;
  events: string[] | ((type: string) => boolean);
  handle: (event: DomainEvent) => Promise<void>;
};

const data = <T>(event: DomainEvent) => event.data as T;

// ── Audit log → Mongo (D14) ──────────────────────────────────────────────────

const auditToMongo: Subscriber = {
  name: "audit-to-mongo",
  events: ["audit.recorded"],
  async handle(event) {
    if (!env.MONGODB_URI) return;
    if (!mongoReady()) throw new Error("MongoDB not connected; will retry");
    const d = data<{ action: string; entityType: string; entityId: string; before?: unknown; after?: unknown; reason?: string; ip?: string }>(event);
    // upsert on eventId makes a redelivery a no-op
    await AuditLogModel.updateOne(
      { eventId: event.id },
      {
        $setOnInsert: {
          eventId: event.id,
          actor: event.actor,
          action: d.action,
          entityType: d.entityType,
          entityId: d.entityId,
          before: d.before,
          after: d.after,
          changes: d.before !== undefined && d.after !== undefined ? diff(d.before, d.after) : undefined,
          reason: d.reason,
          ip: d.ip,
          correlationId: event.correlationId,
          occurredAt: new Date(event.occurredAt),
        },
      },
      { upsert: true },
    );
  },
};

// ── Storefront cache revalidation (spec §3.5) ────────────────────────────────

async function productTagsForVariant(variantId: string) {
  const v = await prisma.variant.findUnique({ where: { id: variantId }, select: { productId: true, product: { select: { handle: true } } } });
  return v ? [`product:${v.productId}`, `product:handle:${v.product.handle}`] : [];
}

export async function tagsFor(event: DomainEvent): Promise<string[]> {
  const d = event.data as Record<string, string | undefined>;
  switch (event.type) {
    case "product.created":
    case "product.updated":
    case "product.published":
    case "product.archived":
      return [
        `product:${d.productId}`,
        `product:handle:${d.handle}`,
        ...(d.previousHandle && d.previousHandle !== d.handle ? [`product:handle:${d.previousHandle}`] : []),
        "products",
        "sitemap",
      ];
    case "variant.price_changed":
      return [`product:${d.productId}`, "products"];
    case "inventory.out_of_stock":
    case "inventory.back_in_stock":
      return productTagsForVariant(d.variantId!);
    case "category.updated":
      return [`category:${d.handle}`, "categories", "products", "sitemap"];
    case "collection.updated":
      return [`collection:${d.handle}`, "products", "sitemap"];
    case "price_list.created":
    case "price_list.updated":
      return ["products"];
    case "page.published":
      return [`page:${d.handle}`, "sitemap"];
    case "menu.updated":
      return [`menu:${d.handle}`];
    case "redirect.updated":
      return ["redirects"];
    case "setting.updated":
    case "flag.updated":
    case "market.updated":
      return ["config"];
    default:
      return [];
  }
}

const revalidateTypes = new Set([
  "product.created",
  "product.updated",
  "product.published",
  "product.archived",
  "variant.price_changed",
  "inventory.out_of_stock",
  "inventory.back_in_stock",
  "category.updated",
  "collection.updated",
  "price_list.created",
  "price_list.updated",
  "page.published",
  "menu.updated",
  "redirect.updated",
  "setting.updated",
  "flag.updated",
  "market.updated",
]);

const revalidateStorefront: Subscriber = {
  name: "revalidate-storefront",
  events: (t) => revalidateTypes.has(t),
  async handle(event) {
    if (!env.STOREFRONT_REVALIDATE_URL || !env.REVALIDATE_SECRET) return;
    const tags = await tagsFor(event);
    if (!tags.length) return;
    const res = await fetch(env.STOREFRONT_REVALIDATE_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.REVALIDATE_SECRET}` },
      body: JSON.stringify({ tags, eventId: event.id }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`revalidate failed with ${res.status}`);
  },
};

// ── Customer emails (spec §5.13) ─────────────────────────────────────────────

async function orderEmailData(orderId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { lines: true, payments: true, fulfillments: true } });
  if (!order) return null;
  return {
    order,
    data: {
      orderNumber: await formatOrderNumber(order.number, order.channelId),
      currency: order.currency,
      subtotalMinor: order.subtotalMinor,
      shippingMinor: order.shippingMinor,
      taxMinor: order.taxMinor,
      totalMinor: order.totalMinor,
      total: formatMoney(order.totalMinor, order.currency, order.locale ?? "en"),
      shippingAddress: order.shippingAddress,
      lines: order.lines.map((l) => ({ title: l.titleSnapshot, variantTitle: l.variantTitle, quantity: l.quantity, totalMinor: l.totalMinor })),
      orderUrl: `${env.STOREFRONT_URL}/account/orders/${order.id}`,
    },
  };
}

const orderTemplates: Record<string, string> = {
  "order.placed": "order.confirmation",
  "fulfillment.shipped": "order.shipped",
  "order.delivered": "order.delivered",
  "order.cancelled": "order.cancelled",
  "payment.failed": "payment.failed",
  "payment.refunded": "payment.refunded",
};

const customerEmails: Subscriber = {
  name: "customer-emails",
  events: ["customer.created", ...Object.keys(orderTemplates)],
  async handle(event) {
    if (event.type === "customer.created") {
      const c = await prisma.customer.findUnique({ where: { id: data<{ customerId: string }>(event).customerId } });
      if (c?.email) await sendTemplatedEmail({ templateKey: "account.welcome", to: c.email, locale: null, data: { firstName: c.firstName } });
      return;
    }
    const d = data<{ orderId: string; fulfillmentId?: string; amountMinor?: number; reason?: string }>(event);
    const loaded = await orderEmailData(d.orderId);
    if (!loaded) return;
    const extra: Record<string, unknown> = {};
    if (event.type === "order.placed") {
      const payment = loaded.order.payments[0];
      if (payment?.provider === manualPaymentProvider.key) extra.paymentInstructions = (payment.session as { instructions?: string }).instructions;
    }
    if (event.type === "fulfillment.shipped") {
      const f = loaded.order.fulfillments.find((x) => x.id === d.fulfillmentId);
      Object.assign(extra, { carrier: f?.carrier, trackingNumber: f?.trackingNumber, trackingUrl: f?.trackingUrl });
    }
    if (event.type === "payment.refunded") extra.amountMinor = d.amountMinor;
    if (event.type === "order.cancelled") extra.reason = d.reason;
    await sendTemplatedEmail({
      templateKey: orderTemplates[event.type]!,
      to: loaded.order.email,
      locale: loaded.order.locale,
      data: { ...loaded.data, ...extra },
    });
  },
};

export const subscribers: Subscriber[] = [auditToMongo, revalidateStorefront, customerEmails];

export function subscribersFor(type: string): Subscriber[] {
  return subscribers.filter((s) => (typeof s.events === "function" ? s.events(type) : s.events.includes(type)));
}

export const subscriberQueue = (s: Subscriber) => `sub.${s.name}`;
