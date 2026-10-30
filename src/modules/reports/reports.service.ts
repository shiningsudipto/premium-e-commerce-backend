import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { mongoReady } from "../../mongo/connection.js";
import { AnalyticsEventModel, SearchLogModel } from "../../mongo/models.js";

// Reports (spec §6.12) are read queries over Postgres; search reports read Mongo. As data
// grows these move to a read replica or materialized views without changing the endpoints.

export type Range = { from: Date; to: Date; currency?: string };
export type Interval = "day" | "week" | "month";

const sql = Prisma.sql;
const n = (v: bigint | number | null | undefined) => Number(v ?? 0);
const counted = sql`o."status" NOT IN ('CANCELLED', 'DRAFT')`;
const currencyFilter = (r: Range) => (r.currency ? sql`AND o."currency" = ${r.currency}` : Prisma.empty);

export async function sales(r: Range, interval: Interval) {
  const unit = Prisma.raw(`'${interval}'`);
  const rows = await prisma.$queryRaw<Array<{ period: Date; orders: bigint; gross: bigint; discounts: bigint; shipping: bigint; tax: bigint; net: bigint }>>`
    SELECT date_trunc(${unit}, o."placedAt") AS "period", COUNT(*) AS "orders",
           SUM(o."subtotalMinor") AS "gross", SUM(o."discountMinor") AS "discounts", SUM(o."shippingMinor") AS "shipping",
           SUM(o."taxMinor") AS "tax", SUM(o."totalMinor") AS "net"
    FROM "Order" o
    WHERE ${counted} AND o."placedAt" BETWEEN ${r.from} AND ${r.to} ${currencyFilter(r)}
    GROUP BY 1 ORDER BY 1`;
  const refunds = await prisma.$queryRaw<Array<{ period: Date; refunds: bigint }>>`
    SELECT date_trunc(${unit}, f."createdAt") AS "period", SUM(f."amountMinor") AS "refunds"
    FROM "Refund" f JOIN "Order" o ON o."id" = f."orderId"
    WHERE f."createdAt" BETWEEN ${r.from} AND ${r.to} ${currencyFilter(r)}
    GROUP BY 1`;
  const refundBy = new Map(refunds.map((x) => [x.period.toISOString(), n(x.refunds)]));
  const series = rows.map((x) => ({
    period: x.period.toISOString(),
    orders: n(x.orders),
    grossMinor: n(x.gross),
    discountsMinor: n(x.discounts),
    shippingMinor: n(x.shipping),
    taxMinor: n(x.tax),
    netMinor: n(x.net),
    refundsMinor: refundBy.get(x.period.toISOString()) ?? 0,
    averageOrderMinor: n(x.orders) ? Math.round(n(x.net) / n(x.orders)) : 0,
  }));
  const sum = (k: keyof (typeof series)[number]) => series.reduce((s, x) => s + (x[k] as number), 0);
  const orders = sum("orders");
  return {
    series,
    totals: {
      orders,
      grossMinor: sum("grossMinor"),
      discountsMinor: sum("discountsMinor"),
      shippingMinor: sum("shippingMinor"),
      taxMinor: sum("taxMinor"),
      netMinor: sum("netMinor"),
      refundsMinor: [...refundBy.values()].reduce((s, v) => s + v, 0),
      averageOrderMinor: orders ? Math.round(sum("netMinor") / orders) : 0,
    },
  };
}

export async function products(r: Range, limit: number) {
  const rows = await prisma.$queryRaw<Array<{ productId: string; title: string; units: bigint; revenue: bigint; cost: bigint | null; refunded: bigint }>>`
    SELECT l."productId", MAX(l."titleSnapshot") AS "title", SUM(l."quantity") AS "units", SUM(l."totalMinor") AS "revenue",
           SUM(l."costMinor" * l."quantity") AS "cost", SUM(l."refundedQuantity") AS "refunded"
    FROM "OrderLine" l JOIN "Order" o ON o."id" = l."orderId"
    WHERE ${counted} AND o."placedAt" BETWEEN ${r.from} AND ${r.to} ${currencyFilter(r)}
    GROUP BY l."productId" ORDER BY "revenue" DESC LIMIT ${limit}`;
  return rows.map((x) => ({
    productId: x.productId,
    title: x.title,
    units: n(x.units),
    revenueMinor: n(x.revenue),
    // margin needs a cost on every line; null when any is missing
    marginMinor: x.cost === null ? null : n(x.revenue) - n(x.cost),
    unitsRefunded: n(x.refunded),
  }));
}

export async function customers(r: Range, interval: Interval) {
  const unit = Prisma.raw(`'${interval}'`);
  const rows = await prisma.$queryRaw<Array<{ period: Date; newCustomers: bigint; returningOrders: bigint; firstOrders: bigint }>>`
    WITH firsts AS (
      SELECT o."email", MIN(o."placedAt") AS "first" FROM "Order" o WHERE ${counted} GROUP BY o."email"
    )
    SELECT date_trunc(${unit}, o."placedAt") AS "period",
           COUNT(DISTINCT o."email") FILTER (WHERE o."placedAt" = f."first") AS "newCustomers",
           COUNT(*) FILTER (WHERE o."placedAt" > f."first") AS "returningOrders",
           COUNT(*) FILTER (WHERE o."placedAt" = f."first") AS "firstOrders"
    FROM "Order" o JOIN firsts f ON f."email" = o."email"
    WHERE ${counted} AND o."placedAt" BETWEEN ${r.from} AND ${r.to} ${currencyFilter(r)}
    GROUP BY 1 ORDER BY 1`;
  const top = await prisma.$queryRaw<Array<{ customerId: string; orders: bigint; spent: bigint }>>`
    SELECT o."customerId", COUNT(*) AS "orders", SUM(o."totalMinor") AS "spent"
    FROM "Order" o WHERE ${counted} AND o."customerId" IS NOT NULL AND o."placedAt" BETWEEN ${r.from} AND ${r.to} ${currencyFilter(r)}
    GROUP BY 1 ORDER BY "spent" DESC LIMIT 20`;
  const people = await prisma.customer.findMany({
    where: { id: { in: top.map((t) => t.customerId) } },
    select: { id: true, email: true, firstName: true, lastName: true },
  });
  return {
    series: rows.map((x) => ({
      period: x.period.toISOString(),
      newCustomers: n(x.newCustomers),
      firstOrders: n(x.firstOrders),
      returningOrders: n(x.returningOrders),
    })),
    topCustomers: top.map((t) => ({ ...people.find((p) => p.id === t.customerId), customerId: t.customerId, orders: n(t.orders), spentMinor: n(t.spent) })),
  };
}

export async function promotions(r: Range) {
  const rows = await prisma.$queryRaw<Array<{ promotionId: string; name: string; uses: bigint; discount: bigint; revenue: bigint }>>`
    SELECT p."id" AS "promotionId", p."name", COUNT(DISTINCT x."orderId") AS "uses", SUM(x."discountMinor") AS "discount", SUM(o."totalMinor") AS "revenue"
    FROM "PromotionRedemption" x JOIN "Promotion" p ON p."id" = x."promotionId" JOIN "Order" o ON o."id" = x."orderId"
    WHERE ${counted} AND o."placedAt" BETWEEN ${r.from} AND ${r.to} ${currencyFilter(r)}
    GROUP BY 1, 2 ORDER BY "discount" DESC`;
  return rows.map((x) => ({
    promotionId: x.promotionId,
    name: x.name,
    uses: n(x.uses),
    discountMinor: n(x.discount),
    revenueMinor: n(x.revenue),
    averageOrderMinor: n(x.uses) ? Math.round(n(x.revenue) / n(x.uses)) : 0,
  }));
}

export async function search(r: Range, limit: number) {
  if (!mongoReady()) return { available: false, totalSearches: 0, topQueries: [], zeroResultQueries: [] };
  const match = { kind: "search" as const, occurredAt: { $gte: r.from, $lte: r.to } };
  const group = (extra: Record<string, unknown>) => [
    { $match: { ...match, ...extra } },
    { $group: { _id: "$normalized", searches: { $sum: 1 }, avgResults: { $avg: "$resultCount" } } },
    { $sort: { searches: -1 as const } },
    { $limit: limit },
  ];
  const [total, top, zero] = await Promise.all([
    SearchLogModel.countDocuments(match),
    SearchLogModel.aggregate<{ _id: string; searches: number; avgResults: number }>(group({})),
    SearchLogModel.aggregate<{ _id: string; searches: number }>(group({ resultCount: 0 })),
  ]);
  return {
    available: true,
    totalSearches: total,
    topQueries: top.map((t) => ({ query: t._id, searches: t.searches, averageResults: Math.round(t.avgResults) })),
    zeroResultQueries: zero.map((z) => ({ query: z._id, searches: z.searches })),
  };
}

// Spec §6.12 affiliate reports: clicks, conversions, revenue, earnings, refund rate on
// attributed orders, payout history and outstanding liability (approved, unpaid).
export async function affiliates(r: Range) {
  const [rows, liability] = await Promise.all([
    prisma.$queryRaw<Array<{ affiliateId: string; email: string | null; clicks: bigint; orders: bigint; refunded: bigint; revenue: bigint; earned: bigint }>>`
      SELECT a."id" AS "affiliateId", c."email",
        (SELECT COALESCE(SUM(d."clicks"), 0) FROM "AffiliateClickDaily" d WHERE d."affiliateId" = a."id" AND d."day" BETWEEN ${r.from}::date AND ${r.to}::date) AS "clicks",
        (SELECT COUNT(*) FROM "Order" o WHERE o."affiliateId" = a."id" AND ${counted} AND o."placedAt" BETWEEN ${r.from} AND ${r.to}) AS "orders",
        (SELECT COUNT(DISTINCT o."id") FROM "Order" o JOIN "Refund" f ON f."orderId" = o."id" WHERE o."affiliateId" = a."id" AND o."placedAt" BETWEEN ${r.from} AND ${r.to}) AS "refunded",
        (SELECT COALESCE(SUM(o."subtotalMinor" - o."discountMinor"), 0) FROM "Order" o WHERE o."affiliateId" = a."id" AND ${counted} AND o."placedAt" BETWEEN ${r.from} AND ${r.to}) AS "revenue",
        (SELECT COALESCE(SUM(e."amountMinor"), 0) FROM "AffiliateEarning" e WHERE e."affiliateId" = a."id" AND e."status" <> 'REVERSED' AND e."createdAt" BETWEEN ${r.from} AND ${r.to}) AS "earned"
      FROM "AffiliateProfile" a JOIN "Customer" c ON c."id" = a."customerId"
      WHERE a."status" <> 'PENDING'
      ORDER BY "revenue" DESC`,
    prisma.affiliateEarning.aggregate({ where: { status: "APPROVED", rewardType: "CASH" }, _sum: { amountMinor: true } }),
  ]);
  return {
    outstandingLiabilityMinor: liability._sum.amountMinor ?? 0,
    affiliates: rows.map((x) => ({
      affiliateId: x.affiliateId,
      email: x.email,
      clicks: n(x.clicks),
      conversions: n(x.orders),
      conversionRate: n(x.clicks) ? n(x.orders) / n(x.clicks) : 0,
      revenueMinor: n(x.revenue),
      earningsMinor: n(x.earned),
      refundRate: n(x.orders) ? n(x.refunded) / n(x.orders) : 0,
    })),
  };
}

// Funnel (spec §6.12): distinct visitors per step from the analytics beacon (Mongo), orders
// from Postgres. Steps a visitor skipped still count where they were seen.
export async function funnel(r: Range) {
  const steps = ["page_view", "product_view", "add_to_cart", "checkout_started"] as const;
  const counts = mongoReady()
    ? await AnalyticsEventModel.aggregate<{ _id: string; visitors: number }>([
        { $match: { type: { $in: [...steps] }, occurredAt: { $gte: r.from, $lte: r.to } } },
        { $group: { _id: { type: "$type", visitor: "$visitorId" } } },
        { $group: { _id: "$_id.type", visitors: { $sum: 1 } } },
      ])
    : [];
  const orders = await prisma.order.count({ where: { placedAt: { gte: r.from, lte: r.to }, status: { notIn: ["CANCELLED", "DRAFT"] } } });
  const rows = steps.map((s) => ({ step: s as string, visitors: counts.find((c) => c._id === s)?.visitors ?? 0 }));
  rows.push({ step: "order_placed", visitors: orders });
  const top = rows[0]!.visitors;
  return { available: mongoReady(), steps: rows.map((row) => ({ ...row, ofFirstStep: top ? row.visitors / top : null })) };
}
