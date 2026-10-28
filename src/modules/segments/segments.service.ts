import { z } from "zod";
import type { Actor, ActorRef } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";

const sql = Prisma.sql;

// Segment rule builder (spec §6.6). Rules compile to one SQL query over customers and their
// order stats; membership is materialized so promotions, flags and blocks can target it.
const numericOps = z.enum(["gt", "gte", "lt", "lte", "eq"]);

export const segmentCondition = z.discriminatedUnion("field", [
  z.object({ field: z.enum(["total_spent", "order_count", "last_order_days", "created_days"]), op: numericOps, value: z.number().min(0) }),
  z.object({ field: z.literal("tag"), op: z.enum(["has", "not_has"]), value: z.string().min(1) }),
  z.object({ field: z.literal("group"), op: z.enum(["eq", "neq"]), value: z.string().min(1) }),
  z.object({ field: z.literal("accepts_marketing"), op: z.literal("eq"), value: z.boolean() }),
  z.object({ field: z.literal("has_account"), op: z.literal("eq"), value: z.boolean() }),
  z.object({ field: z.literal("country"), op: z.enum(["in", "not_in"]), value: z.array(z.string().length(2)).min(1) }),
  z.object({ field: z.literal("custom_field"), key: z.string().min(1), op: z.enum(["eq", "neq"]), value: z.union([z.string(), z.number(), z.boolean()]) }),
]);

export const segmentRules = z.object({ match: z.enum(["all", "any"]).default("all"), conditions: z.array(segmentCondition).min(1).max(30) });
export type SegmentRules = z.infer<typeof segmentRules>;

const cmp = (op: z.infer<typeof numericOps>) => Prisma.raw({ gt: ">", gte: ">=", lt: "<", lte: "<=", eq: "=" }[op]);

function conditionSql(c: z.infer<typeof segmentCondition>): Prisma.Sql {
  switch (c.field) {
    case "total_spent":
      return sql`s."spent" ${cmp(c.op)} ${c.value}`;
    case "order_count":
      return sql`s."orders" ${cmp(c.op)} ${c.value}`;
    case "last_order_days":
      // customers without orders never match "ordered within N days"
      return sql`(s."last" IS NOT NULL AND EXTRACT(EPOCH FROM (now() - s."last")) / 86400 ${cmp(c.op)} ${c.value})`;
    case "created_days":
      return sql`EXTRACT(EPOCH FROM (now() - c."createdAt")) / 86400 ${cmp(c.op)} ${c.value}`;
    case "tag":
      return c.op === "has" ? sql`${c.value} = ANY(c."tags")` : sql`NOT (${c.value} = ANY(c."tags"))`;
    case "group":
      return sql`(c."groupId" IN (SELECT "id" FROM "CustomerGroup" WHERE "handle" = ${c.value})) = ${c.op === "eq"}`;
    case "accepts_marketing":
      return sql`c."acceptsMarketing" = ${c.value}`;
    case "has_account":
      return sql`(c."passwordHash" IS NOT NULL) = ${c.value}`;
    case "country": {
      const inList = sql`EXISTS (SELECT 1 FROM "Address" a WHERE a."customerId" = c."id" AND a."isDefaultShipping" AND upper(a."country") = ANY(${c.value.map((v) => v.toUpperCase())}::text[]))`;
      return c.op === "in" ? inList : sql`NOT ${inList}`;
    }
    case "custom_field": {
      const eq = sql`(c."customFields" -> ${c.key}) = to_jsonb(${c.value})`;
      return c.op === "eq" ? eq : sql`NOT COALESCE(${eq}, false)`;
    }
  }
}

export async function matchingCustomerIds(rules: SegmentRules, limit?: number): Promise<string[]> {
  const where = Prisma.join(rules.conditions.map(conditionSql), rules.match === "all" ? " AND " : " OR ");
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT c."id" FROM "Customer" c
    LEFT JOIN LATERAL (
      SELECT COUNT(*)::int AS "orders", COALESCE(SUM(o."totalMinor"), 0)::bigint AS "spent", MAX(COALESCE(o."placedAt", o."createdAt")) AS "last"
      FROM "Order" o WHERE o."customerId" = c."id" AND o."status" NOT IN ('CANCELLED', 'DRAFT')
    ) s ON true
    WHERE c."anonymizedAt" IS NULL AND c."archivedAt" IS NULL AND (${where})
    ORDER BY c."createdAt" DESC
    ${limit ? sql`LIMIT ${limit}` : Prisma.empty}`;
  return rows.map((r) => r.id);
}

export async function refreshSegment(segmentId: string, who: Actor | ActorRef = { type: "system", id: "segments" }) {
  const segment = await prisma.segment.findUnique({ where: { id: segmentId } });
  if (!segment) throw notFound("Segment");
  const rules = segmentRules.parse(segment.rules);
  const target = new Set(await matchingCustomerIds(rules));
  const current = new Set((await prisma.segmentMembership.findMany({ where: { segmentId }, select: { customerId: true } })).map((m) => m.customerId));
  const entered = [...target].filter((id) => !current.has(id));
  const exited = [...current].filter((id) => !target.has(id));

  await prisma.$transaction(
    async (tx) => {
      if (entered.length) await tx.segmentMembership.createMany({ data: entered.map((customerId) => ({ segmentId, customerId })), skipDuplicates: true });
      if (exited.length) await tx.segmentMembership.deleteMany({ where: { segmentId, customerId: { in: exited } } });
      await tx.segment.update({ where: { id: segmentId }, data: { memberCount: target.size, refreshedAt: new Date() } });
      for (const customerId of entered) await writeEvent(tx, "customer.segment_entered", { segmentId, handle: segment.handle, customerId }, who);
      for (const customerId of exited) await writeEvent(tx, "customer.segment_exited", { segmentId, handle: segment.handle, customerId }, who);
    },
    { timeout: 120_000 },
  );
  return { memberCount: target.size, entered: entered.length, exited: exited.length };
}

// Scheduled hourly (auto-refresh).
export async function refreshAllSegments() {
  const segments = await prisma.segment.findMany({ select: { id: true } });
  for (const s of segments) await refreshSegment(s.id);
  return segments.length;
}

export async function preview(rules: SegmentRules) {
  const ids = await matchingCustomerIds(rules);
  const sample = await prisma.customer.findMany({
    where: { id: { in: ids.slice(0, 20) } },
    select: { id: true, email: true, firstName: true, lastName: true },
  });
  return { count: ids.length, sample };
}

export const listSegments = () => prisma.segment.findMany({ orderBy: { name: "asc" } });

export async function saveSegment(actor: Actor, id: string | null, input: { handle: string; name: string; rules: SegmentRules; version?: number }) {
  const saved = await prisma.$transaction(async (tx) => {
    const before = id ? await tx.segment.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Segment");
    if (before && input.version !== undefined && before.version !== input.version) throw new DomainError("VERSION_CONFLICT", "Segment was changed; reload");
    const data = { handle: input.handle, name: input.name, rules: input.rules as Prisma.InputJsonValue };
    const row = await (id ? tx.segment.update({ where: { id }, data: { ...data, version: { increment: 1 } } }) : tx.segment.create({ data })).catch((err) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new DomainError("ALREADY_EXISTS", "Handle taken");
      throw err;
    });
    await recordAudit(tx, actor, { action: id ? "segment.updated" : "segment.created", entityType: "Segment", entityId: row.id, before, after: row });
    return row;
  });
  await refreshSegment(saved.id, actor);
  return prisma.segment.findUniqueOrThrow({ where: { id: saved.id } });
}

export async function deleteSegment(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const before = await tx.segment.findUnique({ where: { id } });
    if (!before) throw notFound("Segment");
    await tx.segment.delete({ where: { id } });
    await recordAudit(tx, actor, { action: "segment.deleted", entityType: "Segment", entityId: id, before });
  });
}
