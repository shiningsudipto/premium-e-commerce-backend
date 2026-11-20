import { Schema, model, type InferSchemaType } from "mongoose";
import { env } from "../config/env.js";

const DAY = 24 * 3600;

const auditLogSchema = new Schema(
  {
    // outbox event id; unique so a redelivered event doesn't write twice
    eventId: { type: String, required: true, unique: true },
    actor: { type: { type: String, required: true }, id: String },
    action: { type: String, required: true },
    entityType: { type: String, required: true },
    entityId: { type: String, required: true },
    before: Schema.Types.Mixed,
    after: Schema.Types.Mixed,
    changes: Schema.Types.Mixed,
    reason: String,
    ip: String,
    correlationId: String,
    occurredAt: { type: Date, required: true },
  },
  { collection: "audit_logs", versionKey: false },
);
auditLogSchema.index({ occurredAt: 1 }, { expireAfterSeconds: env.AUDIT_RETENTION_DAYS * DAY });
auditLogSchema.index({ entityType: 1, entityId: 1, occurredAt: -1 });
auditLogSchema.index({ "actor.id": 1, occurredAt: -1 });

export type AuditLog = InferSchemaType<typeof auditLogSchema>;
export const AuditLogModel = model("AuditLog", auditLogSchema);

const searchLogSchema = new Schema(
  {
    query: { type: String, required: true },
    normalized: { type: String, required: true },
    resultCount: { type: Number, required: true },
    kind: { type: String, enum: ["search", "suggest"], required: true },
    market: String,
    locale: String,
    actorType: String,
    occurredAt: { type: Date, required: true },
  },
  { collection: "search_logs", versionKey: false },
);
searchLogSchema.index({ occurredAt: 1 }, { expireAfterSeconds: env.SEARCH_LOG_RETENTION_DAYS * DAY });
searchLogSchema.index({ normalized: 1, occurredAt: -1 });

export type SearchLog = InferSchemaType<typeof searchLogSchema>;
export const SearchLogModel = model("SearchLog", searchLogSchema);

// Raw affiliate clicks (D14); dashboards read the daily counters in Postgres instead.
const affiliateClickSchema = new Schema(
  {
    affiliateId: { type: String, required: true },
    code: { type: String, required: true },
    subId: String,
    assetId: String,
    path: String,
    // daily-salted hash of IP + user agent; no raw IPs are stored
    visitorHash: String,
    occurredAt: { type: Date, required: true },
  },
  { collection: "affiliate_clicks", versionKey: false },
);
affiliateClickSchema.index({ occurredAt: 1 }, { expireAfterSeconds: env.AFFILIATE_CLICK_RETENTION_DAYS * DAY });
affiliateClickSchema.index({ affiliateId: 1, occurredAt: -1 });

export type AffiliateClick = InferSchemaType<typeof affiliateClickSchema>;
export const AffiliateClickModel = model("AffiliateClick", affiliateClickSchema);

// Storefront analytics events (spec §6.12 funnel, §5.1 A/B exposures); purchases are added
// server-side from order.placed.
const analyticsEventSchema = new Schema(
  {
    type: { type: String, required: true },
    visitorId: { type: String, required: true },
    customerId: String,
    productId: String,
    // add_to_cart: the option chosen and how many
    variantId: String,
    quantity: Number,
    path: String,
    // { experimentKey: variantKey } active for this visitor
    experiments: Schema.Types.Mixed,
    valueMinor: Number,
    currency: String,
    market: String,
    orderId: String,
    occurredAt: { type: Date, required: true },
  },
  { collection: "analytics_events", versionKey: false },
);
analyticsEventSchema.index({ occurredAt: 1 }, { expireAfterSeconds: env.ANALYTICS_RETENTION_DAYS * DAY });
analyticsEventSchema.index({ type: 1, occurredAt: -1 });
// Product activity report: per product, per event type, over a date range
analyticsEventSchema.index({ type: 1, productId: 1, occurredAt: -1 });
analyticsEventSchema.index({ "experiments.$**": 1 });

export type AnalyticsEvent = InferSchemaType<typeof analyticsEventSchema>;
export const AnalyticsEventModel = model("AnalyticsEvent", analyticsEventSchema);

// Outbound webhook deliveries (D14), kept for replay and debugging.
const webhookDeliverySchema = new Schema(
  {
    subscriptionId: { type: String, required: true },
    eventId: { type: String, required: true },
    eventType: { type: String, required: true },
    url: String,
    attempt: Number,
    ok: Boolean,
    status: Number,
    error: String,
    durationMs: Number,
    payload: Schema.Types.Mixed,
    occurredAt: { type: Date, required: true },
  },
  { collection: "webhook_deliveries", versionKey: false },
);
webhookDeliverySchema.index({ occurredAt: 1 }, { expireAfterSeconds: env.WEBHOOK_LOG_RETENTION_DAYS * DAY });
webhookDeliverySchema.index({ subscriptionId: 1, occurredAt: -1 });

export type WebhookDelivery = InferSchemaType<typeof webhookDeliverySchema>;
export const WebhookDeliveryModel = model("WebhookDelivery", webhookDeliverySchema);
