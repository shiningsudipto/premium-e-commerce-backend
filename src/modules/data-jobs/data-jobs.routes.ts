import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery } from "../../core/pagination.js";
import * as jobs from "./data-jobs.service.js";

export const dataJobsRouter = new ApiRouter("/v1/admin", "Import & export")
  .route({
    method: "get",
    path: "/imports/columns",
    summary: "Columns the product import understands (map yours onto these)",
    auth: "admin",
    permission: "products.write",
    handler: () => ({ columns: jobs.PRODUCT_COLUMNS }),
  })
  .route({
    method: "post",
    path: "/imports",
    summary: "Queue a product import (CSV or JSON). dryRun=true only validates; the job report lists row errors",
    auth: "admin",
    permission: "products.write",
    status: 202,
    body: z.object({
      format: z.enum(["csv", "json"]),
      content: z.string().min(1),
      mapping: jobs.importMapping.default({}),
      dryRun: z.boolean().default(true),
    }),
    handler: async ({ actor, body }) => {
      const job = await jobs.createImport(actor!, body);
      return jobs.getJob(job.id);
    },
  })
  .route({
    method: "post",
    path: "/exports",
    summary: "Queue a product export",
    auth: "admin",
    permission: "products.read",
    status: 202,
    body: z.object({ format: z.enum(["csv", "json"]).default("csv") }),
    handler: async ({ actor, body }) => {
      const job = await jobs.createExport(actor!, body);
      return jobs.getJob(job.id);
    },
  })
  .route({
    method: "get",
    path: "/data-jobs",
    summary: "Recent import/export jobs",
    auth: "admin",
    permission: "products.read",
    query: cursorQuery,
    handler: ({ query }) => jobs.listJobs(query),
  })
  .route({
    method: "get",
    path: "/data-jobs/:id",
    summary: "Job status and report",
    auth: "admin",
    permission: "products.read",
    params: idParam,
    handler: ({ params }) => jobs.getJob(params.id),
  })
  .route({
    method: "get",
    path: "/data-jobs/:id/download",
    summary: "Download a finished export",
    auth: "admin",
    permission: "products.read",
    params: idParam,
    handler: async ({ params, res }) => {
      const job = await jobs.download(params.id);
      res
        .status(200)
        .type(job.format === "json" ? "application/json" : "text/csv")
        .setHeader("content-disposition", `attachment; filename="products-${job.createdAt.toISOString().slice(0, 10)}.${job.format}"`);
      res.send(job.content);
    },
  });
