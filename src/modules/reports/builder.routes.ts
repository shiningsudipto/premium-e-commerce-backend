import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { hasPermission } from "../../core/permissions.js";
import { builderCatalog, reportDefinition } from "./builder.engine.js";
import * as builder from "./builder.service.js";
import * as reports from "./reports.service.js";

const range = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional(), format: z.enum(["json", "csv"]).default("json") });

const savedInput = z.object({
  name: z.string().min(1).max(200),
  definition: z.unknown(),
  schedule: z.enum(["daily", "weekly"]).nullish(),
  recipients: z.array(z.email()).max(20).default([]),
});

// Custom report builder and scheduled reports (spec §6.12, Phase 4).
export const reportBuilderRouter = new ApiRouter("/v1/admin/report-builder", "Reports")
  .route({
    method: "get",
    path: "/catalog",
    summary: "Sources with their dimensions, metrics and filters",
    auth: "admin",
    permission: "analytics.read",
    handler: () => builderCatalog(),
  })
  .route({
    method: "post",
    path: "/run",
    summary: "Run an ad-hoc report definition (JSON or CSV)",
    auth: "admin",
    permission: "analytics.read",
    status: 200,
    body: z.object({
      definition: reportDefinition,
      from: z.coerce.date().optional(),
      to: z.coerce.date().optional(),
      format: z.enum(["json", "csv"]).default("json"),
    }),
    handler: async ({ body, res }) => {
      const result = await builder.runReport(body.definition, body);
      if (body.format === "json") return result;
      res.status(200).type("text/csv").setHeader("content-disposition", 'attachment; filename="report.csv"');
      res.send(builder.toCsv(result));
    },
  })
  .route({
    method: "get",
    path: "/reports",
    summary: "Saved reports (yours; all with analytics.read)",
    auth: "admin",
    permission: "analytics.read",
    handler: ({ actor }) => builder.listSaved(actor!.id!, hasPermission(actor!.type === "admin" ? actor!.permissions : [], "analytics.read")),
  })
  .route({
    method: "post",
    path: "/reports",
    summary: "Save a report, optionally emailed daily or weekly as CSV",
    auth: "admin",
    permission: "analytics.read",
    body: savedInput,
    handler: ({ actor, body }) => builder.saveReport(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/reports/:id",
    summary: "Update a saved report",
    auth: "admin",
    permission: "analytics.read",
    params: idParam,
    body: savedInput,
    handler: ({ actor, params, body }) => builder.saveReport(actor!, params.id, body),
  })
  .route({
    method: "get",
    path: "/reports/:id/run",
    summary: "Run a saved report",
    auth: "admin",
    permission: "analytics.read",
    params: idParam,
    query: range,
    handler: async ({ params, query, res }) => {
      const saved = await builder.getSaved(params.id);
      const result = await builder.runReport(reportDefinition.parse(saved.definition), query);
      if (query.format === "json") return { name: saved.name, ...result };
      res.status(200).type("text/csv").setHeader("content-disposition", `attachment; filename="report-${params.id}.csv"`);
      res.send(builder.toCsv(result));
    },
  })
  .route({
    method: "delete",
    path: "/reports/:id",
    summary: "Delete a saved report",
    auth: "admin",
    permission: "analytics.read",
    params: idParam,
    handler: ({ actor, params }) => builder.deleteReport(actor!, params.id),
  })
  .route({
    method: "get",
    path: "/funnel",
    summary: "Visitors per step (page view → product view → add to cart → checkout → order)",
    auth: "admin",
    permission: "analytics.read",
    query: z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }).transform((r) => {
      const to = r.to ?? new Date();
      return { from: r.from ?? new Date(to.getTime() - 30 * 86400_000), to };
    }),
    handler: ({ query }) => reports.funnel(query),
  });
