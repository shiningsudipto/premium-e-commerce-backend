import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery, pageOf } from "../../core/pagination.js";
import * as jobs from "./data-jobs.service.js";

// A job's report is free-form JSON whose shape depends on the job: a dry run or a rejected
// import carries the plan summary and row errors; an applied import adds imported/failed;
// an export records its size; a crashed job records the error. Every field is optional.
const jobReport = z.object({
  rows: z.number().int().optional(),
  productsToCreate: z.number().int().optional(),
  productsToUpdate: z.number().int().optional(),
  variants: z.number().int().optional(),
  errors: z.number().int().optional(),
  errorList: z.array(z.object({ row: z.number().int(), field: z.string().optional(), message: z.string() })).optional(),
  applied: z.boolean().optional(),
  imported: z.number().int().optional(),
  failed: z.array(z.object({ handle: z.string(), ok: z.boolean(), error: z.string().optional() })).optional(),
  bytes: z.number().int().optional(),
  error: z.string().optional(),
});

const dataJob = z.object({
  id: z.string(),
  kind: z.enum(["IMPORT", "EXPORT"]),
  entity: z.string(),
  format: z.string(),
  status: z.enum(["PENDING", "RUNNING", "COMPLETED", "FAILED"]),
  dryRun: z.boolean(),
  report: jobReport,
  createdById: z.string().nullable(),
  startedAt: z.date().nullable(),
  finishedAt: z.date().nullable(),
  createdAt: z.date(),
});

export const dataJobsRouter = new ApiRouter("/v1/admin", "Import & export")
  .route({
    method: "get",
    path: "/imports/columns",
    summary: "Columns the product import understands (map yours onto these)",
    auth: "admin",
    permission: "products.write",
    response: z.object({ columns: z.array(z.enum(jobs.PRODUCT_COLUMNS)) }),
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
    response: dataJob,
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
    response: dataJob,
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
    response: pageOf(dataJob),
    handler: ({ query }) => jobs.listJobs(query),
  })
  .route({
    method: "get",
    path: "/data-jobs/:id",
    summary: "Job status and report",
    auth: "admin",
    permission: "products.read",
    params: idParam,
    response: dataJob,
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
