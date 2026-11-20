import type { Response } from "express";
import { stringify } from "csv-stringify/sync";
import { z } from "zod";
import { DomainError } from "../../core/errors.js";
import { ApiRouter } from "../../core/http.js";
import { currencyCode } from "../../core/money.js";
import { hasPermission } from "../../core/permissions.js";
import { SIGNALS } from "./activity.engine.js";
import { productActivity, productActivityCustomers } from "./activity.service.js";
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

const activityQuery = z
  .object({
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    q: z.string().max(100).optional(),
    categoryId: z.string().max(60).optional(),
    collectionId: z.string().max(60).optional(),
    signal: z.enum(SIGNALS as [string, ...string[]]).optional(),
    minViews: z.coerce.number().int().min(0).max(100000).default(0),
    sort: z.enum(["views", "viewers", "adds", "addRate", "unitsSold"]).default("views"),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    format: z.enum(["json", "csv"]).default("json"),
  })
  .transform((q) => {
    const to = q.to ?? new Date();
    return { ...q, to, from: q.from ?? new Date(to.getTime() - 30 * 86400_000) };
  });

const activityItem = z.object({
  productId: z.string(),
  title: z.string(),
  handle: z.string(),
  status: z.string(),
  imageUrl: z.string().nullable(),
  views: int,
  viewers: int,
  adds: int,
  adders: int,
  addedUnits: int,
  // distinct signed-in shoppers who viewed or added it
  customers: int,
  unitsSold: int,
  available: int.nullable(),
  addRate: z.number().nullable(),
  signals: z.array(z.enum(SIGNALS as [string, ...string[]])),
});
const activityReport = z.object({
  // tracking switched on in Settings; MongoDB reachable for the event data
  enabled: z.boolean(),
  available: z.boolean(),
  totals: z.object({ views: int, viewers: int, adds: int, adders: int, unitsSold: int, addRate: z.number().nullable() }),
  // products matching the filters, before the limit
  matched: int,
  items: z.array(activityItem),
});

const activityCustomers = z.object({
  available: z.boolean(),
  items: z.array(
    z.object({
      customerId: z.string(),
      name: z.string().nullable(),
      email: z.string().nullable(),
      phone: z.string().nullable(),
      deleted: z.boolean(),
      views: int,
      adds: int,
      addedUnits: int,
      lastAt: z.date(),
    }),
  ),
});

export const reportsRouter = new ApiRouter("/v1/admin/reports", "Reports")
  .route({
    method: "get",
    path: "/product-activity/:productId/customers",
    summary: "Signed-in shoppers who viewed or added a product in the range, with contact details (needs customers.read)",
    auth: "admin",
    params: z.object({ productId: z.string().min(1).max(60) }),
    query: z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }).transform((q) => {
      const to = q.to ?? new Date();
      return { to, from: q.from ?? new Date(to.getTime() - 30 * 86400_000) };
    }),
    response: activityCustomers,
    handler: ({ params, query, actor }) => {
      const perms = actor!.type === "admin" ? actor!.permissions : [];
      if (!hasPermission(perms, "analytics.read") && !hasPermission(perms, "analytics.catalog.read"))
        throw new DomainError("FORBIDDEN", "Missing permission analytics.read");
      // names, emails and phone numbers: customer data permission as well
      if (!hasPermission(perms, "customers.read")) throw new DomainError("FORBIDDEN", "Missing permission customers.read");
      return productActivityCustomers(params.productId, query.from, query.to);
    },
  })
  .route({
    method: "get",
    path: "/product-activity",
    summary: "Product views, add-to-bag and units sold per product, with filters and action hints (Catalog Managers too)",
    auth: "admin",
    query: activityQuery,
    response: activityReport,
    handler: async ({ query, res, actor }) => {
      const perms = actor!.type === "admin" ? actor!.permissions : [];
      if (!hasPermission(perms, "analytics.read") && !hasPermission(perms, "analytics.catalog.read"))
        throw new DomainError("FORBIDDEN", "Missing permission analytics.read");
      const data = await productActivity({ ...query, signal: query.signal as never });
      return respond(res, query.format, "product-activity", data, () =>
        data.items.map((i) => ({
          product: i.title,
          handle: i.handle,
          views: i.views,
          uniqueViewers: i.viewers,
          addsToBag: i.adds,
          uniqueAdders: i.adders,
          unitsAdded: i.addedUnits,
          addRatePercent: i.addRate === null ? "" : Math.round(i.addRate * 1000) / 10,
          unitsSold: i.unitsSold,
          inStock: i.available ?? "",
          hints: i.signals.join(" "),
        })),
      );
    },
  })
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
