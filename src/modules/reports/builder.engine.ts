import { z } from "zod";

// Custom report builder (spec §6.12), pure part: report definitions and the whitelisted
// dimensions and metrics per source. Only names from these maps reach SQL, so a saved report
// can't inject anything.

export const SOURCES = {
  orders: {
    table: `"Order" o`,
    dateColumn: `o."placedAt"`,
    baseWhere: `o."status" NOT IN ('CANCELLED', 'DRAFT')`,
    dimensions: {
      day: `date_trunc('day', o."placedAt")`,
      week: `date_trunc('week', o."placedAt")`,
      month: `date_trunc('month', o."placedAt")`,
      status: `o."status"::text`,
      currency: `o."currency"`,
      country: `o."shippingAddress" ->> 'country'`,
      channel: `(SELECT c."handle" FROM "Channel" c WHERE c."id" = o."channelId")`,
      market: `(SELECT m."handle" FROM "Market" m WHERE m."id" = o."marketId")`,
      payment_provider: `(SELECT p."provider" FROM "Payment" p WHERE p."orderId" = o."id" ORDER BY p."createdAt" LIMIT 1)`,
      affiliate: `o."affiliateId"`,
    },
    metrics: {
      orders: `COUNT(*)`,
      customers: `COUNT(DISTINCT o."email")`,
      gross: `SUM(o."subtotalMinor")`,
      discounts: `SUM(o."discountMinor")`,
      shipping: `SUM(o."shippingMinor")`,
      tax: `SUM(o."taxMinor")`,
      net: `SUM(o."totalMinor")`,
      aov: `ROUND(AVG(o."totalMinor"))`,
    },
    filters: { status: `o."status"::text`, currency: `o."currency"`, country: `o."shippingAddress" ->> 'country'`, affiliate: `o."affiliateId"` },
  },
  order_lines: {
    table: `"OrderLine" l JOIN "Order" o ON o."id" = l."orderId" LEFT JOIN "Product" pr ON pr."id" = l."productId"`,
    dateColumn: `o."placedAt"`,
    baseWhere: `o."status" NOT IN ('CANCELLED', 'DRAFT')`,
    dimensions: {
      day: `date_trunc('day', o."placedAt")`,
      week: `date_trunc('week', o."placedAt")`,
      month: `date_trunc('month', o."placedAt")`,
      product: `l."titleSnapshot"`,
      sku: `l."skuSnapshot"`,
      vendor: `pr."vendor"`,
      currency: `o."currency"`,
    },
    metrics: {
      units: `SUM(l."quantity")`,
      revenue: `SUM(l."totalMinor")`,
      cost: `SUM(l."costMinor" * l."quantity")`,
      margin: `SUM(l."totalMinor") - SUM(l."costMinor" * l."quantity")`,
      orders: `COUNT(DISTINCT l."orderId")`,
      refunded_units: `SUM(l."refundedQuantity")`,
    },
    filters: { currency: `o."currency"`, vendor: `pr."vendor"`, sku: `l."skuSnapshot"` },
  },
  customers: {
    table: `"Customer" cu LEFT JOIN LATERAL (SELECT COUNT(*) AS n, COALESCE(SUM(o."totalMinor"), 0) AS spent FROM "Order" o WHERE o."customerId" = cu."id" AND o."status" NOT IN ('CANCELLED', 'DRAFT')) s ON true`,
    dateColumn: `cu."createdAt"`,
    baseWhere: `cu."anonymizedAt" IS NULL`,
    dimensions: {
      signup_day: `date_trunc('day', cu."createdAt")`,
      signup_month: `date_trunc('month', cu."createdAt")`,
      group: `(SELECT g."handle" FROM "CustomerGroup" g WHERE g."id" = cu."groupId")`,
      accepts_marketing: `cu."acceptsMarketing"::text`,
      has_account: `(cu."passwordHash" IS NOT NULL)::text`,
    },
    metrics: {
      customers: `COUNT(*)`,
      with_orders: `COUNT(*) FILTER (WHERE s.n > 0)`,
      total_spent: `SUM(s.spent)`,
      avg_spent: `ROUND(AVG(s.spent))`,
    },
    filters: { accepts_marketing: `cu."acceptsMarketing"::text` },
  },
} as const;

export type Source = keyof typeof SOURCES;

export const reportDefinition = z
  .object({
    source: z.enum(["orders", "order_lines", "customers"]),
    dimensions: z.array(z.string()).max(3).default([]),
    metrics: z.array(z.string()).min(1).max(8),
    filters: z
      .array(z.object({ field: z.string(), op: z.enum(["eq", "in"]), value: z.union([z.string(), z.array(z.string())]) }))
      .max(10)
      .default([]),
    // relative window; the run can override with explicit from/to
    lastDays: z.number().int().min(1).max(730).default(30),
    sort: z.object({ by: z.string(), dir: z.enum(["asc", "desc"]).default("desc") }).optional(),
    limit: z.number().int().min(1).max(5000).default(500),
  })
  .superRefine((d, ctx) => {
    const src = SOURCES[d.source];
    for (const dim of d.dimensions)
      if (!(dim in src.dimensions)) ctx.addIssue({ code: "custom", message: `Unknown dimension ${dim} for ${d.source}`, path: ["dimensions"] });
    for (const m of d.metrics) if (!(m in src.metrics)) ctx.addIssue({ code: "custom", message: `Unknown metric ${m} for ${d.source}`, path: ["metrics"] });
    for (const f of d.filters)
      if (!(f.field in src.filters)) ctx.addIssue({ code: "custom", message: `Unknown filter ${f.field} for ${d.source}`, path: ["filters"] });
    if (d.sort && ![...d.dimensions, ...d.metrics].includes(d.sort.by))
      ctx.addIssue({ code: "custom", message: "Sort by one of the chosen dimensions or metrics", path: ["sort"] });
  });

export type ReportDefinition = z.infer<typeof reportDefinition>;

// The catalog the admin builder UI shows.
export function builderCatalog() {
  return Object.fromEntries(
    Object.entries(SOURCES).map(([key, s]) => [
      key,
      { dimensions: Object.keys(s.dimensions), metrics: Object.keys(s.metrics), filters: Object.keys(s.filters) },
    ]),
  );
}
