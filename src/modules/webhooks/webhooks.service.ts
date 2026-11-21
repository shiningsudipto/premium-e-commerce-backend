import { createHmac } from "node:crypto";
import { settings } from "../../contracts/settings.js";
import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { decryptSecret, encryptSecret, randomToken } from "../../core/crypto.js";
import { DomainError, notFound } from "../../core/errors.js";
import { logger } from "../../core/logger.js";
import { writeEvent, type DomainEvent } from "../../core/outbox.js";
import { enqueue, queueNames } from "../../core/queue.js";
import { assertCallbackUrl } from "../../core/urls.js";
import { prisma } from "../../lib/prisma.js";
import { mongoReady } from "../../mongo/connection.js";
import { WebhookDeliveryModel } from "../../mongo/models.js";

// Outbound webhooks (spec §11.3): subscriptions per event, HMAC-signed payloads, retries with
// exponential backoff (pg-boss), delivery logs in Mongo, replay, auto-disable after repeated
// failures.

// The public event catalog (spec §11.2); internal bookkeeping events are never sent out.
export const PUBLIC_EVENTS = [
  "product.created",
  "product.updated",
  "product.published",
  "product.archived",
  "variant.price_changed",
  "inventory.adjusted",
  "inventory.low_stock",
  "inventory.out_of_stock",
  "inventory.back_in_stock",
  "order.placed",
  "order.paid",
  "order.processing",
  "order.cancelled",
  "order.partially_fulfilled",
  "order.fulfilled",
  "order.shipping",
  "order.delivered",
  "order.completed",
  "fulfillment.shipped",
  "payment.authorized",
  "payment.captured",
  "payment.failed",
  "payment.refunded",
  "return.requested",
  "return.approved",
  "return.received",
  "return.completed",
  "customer.created",
  "customer.deleted",
  "customer.segment_entered",
  "customer.segment_exited",
  "review.submitted",
  "review.approved",
  "promotion.applied",
  "promotion.limit_reached",
  "page.published",
  "affiliate.applied",
  "affiliate.approved",
  "affiliate.order_attributed",
  "affiliate.earning_created",
  "affiliate.earning_reversed",
  "affiliate.payout_paid",
] as const;

const publicSet = new Set<string>(PUBLIC_EVENTS);

export function sign(secret: string, timestamp: number, body: string) {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

const view = <T extends { secret: string }>({ secret: _s, ...rest }: T) => rest;

export async function list() {
  return (await prisma.webhookSubscription.findMany({ orderBy: { createdAt: "desc" } })).map(view);
}

function validateEvents(events: string[]) {
  const unknown = events.filter((e) => e !== "*" && !publicSet.has(e));
  if (unknown.length) throw new DomainError("VALIDATION_FAILED", "Unknown events", { unknown, available: PUBLIC_EVENTS });
}

export async function create(actor: Actor, input: { url: string; events: string[]; description?: string }) {
  assertCallbackUrl(input.url);
  validateEvents(input.events);
  const secret = `whsec_${randomToken(24)}`;
  const sub = await prisma.$transaction(async (tx) => {
    const row = await tx.webhookSubscription.create({
      data: { url: input.url, events: input.events, description: input.description, secret: encryptSecret(secret) },
    });
    await recordAudit(tx, actor, { action: "webhook.created", entityType: "WebhookSubscription", entityId: row.id, after: view(row) });
    return row;
  });
  // the signing secret is shown once
  return { subscription: view(sub), secret };
}

export async function update(actor: Actor, id: string, input: { url?: string; events?: string[]; description?: string | null; isActive?: boolean }) {
  if (input.url) assertCallbackUrl(input.url);
  if (input.events) validateEvents(input.events);
  return prisma.$transaction(async (tx) => {
    const before = await tx.webhookSubscription.findUnique({ where: { id } });
    if (!before) throw notFound("Webhook");
    const after = await tx.webhookSubscription.update({
      where: { id },
      data: { ...input, ...(input.isActive ? { consecutiveFailures: 0, disabledAt: null, disabledReason: null } : {}) },
    });
    await recordAudit(tx, actor, { action: "webhook.updated", entityType: "WebhookSubscription", entityId: id, before: view(before), after: view(after) });
    return view(after);
  });
}

export async function rotateSecret(actor: Actor, id: string) {
  const secret = `whsec_${randomToken(24)}`;
  await prisma.$transaction(async (tx) => {
    const res = await tx.webhookSubscription.updateMany({ where: { id }, data: { secret: encryptSecret(secret) } });
    if (!res.count) throw notFound("Webhook");
    await recordAudit(tx, actor, { action: "webhook.secret_rotated", entityType: "WebhookSubscription", entityId: id });
  });
  return { secret };
}

export async function remove(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const before = await tx.webhookSubscription.findUnique({ where: { id } });
    if (!before) throw notFound("Webhook");
    await tx.webhookSubscription.delete({ where: { id } });
    await recordAudit(tx, actor, { action: "webhook.deleted", entityType: "WebhookSubscription", entityId: id, before: view(before) });
  });
}

// Subscriber: one delivery job per matching active subscription.
export async function fanOut(event: DomainEvent) {
  if (!publicSet.has(event.type)) return 0;
  const subs = await prisma.webhookSubscription.findMany({
    where: { isActive: true, OR: [{ events: { has: event.type } }, { events: { has: "*" } }] },
    select: { id: true },
  });
  for (const s of subs) await enqueue(queueNames.webhookDelivery, { subscriptionId: s.id, event });
  return subs.length;
}

export type DeliveryJob = { subscriptionId: string; event: DomainEvent };

// Worker: one attempt. Throwing lets pg-boss retry with backoff.
export async function deliver(job: DeliveryJob, attempt: number) {
  const sub = await prisma.webhookSubscription.findUnique({ where: { id: job.subscriptionId } });
  if (!sub || !sub.isActive) return;
  const body = JSON.stringify({ id: job.event.id, type: job.event.type, version: job.event.version, occurredAt: job.event.occurredAt, data: job.event.data });
  const timestamp = Math.floor(Date.now() / 1000);
  const started = Date.now();
  let status: number | undefined;
  let error: string | undefined;
  try {
    const res = await fetch(sub.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "PremiumEC-Webhooks/1",
        "x-premium-event": job.event.type,
        "x-premium-delivery": job.event.id,
        // verify: HMAC-SHA256(secret, `${t}.${rawBody}`) === v1
        "x-premium-signature": `t=${timestamp},v1=${sign(decryptSecret(sub.secret), timestamp, body)}`,
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    status = res.status;
    if (!res.ok) error = `HTTP ${res.status}`;
  } catch (err) {
    error = (err as Error).message;
  }
  const ok = !error;
  if (mongoReady()) {
    await WebhookDeliveryModel.create({
      subscriptionId: sub.id,
      eventId: job.event.id,
      eventType: job.event.type,
      url: sub.url,
      attempt,
      ok,
      status,
      error,
      durationMs: Date.now() - started,
      payload: JSON.parse(body),
      occurredAt: new Date(),
    }).catch((err) => logger.warn({ err }, "webhook delivery log failed"));
  }
  if (ok) {
    if (sub.consecutiveFailures) await prisma.webhookSubscription.update({ where: { id: sub.id }, data: { consecutiveFailures: 0 } });
    return;
  }
  const max = await settings.get("webhooks.max_failures");
  const failures = sub.consecutiveFailures + 1;
  const disable = failures >= max;
  await prisma.$transaction(async (tx) => {
    await tx.webhookSubscription.update({
      where: { id: sub.id },
      data: {
        consecutiveFailures: failures,
        ...(disable ? { isActive: false, disabledAt: new Date(), disabledReason: `${failures} consecutive failures (last: ${error})` } : {}),
      },
    });
    // an alert for admins and workflow rules
    if (disable) await writeEvent(tx, "webhook.disabled", { subscriptionId: sub.id, url: sub.url, failures }, { type: "system", id: "webhooks" });
  });
  if (!disable) throw new Error(`webhook delivery failed: ${error}`);
}

export async function deliveries(subscriptionId: string, limit: number) {
  if (!mongoReady()) return { available: false, items: [] };
  const items = await WebhookDeliveryModel.find({ subscriptionId }).sort({ occurredAt: -1 }).limit(limit).lean();
  return { available: true, items: items.map((d) => ({ ...d, id: String(d._id) })) };
}

// Replay a logged delivery (spec §11.3): re-queues the same event for the subscription.
export async function replay(actor: Actor, deliveryId: string) {
  if (!mongoReady()) throw new DomainError("INTERNAL_ERROR", "Delivery logs (MongoDB) are not available");
  const d = await WebhookDeliveryModel.findById(deliveryId).lean();
  if (!d) throw notFound("Delivery");
  const payload = d.payload as { id: string; type: string; version: number; occurredAt: string; data: Record<string, unknown> };
  await enqueue(queueNames.webhookDelivery, { subscriptionId: d.subscriptionId, event: { ...payload, actor: { type: "system" } } });
  await prisma.$transaction((tx) =>
    recordAudit(tx, actor, { action: "webhook.replayed", entityType: "WebhookSubscription", entityId: d.subscriptionId, after: { eventId: d.eventId } }),
  );
  return { queued: true };
}

export async function ping(actor: Actor, id: string) {
  const sub = await prisma.webhookSubscription.findUnique({ where: { id } });
  if (!sub) throw notFound("Webhook");
  const event: DomainEvent = {
    id: `ping_${randomToken(8)}`,
    type: "webhook.ping",
    version: 1,
    occurredAt: new Date().toISOString(),
    actor: { type: "admin", id: actor.id },
    data: { subscriptionId: id },
  };
  await enqueue(queueNames.webhookDelivery, { subscriptionId: id, event });
  return { queued: true, eventId: event.id };
}
