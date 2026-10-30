import type { Request } from "express";
import { stringify } from "csv-stringify/sync";
import { z } from "zod";
import { payoutProvider, type PayoutAccount } from "../../adapters/payout.js";
import { settings } from "../../contracts/settings.js";
import type { Actor, ActorRef } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { decryptSecret, encryptSecret } from "../../core/crypto.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { pageArgs, toPage, type CursorQuery } from "../../core/pagination.js";
import { hasPermission } from "../../core/permissions.js";
import { Prisma, type AffiliatePayout, type FraudFlagKind, type FraudFlagStatus, type PayoutStatus } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { decide, movePayout, periodSales, preparePayout } from "./affiliates.service.js";
import { payoutStates } from "./affiliates.states.js";

// Affiliate growth (spec §7, Phases 3–4): payout methods, requests, batches and providers;
// automatic tiers; coupon codes; fraud review; marketing assets and their analytics.

type Tx = Prisma.TransactionClient;
const system: ActorRef = { type: "system", id: "affiliates" };
const isOwnerLevel = (actor: Actor) => "permissions" in actor && hasPermission(actor.permissions, "affiliates.payouts.approve");

// ── Payout methods (encrypted, spec §7.6) ────────────────────────────────────

export const payoutMethodInput = z.object({
  type: z.enum(["bank", "mobile_wallet"]),
  label: z.string().min(1).max(60),
  details: z.object({
    accountName: z.string().min(1).max(100),
    accountNumber: z.string().max(40).optional(),
    walletNumber: z.string().max(20).optional(),
    bankName: z.string().max(100).optional(),
    branch: z.string().max(100).optional(),
    routingNumber: z.string().max(30).optional(),
  }),
  isDefault: z.boolean().default(true),
});

const mask = (details: Record<string, string | undefined>) => {
  const number = (details.accountNumber ?? details.walletNumber ?? "").replace(/\s/g, "");
  return number ? `•••• ${number.slice(-4)}` : "••••";
};

const methodView = <T extends { details: string }>({ details: _d, ...rest }: T) => rest;

export async function listPayoutMethods(affiliateId: string) {
  return (await prisma.affiliatePayoutMethod.findMany({ where: { affiliateId }, orderBy: { createdAt: "asc" } })).map(methodView);
}

export async function addPayoutMethod(affiliateId: string, input: z.infer<typeof payoutMethodInput>) {
  const check = await payoutProvider("manual").validateAccount({ type: input.type, label: input.label, details: input.details as Record<string, string> });
  if (!check.ok) throw new DomainError("VALIDATION_FAILED", check.message ?? "Invalid account");
  return prisma.$transaction(async (tx) => {
    if ((await tx.affiliatePayoutMethod.count({ where: { affiliateId } })) >= 5) throw new DomainError("BAD_REQUEST", "At most 5 payout methods");
    if (input.isDefault) await tx.affiliatePayoutMethod.updateMany({ where: { affiliateId }, data: { isDefault: false } });
    const first = !(await tx.affiliatePayoutMethod.count({ where: { affiliateId } }));
    const row = await tx.affiliatePayoutMethod.create({
      data: {
        affiliateId,
        type: input.type,
        label: input.label,
        details: encryptSecret(JSON.stringify(input.details)),
        masked: mask(input.details),
        isDefault: input.isDefault || first,
      },
    });
    return methodView(row);
  });
}

export async function removePayoutMethod(affiliateId: string, id: string) {
  const res = await prisma.affiliatePayoutMethod.deleteMany({ where: { id, affiliateId } });
  if (!res.count) throw notFound("Payout method");
}

// Full details are for the Owner only (spec §7.6); every reveal is audited.
export async function adminPayoutMethods(actor: Actor, affiliateId: string, reveal: boolean) {
  const rows = await prisma.affiliatePayoutMethod.findMany({ where: { affiliateId } });
  if (!reveal) return rows.map(methodView);
  if (!isOwnerLevel(actor)) throw new DomainError("FORBIDDEN", "Only the Owner can see full payout details");
  await prisma.$transaction((tx) =>
    recordAudit(tx, actor, { action: "affiliate.payout_details_revealed", entityType: "AffiliateProfile", entityId: affiliateId }),
  );
  return rows.map((r) => ({ ...methodView(r), details: JSON.parse(decryptSecret(r.details)) as Record<string, string> }));
}

async function accountFor(payout: Pick<AffiliatePayout, "payoutMethodId">): Promise<PayoutAccount | null> {
  if (!payout.payoutMethodId) return null;
  const m = await prisma.affiliatePayoutMethod.findUnique({ where: { id: payout.payoutMethodId } });
  return m ? { type: m.type, label: m.label, details: JSON.parse(decryptSecret(m.details)) as Record<string, string> } : null;
}

// ── Payout requests (on-request schedule) ────────────────────────────────────

export async function requestPayout(actor: Actor, affiliateId: string) {
  if ("impersonating" in actor && actor.impersonating) throw new DomainError("FORBIDDEN", "Payout requests are blocked while impersonating");
  if ((await settings.get("affiliate.payout_schedule")) !== "on_request") throw new DomainError("FORBIDDEN", "Payouts are sent on a schedule");
  if (!(await prisma.affiliatePayoutMethod.count({ where: { affiliateId } }))) throw new DomainError("BAD_REQUEST", "Add a payout method first");
  if (await prisma.affiliatePayout.count({ where: { affiliateId, status: { in: ["DRAFT", "APPROVED", "PROCESSING"] } } })) {
    throw new DomainError("CONFLICT", "A payout is already in progress");
  }
  return preparePayout(actor, affiliateId, {});
}

// ── Sending payouts through a provider (spec Phase 4) ────────────────────────

async function setPayoutStatus(
  tx: Tx,
  who: Actor | ActorRef,
  payout: AffiliatePayout,
  to: PayoutStatus,
  data: Prisma.AffiliatePayoutUpdateManyMutationInput = {},
) {
  payoutStates.assert(payout.status, to);
  const res = await tx.affiliatePayout.updateMany({
    where: { id: payout.id, version: payout.version },
    data: { ...data, status: to, version: { increment: 1 } },
  });
  if (!res.count) throw new DomainError("VERSION_CONFLICT", "Payout changed concurrently; retry");
  if (to === "PAID") {
    await tx.affiliateEarning.updateMany({ where: { payoutId: payout.id }, data: { status: "PAID" } });
    await writeEvent(tx, "affiliate.payout_paid", { payoutId: payout.id, affiliateId: payout.affiliateId, amountMinor: payout.amountMinor }, who);
  }
  if (to === "FAILED")
    await writeEvent(tx, "affiliate.payout_failed", { payoutId: payout.id, affiliateId: payout.affiliateId, reason: data.failureReason }, who);
}

// APPROVED (or FAILED, to retry) → provider. Manual payouts stay APPROVED for staff to mark paid.
export async function sendPayout(actor: Actor, payoutId: string, providerKey = "manual") {
  const payout = await prisma.affiliatePayout.findUnique({ where: { id: payoutId } });
  if (!payout) throw notFound("Payout");
  if (payout.status !== "APPROVED" && payout.status !== "FAILED")
    throw new DomainError("INVALID_STATE_TRANSITION", `A ${payout.status.toLowerCase()} payout can't be sent`);
  const provider = payoutProvider(providerKey);
  const result = await provider.createPayout({ payoutId, amountMinor: payout.amountMinor, currency: payout.currency, account: await accountFor(payout) });
  await prisma.$transaction(async (tx) => {
    if (result.status === "manual") {
      await tx.affiliatePayout.update({ where: { id: payoutId }, data: { provider: provider.key } });
      return;
    }
    const fresh = await tx.affiliatePayout.findUniqueOrThrow({ where: { id: payoutId } });
    await setPayoutStatus(tx, actor, fresh, "PROCESSING", { provider: provider.key, providerRef: result.providerRef, failureReason: null });
    if (result.status === "paid") {
      await setPayoutStatus(tx, actor, await tx.affiliatePayout.findUniqueOrThrow({ where: { id: payoutId } }), "PAID", { paidAt: new Date() });
    }
    await recordAudit(tx, actor, {
      action: "affiliate.payout_sent",
      entityType: "AffiliatePayout",
      entityId: payoutId,
      after: { provider: provider.key, status: result.status },
    });
  });
  return prisma.affiliatePayout.findUniqueOrThrow({ where: { id: payoutId } });
}

// Provider callback: /v1/webhooks/payouts/:provider (signature checked by the adapter).
export async function applyPayoutWebhook(providerKey: string, req: Request) {
  const provider = payoutProvider(providerKey);
  if (!provider.parseWebhook) throw new DomainError("NOT_FOUND", `${providerKey} has no webhooks`);
  const event = await provider.parseWebhook(req);
  await prisma.$transaction(async (tx) => {
    try {
      await tx.webhookReceipt.create({ data: { provider: `payout:${providerKey}`, eventId: event.eventId } });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return;
      throw err;
    }
    const payout = await tx.affiliatePayout.findFirst({ where: { provider: providerKey, providerRef: event.providerRef } });
    if (!payout || payout.status !== "PROCESSING") return;
    if (event.status === "paid") await setPayoutStatus(tx, { type: "system", id: `payout:${providerKey}` }, payout, "PAID", { paidAt: new Date() });
    else
      await setPayoutStatus(tx, { type: "system", id: `payout:${providerKey}` }, payout, "FAILED", {
        failureReason: event.failureReason ?? "Provider reported a failure",
      });
  });
}

// ── Payout batches with Owner approval (spec §7.6) ───────────────────────────

export async function prepareBatch(actor: Actor, currency: string) {
  const min = await settings.get("affiliate.payout_min_minor");
  return prisma.$transaction(
    async (tx) => {
      const balances = await tx.affiliateEarning.groupBy({
        by: ["affiliateId"],
        where: { status: "APPROVED", rewardType: "CASH", payoutId: null, currency, affiliate: { status: "ACTIVE" } },
        _sum: { amountMinor: true },
      });
      const due = balances.filter((b) => (b._sum.amountMinor ?? 0) > 0 && (b._sum.amountMinor ?? 0) >= min);
      if (!due.length) throw new DomainError("PAYOUT_BELOW_MINIMUM", "No affiliate has a payable balance in this currency");
      const batch = await tx.affiliatePayoutBatch.create({ data: { currency, totalMinor: 0, preparedBy: actor.id } });
      let total = 0;
      for (const b of due) {
        const method = await tx.affiliatePayoutMethod.findFirst({ where: { affiliateId: b.affiliateId, isDefault: true } });
        const payout = await tx.affiliatePayout.create({
          data: {
            affiliateId: b.affiliateId,
            amountMinor: b._sum.amountMinor!,
            currency,
            batchId: batch.id,
            method: method?.type ?? "manual",
            payoutMethodId: method?.id ?? null,
            preparedBy: actor.id,
          },
        });
        await tx.affiliateEarning.updateMany({
          where: { affiliateId: b.affiliateId, status: "APPROVED", rewardType: "CASH", payoutId: null, currency },
          data: { payoutId: payout.id },
        });
        total += payout.amountMinor;
      }
      const saved = await tx.affiliatePayoutBatch.update({ where: { id: batch.id }, data: { totalMinor: total }, include: { payouts: true } });
      await recordAudit(tx, actor, {
        action: "affiliate.payout_batch_prepared",
        entityType: "AffiliatePayoutBatch",
        entityId: batch.id,
        after: { payouts: due.length, totalMinor: total },
      });
      await writeEvent(tx, "affiliate.payout_batch_created", { batchId: batch.id, payouts: due.length, totalMinor: total }, actor);
      return saved;
    },
    { timeout: 60_000 },
  );
}

export async function getBatch(id: string) {
  const b = await prisma.affiliatePayoutBatch.findUnique({
    where: { id },
    include: { payouts: { include: { affiliate: { select: { customer: { select: { email: true } } } } } } },
  });
  if (!b) throw notFound("Payout batch");
  return b;
}

export const listBatches = async (q: CursorQuery) => toPage(await prisma.affiliatePayoutBatch.findMany(pageArgs(q)), q.limit);

export async function approveBatch(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const batch = await tx.affiliatePayoutBatch.findUnique({ where: { id }, include: { payouts: true } });
    if (!batch) throw notFound("Payout batch");
    payoutStates.assert(batch.status, "APPROVED");
    await tx.affiliatePayoutBatch.update({ where: { id }, data: { status: "APPROVED", approvedBy: actor.id, approvedAt: new Date() } });
    await tx.affiliatePayout.updateMany({
      where: { batchId: id, status: "DRAFT" },
      data: { status: "APPROVED", approvedBy: actor.id, version: { increment: 1 } },
    });
    await recordAudit(tx, actor, { action: "affiliate.payout_batch_approved", entityType: "AffiliatePayoutBatch", entityId: id });
  });
  return getBatch(id);
}

// Marks payouts paid with references; the batch is PAID once all of them are.
export async function markBatchPaid(actor: Actor, id: string, references: Record<string, string>) {
  const batch = await getBatch(id);
  if (batch.status !== "APPROVED" && batch.status !== "PROCESSING") throw new DomainError("INVALID_STATE_TRANSITION", "Approve the batch first");
  for (const p of batch.payouts) {
    const ref = references[p.id];
    if (ref && (p.status === "APPROVED" || p.status === "PROCESSING")) await movePayout(actor, p.id, "PAID", { reference: ref });
  }
  const remaining = await prisma.affiliatePayout.count({ where: { batchId: id, status: { notIn: ["PAID", "CANCELLED"] } } });
  await prisma.affiliatePayoutBatch.update({ where: { id }, data: { status: remaining ? "PROCESSING" : "PAID" } });
  return getBatch(id);
}

export async function cancelBatch(actor: Actor, id: string) {
  const batch = await getBatch(id);
  payoutStates.assert(batch.status, "CANCELLED");
  for (const p of batch.payouts.filter((x) => x.status === "DRAFT" || x.status === "APPROVED")) await movePayout(actor, p.id, "CANCELLED");
  await prisma.affiliatePayoutBatch.update({ where: { id }, data: { status: "CANCELLED" } });
  return getBatch(id);
}

// Bank/wallet upload file. Full account details only for the Owner (audited).
export async function exportBatch(actor: Actor, id: string) {
  const batch = await getBatch(id);
  const full = isOwnerLevel(actor);
  const methods = await prisma.affiliatePayoutMethod.findMany({
    where: { id: { in: batch.payouts.map((p) => p.payoutMethodId).filter((x): x is string => !!x) } },
  });
  const rows = batch.payouts.map((p) => {
    const m = methods.find((x) => x.id === p.payoutMethodId);
    const details = m && full ? (JSON.parse(decryptSecret(m.details)) as Record<string, string>) : {};
    return {
      payout_id: p.id,
      affiliate_email: p.affiliate.customer.email ?? "",
      amount: p.amountMinor,
      currency: p.currency,
      method: m?.type ?? "manual",
      provider: m?.label ?? "",
      account: m ? (full ? (details.accountNumber ?? details.walletNumber ?? "") : m.masked) : "",
      account_name: full ? (details.accountName ?? "") : "",
      status: p.status,
    };
  });
  if (full)
    await prisma.$transaction((tx) => recordAudit(tx, actor, { action: "affiliate.payout_batch_exported", entityType: "AffiliatePayoutBatch", entityId: id }));
  return stringify(rows, { header: true });
}

// ── Automatic tier changes (spec §7.1) ───────────────────────────────────────

export async function evaluateTiers() {
  const tiers = await prisma.affiliateTier.findMany({ where: { minSalesMinor: { not: null } }, orderBy: { minSalesMinor: "desc" } });
  if (!tiers.length) return 0;
  const fallback = await prisma.affiliateTier.findFirst({ where: { isDefault: true } });
  const autoIds = new Set(tiers.map((t) => t.id));
  const affiliates = await prisma.affiliateProfile.findMany({ where: { status: "ACTIVE" }, select: { id: true, tierId: true } });
  let changed = 0;
  for (const a of affiliates) {
    // tiers assigned by hand (not in the automatic ladder) are left alone
    if (a.tierId && !autoIds.has(a.tierId) && a.tierId !== fallback?.id) continue;
    const sales = await periodSales(a.id);
    const target = tiers.find((t) => sales >= t.minSalesMinor!)?.id ?? fallback?.id ?? null;
    if (!target || target === a.tierId) continue;
    await prisma.$transaction(async (tx) => {
      await tx.affiliateProfile.update({ where: { id: a.id }, data: { tierId: target, version: { increment: 1 } } });
      await writeEvent(tx, "affiliate.tier_changed", { affiliateId: a.id, from: a.tierId, to: target, salesMinor: sales }, system);
    });
    changed++;
  }
  return changed;
}

// ── Coupon codes (spec §7.2) ─────────────────────────────────────────────────

export async function createCouponCode(actor: Actor, affiliateId: string, input: { promotionId: string; code: string; usageLimit?: number | null }) {
  return prisma.$transaction(async (tx) => {
    const [affiliate, promo] = await Promise.all([
      tx.affiliateProfile.findUnique({ where: { id: affiliateId } }),
      tx.promotion.findUnique({ where: { id: input.promotionId } }),
    ]);
    if (!affiliate) throw notFound("Affiliate");
    if (!promo || promo.type !== "CODE") throw new DomainError("BAD_REQUEST", "Pick a CODE promotion");
    const code = input.code.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{3,40}$/.test(code)) throw new DomainError("VALIDATION_FAILED", "Codes may use letters, digits, - and _ (3-40 characters)");
    const row = await tx.promotionCode.create({ data: { promotionId: promo.id, code, affiliateId, usageLimit: input.usageLimit ?? null } }).catch((err) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new DomainError("ALREADY_EXISTS", "That code is taken");
      throw err;
    });
    await recordAudit(tx, actor, { action: "affiliate.coupon_created", entityType: "PromotionCode", entityId: row.id, after: row });
    return row;
  });
}

export const affiliateCouponCodes = (affiliateId: string) =>
  prisma.promotionCode.findMany({
    where: { affiliateId },
    select: { id: true, code: true, isActive: true, usageCount: true, usageLimit: true, promotion: { select: { name: true, status: true } } },
    orderBy: { createdAt: "asc" },
  });

// ── Fraud review queue (spec §7.8) ───────────────────────────────────────────

async function flag(affiliateId: string, kind: FraudFlagKind, details: Record<string, unknown>, orderId?: string) {
  // one open flag per affiliate and kind at a time
  if (await prisma.affiliateFraudFlag.count({ where: { affiliateId, kind, status: "OPEN" } })) return false;
  await prisma.$transaction(async (tx) => {
    const row = await tx.affiliateFraudFlag.create({ data: { affiliateId, kind, details: details as Prisma.InputJsonValue, orderId } });
    await writeEvent(tx, "affiliate.fraud_flagged", { flagId: row.id, affiliateId, kind, orderId }, system);
  });
  return true;
}

// Scheduled: refund rate on attributed orders, and click spikes without conversions.
export async function detectFraud() {
  const [refundRate, clickSpike] = await Promise.all([settings.get("affiliate.fraud_refund_rate"), settings.get("affiliate.fraud_click_spike")]);
  const since = new Date(Date.now() - 30 * 86400_000);
  const rates = await prisma.$queryRaw<Array<{ affiliateId: string; orders: bigint; refunded: bigint }>>`
    SELECT o."affiliateId", COUNT(DISTINCT o."id") AS "orders", COUNT(DISTINCT f."orderId") AS "refunded"
    FROM "Order" o LEFT JOIN "Refund" f ON f."orderId" = o."id"
    WHERE o."affiliateId" IS NOT NULL AND o."placedAt" >= ${since} AND o."status" <> 'DRAFT'
    GROUP BY 1`;
  let flagged = 0;
  for (const r of rates) {
    const orders = Number(r.orders);
    const rate = orders ? Number(r.refunded) / orders : 0;
    if (orders >= 5 && rate >= refundRate && (await flag(r.affiliateId, "HIGH_REFUND_RATE", { orders, refunded: Number(r.refunded), rate }))) flagged++;
  }
  const yesterday = new Date(Date.now() - 86400_000);
  const day = new Date(Date.UTC(yesterday.getUTCFullYear(), yesterday.getUTCMonth(), yesterday.getUTCDate()));
  const spikes = await prisma.affiliateClickDaily.groupBy({ by: ["affiliateId"], where: { day: { gte: day } }, _sum: { clicks: true } });
  for (const s of spikes) {
    const clicks = s._sum.clicks ?? 0;
    if (clicks < clickSpike) continue;
    const conversions = await prisma.order.count({ where: { affiliateId: s.affiliateId, placedAt: { gte: day } } });
    if (!conversions && (await flag(s.affiliateId, "CLICK_SPIKE", { clicks, since: day.toISOString() }))) flagged++;
  }
  return flagged;
}

export async function listFlags(q: CursorQuery & { status?: FraudFlagStatus; affiliateId?: string }) {
  return toPage(
    await prisma.affiliateFraudFlag.findMany({
      ...pageArgs(q),
      where: { status: q.status, affiliateId: q.affiliateId },
      include: { affiliate: { select: { status: true, customer: { select: { email: true } } } } },
    }),
    q.limit,
  );
}

export async function manualFlag(actor: Actor, affiliateId: string, input: { kind: "COUPON_LEAK" | "OTHER"; note: string; orderId?: string }) {
  return prisma.$transaction(async (tx) => {
    if (!(await tx.affiliateProfile.findUnique({ where: { id: affiliateId } }))) throw notFound("Affiliate");
    const row = await tx.affiliateFraudFlag.create({
      data: { affiliateId, kind: input.kind, orderId: input.orderId, note: input.note, details: { reportedBy: actor.id } },
    });
    await recordAudit(tx, actor, { action: "affiliate.fraud_flagged", entityType: "AffiliateFraudFlag", entityId: row.id, after: row });
    await writeEvent(tx, "affiliate.fraud_flagged", { flagId: row.id, affiliateId, kind: input.kind }, actor);
    return row;
  });
}

export async function resolveFlag(actor: Actor, id: string, input: { status: "DISMISSED" | "CONFIRMED"; note?: string; suspend?: boolean }) {
  const before = await prisma.affiliateFraudFlag.findUnique({ where: { id } });
  if (!before) throw notFound("Fraud flag");
  if (before.status !== "OPEN") throw new DomainError("INVALID_STATE_TRANSITION", "This flag is already resolved");
  const row = await prisma.$transaction(async (tx) => {
    const saved = await tx.affiliateFraudFlag.update({
      where: { id },
      data: { status: input.status, note: input.note, resolvedBy: actor.id, resolvedAt: new Date() },
    });
    await recordAudit(tx, actor, {
      action: `affiliate.fraud_${input.status.toLowerCase()}`,
      entityType: "AffiliateFraudFlag",
      entityId: id,
      before,
      after: saved,
      reason: input.note,
    });
    return saved;
  });
  if (input.status === "CONFIRMED" && input.suspend) {
    const profile = await prisma.affiliateProfile.findUniqueOrThrow({ where: { id: before.affiliateId } });
    if (profile.status === "ACTIVE") await decide(actor, before.affiliateId, "SUSPENDED", `Fraud review: ${input.note ?? before.kind}`);
  }
  return row;
}

// ── Marketing assets and their analytics (spec §7.7; Phase 4 analytics) ──────

export const assetInput = z.object({
  title: z.string().min(1).max(200),
  kind: z.enum(["banner", "image", "copy"]),
  mediaId: z.string().nullish(),
  body: z.string().max(5000).nullish(),
  productId: z.string().nullish(),
  isActive: z.boolean().default(true),
});

export async function saveAsset(actor: Actor, id: string | null, input: z.infer<typeof assetInput>) {
  if (input.kind !== "copy" && !input.mediaId) throw new DomainError("VALIDATION_FAILED", "Banners and images need a media file");
  return prisma.$transaction(async (tx) => {
    const before = id ? await tx.affiliateAsset.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Asset");
    const saved = id ? await tx.affiliateAsset.update({ where: { id }, data: input }) : await tx.affiliateAsset.create({ data: input });
    await recordAudit(tx, actor, {
      action: id ? "affiliate.asset_updated" : "affiliate.asset_created",
      entityType: "AffiliateAsset",
      entityId: saved.id,
      before,
      after: saved,
    });
    return saved;
  });
}

async function withMedia<T extends { mediaId: string | null }>(assets: T[]) {
  const media = await prisma.media.findMany({
    where: { id: { in: assets.map((a) => a.mediaId).filter((x): x is string => !!x) } },
    select: { id: true, url: true, width: true, height: true },
  });
  return assets.map((a) => ({ ...a, media: media.find((m) => m.id === a.mediaId) ?? null }));
}

export const listAssets = async (activeOnly: boolean) =>
  withMedia(await prisma.affiliateAsset.findMany({ where: activeOnly ? { isActive: true } : {}, orderBy: { createdAt: "desc" } }));

// The affiliate's copy of an asset: media plus a tracked link that credits the asset.
export async function downloadAsset(affiliateId: string, code: string, assetId: string) {
  const asset = await prisma.affiliateAsset.findFirst({ where: { id: assetId, isActive: true } });
  if (!asset) throw notFound("Asset");
  const now = new Date();
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  await prisma.$executeRaw`
    INSERT INTO "AffiliateAssetDaily" ("assetId", "affiliateId", "day", "downloads")
    VALUES (${assetId}, ${affiliateId}, ${day}::date, 1)
    ON CONFLICT ("assetId", "affiliateId", "day") DO UPDATE SET "downloads" = "AffiliateAssetDaily"."downloads" + 1`;
  const product = asset.productId ? await prisma.product.findUnique({ where: { id: asset.productId }, select: { handle: true } }) : null;
  const path = product ? `/products/${product.handle}` : "/";
  const [withUrl] = await withMedia([asset]);
  return { ...withUrl!, trackedPath: `${path}?ref=${encodeURIComponent(code)}&asset=${encodeURIComponent(assetId)}` };
}

export async function assetAnalytics(range: { from: Date; to: Date }, affiliateId?: string) {
  const assets = await prisma.affiliateAsset.findMany({ select: { id: true, title: true, kind: true } });
  const counters = await prisma.affiliateAssetDaily.groupBy({
    by: ["assetId"],
    where: { day: { gte: range.from, lte: range.to }, affiliateId },
    _sum: { downloads: true, clicks: true },
  });
  const conversions = await prisma.$queryRaw<Array<{ assetId: string; orders: bigint; revenue: bigint }>>`
    SELECT o."attribution" ->> 'assetId' AS "assetId", COUNT(*) AS "orders", SUM(o."subtotalMinor" - o."discountMinor") AS "revenue"
    FROM "Order" o
    WHERE o."attribution" ->> 'assetId' IS NOT NULL AND o."status" NOT IN ('CANCELLED', 'DRAFT') AND o."placedAt" BETWEEN ${range.from} AND ${range.to}
      AND (${affiliateId ?? null}::text IS NULL OR o."affiliateId" = ${affiliateId ?? null})
    GROUP BY 1`;
  return assets.map((a) => {
    const c = counters.find((x) => x.assetId === a.id);
    const conv = conversions.find((x) => x.assetId === a.id);
    const clicks = c?._sum.clicks ?? 0;
    const orders = Number(conv?.orders ?? 0);
    return {
      ...a,
      downloads: c?._sum.downloads ?? 0,
      clicks,
      conversions: orders,
      conversionRate: clicks ? orders / clicks : 0,
      revenueMinor: Number(conv?.revenue ?? 0),
    };
  });
}
