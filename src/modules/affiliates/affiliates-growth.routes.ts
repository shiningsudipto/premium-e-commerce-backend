import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { recordAudit } from "../../core/audit.js";
import { notFound } from "../../core/errors.js";
import { ApiRouter } from "../../core/http.js";
import { currencyCode } from "../../core/money.js";
import { cursorQuery } from "../../core/pagination.js";
import { prisma } from "../../lib/prisma.js";
import * as growth from "./affiliates-growth.service.js";
import { requireActiveAffiliate } from "./affiliates.service.js";

const FLAG = "affiliates";

const range = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }).transform((r) => {
  const to = r.to ?? new Date();
  return { from: r.from ?? new Date(to.getTime() - 30 * 86400_000), to };
});

// ── Affiliate dashboard additions (/v1/affiliate) ────────────────────────────

// Response schemas double as allowlists: a payout method never carries its encrypted details,
// only the masked number ("•••• 4821").
const payoutMethod = z.object({
  id: z.string(),
  type: z.enum(["bank", "mobile_wallet"]),
  // provider or bank name, e.g. "bKash", "City Bank"
  label: z.string(),
  masked: z.string(),
  isDefault: z.boolean(),
  createdAt: z.date(),
});

const payout = z.object({
  id: z.string(),
  status: z.enum(["DRAFT", "APPROVED", "PROCESSING", "PAID", "FAILED", "CANCELLED"]),
  amountMinor: z.number().int(),
  currency: z.string(),
  method: z.string().nullable(),
  providerRef: z.string().nullable(),
  paidAt: z.date().nullable(),
  createdAt: z.date(),
});

const asset = z.object({
  id: z.string(),
  title: z.string(),
  kind: z.enum(["banner", "image", "copy"]),
  body: z.string().nullable(),
  productId: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  media: z
    .object({
      id: z.string(),
      url: z.string(),
      width: z.number().int().nullable(),
      height: z.number().int().nullable(),
      mimeType: z.string(),
      sizeBytes: z.number().int(),
    })
    .nullable(),
});

// listAssets() gives the media URL and dimensions; the dashboard also shows the file type and size.
async function withFileInfo<T extends { media: { id: string } | null }>(rows: T[]) {
  const ids = rows.map((r) => r.media?.id).filter((x): x is string => !!x);
  const files = ids.length ? await prisma.media.findMany({ where: { id: { in: ids } }, select: { id: true, mimeType: true, sizeBytes: true } }) : [];
  return rows.map((r) => {
    const file = r.media ? files.find((f) => f.id === r.media!.id) : undefined;
    return { ...r, media: r.media && file ? { ...r.media, mimeType: file.mimeType, sizeBytes: file.sizeBytes } : null };
  });
}

export const affiliateGrowthRouter = new ApiRouter("/v1/affiliate", "Affiliate dashboard")
  .route({
    method: "get",
    path: "/payout-methods",
    summary: "Payout methods (account numbers masked)",
    auth: "customer",
    permission: "affiliate.payout_methods.write",
    flag: FLAG,
    response: z.array(payoutMethod),
    handler: async ({ actor }) => growth.listPayoutMethods((await requireActiveAffiliate(actor)).id),
  })
  .route({
    method: "post",
    path: "/payout-methods",
    summary: "Add a bank account or mobile wallet (stored encrypted)",
    auth: "customer",
    permission: "affiliate.payout_methods.write",
    flag: FLAG,
    body: growth.payoutMethodInput,
    response: payoutMethod,
    handler: async ({ actor, body }) => growth.addPayoutMethod((await requireActiveAffiliate(actor)).id, body),
  })
  .route({
    method: "patch",
    path: "/payout-methods/:id",
    summary: "Rename a payout method or make it the default (account details can't be changed; add a new method instead)",
    auth: "customer",
    permission: "affiliate.payout_methods.write",
    flag: FLAG,
    params: idParam,
    body: z.object({ label: z.string().trim().min(1).max(60).optional(), isDefault: z.literal(true).optional() }),
    response: payoutMethod,
    handler: async ({ actor, params, body }) => {
      const { id: affiliateId } = await requireActiveAffiliate(actor);
      return prisma.$transaction(async (tx) => {
        const row = await tx.affiliatePayoutMethod.findFirst({ where: { id: params.id, affiliateId } });
        if (!row) throw notFound("Payout method");
        if (body.isDefault) await tx.affiliatePayoutMethod.updateMany({ where: { affiliateId, id: { not: row.id } }, data: { isDefault: false } });
        return tx.affiliatePayoutMethod.update({ where: { id: row.id }, data: { label: body.label, ...(body.isDefault ? { isDefault: true } : {}) } });
      });
    },
  })
  .route({
    method: "delete",
    path: "/payout-methods/:id",
    summary: "Remove a payout method (the oldest remaining one becomes the default if needed)",
    auth: "customer",
    permission: "affiliate.payout_methods.write",
    flag: FLAG,
    params: idParam,
    handler: async ({ actor, params }) => {
      const { id: affiliateId } = await requireActiveAffiliate(actor);
      await growth.removePayoutMethod(affiliateId, params.id);
      // payouts go to the default method, so keep one whenever any method is left
      if (!(await prisma.affiliatePayoutMethod.count({ where: { affiliateId, isDefault: true } }))) {
        const first = await prisma.affiliatePayoutMethod.findFirst({ where: { affiliateId }, orderBy: { createdAt: "asc" } });
        if (first) await prisma.affiliatePayoutMethod.update({ where: { id: first.id }, data: { isDefault: true } });
      }
    },
  })
  .route({
    method: "post",
    path: "/payouts/request",
    summary: "Ask for a payout of the approved balance (only when the payout schedule is on request)",
    auth: "customer",
    permission: "affiliate.payouts.request",
    flag: FLAG,
    rateLimit: "payouts",
    response: payout,
    handler: async ({ actor }) => growth.requestPayout(actor!, (await requireActiveAffiliate(actor)).id),
  })
  .route({
    method: "get",
    path: "/coupon-codes",
    summary: "Coupon codes linked to you; using one credits you with the order",
    auth: "customer",
    permission: "affiliate.links.create",
    flag: FLAG,
    response: z.array(
      z.object({
        id: z.string(),
        code: z.string(),
        isActive: z.boolean(),
        usageCount: z.number().int(),
        usageLimit: z.number().int().nullable(),
        promotion: z.object({ name: z.string(), status: z.string() }),
      }),
    ),
    handler: async ({ actor }) => growth.affiliateCouponCodes((await requireActiveAffiliate(actor)).id),
  })
  .route({
    method: "get",
    path: "/assets",
    summary: "Marketing assets: banners, product images and copy",
    auth: "customer",
    permission: "affiliate.assets.read",
    flag: FLAG,
    response: z.array(asset),
    handler: async ({ actor }) => {
      await requireActiveAffiliate(actor);
      return withFileInfo(await growth.listAssets(true));
    },
  })
  .route({
    method: "post",
    path: "/assets/:id/download",
    summary: "Get an asset with a tracked link (counts the download); the media URL is public, not signed",
    auth: "customer",
    permission: "affiliate.assets.read",
    flag: FLAG,
    params: idParam,
    status: 200,
    // trackedPath has no market prefix: "/products/<handle>?ref=CODE&asset=ID"
    response: asset.extend({ trackedPath: z.string() }),
    handler: async ({ actor, params }) => {
      const profile = await requireActiveAffiliate(actor);
      const code = profile.links.find((l) => l.isDefault)?.code ?? profile.links[0]?.code ?? "";
      const [row] = await withFileInfo([await growth.downloadAsset(profile.id, code, params.id)]);
      return row!;
    },
  })
  .route({
    method: "get",
    path: "/assets/analytics",
    summary: "Downloads, clicks, conversions and revenue per asset (your links only)",
    auth: "customer",
    permission: "affiliate.stats.read",
    flag: FLAG,
    query: range,
    response: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        kind: z.string(),
        downloads: z.number().int(),
        clicks: z.number().int(),
        conversions: z.number().int(),
        conversionRate: z.number(),
        revenueMinor: z.number().int(),
      }),
    ),
    handler: async ({ actor, query }) => growth.assetAnalytics(query, (await requireActiveAffiliate(actor)).id),
  });

// ── Admin: payouts, fraud, assets, coupon codes ──────────────────────────────

const payoutStatus = z.enum(["DRAFT", "APPROVED", "PROCESSING", "PAID", "FAILED", "CANCELLED"]);

const adminFraudFlag = z.object({
  id: z.string(),
  affiliateId: z.string(),
  kind: z.enum(["SELF_REFERRAL", "HIGH_REFUND_RATE", "CLICK_SPIKE", "MARGIN_CAP", "COUPON_LEAK", "OTHER"]),
  status: z.enum(["OPEN", "DISMISSED", "CONFIRMED"]),
  orderId: z.string().nullable(),
  // the evidence, by kind: { orders, refunded, rate } for refund rates, { clicks, since } for click
  // spikes, { code, source } for self-referrals, { lines } for margin caps, { reportedBy } by hand
  details: z.record(z.string(), z.unknown()),
  note: z.string().nullable(),
  resolvedBy: z.string().nullable(),
  resolvedAt: z.date().nullable(),
  createdAt: z.date(),
});

const adminBatch = z.object({
  id: z.string(),
  status: payoutStatus,
  currency: z.string(),
  totalMinor: z.number().int(),
  preparedBy: z.string().nullable(),
  approvedBy: z.string().nullable(),
  approvedAt: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const adminPayout = z.object({
  id: z.string(),
  affiliateId: z.string(),
  status: payoutStatus,
  amountMinor: z.number().int(),
  currency: z.string(),
  // "bank" | "mobile_wallet" | "manual"
  method: z.string(),
  provider: z.string(),
  payoutMethodId: z.string().nullable(),
  failureReason: z.string().nullable(),
  providerRef: z.string().nullable(),
  preparedBy: z.string().nullable(),
  approvedBy: z.string().nullable(),
  paidAt: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const adminBatchDetail = adminBatch.extend({
  payouts: z.array(
    adminPayout.extend({
      affiliate: z.object({ customer: z.object({ email: z.string().nullable() }) }).optional(),
      // the payout method's provider name and masked number, never the account details
      payoutMethod: z.object({ type: z.string(), label: z.string(), masked: z.string() }).nullable(),
    }),
  ),
});

const adminAsset = z.object({
  id: z.string(),
  title: z.string(),
  kind: z.enum(["banner", "image", "copy"]),
  mediaId: z.string().nullable(),
  body: z.string().nullable(),
  productId: z.string().nullable(),
  isActive: z.boolean(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

// Adds each payout's method label and masked number to a batch (the service returns method IDs).
async function withPayoutMethods<T extends { payouts: Array<{ payoutMethodId: string | null }> }>(batch: T) {
  const ids = [...new Set(batch.payouts.map((p) => p.payoutMethodId).filter((x): x is string => !!x))];
  const methods = ids.length
    ? await prisma.affiliatePayoutMethod.findMany({ where: { id: { in: ids } }, select: { id: true, type: true, label: true, masked: true } })
    : [];
  return { ...batch, payouts: batch.payouts.map((p) => ({ ...p, payoutMethod: methods.find((m) => m.id === p.payoutMethodId) ?? null })) };
}

export const adminAffiliateProgramRouter = new ApiRouter("/v1/admin/affiliate-program", "Affiliates")
  .route({
    method: "get",
    path: "/affiliates/:id/payout-methods",
    summary: "An affiliate's payout methods; ?reveal=true shows full details (Owner only, audited)",
    auth: "admin",
    permission: "affiliates.read",
    params: idParam,
    query: z.object({ reveal: z.stringbool().default(false) }),
    // `details` only comes back with ?reveal=true (Owner only)
    response: z.array(
      z.object({
        id: z.string(),
        affiliateId: z.string(),
        type: z.string(),
        label: z.string(),
        masked: z.string(),
        isDefault: z.boolean(),
        createdAt: z.date(),
        details: z.record(z.string(), z.string()).optional(),
      }),
    ),
    handler: ({ actor, params, query }) => growth.adminPayoutMethods(actor!, params.id, query.reveal),
  })
  .route({
    method: "post",
    path: "/affiliates/:id/coupon-codes",
    summary: "Create a coupon code for an affiliate on a CODE promotion",
    auth: "admin",
    permission: "affiliates.manage",
    params: idParam,
    body: z.object({ promotionId: z.string(), code: z.string().min(3).max(40), usageLimit: z.number().int().positive().nullish() }),
    handler: ({ actor, params, body }) => growth.createCouponCode(actor!, params.id, body),
  })
  .route({
    method: "get",
    path: "/fraud-flags",
    summary: "Fraud review queue",
    auth: "admin",
    permission: "affiliates.read",
    query: cursorQuery.extend({ status: z.enum(["OPEN", "DISMISSED", "CONFIRMED"]).optional(), affiliateId: z.string().optional() }),
    response: z.object({
      items: z.array(
        adminFraudFlag.extend({
          affiliate: z.object({
            status: z.enum(["PENDING", "ACTIVE", "SUSPENDED", "REJECTED", "CLOSED"]),
            customer: z.object({ email: z.string().nullable() }),
          }),
        }),
      ),
      nextCursor: z.string().nullable(),
    }),
    handler: ({ query }) => growth.listFlags(query),
  })
  .route({
    method: "post",
    path: "/affiliates/:id/fraud-flags",
    summary: "Flag an affiliate by hand (e.g. coupon code leaked to a coupon site)",
    auth: "admin",
    permission: "affiliates.manage",
    params: idParam,
    body: z.object({ kind: z.enum(["COUPON_LEAK", "OTHER"]), note: z.string().min(3).max(1000), orderId: z.string().optional() }),
    response: adminFraudFlag,
    handler: ({ actor, params, body }) => growth.manualFlag(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/fraud-flags/:id/resolve",
    summary: "Dismiss or confirm a flag (optionally suspending the affiliate)",
    auth: "admin",
    permission: "affiliates.manage",
    params: idParam,
    status: 200,
    body: z.object({ status: z.enum(["DISMISSED", "CONFIRMED"]), note: z.string().max(1000).optional(), suspend: z.boolean().default(false) }),
    response: adminFraudFlag,
    handler: ({ actor, params, body }) => growth.resolveFlag(actor!, params.id, body),
  })
  .route({
    method: "get",
    path: "/payout-batches",
    summary: "Payout batches",
    auth: "admin",
    permission: "affiliates.read",
    query: cursorQuery,
    response: z.object({ items: z.array(adminBatch.extend({ payoutCount: z.number().int() })), nextCursor: z.string().nullable() }),
    handler: async ({ query }) => {
      const page = await growth.listBatches(query);
      const counts = page.items.length
        ? await prisma.affiliatePayout.groupBy({ by: ["batchId"], where: { batchId: { in: page.items.map((b) => b.id) } }, _count: { _all: true } })
        : [];
      return { ...page, items: page.items.map((b) => ({ ...b, payoutCount: counts.find((c) => c.batchId === b.id)?._count._all ?? 0 })) };
    },
  })
  .route({
    method: "post",
    path: "/payout-batches",
    summary: "Prepare a batch: one payout per affiliate with a payable cash balance",
    auth: "admin",
    permission: "affiliates.payouts.prepare",
    body: z.object({ currency: currencyCode }),
    response: adminBatchDetail,
    handler: async ({ actor, body }) => withPayoutMethods(await growth.prepareBatch(actor!, body.currency)),
  })
  .route({
    method: "get",
    path: "/payout-batches/:id",
    summary: "A batch with its payouts",
    auth: "admin",
    permission: "affiliates.read",
    params: idParam,
    response: adminBatchDetail,
    handler: async ({ params }) => withPayoutMethods(await growth.getBatch(params.id)),
  })
  .route({
    method: "post",
    path: "/payout-batches/:id/approve",
    summary: "Approve a batch (Owner)",
    auth: "admin",
    permission: "affiliates.payouts.approve",
    params: idParam,
    status: 200,
    response: adminBatchDetail,
    handler: async ({ actor, params }) => withPayoutMethods(await growth.approveBatch(actor!, params.id)),
  })
  .route({
    method: "post",
    path: "/payout-batches/:id/paid",
    summary: "Record payments with references ({ payoutId: reference })",
    auth: "admin",
    permission: "affiliates.payouts.approve",
    params: idParam,
    status: 200,
    body: z.object({ references: z.record(z.string(), z.string().min(1).max(200)) }),
    response: adminBatchDetail,
    handler: async ({ actor, params, body }) => withPayoutMethods(await growth.markBatchPaid(actor!, params.id, body.references)),
  })
  .route({
    method: "post",
    path: "/payout-batches/:id/cancel",
    summary: "Cancel a batch; its earnings return to the approved balance",
    auth: "admin",
    permission: "affiliates.payouts.prepare",
    params: idParam,
    status: 200,
    response: adminBatchDetail,
    handler: async ({ actor, params }) => withPayoutMethods(await growth.cancelBatch(actor!, params.id)),
  })
  .route({
    method: "get",
    path: "/payout-batches/:id/export",
    summary: "CSV for bank or wallet upload (full account details for the Owner only)",
    auth: "admin",
    permission: "affiliates.payouts.prepare",
    params: idParam,
    handler: async ({ actor, params, res }) => {
      const csv = await growth.exportBatch(actor!, params.id);
      res.status(200).type("text/csv").setHeader("content-disposition", `attachment; filename="payout-batch-${params.id}.csv"`);
      res.send(csv);
    },
  })
  .route({
    method: "post",
    path: "/payouts/:id/send",
    summary: "Send an approved (or failed) payout through a payout provider",
    auth: "admin",
    permission: "affiliates.payouts.approve",
    params: idParam,
    status: 200,
    body: z.object({ provider: z.string().default("manual") }),
    response: adminPayout,
    handler: ({ actor, params, body }) => growth.sendPayout(actor!, params.id, body.provider),
  })
  .route({
    method: "get",
    path: "/assets",
    summary: "Marketing assets",
    auth: "admin",
    permission: "affiliates.read",
    response: z.array(
      adminAsset.extend({
        media: z.object({ id: z.string(), url: z.string(), width: z.number().int().nullable(), height: z.number().int().nullable() }).nullable(),
      }),
    ),
    handler: () => growth.listAssets(false),
  })
  .route({
    method: "post",
    path: "/assets",
    summary: "Create a marketing asset",
    auth: "admin",
    permission: "affiliates.assets.write",
    body: growth.assetInput,
    response: adminAsset,
    handler: ({ actor, body }) => growth.saveAsset(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/assets/:id",
    summary: "Update a marketing asset",
    auth: "admin",
    permission: "affiliates.assets.write",
    params: idParam,
    body: growth.assetInput,
    response: adminAsset,
    handler: ({ actor, params, body }) => growth.saveAsset(actor!, params.id, body),
  })
  .route({
    method: "delete",
    path: "/assets/:id",
    summary: "Delete a marketing asset (affiliates' existing tracked links keep working; its analytics stop showing)",
    auth: "admin",
    permission: "affiliates.assets.write",
    params: idParam,
    handler: ({ actor, params }) =>
      prisma.$transaction(async (tx) => {
        const before = await tx.affiliateAsset.findUnique({ where: { id: params.id } });
        if (!before) throw notFound("Asset");
        await tx.affiliateAsset.delete({ where: { id: params.id } });
        await recordAudit(tx, actor!, { action: "affiliate.asset_deleted", entityType: "AffiliateAsset", entityId: params.id, before });
      }),
  })
  .route({
    method: "get",
    path: "/assets-analytics",
    summary: "Asset downloads, clicks, conversions and revenue across affiliates",
    auth: "admin",
    permission: "affiliates.read",
    query: range,
    response: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        kind: z.string(),
        downloads: z.number().int(),
        clicks: z.number().int(),
        conversions: z.number().int(),
        conversionRate: z.number(),
        revenueMinor: z.number().int(),
      }),
    ),
    handler: ({ query }) => growth.assetAnalytics(query),
  });

export const payoutWebhooksRouter = new ApiRouter("/v1/webhooks/payouts", "Webhooks").route({
  method: "post",
  path: "/:provider",
  summary: "Payout provider callback (signature-verified, idempotent)",
  auth: "public",
  params: z.object({ provider: z.string() }),
  status: 200,
  response: z.object({ received: z.literal(true) }),
  handler: async ({ params, req }) => {
    await growth.applyPayoutWebhook(params.provider, req);
    return { received: true as const };
  },
});
