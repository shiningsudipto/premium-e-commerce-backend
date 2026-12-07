import { createHash, randomInt } from "node:crypto";
import { z } from "zod";
import { settings } from "../../contracts/settings.js";
import type { Actor, ActorRef } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { forgetPrincipal } from "../../core/authenticate.js";
import { DomainError, notFound } from "../../core/errors.js";
import { isEnabled } from "../../core/flags.js";
import { writeEvent } from "../../core/outbox.js";
import { pageArgs, toPage, type CursorQuery } from "../../core/pagination.js";
import { SYSTEM_ROLE } from "../../core/permissions.js";
import { enqueue, queueNames } from "../../core/queue.js";
import { Prisma, type AffiliateEarning, type AffiliateProfile, type AffiliateStatus, type RewardType } from "../../generated/prisma/client.js";
import { currentTenantId, prisma } from "../../lib/prisma.js";
import { AffiliateClickModel } from "../../mongo/models.js";
import { productFacts } from "../catalog/taxonomy.service.js";
import { validateCustomFields } from "../custom-fields/custom-fields.service.js";
import { addEntry as addStoreCredit } from "../store-credit/store-credit.service.js";
import { applyMarginCap, calculateCommission, commissionRule, reversalFractions, RULE_SCOPES, type RuleRow } from "./affiliates.engine.js";
import { affiliateStates, payoutStates } from "./affiliates.states.js";

type Tx = Prisma.TransactionClient;
type Who = Actor | ActorRef;

const system: ActorRef = { type: "system", id: "affiliates" };
export const normalizeRefCode = (code: string) => code.trim().toUpperCase();

// ── Attribution (spec §7.3) ──────────────────────────────────────────────────

const click = z.object({
  code: z.string().min(1).max(60),
  clickedAt: z.coerce.date().optional(),
  subId: z.string().max(100).nullish(),
  // marketing asset the link came from (asset analytics)
  assetId: z.string().max(60).nullish(),
});
// The storefront keeps first and last referral in an httpOnly cookie and sends both.
export const referralInput = z.object({ first: click.optional(), last: click.optional() });

type RejectReason = "UNKNOWN_CODE" | "AFFILIATE_INACTIVE" | "EXPIRED" | "SELF_REFERRAL" | "EXISTING_CUSTOMER";

export type ResolvedReferral = {
  affiliateId: string | null;
  tierId: string | null;
  code: string;
  subId: string | null;
  assetId: string | null;
  clickedAt: string;
  model: "last_click" | "first_click";
  // "code": an affiliate coupon code (spec §7.2)
  source: "link" | "code";
  rejectedReason: RejectReason | null;
  // the affiliate a rejected referral pointed at (self-referral attempts go to the fraud queue)
  rejectedAffiliateId?: string | null;
};

type Buyer = { customerId: string | null; email: string | null };
type AffiliateWithCustomer = { id: string; status: string; tierId: string | null; customerId: string; customer: { email: string | null } };

// Status, self-referral and new-customer checks shared by links and coupon codes.
async function checkAffiliate(affiliate: AffiliateWithCustomer, buyer: Buyer): Promise<RejectReason | null> {
  if (affiliate.status !== "ACTIVE") return "AFFILIATE_INACTIVE";
  // self-referral: same account or same email (spec §7.3)
  const email = buyer.email?.toLowerCase() ?? null;
  if (buyer.customerId === affiliate.customerId || (email && affiliate.customer.email?.toLowerCase() === email)) return "SELF_REFERRAL";
  if (await settings.get("affiliate.new_customers_only")) {
    const who = [...(buyer.customerId ? [{ customerId: buyer.customerId }] : []), ...(email ? [{ email }] : [])];
    if (who.length && (await prisma.order.count({ where: { OR: who, status: { notIn: ["CANCELLED", "DRAFT"] } } })) > 0) return "EXISTING_CUSTOMER";
  }
  return null;
}

async function fromCookie(raw: unknown, buyer: Buyer, model: ResolvedReferral["model"]): Promise<ResolvedReferral | null> {
  const parsed = referralInput.safeParse(raw);
  if (!parsed.success) return null;
  const chosen = model === "first_click" ? (parsed.data.first ?? parsed.data.last) : (parsed.data.last ?? parsed.data.first);
  if (!chosen) return null;
  const clickedAt = chosen.clickedAt ?? new Date();
  const base = {
    code: normalizeRefCode(chosen.code),
    subId: chosen.subId ?? null,
    assetId: chosen.assetId ?? null,
    clickedAt: clickedAt.toISOString(),
    model,
    source: "link" as const,
  };
  const reject = (reason: RejectReason, affiliate?: { id: string; tierId: string | null }): ResolvedReferral => ({
    ...base,
    affiliateId: null,
    tierId: affiliate?.tierId ?? null,
    rejectedReason: reason,
    rejectedAffiliateId: affiliate?.id ?? null,
  });

  const cookieDays = await settings.get("affiliate.cookie_days");
  if (Date.now() - clickedAt.getTime() > cookieDays * 86400_000) return reject("EXPIRED");
  const link = await prisma.affiliateLink.findUnique({
    where: { tenantId_code: { tenantId: currentTenantId(), code: base.code } },
    include: { affiliate: { include: { customer: { select: { email: true } } } } },
  });
  if (!link || link.status !== "ACTIVE") return reject("UNKNOWN_CODE");
  const problem = await checkAffiliate(link.affiliate, buyer);
  if (problem) return reject(problem, link.affiliate);
  return { ...base, affiliateId: link.affiliate.id, tierId: link.affiliate.tierId, rejectedReason: null };
}

async function fromCoupon(coupon: { affiliateId: string; code: string }, buyer: Buyer, model: ResolvedReferral["model"]): Promise<ResolvedReferral | null> {
  const affiliate = await prisma.affiliateProfile.findUnique({ where: { id: coupon.affiliateId }, include: { customer: { select: { email: true } } } });
  if (!affiliate) return null;
  const base = { code: coupon.code, subId: null, assetId: null, clickedAt: new Date().toISOString(), model, source: "code" as const, tierId: affiliate.tierId };
  const problem = await checkAffiliate(affiliate, buyer);
  if (problem) return { ...base, affiliateId: null, rejectedReason: problem, rejectedAffiliateId: affiliate.id };
  return { ...base, affiliateId: affiliate.id, rejectedReason: null };
}

// Resolves who gets credit (spec §7.3): the referral cookie (last or first click) and/or an
// affiliate coupon code; when both point at different affiliates the code wins by default
// (`affiliate.code_beats_cookie`).
export async function resolveReferral(raw: unknown, buyer: Buyer, coupon?: { affiliateId: string; code: string } | null): Promise<ResolvedReferral | null> {
  if ((!raw && !coupon) || !(await isEnabled("affiliates"))) return null;
  const model = await settings.get("affiliate.attribution_model");
  const cookie = raw ? await fromCookie(raw, buyer, model) : null;
  const code = coupon ? await fromCoupon(coupon, buyer, model) : null;
  if (!code) return cookie;
  if (!cookie) return code;
  if (!code.affiliateId) return cookie.affiliateId ? cookie : code;
  if (!cookie.affiliateId) return code;
  return (await settings.get("affiliate.code_beats_cookie")) ? code : cookie;
}

// Snapshot written onto the order at placement; later rule changes don't alter it.
export async function attributeOrder(tx: Tx, who: Who, orderId: string, referral: ResolvedReferral | null) {
  if (!referral) return;
  await tx.order.update({
    where: { id: orderId },
    data: { affiliateId: referral.affiliateId, attribution: referral as unknown as Prisma.InputJsonValue },
  });
  if (referral.affiliateId) {
    await writeEvent(
      tx,
      "affiliate.order_attributed",
      { orderId, affiliateId: referral.affiliateId, code: referral.code, subId: referral.subId, assetId: referral.assetId },
      who,
    );
  }
  // an affiliate trying to earn on their own order goes to the fraud review queue (spec §7.8)
  if (referral.rejectedReason === "SELF_REFERRAL" && referral.rejectedAffiliateId) {
    const flag = await tx.affiliateFraudFlag.create({
      data: { affiliateId: referral.rejectedAffiliateId, kind: "SELF_REFERRAL", orderId, details: { code: referral.code, source: referral.source } },
    });
    await writeEvent(tx, "affiliate.fraud_flagged", { flagId: flag.id, affiliateId: referral.rejectedAffiliateId, kind: "SELF_REFERRAL", orderId }, who);
  }
}

// ── Onboarding (spec §7.1) ───────────────────────────────────────────────────

async function defaultTier(tx: Tx | typeof prisma) {
  return tx.affiliateTier.findFirst({ where: { isDefault: true } });
}

async function uniqueCode(tx: Tx, seed: string) {
  const base = (seed.toUpperCase().replace(/[^A-Z0-9]/g, "") || "REF").slice(0, 10);
  for (let i = 0; i < 20; i++) {
    const code = `${base}${randomInt(1000, 9999)}`;
    if (!(await tx.affiliateLink.findUnique({ where: { tenantId_code: { tenantId: currentTenantId(), code } } }))) return code;
  }
  throw new DomainError("CONFLICT", "Could not generate a unique referral code");
}

export async function getProfileForCustomer(customerId: string) {
  return prisma.affiliateProfile.findUnique({ where: { customerId }, include: { tier: true, links: { orderBy: { createdAt: "asc" } } } });
}

export async function apply(actor: Actor, input: { application: Record<string, unknown>; acceptTerms: boolean }) {
  if (actor.type !== "customer") throw new DomainError("FORBIDDEN", "Sign in to apply");
  if (!input.acceptTerms) throw new DomainError("VALIDATION_FAILED", "The affiliate terms must be accepted");
  const application = await validateCustomFields("AFFILIATE", input.application);
  const termsVersion = await settings.get("affiliate.terms_version");
  const profile = await prisma.$transaction(async (tx) => {
    if (await tx.affiliateProfile.findUnique({ where: { customerId: actor.id } })) throw new DomainError("CONFLICT", "You have already applied");
    const tier = await defaultTier(tx);
    const created = await tx.affiliateProfile.create({
      data: {
        customerId: actor.id,
        tierId: tier?.id,
        application: application as Prisma.InputJsonValue,
        termsVersion,
        termsAcceptedAt: new Date(),
      },
    });
    await writeEvent(tx, "affiliate.applied", { affiliateId: created.id, customerId: actor.id }, actor);
    // casual referrers: a tier with auto-approve makes the customer an affiliate in one click
    if (tier?.autoApprove) await approveTx(tx, system, created, "Auto-approved by tier");
    return created;
  });
  forgetPrincipal("customer", actor.id);
  return getProfileForCustomer(profile.customerId);
}

export async function acceptTerms(actor: Actor) {
  const termsVersion = await settings.get("affiliate.terms_version");
  const res = await prisma.affiliateProfile.updateMany({ where: { customerId: actor.id }, data: { termsVersion, termsAcceptedAt: new Date() } });
  if (!res.count) throw notFound("Affiliate profile");
  return getProfileForCustomer(actor.id!);
}

async function approveTx(tx: Tx, who: Who, profile: AffiliateProfile, reason?: string) {
  affiliateStates.assert(profile.status, "ACTIVE");
  const role = await tx.role.findUniqueOrThrow({ where: { tenantId_name: { tenantId: currentTenantId(), name: SYSTEM_ROLE.affiliate } } });
  if (role.audience !== "STOREFRONT") throw new DomainError("ROLE_AUDIENCE_MISMATCH", "The Affiliate role must be a storefront role");
  await tx.customerRole.upsert({
    where: { customerId_roleId: { customerId: profile.customerId, roleId: role.id } },
    create: { customerId: profile.customerId, roleId: role.id },
    update: {},
  });
  const customer = await tx.customer.findUniqueOrThrow({ where: { id: profile.customerId }, select: { firstName: true } });
  if (!(await tx.affiliateLink.count({ where: { affiliateId: profile.id } }))) {
    await tx.affiliateLink.create({
      data: { affiliateId: profile.id, code: await uniqueCode(tx, customer.firstName ?? "REF"), isDefault: true, label: "Default" },
    });
  }
  await tx.affiliateProfile.update({
    where: { id: profile.id },
    data: { status: "ACTIVE", decidedAt: new Date(), decidedById: who.id ?? null, decisionReason: reason ?? null, version: { increment: 1 } },
  });
  await writeEvent(tx, "affiliate.approved", { affiliateId: profile.id, customerId: profile.customerId }, who);
}

const decisionEvents: Partial<Record<AffiliateStatus, string>> = {
  REJECTED: "affiliate.rejected",
  SUSPENDED: "affiliate.suspended",
  ACTIVE: "affiliate.reactivated",
  CLOSED: "affiliate.closed",
};

// Admin decisions: approve, reject, suspend, reactivate, close (spec §7.8, §14.5).
export async function decide(actor: Actor, affiliateId: string, to: AffiliateStatus, reason?: string) {
  await prisma.$transaction(async (tx) => {
    const profile = await tx.affiliateProfile.findUnique({ where: { id: affiliateId } });
    if (!profile) throw notFound("Affiliate");
    if (to === "ACTIVE" && profile.status === "PENDING") await approveTx(tx, actor, profile, reason);
    else {
      affiliateStates.assert(profile.status, to);
      await tx.affiliateProfile.update({
        where: { id: affiliateId },
        data: { status: to, decidedAt: new Date(), decidedById: actor.id, decisionReason: reason ?? null, version: { increment: 1 } },
      });
      // the role goes with the account's affiliate status; suspended affiliates keep it so they see the notice
      if (to === "REJECTED" || to === "CLOSED") {
        const role = await tx.role.findUniqueOrThrow({ where: { tenantId_name: { tenantId: currentTenantId(), name: SYSTEM_ROLE.affiliate } } });
        await tx.customerRole.deleteMany({ where: { customerId: profile.customerId, roleId: role.id } });
      }
      await writeEvent(tx, decisionEvents[to] ?? "affiliate.updated", { affiliateId, customerId: profile.customerId, reason }, actor);
    }
    await recordAudit(tx, actor, {
      action: `affiliate.${to.toLowerCase()}`,
      entityType: "AffiliateProfile",
      entityId: affiliateId,
      before: { status: profile.status },
      after: { status: to },
      reason,
    });
    forgetPrincipal("customer", profile.customerId);
  });
  return adminAffiliate(affiliateId);
}

// ── Codes and clicks (spec §7.2) ─────────────────────────────────────────────

// Affiliates may ask for a vanity code; it stays PENDING_APPROVAL until staff approve it.
export async function requestCode(profile: AffiliateProfile, input: { code: string; label?: string; targetPath?: string }) {
  const code = normalizeRefCode(input.code);
  if (!/^[A-Z0-9]{4,20}$/.test(code)) throw new DomainError("VALIDATION_FAILED", "Codes use 4-20 letters or digits");
  if ((await prisma.affiliateLink.count({ where: { affiliateId: profile.id } })) >= 20) throw new DomainError("BAD_REQUEST", "Code limit reached");
  return prisma.affiliateLink
    .create({ data: { affiliateId: profile.id, code, label: input.label, targetPath: input.targetPath, status: "PENDING_APPROVAL" } })
    .catch((err) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new DomainError("ALREADY_EXISTS", "That code is taken");
      throw err;
    });
}

export async function setLinkStatus(actor: Actor, linkId: string, status: "ACTIVE" | "DISABLED") {
  return prisma.$transaction(async (tx) => {
    const before = await tx.affiliateLink.findUnique({ where: { id: linkId } });
    if (!before) throw notFound("Code");
    const after = await tx.affiliateLink.update({ where: { id: linkId }, data: { status } });
    await recordAudit(tx, actor, { action: `affiliate.code_${status.toLowerCase()}`, entityType: "AffiliateLink", entityId: linkId, before, after });
    return after;
  });
}

// Click beacon: validated here, written by the worker (Mongo raw click + daily counter).
export async function recordClick(input: {
  code: string;
  subId?: string | null;
  assetId?: string | null;
  path?: string | null;
  ip?: string;
  userAgent?: string;
}) {
  const code = normalizeRefCode(input.code);
  const link = await prisma.affiliateLink.findUnique({
    where: { tenantId_code: { tenantId: currentTenantId(), code } },
    select: { affiliateId: true, status: true, affiliate: { select: { status: true } } },
  });
  if (!link || link.status !== "ACTIVE" || link.affiliate.status !== "ACTIVE") return { valid: false };
  // no raw IPs stored: a daily-salted hash is enough to spot click spikes from one source
  const day = new Date().toISOString().slice(0, 10);
  const visitorHash = input.ip
    ? createHash("sha256")
        .update(`${day}:${input.ip}:${input.userAgent ?? ""}`)
        .digest("hex")
        .slice(0, 32)
    : null;
  await enqueue(queueNames.affiliateClick, {
    affiliateId: link.affiliateId,
    code,
    subId: input.subId ?? "",
    assetId: input.assetId ?? null,
    path: input.path ?? null,
    visitorHash,
    occurredAt: new Date().toISOString(),
  });
  return { valid: true };
}

export async function processClick(click: {
  affiliateId: string;
  code: string;
  subId: string;
  assetId?: string | null;
  path: string | null;
  visitorHash: string | null;
  occurredAt: string;
}) {
  const at = new Date(click.occurredAt);
  const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  await prisma.$executeRaw`
    INSERT INTO "AffiliateClickDaily" ("affiliateId", "day", "code", "subId", "clicks")
    VALUES (${click.affiliateId}, ${day}::date, ${click.code}, ${click.subId}, 1)
    ON CONFLICT ("affiliateId", "day", "code", "subId") DO UPDATE SET "clicks" = "AffiliateClickDaily"."clicks" + 1`;
  if (click.assetId) {
    await prisma.$executeRaw`
      INSERT INTO "AffiliateAssetDaily" ("assetId", "affiliateId", "day", "clicks")
      VALUES (${click.assetId}, ${click.affiliateId}, ${day}::date, 1)
      ON CONFLICT ("assetId", "affiliateId", "day") DO UPDATE SET "clicks" = "AffiliateAssetDaily"."clicks" + 1`;
  }
  await AffiliateClickModel.create({ ...click, occurredAt: at });
}

// ── Earnings ledger (spec §7.6) ──────────────────────────────────────────────

async function rules(): Promise<RuleRow[]> {
  const rows = await prisma.affiliateCommissionRule.findMany({ where: { isActive: true } });
  return rows.flatMap((r) => {
    const parsed = commissionRule.safeParse(r.rule);
    return parsed.success && (RULE_SCOPES as readonly string[]).includes(r.scope) ? [{ ...r, scope: r.scope as RuleRow["scope"], rule: parsed.data }] : [];
  });
}

async function holdEndsAt(order: { deliveredAt: Date | null }, paidNow: boolean): Promise<Date | null> {
  const days = await settings.get("affiliate.hold_days");
  const startsAt = await settings.get("affiliate.hold_starts_at");
  const start = startsAt === "paid" ? (paidNow ? new Date() : null) : order.deliveredAt;
  return start ? new Date(start.getTime() + days * 86400_000) : null;
}

// Attributed sales (subtotal after discounts) over the trailing period.
export async function periodSales(affiliateId: string) {
  const days = await settings.get("affiliate.tier_period_days");
  const rows = await prisma.order.aggregate({
    where: { affiliateId, status: { notIn: ["CANCELLED", "DRAFT"] }, placedAt: { gte: new Date(Date.now() - days * 86400_000) } },
    _sum: { subtotalMinor: true, discountMinor: true },
  });
  return (rows._sum.subtotalMinor ?? 0) - (rows._sum.discountMinor ?? 0);
}

// order.paid → PENDING commission entries (once per order).
export async function createEarningsForOrder(orderId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { lines: true, affiliate: { include: { tier: true } } } });
  if (!order?.affiliateId || !order.affiliate) return 0;
  // once per order and affiliate; reversed commission (e.g. after an attribution change) doesn't count
  if (await prisma.affiliateEarning.count({ where: { orderId, kind: "COMMISSION", affiliateId: order.affiliateId, status: { not: "REVERSED" } } })) return 0;

  const [excludes, ruleRows, facts] = await Promise.all([
    settings.get("affiliate.commission_basis_excludes"),
    rules(),
    productFacts([...new Set(order.lines.map((l) => l.productId))]),
  ]);
  const priorOrders = await prisma.order.count({
    where: {
      id: { not: orderId },
      status: { notIn: ["CANCELLED", "DRAFT"] },
      createdAt: { lt: order.createdAt },
      OR: [{ email: order.email }, ...(order.customerId ? [{ customerId: order.customerId }] : [])],
    },
  });

  const lines = order.lines.map((l) => {
    let basis = excludes.includes("discounts") ? l.totalMinor : l.unitPriceMinor * l.quantity;
    if (excludes.includes("tax") && order.taxInclusive) basis -= l.taxMinor;
    return {
      orderLineId: l.id,
      productId: l.productId,
      categoryIds: facts.get(l.productId)?.categoryIds ?? [],
      quantity: l.quantity,
      basisMinor: Math.max(0, basis),
    };
  });
  const calculated = calculateCommission(lines, ruleRows, {
    affiliateId: order.affiliateId,
    tierId: order.affiliate.tierId,
    isFirstOrder: priorOrders === 0,
    now: new Date(),
    periodSalesMinor: await periodSales(order.affiliateId),
  });
  let entries = calculated.entries;
  // margin cap (spec §7.5)
  const capped: Array<{ orderLineId: string; commissionMinor: number; allowedMinor: number }> = [];
  if (await settings.get("affiliate.margin_cap_enabled")) {
    const result = applyMarginCap(
      entries,
      order.lines.map((l) => ({
        orderLineId: l.id,
        quantity: l.quantity,
        netMinor: l.totalMinor - (order.taxInclusive ? l.taxMinor : 0),
        costMinor: l.costMinor,
      })),
      await settings.get("affiliate.margin_min_percent"),
      await settings.get("affiliate.margin_cap_behavior"),
    );
    entries = result.entries;
    capped.push(...result.capped);
  }
  if (capped.length) {
    await prisma.$transaction(async (tx) => {
      const flag = await tx.affiliateFraudFlag.create({ data: { affiliateId: order.affiliateId!, kind: "MARGIN_CAP", orderId, details: { lines: capped } } });
      await writeEvent(tx, "affiliate.fraud_flagged", { flagId: flag.id, affiliateId: order.affiliateId, kind: "MARGIN_CAP", orderId }, system);
    });
  }
  if (!entries.length) return 0;

  const rewardType: RewardType = order.affiliate.tier?.rewardType === "STORE_CREDIT" ? "STORE_CREDIT" : "CASH";
  const approvableAt = await holdEndsAt(order, true);
  await prisma.$transaction(async (tx) => {
    for (const e of entries) {
      const row = await tx.affiliateEarning.create({
        data: {
          affiliateId: order.affiliateId!,
          orderId,
          orderLineId: e.orderLineId,
          kind: "COMMISSION",
          rewardType,
          amountMinor: e.amountMinor,
          currency: order.currency,
          ruleSnapshot: { ruleId: e.ruleId, version: e.ruleVersion, scope: e.scope, rule: e.rule, basisMinor: e.basisMinor } as Prisma.InputJsonValue,
          approvableAt,
        },
      });
      await writeEvent(tx, "affiliate.earning_created", { earningId: row.id, affiliateId: order.affiliateId, orderId, amountMinor: e.amountMinor }, system);
    }
  });
  return entries.length;
}

// order.delivered → the hold period starts for earnings waiting on delivery (D22).
export async function startHoldForOrder(orderId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { deliveredAt: true } });
  if (!order?.deliveredAt) return;
  const approvableAt = await holdEndsAt(order, false);
  if (approvableAt) await prisma.affiliateEarning.updateMany({ where: { orderId, status: "PENDING", approvableAt: null }, data: { approvableAt } });
}

// Scheduled: PENDING → APPROVED after the hold. Store-credit rewards are credited right away.
export async function approveDueEarnings() {
  const due = await prisma.affiliateEarning.findMany({
    where: { status: "PENDING", approvableAt: { lte: new Date() } },
    include: { affiliate: { select: { status: true, customerId: true } } },
    take: 500,
  });
  const onSuspended = await settings.get("affiliate.suspended_pending_earnings");
  let approved = 0;
  for (const e of due) {
    await prisma.$transaction(async (tx) => {
      if (e.affiliate.status !== "ACTIVE") {
        if (e.affiliate.status === "SUSPENDED" && onSuspended === "hold") return;
        await tx.affiliateEarning.updateMany({ where: { id: e.id, status: "PENDING" }, data: { status: "REVERSED" } });
        await writeEvent(tx, "affiliate.earning_reversed", { earningId: e.id, affiliateId: e.affiliateId, reason: "forfeited" }, system);
        return;
      }
      const storeCredit = e.rewardType === "STORE_CREDIT";
      const res = await tx.affiliateEarning.updateMany({
        where: { id: e.id, status: "PENDING" },
        data: { status: storeCredit ? "PAID" : "APPROVED", approvedAt: new Date() },
      });
      if (!res.count) return;
      if (storeCredit && e.amountMinor !== 0) {
        await addStoreCredit(tx, system, {
          customerId: e.affiliate.customerId,
          amountMinor: e.amountMinor,
          currency: e.currency,
          reason: e.amountMinor > 0 ? "affiliate_reward" : "affiliate_clawback",
          sourceType: "AffiliateEarning",
          sourceId: e.id,
        });
      }
      await writeEvent(
        tx,
        "affiliate.earning_approved",
        { earningId: e.id, affiliateId: e.affiliateId, amountMinor: e.amountMinor, rewardType: e.rewardType },
        system,
      );
      approved++;
    });
  }
  return approved;
}

// Cancellation, refund or return → reverse commission (spec §7.6). Unpaid entries are
// reversed in place when fully reversed; anything else gets a negative REVERSAL entry, so
// PAID history is never rewritten and a negative balance carries forward.
export async function reverseForOrder(
  orderId: string,
  // "lines": returns settled without a refund (store credit, exchange)
  scope: { kind: "cancel" } | { kind: "refund"; refundId: string } | { kind: "lines"; lines: Array<{ orderLineId: string; quantity: number }> },
) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { lines: true, refunds: true } });
  if (!order) return 0;
  const originals = await prisma.affiliateEarning.findMany({ where: { orderId, kind: "COMMISSION", status: { not: "REVERSED" } } });
  if (!originals.length) return 0;

  let fractions: Map<string | null, number>;
  if (scope.kind === "cancel") fractions = new Map([...originals.map((e) => [e.orderLineId, 1] as const)]);
  else if (scope.kind === "lines") fractions = reversalFractions(order.lines, { lines: scope.lines, amountMinor: 0, orderTotalMinor: order.totalMinor });
  else {
    const refund = order.refunds.find((r) => r.id === scope.refundId);
    if (!refund) return 0;
    fractions = reversalFractions(order.lines, {
      lines: (refund.lines as Array<{ orderLineId: string; quantity: number }>) ?? [],
      amountMinor: refund.amountMinor,
      orderTotalMinor: order.totalMinor,
    });
  }

  let reversed = 0;
  await prisma.$transaction(async (tx) => {
    for (const e of originals) {
      const fraction = fractions.get(e.orderLineId) ?? 0;
      if (fraction <= 0) continue;
      const priorReversals = await tx.affiliateEarning.findMany({ where: { reversesEarningId: e.id, status: { not: "REVERSED" } } });
      const remaining = e.amountMinor + priorReversals.reduce((s, r) => s + r.amountMinor, 0);
      if (remaining <= 0) continue;
      const amount = Math.min(remaining, Math.round(e.amountMinor * fraction));
      if (amount <= 0) continue;
      const unpaid = (e.status === "PENDING" || e.status === "APPROVED") && !e.payoutId;
      if (unpaid && amount === remaining) {
        await tx.affiliateEarning.updateMany({ where: { id: { in: [e.id, ...priorReversals.map((r) => r.id)] } }, data: { status: "REVERSED" } });
      } else {
        await reversalEntry(tx, e, -amount, { cancel: "Order cancelled", refund: "Refund", lines: "Return" }[scope.kind]);
      }
      await writeEvent(tx, "affiliate.earning_reversed", { earningId: e.id, affiliateId: e.affiliateId, orderId, amountMinor: amount }, system);
      reversed++;
    }
  });
  return reversed;
}

async function reversalEntry(tx: Tx, original: AffiliateEarning, amountMinor: number, reason: string) {
  const paid = original.status === "PAID";
  const storeCredit = original.rewardType === "STORE_CREDIT";
  const entry = await tx.affiliateEarning.create({
    data: {
      affiliateId: original.affiliateId,
      orderId: original.orderId,
      orderLineId: original.orderLineId,
      kind: "REVERSAL",
      rewardType: original.rewardType,
      // reversing a PAID cash earning offsets the next payout; a paid store-credit reward is clawed back now
      status: paid ? (storeCredit ? "PAID" : "APPROVED") : original.status,
      amountMinor,
      currency: original.currency,
      reason,
      reversesEarningId: original.id,
      approvableAt: original.approvableAt,
      approvedAt: paid ? new Date() : original.approvedAt,
    },
  });
  if (paid && storeCredit) {
    const profile = await tx.affiliateProfile.findUniqueOrThrow({ where: { id: original.affiliateId }, select: { customerId: true } });
    await addStoreCredit(tx, system, {
      customerId: profile.customerId,
      amountMinor,
      currency: original.currency,
      reason: "affiliate_clawback",
      sourceType: "AffiliateEarning",
      sourceId: entry.id,
    });
  }
  return entry;
}

export async function adjust(actor: Actor, affiliateId: string, input: { amountMinor: number; currency: string; reason: string }) {
  return prisma.$transaction(async (tx) => {
    if (!(await tx.affiliateProfile.findUnique({ where: { id: affiliateId } }))) throw notFound("Affiliate");
    const row = await tx.affiliateEarning.create({
      data: {
        affiliateId,
        kind: "ADJUSTMENT",
        status: "APPROVED",
        amountMinor: input.amountMinor,
        currency: input.currency,
        reason: input.reason,
        approvedAt: new Date(),
        createdById: actor.id,
      },
    });
    await recordAudit(tx, actor, {
      action: "affiliate.earning_adjusted",
      entityType: "AffiliateProfile",
      entityId: affiliateId,
      after: row,
      reason: input.reason,
    });
    await writeEvent(tx, "affiliate.earning_created", { earningId: row.id, affiliateId, amountMinor: input.amountMinor, kind: "ADJUSTMENT" }, actor);
    return row;
  });
}

export async function balances(affiliateId: string) {
  const rows = await prisma.affiliateEarning.groupBy({ by: ["status", "rewardType", "currency"], where: { affiliateId }, _sum: { amountMinor: true } });
  const unpaidInPayout = await prisma.affiliateEarning.aggregate({
    where: { affiliateId, status: "APPROVED", payoutId: { not: null } },
    _sum: { amountMinor: true },
  });
  const sum = (status: string, rewardType?: string) =>
    rows.filter((r) => r.status === status && (!rewardType || r.rewardType === rewardType)).reduce((s, r) => s + (r._sum.amountMinor ?? 0), 0);
  return {
    currency: rows[0]?.currency ?? null,
    pendingMinor: sum("PENDING"),
    // approved cash not yet in a payout: what the next payout would be (may be negative)
    payableMinor: sum("APPROVED", "CASH") - (unpaidInPayout._sum.amountMinor ?? 0),
    inPayoutMinor: unpaidInPayout._sum.amountMinor ?? 0,
    paidMinor: sum("PAID"),
    reversedMinor: sum("REVERSED"),
  };
}

// ── Payouts (manual, spec §7.6) ──────────────────────────────────────────────

export async function preparePayout(actor: Actor, affiliateId: string, input: { method?: string }) {
  const min = await settings.get("affiliate.payout_min_minor");
  return prisma.$transaction(async (tx) => {
    const affiliate = await tx.affiliateProfile.findUnique({ where: { id: affiliateId } });
    if (!affiliate) throw notFound("Affiliate");
    const earnings = await tx.affiliateEarning.findMany({ where: { affiliateId, status: "APPROVED", rewardType: "CASH", payoutId: null } });
    const total = earnings.reduce((s, e) => s + e.amountMinor, 0);
    if (total <= 0 || total < min)
      throw new DomainError("PAYOUT_BELOW_MINIMUM", "The approved balance is below the payout minimum", { balanceMinor: total, minimumMinor: min });
    const method = await tx.affiliatePayoutMethod.findFirst({ where: { affiliateId, isDefault: true } });
    const payout = await tx.affiliatePayout.create({
      data: {
        affiliateId,
        amountMinor: total,
        currency: earnings[0]!.currency,
        method: input.method ?? method?.type ?? "manual",
        payoutMethodId: method?.id ?? null,
        preparedBy: actor.id,
      },
    });
    await tx.affiliateEarning.updateMany({ where: { id: { in: earnings.map((e) => e.id) } }, data: { payoutId: payout.id } });
    await recordAudit(tx, actor, { action: "affiliate.payout_prepared", entityType: "AffiliatePayout", entityId: payout.id, after: payout });
    await writeEvent(tx, "affiliate.payout_batch_created", { payoutId: payout.id, affiliateId, amountMinor: total }, actor);
    return payout;
  });
}

export async function movePayout(actor: Actor, payoutId: string, to: "APPROVED" | "PAID" | "CANCELLED", input: { reference?: string } = {}) {
  return prisma.$transaction(async (tx) => {
    const payout = await tx.affiliatePayout.findUnique({ where: { id: payoutId } });
    if (!payout) throw notFound("Payout");
    payoutStates.assert(payout.status, to);
    if (to === "PAID" && !input.reference) throw new DomainError("VALIDATION_FAILED", "A payment reference is required");
    const res = await tx.affiliatePayout.updateMany({
      where: { id: payoutId, version: payout.version },
      data: {
        status: to,
        ...(to === "APPROVED" ? { approvedBy: actor.id } : {}),
        ...(to === "PAID" ? { paidAt: new Date(), providerRef: input.reference } : {}),
        version: { increment: 1 },
      },
    });
    if (!res.count) throw new DomainError("VERSION_CONFLICT", "Payout changed concurrently; retry");
    if (to === "PAID") {
      await tx.affiliateEarning.updateMany({ where: { payoutId }, data: { status: "PAID" } });
      await writeEvent(tx, "affiliate.payout_paid", { payoutId, affiliateId: payout.affiliateId, amountMinor: payout.amountMinor }, actor);
    }
    // cancelled: earnings return to the approved balance
    if (to === "CANCELLED") await tx.affiliateEarning.updateMany({ where: { payoutId }, data: { payoutId: null } });
    await recordAudit(tx, actor, {
      action: `affiliate.payout_${to.toLowerCase()}`,
      entityType: "AffiliatePayout",
      entityId: payoutId,
      before: { status: payout.status },
      after: { status: to, reference: input.reference },
    });
    return tx.affiliatePayout.findUniqueOrThrow({ where: { id: payoutId } });
  });
}

// ── Affiliate dashboard (spec §7.7): the caller's own data only, never buyer PII ──

export async function requireActiveAffiliate(actor: Actor | undefined, opts: { allowOutdatedTerms?: boolean } = {}) {
  if (actor?.type !== "customer") throw new DomainError("FORBIDDEN", "Affiliate account required");
  const profile = await getProfileForCustomer(actor.id);
  if (!profile || profile.status !== "ACTIVE") throw new DomainError("AFFILIATE_NOT_ACTIVE", "Your affiliate account isn't active");
  if (!opts.allowOutdatedTerms && profile.termsVersion !== (await settings.get("affiliate.terms_version"))) {
    throw new DomainError("AFFILIATE_TERMS_OUTDATED", "Please accept the updated affiliate terms");
  }
  return profile;
}

export async function stats(affiliateId: string, range: { from: Date; to: Date }) {
  const [clicks, bySub, orders, earnings] = await Promise.all([
    prisma.affiliateClickDaily.aggregate({ where: { affiliateId, day: { gte: range.from, lte: range.to } }, _sum: { clicks: true } }),
    prisma.affiliateClickDaily.groupBy({ by: ["subId"], where: { affiliateId, day: { gte: range.from, lte: range.to } }, _sum: { clicks: true } }),
    prisma.order.findMany({
      where: { affiliateId, placedAt: { gte: range.from, lte: range.to }, status: { not: "CANCELLED" } },
      select: { subtotalMinor: true, discountMinor: true, currency: true, attribution: true },
    }),
    prisma.affiliateEarning.groupBy({ by: ["status"], where: { affiliateId, createdAt: { gte: range.from, lte: range.to } }, _sum: { amountMinor: true } }),
  ]);
  const totalClicks = clicks._sum.clicks ?? 0;
  const conversionsBySub = new Map<string, number>();
  for (const o of orders) {
    const sub = (o.attribution as { subId?: string | null } | null)?.subId ?? "";
    conversionsBySub.set(sub, (conversionsBySub.get(sub) ?? 0) + 1);
  }
  return {
    clicks: totalClicks,
    conversions: orders.length,
    conversionRate: totalClicks ? orders.length / totalClicks : 0,
    salesMinor: orders.reduce((s, o) => s + o.subtotalMinor - o.discountMinor, 0),
    earnings: Object.fromEntries(earnings.map((e) => [e.status, e._sum.amountMinor ?? 0])),
    subIds: [...new Set([...bySub.map((b) => b.subId), ...conversionsBySub.keys()])].map((subId) => ({
      subId: subId || null,
      clicks: bySub.find((b) => b.subId === subId)?._sum.clicks ?? 0,
      conversions: conversionsBySub.get(subId) ?? 0,
    })),
  };
}

export async function attributedOrders(affiliateId: string, q: CursorQuery) {
  const rows = await prisma.order.findMany({
    ...pageArgs(q),
    where: { affiliateId },
    // deliberately no email, names, addresses or customer id (spec §7.7, §12.4)
    select: {
      id: true,
      number: true,
      placedAt: true,
      createdAt: true,
      status: true,
      currency: true,
      subtotalMinor: true,
      discountMinor: true,
      attribution: true,
    },
  });
  const earnings = await prisma.affiliateEarning.groupBy({
    by: ["orderId", "status"],
    where: { affiliateId, orderId: { in: rows.map((r) => r.id) } },
    _sum: { amountMinor: true },
  });
  return toPage(
    rows.map((o) => {
      const mine = earnings.filter((e) => e.orderId === o.id && e.status !== "REVERSED");
      return {
        id: o.id,
        reference: `…${String(o.number).slice(-4)}`,
        placedAt: o.placedAt ?? o.createdAt,
        createdAt: o.createdAt,
        orderStatus: o.status,
        currency: o.currency,
        orderAmountMinor: o.subtotalMinor - o.discountMinor,
        subId: (o.attribution as { subId?: string | null } | null)?.subId ?? null,
        commissionMinor: mine.reduce((s, e) => s + (e._sum.amountMinor ?? 0), 0),
        commissionStatus: mine.map((e) => e.status).sort()[0] ?? null,
      };
    }),
    q.limit,
  );
}

export async function earningsLedger(affiliateId: string, q: CursorQuery) {
  const rows = await prisma.affiliateEarning.findMany({
    ...pageArgs(q),
    where: { affiliateId },
    select: {
      id: true,
      kind: true,
      status: true,
      rewardType: true,
      amountMinor: true,
      currency: true,
      reason: true,
      orderId: true,
      approvableAt: true,
      payoutId: true,
      createdAt: true,
    },
  });
  return toPage(rows, q.limit);
}

export async function payouts(affiliateId: string, q: CursorQuery) {
  const rows = await prisma.affiliatePayout.findMany({
    ...pageArgs(q),
    where: { affiliateId },
    select: { id: true, status: true, amountMinor: true, currency: true, method: true, providerRef: true, paidAt: true, createdAt: true },
  });
  return toPage(rows, q.limit);
}

// ── Admin (spec §7.8) ────────────────────────────────────────────────────────

export async function listAffiliates(q: CursorQuery & { status?: AffiliateStatus; tierId?: string }) {
  const rows = await prisma.affiliateProfile.findMany({
    ...pageArgs(q),
    where: { status: q.status, tierId: q.tierId },
    include: { customer: { select: { email: true, firstName: true, lastName: true } }, tier: { select: { name: true } }, _count: { select: { orders: true } } },
  });
  return toPage(rows, q.limit);
}

export async function adminAffiliate(id: string) {
  const profile = await prisma.affiliateProfile.findUnique({
    where: { id },
    include: { customer: { select: { id: true, email: true, firstName: true, lastName: true } }, tier: true, links: true },
  });
  if (!profile) throw notFound("Affiliate");
  const now = new Date();
  return { ...profile, balances: await balances(id), stats: await stats(id, { from: new Date(now.getTime() - 30 * 86400_000), to: now }) };
}

export async function updateAffiliate(
  actor: Actor,
  id: string,
  input: { version: number; tierId?: string | null; notes?: string | null; customFields?: Record<string, unknown> },
) {
  const customFields = input.customFields ? await validateCustomFields("AFFILIATE", input.customFields) : undefined;
  await prisma.$transaction(async (tx) => {
    const before = await tx.affiliateProfile.findUnique({ where: { id } });
    if (!before) throw notFound("Affiliate");
    const res = await tx.affiliateProfile.updateMany({
      where: { id, version: input.version },
      data: { tierId: input.tierId, notes: input.notes, customFields: customFields as Prisma.InputJsonValue | undefined, version: { increment: 1 } },
    });
    if (!res.count) throw new DomainError("VERSION_CONFLICT", "Affiliate was changed; reload");
    if (input.tierId !== undefined && input.tierId !== before.tierId)
      await writeEvent(tx, "affiliate.tier_changed", { affiliateId: id, from: before.tierId, to: input.tierId }, actor);
    await recordAudit(tx, actor, { action: "affiliate.updated", entityType: "AffiliateProfile", entityId: id, before, after: input });
  });
  return adminAffiliate(id);
}

const isPaid = (payments: Array<{ status: string }>) => payments.some((p) => p.status === "CAPTURED" || p.status === "PARTIALLY_REFUNDED");

// Manual attribution change (spec §7.3): reverses existing commission and, if the order is
// already paid, creates it for the new affiliate.
export async function changeAttribution(actor: Actor, orderId: string, input: { affiliateId: string | null; reason: string }) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { payments: true } });
  if (!order) throw notFound("Order");
  if (input.affiliateId && !(await prisma.affiliateProfile.findUnique({ where: { id: input.affiliateId } }))) throw notFound("Affiliate");
  await reverseForOrder(orderId, { kind: "cancel" });
  await prisma.$transaction(async (tx) => {
    await tx.affiliateEarning.updateMany({
      where: { orderId, kind: "COMMISSION", status: "REVERSED" },
      data: { reason: `Attribution changed: ${input.reason}` },
    });
    await tx.order.update({
      where: { id: orderId },
      data: {
        affiliateId: input.affiliateId,
        attribution: {
          source: "manual",
          previous: order.attribution,
          previousAffiliateId: order.affiliateId,
          reason: input.reason,
          changedBy: actor.id,
        } as Prisma.InputJsonValue,
      },
    });
    await recordAudit(tx, actor, {
      action: "order.attribution_changed",
      entityType: "Order",
      entityId: orderId,
      before: { affiliateId: order.affiliateId },
      after: { affiliateId: input.affiliateId },
      reason: input.reason,
    });
    await writeEvent(tx, "affiliate.attribution_changed", { orderId, from: order.affiliateId, to: input.affiliateId }, actor);
  });
  if (input.affiliateId && isPaid(order.payments)) await createEarningsForOrder(orderId);
}

export const tierInput = z.object({
  handle: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  rewardType: z.enum(["CASH", "STORE_CREDIT"]),
  autoApprove: z.boolean().default(false),
  isDefault: z.boolean().default(false),
  position: z.number().int().default(0),
  // automatic tier changes: attributed sales over the trailing period that qualify (null = by hand only)
  minSalesMinor: z.number().int().min(0).nullish(),
});

export async function saveTier(actor: Actor, id: string | null, input: z.infer<typeof tierInput>) {
  return prisma.$transaction(async (tx) => {
    if (input.isDefault) await tx.affiliateTier.updateMany({ where: { isDefault: true, id: id ? { not: id } : undefined }, data: { isDefault: false } });
    const before = id ? await tx.affiliateTier.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Tier");
    const saved = await (id ? tx.affiliateTier.update({ where: { id }, data: input }) : tx.affiliateTier.create({ data: input })).catch((err) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new DomainError("ALREADY_EXISTS", "Handle taken");
      throw err;
    });
    await recordAudit(tx, actor, {
      action: id ? "affiliate.tier_updated" : "affiliate.tier_created",
      entityType: "AffiliateTier",
      entityId: saved.id,
      before,
      after: saved,
    });
    return saved;
  });
}

export const ruleInput = z.object({
  scope: z.enum(RULE_SCOPES),
  scopeId: z.string().default(""),
  rule: commissionRule,
  priority: z.number().int().default(0),
  isActive: z.boolean().default(true),
  activeFrom: z.coerce.date().nullish(),
  activeTo: z.coerce.date().nullish(),
});

// Rules are versioned (spec §7.4): each edit bumps `version`, and earnings keep the
// rule id + version + the rule as it was.
export async function saveRule(actor: Actor, id: string | null, input: z.infer<typeof ruleInput>) {
  if ((input.scope === "program") !== (input.scopeId === "")) throw new DomainError("VALIDATION_FAILED", "Only program rules have an empty scopeId");
  return prisma.$transaction(async (tx) => {
    const before = id ? await tx.affiliateCommissionRule.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Commission rule");
    const data = { ...input, rule: input.rule as Prisma.InputJsonValue };
    const saved = id
      ? await tx.affiliateCommissionRule.update({ where: { id }, data: { ...data, version: { increment: 1 } } })
      : await tx.affiliateCommissionRule.create({ data });
    await recordAudit(tx, actor, {
      action: id ? "affiliate.rule_updated" : "affiliate.rule_created",
      entityType: "AffiliateCommissionRule",
      entityId: saved.id,
      before,
      after: saved,
    });
    return saved;
  });
}

// Privacy (spec §4.5): an affiliate can't delete their account while approved earnings are unpaid.
export async function hasUnpaidApprovedEarnings(customerId: string) {
  const profile = await prisma.affiliateProfile.findUnique({ where: { customerId }, select: { id: true } });
  if (!profile) return false;
  const sum = await prisma.affiliateEarning.aggregate({
    where: { affiliateId: profile.id, status: "APPROVED", rewardType: "CASH" },
    _sum: { amountMinor: true },
  });
  return (sum._sum.amountMinor ?? 0) > 0;
}
