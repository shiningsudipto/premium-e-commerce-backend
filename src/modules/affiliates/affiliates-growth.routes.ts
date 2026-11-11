import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { currencyCode } from "../../core/money.js";
import { cursorQuery } from "../../core/pagination.js";
import * as growth from "./affiliates-growth.service.js";
import { requireActiveAffiliate } from "./affiliates.service.js";

const FLAG = "affiliates";

const range = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }).transform((r) => {
  const to = r.to ?? new Date();
  return { from: r.from ?? new Date(to.getTime() - 30 * 86400_000), to };
});

// ── Affiliate dashboard additions (/v1/affiliate) ────────────────────────────

export const affiliateGrowthRouter = new ApiRouter("/v1/affiliate", "Affiliate dashboard")
  .route({
    method: "get",
    path: "/payout-methods",
    summary: "Payout methods (account numbers masked)",
    auth: "customer",
    permission: "affiliate.payout_methods.write",
    flag: FLAG,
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
    handler: async ({ actor, body }) => growth.addPayoutMethod((await requireActiveAffiliate(actor)).id, body),
  })
  .route({
    method: "delete",
    path: "/payout-methods/:id",
    summary: "Remove a payout method",
    auth: "customer",
    permission: "affiliate.payout_methods.write",
    flag: FLAG,
    params: idParam,
    handler: async ({ actor, params }) => growth.removePayoutMethod((await requireActiveAffiliate(actor)).id, params.id),
  })
  .route({
    method: "post",
    path: "/payouts/request",
    summary: "Ask for a payout of the approved balance (only when the payout schedule is on request)",
    auth: "customer",
    permission: "affiliate.payouts.request",
    flag: FLAG,
    rateLimit: "payouts",
    handler: async ({ actor }) => growth.requestPayout(actor!, (await requireActiveAffiliate(actor)).id),
  })
  .route({
    method: "get",
    path: "/coupon-codes",
    summary: "Coupon codes linked to you; using one credits you with the order",
    auth: "customer",
    permission: "affiliate.links.create",
    flag: FLAG,
    handler: async ({ actor }) => growth.affiliateCouponCodes((await requireActiveAffiliate(actor)).id),
  })
  .route({
    method: "get",
    path: "/assets",
    summary: "Marketing assets: banners, product images and copy",
    auth: "customer",
    permission: "affiliate.assets.read",
    flag: FLAG,
    handler: async ({ actor }) => {
      await requireActiveAffiliate(actor);
      return growth.listAssets(true);
    },
  })
  .route({
    method: "post",
    path: "/assets/:id/download",
    summary: "Get an asset with a tracked link (counts the download)",
    auth: "customer",
    permission: "affiliate.assets.read",
    flag: FLAG,
    params: idParam,
    status: 200,
    handler: async ({ actor, params }) => {
      const profile = await requireActiveAffiliate(actor);
      const code = profile.links.find((l) => l.isDefault)?.code ?? profile.links[0]?.code ?? "";
      return growth.downloadAsset(profile.id, code, params.id);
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
    handler: async ({ actor, query }) => growth.assetAnalytics(query, (await requireActiveAffiliate(actor)).id),
  });

// ── Admin: payouts, fraud, assets, coupon codes ──────────────────────────────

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
    handler: ({ actor, params, body }) => growth.resolveFlag(actor!, params.id, body),
  })
  .route({
    method: "get",
    path: "/payout-batches",
    summary: "Payout batches",
    auth: "admin",
    permission: "affiliates.read",
    query: cursorQuery,
    handler: ({ query }) => growth.listBatches(query),
  })
  .route({
    method: "post",
    path: "/payout-batches",
    summary: "Prepare a batch: one payout per affiliate with a payable cash balance",
    auth: "admin",
    permission: "affiliates.payouts.prepare",
    body: z.object({ currency: currencyCode }),
    handler: ({ actor, body }) => growth.prepareBatch(actor!, body.currency),
  })
  .route({
    method: "get",
    path: "/payout-batches/:id",
    summary: "A batch with its payouts",
    auth: "admin",
    permission: "affiliates.read",
    params: idParam,
    handler: ({ params }) => growth.getBatch(params.id),
  })
  .route({
    method: "post",
    path: "/payout-batches/:id/approve",
    summary: "Approve a batch (Owner)",
    auth: "admin",
    permission: "affiliates.payouts.approve",
    params: idParam,
    status: 200,
    handler: ({ actor, params }) => growth.approveBatch(actor!, params.id),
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
    handler: ({ actor, params, body }) => growth.markBatchPaid(actor!, params.id, body.references),
  })
  .route({
    method: "post",
    path: "/payout-batches/:id/cancel",
    summary: "Cancel a batch; its earnings return to the approved balance",
    auth: "admin",
    permission: "affiliates.payouts.prepare",
    params: idParam,
    status: 200,
    handler: ({ actor, params }) => growth.cancelBatch(actor!, params.id),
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
    handler: ({ actor, params, body }) => growth.sendPayout(actor!, params.id, body.provider),
  })
  .route({ method: "get", path: "/assets", summary: "Marketing assets", auth: "admin", permission: "affiliates.read", handler: () => growth.listAssets(false) })
  .route({
    method: "post",
    path: "/assets",
    summary: "Create a marketing asset",
    auth: "admin",
    permission: "affiliates.assets.write",
    body: growth.assetInput,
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
    handler: ({ actor, params, body }) => growth.saveAsset(actor!, params.id, body),
  })
  .route({
    method: "get",
    path: "/assets-analytics",
    summary: "Asset downloads, clicks, conversions and revenue across affiliates",
    auth: "admin",
    permission: "affiliates.read",
    query: range,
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
