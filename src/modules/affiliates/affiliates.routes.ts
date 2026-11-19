import { z } from "zod";
import { idParam, jsonObject } from "../../contracts/common.js";
import { settings } from "../../contracts/settings.js";
import { ApiRouter } from "../../core/http.js";
import { currencyCode } from "../../core/money.js";
import { cursorQuery, pageArgs, pageOf, toPage } from "../../core/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { RULE_SCOPES } from "./affiliates.engine.js";
import * as affiliates from "./affiliates.service.js";

const FLAG = "affiliates";

const range = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }).transform((r) => {
  const to = r.to ?? new Date();
  return { from: r.from ?? new Date(to.getTime() - 30 * 86400_000), to };
});

const link = z.object({
  id: z.string(),
  code: z.string(),
  label: z.string().nullable(),
  targetPath: z.string().nullable(),
  status: z.string(),
  isDefault: z.boolean(),
});

const profile = z.object({
  id: z.string(),
  status: z.enum(["PENDING", "ACTIVE", "SUSPENDED", "REJECTED", "CLOSED"]),
  tier: z.object({ name: z.string(), rewardType: z.string() }).nullable(),
  termsVersion: z.string().nullable(),
  termsAcceptedAt: z.date().nullable(),
  links: z.array(link),
  createdAt: z.date(),
});

// Tier view for the dashboard: name, reward type, the automatic-ladder threshold and the tier's
// own commission rule (if one is active), without the tier's internal settings.
const tierRule = z.object({
  type: z.enum(["percent", "fixed_per_item", "fixed_per_order", "tiered"]),
  percent: z.number().optional(),
  amountMinor: z.number().int().optional(),
  appliesTo: z.enum(["all", "first_order", "returning"]).optional(),
});

const dashboardTier = z.object({
  name: z.string(),
  rewardType: z.enum(["CASH", "STORE_CREDIT", "LOYALTY_POINTS"]),
  minSalesMinor: z.number().int().nullable(),
  commission: tierRule.nullable(),
});

async function tierCommission(tierId: string) {
  const now = new Date();
  const rows = await prisma.affiliateCommissionRule.findMany({
    where: {
      scope: "tier",
      scopeId: tierId,
      isActive: true,
      AND: [{ OR: [{ activeFrom: null }, { activeFrom: { lte: now } }] }, { OR: [{ activeTo: null }, { activeTo: { gt: now } }] }],
    },
    orderBy: [{ priority: "desc" }, { version: "desc" }],
  });
  for (const r of rows) {
    const parsed = tierRule.safeParse(r.rule);
    if (parsed.success) return parsed.data;
  }
  return null;
}

type DashboardProfile = Awaited<ReturnType<typeof affiliates.requireActiveAffiliate>>;

// Mirrors evaluateTiers(): tiers with a sales threshold form the automatic ladder (the highest
// threshold reached wins); tiers assigned by hand outside the ladder are left alone.
async function tierProgress(profile: DashboardProfile) {
  const [ladder, fallback, periodDays, periodSalesMinor] = await Promise.all([
    prisma.affiliateTier.findMany({ where: { minSalesMinor: { not: null } }, orderBy: { minSalesMinor: "asc" } }),
    prisma.affiliateTier.findFirst({ where: { isDefault: true } }),
    settings.get("affiliate.tier_period_days"),
    affiliates.periodSales(profile.id),
  ]);
  const automatic = ladder.length > 0 && (!profile.tierId || profile.tierId === fallback?.id || ladder.some((t) => t.id === profile.tierId));
  const currentMin = profile.tier?.minSalesMinor ?? 0;
  const next = automatic ? ladder.find((t) => t.id !== profile.tierId && t.minSalesMinor! > currentMin) : undefined;
  const [currentRule, nextRule] = await Promise.all([profile.tier ? tierCommission(profile.tier.id) : null, next ? tierCommission(next.id) : null]);
  return {
    current: profile.tier
      ? { name: profile.tier.name, rewardType: profile.tier.rewardType, minSalesMinor: profile.tier.minSalesMinor, commission: currentRule }
      : null,
    automatic,
    periodDays,
    periodSalesMinor,
    next: next ? { name: next.name, rewardType: next.rewardType, minSalesMinor: next.minSalesMinor!, commission: nextRule } : null,
  };
}

// ── Storefront: apply + click beacon ─────────────────────────────────────────

export const storeAffiliateRouter = new ApiRouter("/v1/store/affiliate", "Store affiliate")
  .route({
    method: "post",
    path: "/apply",
    summary: "Apply to become an affiliate (customers; auto-approved on tiers that allow it)",
    auth: "customer",
    permission: "self.affiliate.apply",
    flag: FLAG,
    body: z.object({ application: jsonObject.default({}), acceptTerms: z.boolean() }),
    response: profile,
    handler: ({ actor, body }) => affiliates.apply(actor!, body),
  })
  .route({
    method: "get",
    path: "/status",
    summary: "The signed-in customer's affiliate application or profile status",
    auth: "customer",
    flag: FLAG,
    response: z.object({ profile: profile.nullable(), currentTermsVersion: z.string() }),
    handler: async ({ actor }) => {
      return { profile: await affiliates.getProfileForCustomer(actor!.id!), currentTermsVersion: await settings.get("affiliate.terms_version") };
    },
  })
  .route({
    method: "post",
    path: "/click",
    summary: "Record a referral click (beacon from the storefront when ?ref= is seen)",
    auth: "public",
    flag: FLAG,
    rateLimit: "search",
    status: 202,
    body: z.object({
      code: z.string().min(1).max(60),
      subId: z.string().max(100).nullish(),
      assetId: z.string().max(60).nullish(),
      path: z.string().max(500).nullish(),
    }),
    response: z.object({ valid: z.boolean() }),
    handler: ({ body, req }) => affiliates.recordClick({ ...body, ip: req.ip, userAgent: req.header("user-agent") }),
  });

// ── Affiliate dashboard: /v1/affiliate (spec §7.7) — own data only, no buyer PII ──

export const affiliateDashboardRouter = new ApiRouter("/v1/affiliate", "Affiliate dashboard")
  .route({
    method: "get",
    path: "/me",
    summary: "Profile, tier, codes and whether the current terms are accepted",
    auth: "customer",
    permission: "affiliate.stats.read",
    flag: FLAG,
    response: profile.extend({ termsCurrent: z.boolean() }),
    handler: async ({ actor }) => {
      const p = await affiliates.requireActiveAffiliate(actor, { allowOutdatedTerms: true });
      return { ...p, termsCurrent: p.termsVersion === (await settings.get("affiliate.terms_version")) };
    },
  })
  .route({
    method: "post",
    path: "/terms/accept",
    summary: "Accept the current affiliate terms",
    auth: "customer",
    permission: "affiliate.stats.read",
    flag: FLAG,
    status: 200,
    response: profile,
    handler: async ({ actor }) => {
      await affiliates.requireActiveAffiliate(actor, { allowOutdatedTerms: true });
      return affiliates.acceptTerms(actor!);
    },
  })
  .route({
    method: "get",
    path: "/stats",
    summary: "Clicks, conversions, conversion rate, sales and earnings by status; sub-ID breakdown",
    auth: "customer",
    permission: "affiliate.stats.read",
    flag: FLAG,
    query: range,
    response: z.object({
      clicks: z.number().int(),
      conversions: z.number().int(),
      conversionRate: z.number(),
      salesMinor: z.number().int(),
      // earnings in the range by status (PENDING, APPROVED, PAID, REVERSED)
      earnings: z.record(z.string(), z.number().int()),
      subIds: z.array(z.object({ subId: z.string().nullable(), clicks: z.number().int(), conversions: z.number().int() })),
    }),
    handler: async ({ actor, query }) => affiliates.stats((await affiliates.requireActiveAffiliate(actor)).id, query),
  })
  .route({
    method: "get",
    path: "/balance",
    summary: "Pending, payable, in-payout and paid totals",
    auth: "customer",
    permission: "affiliate.earnings.read",
    flag: FLAG,
    response: z.object({
      currency: z.string().nullable(),
      pendingMinor: z.number().int(),
      // may be negative after reversals
      payableMinor: z.number().int(),
      inPayoutMinor: z.number().int(),
      paidMinor: z.number().int(),
      reversedMinor: z.number().int(),
      // payout rules the dashboard shows next to the balance: the smallest payable amount, and
      // whether the affiliate can ask for a payout (on_request) or payouts are batched by staff
      payoutMinMinor: z.number().int(),
      payoutSchedule: z.enum(["weekly", "monthly", "on_request"]),
    }),
    handler: async ({ actor }) => {
      const { id } = await affiliates.requireActiveAffiliate(actor);
      const [balances, payoutMinMinor, payoutSchedule] = await Promise.all([
        affiliates.balances(id),
        settings.get("affiliate.payout_min_minor"),
        settings.get("affiliate.payout_schedule"),
      ]);
      return { ...balances, payoutMinMinor, payoutSchedule };
    },
  })
  .route({
    method: "get",
    path: "/tier",
    summary: "Current tier, its rewards and commission, and progress towards the next automatic tier",
    auth: "customer",
    permission: "affiliate.stats.read",
    flag: FLAG,
    response: z.object({
      current: dashboardTier.nullable(),
      // false when tiers are assigned by hand only, or the affiliate's tier was set by staff
      automatic: z.boolean(),
      periodDays: z.number().int(),
      // attributed sales over the trailing period (what automatic tier changes look at)
      periodSalesMinor: z.number().int(),
      next: dashboardTier.extend({ minSalesMinor: z.number().int() }).nullable(),
    }),
    handler: async ({ actor }) => tierProgress(await affiliates.requireActiveAffiliate(actor)),
  })
  .route({
    method: "get",
    path: "/links",
    summary: "Referral codes",
    auth: "customer",
    permission: "affiliate.links.create",
    flag: FLAG,
    response: z.array(link),
    handler: async ({ actor }) => (await affiliates.requireActiveAffiliate(actor)).links,
  })
  .route({
    method: "post",
    path: "/links",
    summary: "Request a vanity code (needs staff approval)",
    auth: "customer",
    permission: "affiliate.links.create",
    flag: FLAG,
    body: z.object({ code: z.string(), label: z.string().max(60).optional(), targetPath: z.string().max(500).startsWith("/").optional() }),
    response: link,
    handler: async ({ actor, body }) => affiliates.requestCode(await affiliates.requireActiveAffiliate(actor), body),
  })
  .route({
    method: "get",
    path: "/orders",
    summary: "Attributed orders: date, amount, commission and status — never buyer details",
    auth: "customer",
    permission: "affiliate.stats.read",
    flag: FLAG,
    query: cursorQuery,
    response: z.object({
      items: z.array(
        z.object({
          id: z.string(),
          reference: z.string(),
          placedAt: z.date(),
          orderStatus: z.string(),
          currency: z.string(),
          orderAmountMinor: z.number(),
          subId: z.string().nullable(),
          commissionMinor: z.number(),
          commissionStatus: z.string().nullable(),
        }),
      ),
      nextCursor: z.string().nullable(),
    }),
    handler: async ({ actor, query }) => affiliates.attributedOrders((await affiliates.requireActiveAffiliate(actor)).id, query),
  })
  .route({
    method: "get",
    path: "/earnings",
    summary: "Earnings ledger",
    auth: "customer",
    permission: "affiliate.earnings.read",
    flag: FLAG,
    query: cursorQuery,
    response: z.object({
      items: z.array(
        z.object({
          id: z.string(),
          kind: z.string(),
          status: z.enum(["PENDING", "APPROVED", "PAID", "REVERSED"]),
          rewardType: z.enum(["CASH", "STORE_CREDIT", "LOYALTY_POINTS"]),
          amountMinor: z.number().int(),
          currency: z.string(),
          reason: z.string().nullable(),
          orderId: z.string().nullable(),
          approvableAt: z.date().nullable(),
          payoutId: z.string().nullable(),
          createdAt: z.date(),
        }),
      ),
      nextCursor: z.string().nullable(),
    }),
    handler: async ({ actor, query }) => affiliates.earningsLedger((await affiliates.requireActiveAffiliate(actor)).id, query),
  })
  .route({
    method: "get",
    path: "/payouts",
    summary: "Payout history",
    auth: "customer",
    permission: "affiliate.payouts.read",
    flag: FLAG,
    query: cursorQuery,
    response: z.object({
      items: z.array(
        z.object({
          id: z.string(),
          status: z.enum(["DRAFT", "APPROVED", "PROCESSING", "PAID", "FAILED", "CANCELLED"]),
          amountMinor: z.number().int(),
          currency: z.string(),
          method: z.string().nullable(),
          providerRef: z.string().nullable(),
          paidAt: z.date().nullable(),
          createdAt: z.date(),
        }),
      ),
      nextCursor: z.string().nullable(),
    }),
    handler: async ({ actor, query }) => affiliates.payouts((await affiliates.requireActiveAffiliate(actor)).id, query),
  });

// ── Admin (spec §7.8) ────────────────────────────────────────────────────────

const status = z.enum(["PENDING", "ACTIVE", "SUSPENDED", "REJECTED", "CLOSED"]);
const rewardType = z.enum(["CASH", "STORE_CREDIT", "LOYALTY_POINTS"]);

// Response schemas for the admin screens (they also strip internal columns such as the
// encrypted payout-details pointer).
const adminTier = z.object({
  id: z.string(),
  handle: z.string(),
  name: z.string(),
  rewardType,
  autoApprove: z.boolean(),
  isDefault: z.boolean(),
  position: z.number().int(),
  minSalesMinor: z.number().int().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const adminLink = link.extend({
  affiliateId: z.string(),
  status: z.enum(["ACTIVE", "PENDING_APPROVAL", "DISABLED"]),
  createdAt: z.date(),
});

const adminProfile = z.object({
  id: z.string(),
  customerId: z.string(),
  status,
  tierId: z.string().nullable(),
  tier: adminTier.nullable(),
  application: jsonObject,
  termsVersion: z.string().nullable(),
  termsAcceptedAt: z.date().nullable(),
  customFields: jsonObject,
  notes: z.string().nullable(),
  decidedAt: z.date().nullable(),
  decisionReason: z.string().nullable(),
  version: z.number().int(),
  createdAt: z.date(),
  updatedAt: z.date(),
  customer: z.object({ id: z.string(), email: z.string().nullable(), firstName: z.string().nullable(), lastName: z.string().nullable() }),
  links: z.array(adminLink),
  balances: z.object({
    currency: z.string().nullable(),
    pendingMinor: z.number().int(),
    payableMinor: z.number().int(),
    inPayoutMinor: z.number().int(),
    paidMinor: z.number().int(),
    reversedMinor: z.number().int(),
  }),
  stats: z.object({
    clicks: z.number(),
    conversions: z.number(),
    conversionRate: z.number(),
    salesMinor: z.number().int(),
    earnings: z.record(z.string(), z.number()),
    subIds: z.array(z.object({ subId: z.string().nullable(), clicks: z.number(), conversions: z.number() })),
  }),
});

const adminListItem = z.object({
  id: z.string(),
  customerId: z.string(),
  status,
  tierId: z.string().nullable(),
  tier: z.object({ name: z.string() }).nullable(),
  customer: z.object({ email: z.string().nullable(), firstName: z.string().nullable(), lastName: z.string().nullable() }),
  orderCount: z.number().int(),
  // pending commission, and approved cash not yet in a payout
  pendingMinor: z.number().int(),
  payableMinor: z.number().int(),
  currency: z.string().nullable(),
  decidedAt: z.date().nullable(),
  createdAt: z.date(),
});

const adminEarning = z.object({
  id: z.string(),
  kind: z.enum(["COMMISSION", "ADJUSTMENT", "REVERSAL"]),
  status: z.enum(["PENDING", "APPROVED", "PAID", "REVERSED"]),
  rewardType,
  amountMinor: z.number().int(),
  currency: z.string(),
  reason: z.string().nullable(),
  orderId: z.string().nullable(),
  approvableAt: z.date().nullable(),
  payoutId: z.string().nullable(),
  createdAt: z.date(),
});

const adminPayout = z.object({
  id: z.string(),
  status: z.enum(["DRAFT", "APPROVED", "PROCESSING", "PAID", "FAILED", "CANCELLED"]),
  amountMinor: z.number().int(),
  currency: z.string(),
  method: z.string(),
  providerRef: z.string().nullable(),
  paidAt: z.date().nullable(),
  createdAt: z.date(),
});

const adminRule = z.object({
  id: z.string(),
  scope: z.enum(RULE_SCOPES),
  scopeId: z.string(),
  rule: z.object({
    type: z.enum(["percent", "fixed_per_item", "fixed_per_order", "tiered"]),
    percent: z.number().optional(),
    amountMinor: z.number().int().optional(),
    tiers: z.array(z.object({ minSalesMinor: z.number().int(), percent: z.number() })).optional(),
    appliesTo: z.enum(["all", "first_order", "returning"]).optional(),
  }),
  priority: z.number().int(),
  isActive: z.boolean(),
  version: z.number().int(),
  activeFrom: z.date().nullable(),
  activeTo: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const adminAffiliatesRouter = new ApiRouter("/v1/admin/affiliates", "Affiliates")
  .route({
    method: "get",
    path: "/",
    summary: "List affiliates (filter PENDING for the applications queue; q searches name, email and codes)",
    auth: "admin",
    permission: "affiliates.read",
    query: cursorQuery.extend({ status: status.optional(), tierId: z.string().optional(), q: z.string().trim().max(100).optional() }),
    response: pageOf(adminListItem),
    handler: async ({ query }) => {
      const q = query.q || undefined;
      const rows = await prisma.affiliateProfile.findMany({
        ...pageArgs(query),
        where: {
          status: query.status,
          tierId: query.tierId,
          ...(q
            ? {
                OR: [
                  { customer: { email: { contains: q, mode: "insensitive" as const } } },
                  { customer: { firstName: { contains: q, mode: "insensitive" as const } } },
                  { customer: { lastName: { contains: q, mode: "insensitive" as const } } },
                  { links: { some: { code: { contains: affiliates.normalizeRefCode(q) } } } },
                ],
              }
            : {}),
        },
        include: {
          customer: { select: { email: true, firstName: true, lastName: true } },
          tier: { select: { name: true } },
          _count: { select: { orders: true } },
        },
      });
      const page = toPage(rows, query.limit);
      const ids = page.items.map((r) => r.id);
      const [pending, payable] = ids.length
        ? await Promise.all([
            prisma.affiliateEarning.groupBy({
              by: ["affiliateId", "currency"],
              where: { affiliateId: { in: ids }, status: "PENDING" },
              _sum: { amountMinor: true },
            }),
            prisma.affiliateEarning.groupBy({
              by: ["affiliateId", "currency"],
              where: { affiliateId: { in: ids }, status: "APPROVED", rewardType: "CASH", payoutId: null },
              _sum: { amountMinor: true },
            }),
          ])
        : [[], []];
      const total = (sums: typeof pending, id: string) => sums.filter((s) => s.affiliateId === id).reduce((n, s) => n + (s._sum.amountMinor ?? 0), 0);
      return {
        nextCursor: page.nextCursor,
        items: page.items.map(({ _count, ...r }) => ({
          ...r,
          orderCount: _count.orders,
          pendingMinor: total(pending, r.id),
          payableMinor: total(payable, r.id),
          currency: [...pending, ...payable].find((s) => s.affiliateId === r.id)?.currency ?? null,
        })),
      };
    },
  })
  .route({
    method: "get",
    path: "/:id",
    summary: "Affiliate profile with balances and 30-day stats",
    auth: "admin",
    permission: "affiliates.read",
    params: idParam,
    response: adminProfile,
    handler: ({ params }) => affiliates.adminAffiliate(params.id),
  })
  .route({
    method: "patch",
    path: "/:id",
    summary: "Change tier, notes or custom fields",
    auth: "admin",
    permission: "affiliates.manage",
    params: idParam,
    body: z.object({ version: z.number().int(), tierId: z.string().nullish(), notes: z.string().max(5000).nullish(), customFields: jsonObject.optional() }),
    response: adminProfile,
    handler: ({ actor, params, body }) => affiliates.updateAffiliate(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/:id/status",
    summary: "Approve (ACTIVE), reject, suspend, reactivate or close",
    auth: "admin",
    permission: "affiliates.manage",
    params: idParam,
    status: 200,
    body: z.object({ status, reason: z.string().max(500).optional() }),
    response: adminProfile,
    handler: ({ actor, params, body }) => affiliates.decide(actor!, params.id, body.status, body.reason),
  })
  .route({
    method: "patch",
    path: "/links/:id",
    summary: "Approve or disable a referral code",
    auth: "admin",
    permission: "affiliates.manage",
    params: idParam,
    body: z.object({ status: z.enum(["ACTIVE", "DISABLED"]) }),
    response: adminLink,
    handler: ({ actor, params, body }) => affiliates.setLinkStatus(actor!, params.id, body.status),
  })
  .route({
    method: "get",
    path: "/:id/earnings",
    summary: "Earnings ledger",
    auth: "admin",
    permission: "affiliates.read",
    params: idParam,
    query: cursorQuery,
    response: pageOf(adminEarning),
    handler: ({ params, query }) => affiliates.earningsLedger(params.id, query),
  })
  .route({
    method: "post",
    path: "/:id/adjustments",
    summary: "Bonus, correction or penalty (reason required)",
    auth: "admin",
    permission: "affiliates.earnings.adjust",
    params: idParam,
    body: z.object({
      amountMinor: z
        .number()
        .int()
        .refine((v) => v !== 0),
      currency: currencyCode,
      reason: z.string().min(3).max(500),
    }),
    response: adminEarning,
    handler: ({ actor, params, body }) => affiliates.adjust(actor!, params.id, body),
  })
  .route({
    method: "get",
    path: "/:id/payouts",
    summary: "Payouts",
    auth: "admin",
    permission: "affiliates.read",
    params: idParam,
    query: cursorQuery,
    response: pageOf(adminPayout),
    handler: ({ params, query }) => affiliates.payouts(params.id, query),
  })
  .route({
    method: "post",
    path: "/:id/payouts",
    summary: "Prepare a manual payout of the approved cash balance",
    auth: "admin",
    permission: "affiliates.payouts.prepare",
    params: idParam,
    body: z.object({ method: z.enum(["bank", "mobile_wallet", "manual"]).optional() }),
    response: adminPayout,
    handler: ({ actor, params, body }) => affiliates.preparePayout(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/payouts/:id/approve",
    summary: "Approve a prepared payout (Owner)",
    auth: "admin",
    permission: "affiliates.payouts.approve",
    params: idParam,
    status: 200,
    response: adminPayout,
    handler: ({ actor, params }) => affiliates.movePayout(actor!, params.id, "APPROVED"),
  })
  .route({
    method: "post",
    path: "/payouts/:id/paid",
    summary: "Record that an approved payout was sent (reference required)",
    auth: "admin",
    permission: "affiliates.payouts.approve",
    params: idParam,
    status: 200,
    body: z.object({ reference: z.string().min(1).max(200) }),
    response: adminPayout,
    handler: ({ actor, params, body }) => affiliates.movePayout(actor!, params.id, "PAID", body),
  })
  .route({
    method: "post",
    path: "/payouts/:id/cancel",
    summary: "Cancel a payout; its earnings return to the approved balance",
    auth: "admin",
    permission: "affiliates.payouts.prepare",
    params: idParam,
    status: 200,
    response: adminPayout,
    handler: ({ actor, params }) => affiliates.movePayout(actor!, params.id, "CANCELLED"),
  })
  .route({
    method: "get",
    path: "/config/tiers",
    summary: "List tiers",
    auth: "admin",
    permission: "affiliates.read",
    response: z.array(adminTier),
    handler: () => prisma.affiliateTier.findMany({ orderBy: { position: "asc" } }),
  })
  .route({
    method: "post",
    path: "/config/tiers",
    summary: "Create a tier (reward type and auto-approve per tier, D20)",
    auth: "admin",
    permission: "affiliates.commission.write",
    body: affiliates.tierInput,
    response: adminTier,
    handler: ({ actor, body }) => affiliates.saveTier(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/config/tiers/:id",
    summary: "Update a tier",
    auth: "admin",
    permission: "affiliates.commission.write",
    params: idParam,
    body: affiliates.tierInput,
    response: adminTier,
    handler: ({ actor, params, body }) => affiliates.saveTier(actor!, params.id, body),
  })
  .route({
    method: "get",
    path: "/config/rules",
    summary: "List commission rules",
    auth: "admin",
    permission: "affiliates.read",
    response: z.array(adminRule),
    handler: () => prisma.affiliateCommissionRule.findMany({ orderBy: [{ scope: "asc" }, { priority: "desc" }] }),
  })
  .route({
    method: "post",
    path: "/config/rules",
    summary: "Create a commission rule (program, tier, category, product, affiliate or affiliate_product scope)",
    auth: "admin",
    permission: "affiliates.commission.write",
    body: affiliates.ruleInput,
    response: adminRule,
    handler: ({ actor, body }) => affiliates.saveRule(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/config/rules/:id",
    summary: "Update a commission rule (bumps its version)",
    auth: "admin",
    permission: "affiliates.commission.write",
    params: idParam,
    body: affiliates.ruleInput,
    response: adminRule,
    handler: ({ actor, params, body }) => affiliates.saveRule(actor!, params.id, body),
  });

export const adminAttributionRouter = new ApiRouter("/v1/admin/orders", "Affiliates").route({
  method: "put",
  path: "/:id/attribution",
  summary: "Reassign or remove an order's affiliate attribution (reason required, audited)",
  auth: "admin",
  permission: "affiliates.manage",
  params: idParam,
  status: 200,
  body: z.object({ affiliateId: z.string().nullable(), reason: z.string().min(3).max(500) }),
  response: z.object({ ok: z.literal(true) }),
  handler: async ({ actor, params, body }) => {
    await affiliates.changeAttribution(actor!, params.id, body);
    return { ok: true as const };
  },
});
