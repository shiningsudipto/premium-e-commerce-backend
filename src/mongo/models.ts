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
