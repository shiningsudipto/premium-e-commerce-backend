import type { Response } from "express";
import { stringify } from "csv-stringify/sync";
import { z } from "zod";
import { DomainError } from "../../core/errors.js";
import { ApiRouter } from "../../core/http.js";
import { currencyCode } from "../../core/money.js";
import { hasPermission } from "../../core/permissions.js";
import * as reports from "./reports.service.js";

const range = z
  .object({
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    currency: currencyCode.optional(),
    interval: z.enum(["day", "week", "month"]).default("day"),
    limit: z.coerce.number().int().min(1).max(500).default(50),
    format: z.enum(["json", "csv"]).default("json"),
  })
  .transform((q) => {
    const to = q.to ?? new Date();
    return { ...q, to, from: q.from ?? new Date(to.getTime() - 30 * 86400_000) };
  });

// Response shapes (JSON format). CSV answers bypass these: respond() writes the file itself.
const int = z.number().int();
const salesPoint = z.object({
  orders: int,
  grossMinor: int,
  discountsMinor: int,
  shippingMinor: int,
  taxMinor: int,
  netMinor: int,
  refundsMinor: int,
  averageOrderMinor: int,
});
const salesReport = z.object({ series: z.array(salesPoint.extend({ period: z.string() })), totals: salesPoint });
const productsReport = z.array(
  z.object({ productId: z.string(), title: z.string(), units: int, revenueMinor: int, marginMinor: int.nullable(), unitsRefunded: int }),
);
const customersReport = z.object({
  series: z.array(z.object({ period: z.string(), newCustomers: int, firstOrders: int, returningOrders: int })),
  topCustomers: z.array(
    z.object({
      customerId: z.string(),
      email: z.string().nullable().optional(),
      firstName: z.string().nullable().optional(),
      lastName: z.string().nullable().optional(),
      orders: int,
      spentMinor: int,
    }),
  ),
});
const promotionsReport = z.array(
  z.object({ promotionId: z.string(), name: z.string(), uses: int, discountMinor: int, revenueMinor: int, averageOrderMinor: int }),
);
const searchReport = z.object({
  available: z.boolean(),
  totalSearches: int,
  topQueries: z.array(z.object({ query: z.string(), searches: int, averageResults: int })),
  zeroResultQueries: z.array(z.object({ query: z.string(), searches: int })),
});
const affiliatesReport = z.object({
  outstandingLiabilityMinor: int,
  affiliates: z.array(
    z.object({
      affiliateId: z.string(),
      email: z.string().nullable(),
      clicks: int,
      conversions: int,
      conversionRate: z.number(),
      revenueMinor: int,
      earningsMinor: int,
      refundRate: z.number(),
    }),
  ),
});

// CSV export (spec §6.12): flat rows of the report's main table.
function respond(res: Response, format: "json" | "csv", name: string, data: unknown, rows: () => Array<Record<string, unknown>>) {
  if (format === "json") return data;
  res.status(200).type("text/csv").setHeader("content-disposition", `attachment; filename="${name}.csv"`);
  res.send(stringify(rows(), { header: true }));
  return undefined;
}

export const reportsRouter = new ApiRouter("/v1/admin/reports", "Reports")
  .route({
    method: "get",
    path: "/sales",
    summary: "Orders, gross, discounts, shipping, tax, net, refunds and AOV per period",
    auth: "admin",
    permission: "analytics.read",
    query: range,
    response: salesReport,
    handler: async ({ query, res }) => {
      const data = await reports.sales(query, query.interval);
      return respond(res, query.format, "sales", data, () => data.series);
    },
  })
  .route({
    method: "get",
    path: "/products",
    summary: "Top products by revenue with units, margin and refunds (Catalog Managers too)",
    auth: "admin",
    query: range,
    response: productsReport,
    handler: async ({ query, res, actor }) => {
      const perms = actor!.type === "admin" ? actor!.permissions : [];
      if (!hasPermission(perms, "analytics.read") && !hasPermission(perms, "analytics.catalog.read"))
        throw new DomainError("FORBIDDEN", "Missing permission analytics.read");
      const data = await reports.products(query, query.limit);
      return respond(res, query.format, "products", data, () => data);
    },
  })
  .route({
    method: "get",
    path: "/customers",
    summary: "New vs returning customers per period, and top customers",
    auth: "admin",
    permission: "analytics.read",
    query: range,
    response: customersReport,
    handler: async ({ query, res }) => {
      const data = await reports.customers(query, query.interval);
      return respond(res, query.format, "customers", data, () => data.series);
    },
  })
  .route({
    method: "get",
    path: "/promotions",
    summary: "Uses, discount cost and revenue per promotion",
    auth: "admin",
    permission: "analytics.read",
    query: range,
    response: promotionsReport,
    handler: async ({ query, res }) => {
      const data = await reports.promotions(query);
      return respond(res, query.format, "promotions", data, () => data);
    },
  })
  .route({
    method: "get",
    path: "/search",
    summary: "Top queries and zero-result queries (from MongoDB search logs)",
    auth: "admin",
    permission: "analytics.read",
    query: range,
    response: searchReport,
    handler: async ({ query, res }) => {
      const data = await reports.search(query, query.limit);
      return respond(res, query.format, "search", data, () => data.topQueries);
    },
  })
  .route({
    method: "get",
    path: "/affiliates",
    summary: "Per-affiliate clicks, conversions, revenue, earnings, refund rate; outstanding liability",
    auth: "admin",
    permission: "affiliates.read",
    query: range,
    response: affiliatesReport,
    handler: async ({ query, res }) => {
      const data = await reports.affiliates(query);
      return respond(res, query.format, "affiliates", data, () => data.affiliates);
    },
  });
