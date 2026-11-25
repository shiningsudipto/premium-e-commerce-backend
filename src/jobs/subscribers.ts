import { env } from "../config/env.js";
import { settings } from "../contracts/settings.js";
import { diff } from "../core/audit.js";
import { isEnabled } from "../core/flags.js";
import { formatMoney } from "../core/money.js";
import type { DomainEvent } from "../core/outbox.js";
import { enqueue, queueNames } from "../core/queue.js";
import { signToken } from "../core/tokens.js";
import { prisma } from "../lib/prisma.js";
import { mongoReady } from "../mongo/connection.js";
import { AuditLogModel } from "../mongo/models.js";
import { createEarningsForOrder, reverseForOrder, startHoldForOrder } from "../modules/affiliates/affiliates.service.js";
import { customerLocale, sendTemplatedEmail, storefrontUrl } from "../modules/notifications/notifications.service.js";
import { fanOut, PUBLIC_EVENTS } from "../modules/webhooks/webhooks.service.js";
import { runForEvent, TRIGGERS } from "../modules/workflows/workflows.service.js";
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
    case "page.deleted":
      return d.kind === "SECTION" ? [`section:${d.handle}`] : [`page:${d.handle}`, "sitemap"];
    case "theme.activated":
      return ["theme"];
    case "review.approved":
    case "review.rejected":
    case "question.approved": {
      const p = await prisma.product.findUnique({ where: { id: d.productId! }, select: { handle: true } });
      return p ? [`product:${d.productId}`, `product:handle:${p.handle}`] : [];
    }
    case "menu.updated":
      return [`menu:${d.handle}`];
    // a translation changes what a cached page shows in that language: refresh the same tags as the content
    case "translation.updated":
      switch (d.entityType) {
        case "PRODUCT":
          return [`product:${d.entityId}`, `product:handle:${d.handle}`, "products"];
        case "CATEGORY":
          return [`category:${d.handle}`, "categories", "products"];
        case "COLLECTION":
          return [`collection:${d.handle}`, "products"];
        case "PAGE":
          return d.kind === "SECTION" ? [`section:${d.handle}`] : [`page:${d.handle}`];
        case "MENU":
          return [`menu:${d.handle}`];
        default:
          return [];
      }
    case "redirect.updated":
      return ["redirects"];
    case "domain.updated":
      return ["config", "domains"];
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
  "page.deleted",
  "theme.activated",
  "review.approved",
  "review.rejected",
  "question.approved",
  "menu.updated",
  "translation.updated",
  "redirect.updated",
  "domain.updated",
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
      orderUrl: await storefrontUrl(`/account/orders/${order.id}`, { locale: order.locale, marketId: order.marketId }),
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
      // the language the shopper registered in (older events don't carry one)
      const d = data<{ customerId: string; locale?: string | null }>(event);
      const c = await prisma.customer.findUnique({ where: { id: d.customerId } });
      if (c?.email) {
        const locale = d.locale ?? null;
        await sendTemplatedEmail({
          templateKey: "account.welcome",
          to: c.email,
          locale,
          data: { firstName: c.firstName, shopUrl: await storefrontUrl("", { locale }), accountUrl: await storefrontUrl("/account", { locale }) },
        });
      }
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

// ── Affiliate ledger (spec §7.6) ─────────────────────────────────────────────

const affiliateEarnings: Subscriber = {
  name: "affiliate-earnings",
  events: ["order.paid", "order.delivered", "order.cancelled", "payment.refunded", "return.completed"],
  async handle(event) {
    const d = data<{ orderId: string; refundId?: string; returnId?: string }>(event);
    switch (event.type) {
      case "order.paid":
        await createEarningsForOrder(d.orderId);
        return;
      case "order.delivered":
        await startHoldForOrder(d.orderId);
        return;
      case "order.cancelled":
        await reverseForOrder(d.orderId, { kind: "cancel" });
        return;
      case "payment.refunded":
        if (d.refundId) await reverseForOrder(d.orderId, { kind: "refund", refundId: d.refundId });
        return;
      case "return.completed": {
        // refunds are handled by payment.refunded; store credit and exchanges reverse here
        const r = await prisma.returnRequest.findUnique({ where: { id: d.returnId! }, include: { lines: true } });
        if (!r || r.resolution === "REFUND") return;
        const lines = r.lines.filter((l) => (l.acceptedQuantity ?? 0) > 0).map((l) => ({ orderLineId: l.orderLineId, quantity: l.acceptedQuantity! }));
        if (lines.length) await reverseForOrder(r.orderId, { kind: "lines", lines });
      }
    }
  },
};

// ── Lifecycle emails: abandoned carts, affiliate decisions, review requests ───

const lifecycleEmails: Subscriber = {
  name: "lifecycle-emails",
  events: ["cart.abandoned", "checkout.abandoned", "affiliate.approved", "affiliate.rejected", "order.delivered"],
  async handle(event) {
    if (event.type === "cart.abandoned" || event.type === "checkout.abandoned") {
      const d = data<{ cartId: string; email?: string }>(event);
      const cart = await prisma.cart.findUnique({ where: { id: d.cartId }, include: { lines: true } });
      if (!cart || cart.status !== "ACTIVE" || !d.email) return;
      // the recovery link is a capability, so it's signed here and never stored
      const token = await signToken({ sub: cart.id, aud: "cart-recovery" }, 7 * 86400);
      await sendTemplatedEmail({
        templateKey: event.type,
        to: d.email,
        locale: cart.locale,
        data: {
          recoverUrl: await storefrontUrl(`/cart/recover?token=${encodeURIComponent(token)}`, { locale: cart.locale, marketId: cart.marketId }),
          itemCount: cart.lines.reduce((s, l) => s + l.quantity, 0),
        },
      });
      return;
    }
    if (event.type === "affiliate.approved" || event.type === "affiliate.rejected") {
      const d = data<{ customerId: string; reason?: string }>(event);
      const c = await prisma.customer.findUnique({ where: { id: d.customerId }, select: { email: true, firstName: true } });
      if (c?.email) {
        const locale = await customerLocale(d.customerId);
        await sendTemplatedEmail({
          templateKey: event.type,
          to: c.email,
          locale,
          data: { firstName: c.firstName, reason: d.reason, dashboardUrl: await storefrontUrl("/affiliate", { locale }) },
        });
      }
      return;
    }
    // order.delivered → ask for a review later (flag `reviews`)
    const days = await settings.get("reviews.request_delay_days");
    if (days > 0 && (await isEnabled("reviews"))) {
      await enqueue(queueNames.reviewRequest, { orderId: data<{ orderId: string }>(event).orderId }, { startAfter: new Date(Date.now() + days * 86400_000) });
    }
  },
};

export async function sendReviewRequest(orderId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { lines: true } });
  if (!order || order.status === "CANCELLED" || !order.customerId) return;
  const productIds = [...new Set(order.lines.map((l) => l.productId))];
  const reviewed = await prisma.review.findMany({ where: { customerId: order.customerId, productId: { in: productIds } }, select: { productId: true } });
  const pending = productIds.filter((id) => !reviewed.some((r) => r.productId === id));
  if (!pending.length) return;
  const products = await prisma.product.findMany({ where: { id: { in: pending } }, select: { handle: true, title: true } });
  await sendTemplatedEmail({
    templateKey: "review.request",
    to: order.email,
    locale: order.locale,
    data: {
      products: await Promise.all(
        products.map(async (p) => ({
          title: p.title,
          reviewUrl: await storefrontUrl(`/products/${p.handle}#reviews`, { locale: order.locale, marketId: order.marketId }),
        })),
      ),
    },
  });
}

// ── Workflow rules (spec §10.4) and outbound webhooks (spec §11.3) ───────────

const workflowRules: Subscriber = {
  name: "workflow-rules",
  events: [...TRIGGERS],
  async handle(event) {
    await runForEvent(event);
  },
};

const outboundWebhooks: Subscriber = {
  name: "outbound-webhooks",
  events: [...PUBLIC_EVENTS],
  async handle(event) {
    await fanOut(event);
  },
};

export const subscribers: Subscriber[] = [
  auditToMongo,
  revalidateStorefront,
  customerEmails,
  affiliateEarnings,
  lifecycleEmails,
  workflowRules,
  outboundWebhooks,
];

export function subscribersFor(type: string): Subscriber[] {
  return subscribers.filter((s) => (typeof s.events === "function" ? s.events(type) : s.events.includes(type)));
}

export const subscriberQueue = (s: Subscriber) => `sub.${s.name}`;
