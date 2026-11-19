import { z } from "zod";
import { ApiRouter } from "../../core/http.js";
import { JOB_STATES } from "./ops.engine.js";
import * as ops from "./ops.service.js";

// Operations screens (plan B-Phase 3): the job monitor and integration health.

const jobState = z.enum(JOB_STATES);
const queueKind = z.enum(["scheduled", "task", "subscriber", "dead-letter"]);
const healthStatus = z.enum(["up", "degraded", "down", "disabled"]);
const queueParam = z.object({ queue: z.string().min(1).max(100) });
const jobParams = queueParam.extend({ id: z.uuid() });

const int = z.number().int();
const counts = z.object({ created: int, retry: int, active: int, completed: int, failed: int, cancelled: int });

const job = z.object({
  id: z.string(),
  queue: z.string(),
  state: jobState,
  retryCount: z.number().int(),
  retryLimit: z.number().int(),
  createdAt: z.date(),
  startAfter: z.date(),
  startedAt: z.date().nullable(),
  completedAt: z.date().nullable(),
  singletonKey: z.string().nullable(),
  sourceQueue: z.string().nullable(),
  sourceJobId: z.string().nullable(),
  // the recorded error, trimmed, with email addresses and URL credentials removed
  error: z.string().nullable(),
  // the payload reduced to IDs and routing fields; other keys are listed by name only
  data: z.object({ keys: z.array(z.string()), fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])) }),
  actions: z.object({ retry: z.boolean(), cancel: z.boolean() }),
});

const healthCheck = z.object({
  key: z.string(),
  name: z.string(),
  status: healthStatus,
  summary: z.string(),
  // what to do when the integration is down or degraded
  action: z.string().nullable(),
  adapter: z.string().nullable(),
  details: z.array(z.object({ label: z.string(), value: z.string() })),
  checkedAt: z.date(),
});

export const opsRouter = new ApiRouter("/v1/admin/ops", "Operations")
  .route({
    method: "get",
    path: "/queues",
    summary: "Job queues with the number of jobs in each state",
    auth: "admin",
    permission: "settings.read",
    response: z.object({
      checkedAt: z.date(),
      queues: z.array(
        z.object({
          name: z.string(),
          kind: queueKind,
          counts,
          failedLast24h: z.number().int(),
          lastCompletedAt: z.date().nullable(),
        }),
      ),
    }),
    handler: () => ops.queueSummary(),
  })
  .route({
    method: "get",
    path: "/queues/:queue/jobs",
    summary: "Jobs in a queue, newest first, optionally in one state",
    auth: "admin",
    permission: "settings.read",
    params: queueParam,
    query: z.object({
      state: jobState.optional(),
      cursor: z.string().max(200).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
    }),
    response: z.object({ items: z.array(job), nextCursor: z.string().nullable() }),
    handler: ({ params, query }) => ops.listJobs(params.queue, query),
  })
  .route({
    method: "get",
    path: "/queues/:queue/jobs/:id",
    summary: "One job",
    auth: "admin",
    permission: "settings.read",
    params: jobParams,
    response: job,
    handler: ({ params }) => ops.getJob(params.queue, params.id),
  })
  .route({
    method: "post",
    path: "/queues/:queue/jobs/:id/retry",
    summary: "Retry a failed job (pg-boss retry)",
    auth: "admin",
    permission: "settings.write",
    params: jobParams,
    status: 200,
    response: job,
    handler: ({ actor, params }) => ops.retryJob(actor!, params.queue, params.id),
  })
  .route({
    method: "post",
    path: "/queues/:queue/jobs/:id/cancel",
    summary: "Cancel a job that hasn't started (pg-boss cancel)",
    auth: "admin",
    permission: "settings.write",
    params: jobParams,
    status: 200,
    response: job,
    handler: ({ actor, params }) => ops.cancelJob(actor!, params.queue, params.id),
  })
  .route({
    method: "get",
    path: "/integrations",
    summary: "Status of the database, queue, log store and configured adapters. ?check=true also runs the adapters' own health checks",
    auth: "admin",
    permission: "settings.read",
    query: z.object({ check: z.stringbool().default(false) }),
    response: z.object({ status: healthStatus, live: z.boolean(), checkedAt: z.date(), checks: z.array(healthCheck) }),
    handler: ({ query }) => ops.integrationHealth(query.check),
  });
