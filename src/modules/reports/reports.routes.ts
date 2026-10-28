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
    handler: async ({ query, res }) => {
      const data = await reports.affiliates(query);
      return respond(res, query.format, "affiliates", data, () => data.affiliates);
    },
  });
