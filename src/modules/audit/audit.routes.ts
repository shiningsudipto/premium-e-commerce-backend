import { z } from "zod";
import { DomainError } from "../../core/errors.js";
import { ApiRouter } from "../../core/http.js";
import { hasPermission } from "../../core/permissions.js";
import { mongoReady } from "../../mongo/connection.js";
import { AuditLogModel } from "../../mongo/models.js";

const entry = z.object({
  id: z.string(),
  actor: z.object({ type: z.string(), id: z.string().nullish() }),
  action: z.string(),
  entityType: z.string(),
  entityId: z.string(),
  // absent on create/delete entries (Mongo omits unset fields)
  changes: z.unknown().optional(),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
  reason: z.string().nullish(),
  correlationId: z.string().nullish(),
  occurredAt: z.date(),
});

// Spec §6.13. Users with only `audit.read_own` (Catalog Manager, Content Editor) see their own actions.
export const auditRouter = new ApiRouter("/v1/admin", "Audit log").route({
  method: "get",
  path: "/audit",
  summary: "Query the audit log (newest first; pass `before` from the last item to page)",
  auth: "admin",
  query: z.object({
    entityType: z.string().optional(),
    entityId: z.string().optional(),
    actorId: z.string().optional(),
    action: z.string().optional(),
    before: z.coerce.date().optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  }),
  response: z.object({ items: z.array(entry), nextBefore: z.date().nullable() }),
  handler: async ({ actor, query }) => {
    const perms = actor!.type === "admin" ? actor!.permissions : [];
    const all = hasPermission(perms, "audit.read");
    if (!all && !hasPermission(perms, "audit.read_own")) throw new DomainError("FORBIDDEN", "Missing permission audit.read");
    if (!mongoReady()) throw new DomainError("INTERNAL_ERROR", "Audit store (MongoDB) is not connected");

    const filter: Record<string, unknown> = {};
    if (query.entityType) filter.entityType = query.entityType;
    if (query.entityId) filter.entityId = query.entityId;
    if (query.action) filter.action = query.action;
    if (query.before) filter.occurredAt = { $lt: query.before };
    filter["actor.id"] = all ? query.actorId : actor!.id;
    if (filter["actor.id"] === undefined) delete filter["actor.id"];

    const docs = await AuditLogModel.find(filter)
      .sort({ occurredAt: -1 })
      .limit(query.limit + 1)
      .lean();
    const items = docs.slice(0, query.limit).map((d) => ({ ...d, id: String(d._id) }));
    return { items, nextBefore: docs.length > query.limit ? (items.at(-1)?.occurredAt ?? null) : null };
  },
});
