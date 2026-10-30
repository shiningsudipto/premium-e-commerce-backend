import { randomInt } from "node:crypto";
import { z } from "zod";
import { settings } from "../../contracts/settings.js";
import type { Actor, ActorRef } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { pageArgs, toPage, type CursorQuery } from "../../core/pagination.js";
import { Prisma, type Promotion, type PromotionCode } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { resolveReferral, type ResolvedReferral } from "../affiliates/affiliates.service.js";
import { productFacts } from "../catalog/taxonomy.service.js";
import {
  actions as actionsSchema,
  evaluate,
  rootConditions,
  type EngineContext,
  type EngineLine,
  type EnginePromotion,
  type EngineResult,
} from "./promotions.engine.js";

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

export const normalizeCode = (code: string) => code.trim().toUpperCase();

function toEngine(p: Promotion, code?: PromotionCode): EnginePromotion {
  return {
    id: p.id,
    name: p.name,
    type: p.type,
    status: p.status,
    priority: p.priority,
    stopFurther: p.stopFurther,
    exclusivityGroup: p.exclusivityGroup,
    combinesWithSalePrices: p.combinesWithSalePrices,
    conditions: p.conditions,
    actions: p.actions,
    startsAt: p.startsAt,
    endsAt: p.endsAt,
    usageLimit: p.usageLimit,
    usageCount: p.usageCount,
    perCustomerLimit: p.perCustomerLimit,
    maxDiscountMinor: p.maxDiscountMinor,
    ...(code ? { code: { id: code.id, code: code.code, usageLimit: code.usageLimit, usageCount: code.usageCount, isActive: code.isActive } } : {}),
  };
}

// ── Cart evaluation ──────────────────────────────────────────────────────────

export type CartPromotionInput = {
  currency: string;
  channelId: string;
  codes: string[];
  customerId: string | null;
  email: string | null;
  groupId: string | null;
  referral: unknown;
  country: string | null;
  shippingRateId: string | null;
  shippingMinor: number;
  lines: Array<Omit<EngineLine, "categoryIds" | "collectionIds" | "tags" | "vendor">>;
};

export type CodeResult = { code: string; status: "applied" | "rejected"; reason?: string; detail?: string };

export type CartPromotions = {
  result: EngineResult;
  codes: CodeResult[];
  referral: ResolvedReferral | null;
};

async function customerUsage(db: Db, promotionIds: string[], customerId: string | null, email: string | null) {
  if (!promotionIds.length || (!customerId && !email)) return {};
  const rows = await db.promotionRedemption.groupBy({
    by: ["promotionId"],
    where: { promotionId: { in: promotionIds }, OR: [...(customerId ? [{ customerId }] : []), ...(email ? [{ email }] : [])] },
    _count: true,
  });
  return Object.fromEntries(rows.map((r) => [r.promotionId, r._count]));
}

async function shopperContext(db: Db, input: CartPromotionInput, promotionIds: string[], referral: ResolvedReferral | null): Promise<EngineContext> {
  const who = [...(input.customerId ? [{ customerId: input.customerId }] : []), ...(input.email ? [{ email: input.email }] : [])];
  const [segments, priorOrders, usage] = await Promise.all([
    input.customerId ? db.segmentMembership.findMany({ where: { customerId: input.customerId }, select: { segmentId: true } }) : Promise.resolve([]),
    who.length ? db.order.count({ where: { OR: who, status: { notIn: ["CANCELLED", "DRAFT"] } } }) : Promise.resolve(0),
    customerUsage(db, promotionIds, input.customerId, input.email),
  ]);
  return {
    now: new Date(),
    customer: {
      loggedIn: !!input.customerId,
      groupId: input.groupId,
      segmentIds: segments.map((s) => s.segmentId),
      isFirstOrder: priorOrders === 0,
      known: who.length > 0,
    },
    affiliate: { attributed: !!referral?.affiliateId, tierId: referral?.tierId ?? null },
    customerUsage: usage,
  };
}

async function candidates(db: Db, codes: string[]) {
  const now = new Date();
  const [automatic, codeRows] = await Promise.all([
    db.promotion.findMany({
      where: { type: "AUTOMATIC", status: "ACTIVE", OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
    }),
    codes.length ? db.promotionCode.findMany({ where: { code: { in: codes } }, include: { promotion: true } }) : Promise.resolve([]),
  ]);
  return { automatic, codeRows };
}

export async function evaluateCart(
  input: CartPromotionInput,
  db: Db = prisma,
  options: { includeInactive?: boolean; onlyPromotionIds?: string[] } = {},
): Promise<CartPromotions> {
  const codes = [...new Set(input.codes.map(normalizeCode))];
  const [{ automatic, codeRows }, facts, mode] = await Promise.all([
    candidates(db, codes),
    productFacts([...new Set(input.lines.map((l) => l.productId))]),
    settings.get("promotions.evaluation_order"),
  ]);
  // an affiliate coupon code (spec §7.2) attributes the order as well as discounting it
  const coupon = codeRows.find((c) => c.affiliateId && c.isActive && c.promotion.type === "CODE" && c.promotion.status === "ACTIVE");
  const referral = await resolveReferral(
    input.referral,
    { customerId: input.customerId, email: input.email },
    coupon ? { affiliateId: coupon.affiliateId!, code: coupon.code } : null,
  );

  let promotions = [...automatic.map((p) => toEngine(p)), ...codeRows.filter((c) => c.promotion.type === "CODE").map((c) => toEngine(c.promotion, c))];
  if (options.onlyPromotionIds) {
    const extra = await db.promotion.findMany({ where: { id: { in: options.onlyPromotionIds }, type: "AUTOMATIC" } });
    promotions = [
      ...promotions.filter((p) => options.onlyPromotionIds!.includes(p.id) || p.code),
      ...extra.filter((p) => !promotions.some((x) => x.id === p.id)).map((p) => toEngine(p)),
    ];
  }

  const lines: EngineLine[] = input.lines.map((l) => {
    const f = facts.get(l.productId);
    return { ...l, categoryIds: f?.categoryIds ?? [], collectionIds: f?.collectionIds ?? [], tags: f?.tags ?? [], vendor: f?.vendor ?? null };
  });
  const ctx = await shopperContext(db, input, [...new Set(promotions.map((p) => p.id))], referral);
  const result = evaluate(
    {
      lines,
      currency: input.currency,
      country: input.country,
      channelId: input.channelId,
      shippingRateId: input.shippingRateId,
      shippingMinor: input.shippingMinor,
    },
    promotions,
    ctx,
    { mode, includeInactive: options.includeInactive },
  );

  const codeResults: CodeResult[] = codes.map((code) => {
    if (!codeRows.some((c) => c.code === code && c.promotion.type === "CODE")) return { code, status: "rejected", reason: "NOT_FOUND" };
    if (result.applied.some((a) => a.code === code)) return { code, status: "applied" };
    const rej = result.rejected.find((r) => r.code === code);
    return { code, status: "rejected", reason: rej?.reason, detail: rej?.detail };
  });
  return { result, codes: codeResults, referral };
}

// Reasons that make a code unusable right now (as opposed to "add more to qualify").
export const HARD_CODE_REJECTIONS = ["NOT_FOUND", "INACTIVE", "NOT_STARTED", "EXPIRED", "USAGE_LIMIT_REACHED", "CUSTOMER_LIMIT_REACHED", "INVALID_RULES"];

// At order placement (inside its transaction): count usage atomically so two orders can't
// both take the last use of a limited promotion (spec §8.2 limits).
export async function recordRedemptions(
  tx: Tx,
  who: Actor | ActorRef,
  input: { orderId: string; customerId: string | null; email: string; applied: EngineResult["applied"] },
) {
  for (const a of input.applied) {
    const promo = await tx.promotion.findUniqueOrThrow({ where: { id: a.promotionId } });
    const updated = await tx.$executeRaw`
      UPDATE "Promotion" SET "usageCount" = "usageCount" + 1
      WHERE "id" = ${a.promotionId} AND ("usageLimit" IS NULL OR "usageCount" < "usageLimit")`;
    if (updated === 0) throw new DomainError("PROMOTION_LIMIT_REACHED", `${a.name} has reached its usage limit`, { promotionId: a.promotionId });
    if (a.codeId) {
      const codeUpdated = await tx.$executeRaw`
        UPDATE "PromotionCode" SET "usageCount" = "usageCount" + 1
        WHERE "id" = ${a.codeId} AND ("usageLimit" IS NULL OR "usageCount" < "usageLimit")`;
      if (codeUpdated === 0) throw new DomainError("PROMOTION_LIMIT_REACHED", `Code ${a.code} has reached its usage limit`, { code: a.code });
    }
    if (promo.perCustomerLimit !== null) {
      const used = await tx.promotionRedemption.count({
        where: { promotionId: a.promotionId, OR: [...(input.customerId ? [{ customerId: input.customerId }] : []), { email: input.email }] },
      });
      if (used >= promo.perCustomerLimit)
        throw new DomainError("PROMOTION_LIMIT_REACHED", `${a.name} can't be used again on this account`, { promotionId: a.promotionId });
    }
    await tx.promotionRedemption.create({
      data: {
        promotionId: a.promotionId,
        codeId: a.codeId,
        orderId: input.orderId,
        customerId: input.customerId,
        email: input.email,
        discountMinor: a.amountMinor,
      },
    });
    await writeEvent(tx, "promotion.applied", { promotionId: a.promotionId, orderId: input.orderId, code: a.code, amountMinor: a.amountMinor }, who);
    if (promo.usageLimit !== null && promo.usageCount + 1 >= promo.usageLimit) {
      await writeEvent(tx, "promotion.limit_reached", { promotionId: a.promotionId }, who);
    }
  }
}

// ── Admin ────────────────────────────────────────────────────────────────────

export const promotionInput = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(1000).nullish(),
  type: z.enum(["AUTOMATIC", "CODE"]),
  priority: z.number().int().default(0),
  stopFurther: z.boolean().default(false),
  exclusivityGroup: z.string().max(50).nullish(),
  combinesWithSalePrices: z.boolean().default(true),
  conditions: rootConditions.default({}),
  actions: actionsSchema,
  startsAt: z.coerce.date().nullish(),
  endsAt: z.coerce.date().nullish(),
  usageLimit: z.number().int().positive().nullish(),
  perCustomerLimit: z.number().int().positive().nullish(),
  maxDiscountMinor: z.number().int().positive().nullish(),
});
export type PromotionInput = z.infer<typeof promotionInput>;

// SCHEDULED / EXPIRED are derived from the window (spec §14.8).
export function effectiveStatus(p: Pick<Promotion, "status" | "startsAt" | "endsAt">, now = new Date()) {
  if (p.status !== "ACTIVE") return p.status;
  if (p.startsAt && p.startsAt > now) return "SCHEDULED";
  if (p.endsAt && p.endsAt <= now) return "EXPIRED";
  return "ACTIVE";
}

const withStatus = <T extends Promotion>(p: T) => ({ ...p, effectiveStatus: effectiveStatus(p) });

export async function listPromotions(q: CursorQuery & { type?: "AUTOMATIC" | "CODE"; status?: "DRAFT" | "ACTIVE" | "ARCHIVED"; q?: string }) {
  const rows = await prisma.promotion.findMany({
    ...pageArgs(q),
    where: { type: q.type, status: q.status, ...(q.q ? { name: { contains: q.q, mode: "insensitive" } } : {}) },
    include: { _count: { select: { codes: true } } },
  });
  return toPage(rows.map(withStatus), q.limit);
}

export async function getPromotion(id: string) {
  const p = await prisma.promotion.findUnique({ where: { id }, include: { _count: { select: { codes: true, redemptions: true } } } });
  if (!p) throw notFound("Promotion");
  return withStatus(p);
}

function checkWindow(input: { startsAt?: Date | null; endsAt?: Date | null }) {
  if (input.startsAt && input.endsAt && input.endsAt <= input.startsAt) throw new DomainError("VALIDATION_FAILED", "endsAt must be after startsAt");
}

export async function createPromotion(actor: Actor, input: PromotionInput & { codes?: string[] }) {
  checkWindow(input);
  return prisma.$transaction(async (tx) => {
    const { codes, ...data } = input;
    const p = await tx.promotion.create({
      data: { ...data, conditions: data.conditions as Prisma.InputJsonValue, actions: data.actions as Prisma.InputJsonValue },
    });
    if (codes?.length) {
      if (p.type !== "CODE") throw new DomainError("BAD_REQUEST", "Only CODE promotions have codes");
      await addCodesTx(tx, p.id, codes);
    }
    await recordAudit(tx, actor, { action: "promotion.created", entityType: "Promotion", entityId: p.id, after: p });
    return withStatus(p);
  });
}

export async function updatePromotion(actor: Actor, id: string, input: Partial<PromotionInput> & { version: number }) {
  checkWindow(input);
  return prisma.$transaction(async (tx) => {
    const before = await tx.promotion.findUnique({ where: { id } });
    if (!before) throw notFound("Promotion");
    if (input.type && input.type !== before.type) throw new DomainError("BAD_REQUEST", "A promotion's type can't change");
    const { version, ...data } = input;
    const res = await tx.promotion.updateMany({
      where: { id, version },
      data: {
        ...data,
        conditions: data.conditions as Prisma.InputJsonValue | undefined,
        actions: data.actions as Prisma.InputJsonValue | undefined,
        version: { increment: 1 },
      },
    });
    if (res.count === 0) throw new DomainError("VERSION_CONFLICT", "Promotion was changed by someone else; reload");
    const after = await tx.promotion.findUniqueOrThrow({ where: { id } });
    await recordAudit(tx, actor, { action: "promotion.updated", entityType: "Promotion", entityId: id, before, after });
    return withStatus(after);
  });
}

export async function setPromotionStatus(actor: Actor, id: string, status: "DRAFT" | "ACTIVE" | "ARCHIVED") {
  return prisma.$transaction(async (tx) => {
    const before = await tx.promotion.findUnique({ where: { id } });
    if (!before) throw notFound("Promotion");
    if (before.status === "ARCHIVED" && status !== "ARCHIVED")
      throw new DomainError("INVALID_STATE_TRANSITION", "Archived promotions can't be reactivated; duplicate it instead");
    const after = await tx.promotion.update({ where: { id }, data: { status, version: { increment: 1 } } });
    await recordAudit(tx, actor, {
      action: `promotion.${status.toLowerCase()}`,
      entityType: "Promotion",
      entityId: id,
      before: { status: before.status },
      after: { status },
    });
    await writeEvent(tx, "promotion.updated", { promotionId: id, status }, actor);
    return withStatus(after);
  });
}

async function addCodesTx(tx: Tx, promotionId: string, codes: string[], usageLimit?: number | null) {
  const normalized = [...new Set(codes.map(normalizeCode))].filter(Boolean);
  const invalid = normalized.filter((c) => !/^[A-Z0-9_-]{3,40}$/.test(c));
  if (invalid.length) throw new DomainError("VALIDATION_FAILED", "Codes may use letters, digits, - and _ (3-40 characters)", { invalid: invalid.slice(0, 20) });
  const existing = await tx.promotionCode.findMany({ where: { code: { in: normalized } }, select: { code: true } });
  if (existing.length) throw new DomainError("ALREADY_EXISTS", "Some codes already exist", { codes: existing.map((e) => e.code).slice(0, 20) });
  await tx.promotionCode.createMany({ data: normalized.map((code) => ({ promotionId, code, usageLimit: usageLimit ?? null })) });
  return normalized.length;
}

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

// Bulk unique codes (spec §8.2): import a list, or generate `count` codes with a prefix.
export async function addCodes(
  actor: Actor,
  promotionId: string,
  input: { codes?: string[]; generate?: { count: number; prefix?: string; length: number }; usageLimit?: number | null },
) {
  return prisma.$transaction(
    async (tx) => {
      const promo = await tx.promotion.findUnique({ where: { id: promotionId } });
      if (!promo) throw notFound("Promotion");
      if (promo.type !== "CODE") throw new DomainError("BAD_REQUEST", "Only CODE promotions have codes");
      let codes = input.codes ?? [];
      if (input.generate) {
        const set = new Set<string>();
        while (set.size < input.generate.count) {
          set.add(
            normalizeCode(
              `${input.generate.prefix ?? ""}${Array.from({ length: input.generate.length }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")}`,
            ),
          );
        }
        codes = [...codes, ...set];
      }
      const created = await addCodesTx(tx, promotionId, codes, input.usageLimit);
      await recordAudit(tx, actor, { action: "promotion.codes_added", entityType: "Promotion", entityId: promotionId, after: { count: created } });
      return { created, codes: input.generate ? codes : undefined };
    },
    { timeout: 60_000 },
  );
}

export async function listCodes(promotionId: string, q: CursorQuery & { q?: string }) {
  const rows = await prisma.promotionCode.findMany({ ...pageArgs(q), where: { promotionId, ...(q.q ? { code: { contains: normalizeCode(q.q) } } : {}) } });
  return toPage(rows, q.limit);
}

export async function setCodeActive(actor: Actor, codeId: string, isActive: boolean) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.promotionCode.findUnique({ where: { id: codeId } });
    if (!before) throw notFound("Code");
    const after = await tx.promotionCode.update({ where: { id: codeId }, data: { isActive } });
    await recordAudit(tx, actor, {
      action: isActive ? "promotion.code_enabled" : "promotion.code_disabled",
      entityType: "PromotionCode",
      entityId: codeId,
      before,
      after,
    });
    return after;
  });
}

// Simulator (spec §8.3): run promotions against a sample cart before publishing. Drafts
// can be included so a promotion is tested before it goes live.
export async function simulate(input: {
  marketId: string;
  channelId: string;
  currency: string;
  lines: Array<{ variantId: string; quantity: number; unitPriceMinor: number; compareAtMinor?: number | null }>;
  codes: string[];
  customerId?: string | null;
  country?: string | null;
  shippingRateId?: string | null;
  shippingMinor?: number;
  referral?: unknown;
  promotionIds?: string[];
}) {
  const variants = await prisma.variant.findMany({
    where: { id: { in: input.lines.map((l) => l.variantId) } },
    select: { id: true, productId: true, weightGrams: true },
  });
  const byId = new Map(variants.map((v) => [v.id, v]));
  const missing = input.lines.filter((l) => !byId.has(l.variantId));
  if (missing.length) throw new DomainError("BAD_REQUEST", "Unknown variant", { variantIds: missing.map((m) => m.variantId) });
  const customer = input.customerId ? await prisma.customer.findUnique({ where: { id: input.customerId }, select: { email: true, groupId: true } }) : null;
  const { result, codes } = await evaluateCart(
    {
      currency: input.currency,
      channelId: input.channelId,
      codes: input.codes,
      customerId: input.customerId ?? null,
      email: customer?.email ?? null,
      groupId: customer?.groupId ?? null,
      referral: input.referral ?? null,
      country: input.country ?? null,
      shippingRateId: input.shippingRateId ?? null,
      shippingMinor: input.shippingMinor ?? 0,
      lines: input.lines.map((l, i) => ({
        key: `line-${i}`,
        variantId: l.variantId,
        productId: byId.get(l.variantId)!.productId,
        quantity: l.quantity,
        unitPriceMinor: l.unitPriceMinor,
        compareAtMinor: l.compareAtMinor ?? null,
        weightGrams: byId.get(l.variantId)!.weightGrams ?? 0,
      })),
    },
    prisma,
    { includeInactive: !!input.promotionIds?.length, onlyPromotionIds: input.promotionIds },
  );
  return { ...result, codes };
}

// Performance report (spec §8.3): uses, revenue, discount cost and AOV impact.
export async function performance(promotionId: string, range: { from?: Date; to?: Date }) {
  await getPromotion(promotionId);
  const where = { createdAt: { gte: range.from, lte: range.to } };
  const [withPromo] = await prisma.$queryRaw<{ orders: bigint; revenue: bigint | null; discount: bigint | null }[]>`
    SELECT COUNT(DISTINCT o."id") AS "orders", SUM(o."totalMinor") AS "revenue", SUM(r."discountMinor") AS "discount"
    FROM "PromotionRedemption" r JOIN "Order" o ON o."id" = r."orderId"
    WHERE r."promotionId" = ${promotionId} AND o."status" <> 'CANCELLED'
      AND (${range.from ?? null}::timestamp IS NULL OR o."createdAt" >= ${range.from ?? null}::timestamp)
      AND (${range.to ?? null}::timestamp IS NULL OR o."createdAt" <= ${range.to ?? null}::timestamp)`;
  const all = await prisma.order.aggregate({ where: { ...where, status: { notIn: ["CANCELLED", "DRAFT"] } }, _count: true, _sum: { totalMinor: true } });
  const orders = Number(withPromo?.orders ?? 0);
  const revenue = Number(withPromo?.revenue ?? 0);
  return {
    uses: orders,
    revenueMinor: revenue,
    discountMinor: Number(withPromo?.discount ?? 0),
    averageOrderMinor: orders ? Math.round(revenue / orders) : 0,
    storeAverageOrderMinor: all._count ? Math.round((all._sum.totalMinor ?? 0) / all._count) : 0,
  };
}
