import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery, pageOf } from "../../core/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { workflowActions, workflowConditions } from "./workflows.engine.js";
import * as workflows from "./workflows.service.js";

const ruleInput = z.object({
  name: z.string().min(1).max(200),
  trigger: z.string(),
  conditions: z.unknown().default({}),
  actions: z.unknown(),
  isActive: z.boolean().optional(),
});

// Saved rules passed the engine's schemas on save, so responses can declare them exactly.
const rule = z.object({
  id: z.string(),
  name: z.string(),
  trigger: z.string(),
  conditions: workflowConditions,
  actions: workflowActions,
  isActive: z.boolean(),
  version: z.number(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const run = z.object({
  id: z.string(),
  ruleId: z.string(),
  eventId: z.string(),
  matched: z.boolean(),
  // one entry per action executed (empty when the rule didn't match)
  result: z.array(z.object({ type: z.string(), ok: z.boolean(), error: z.string().optional() })),
  createdAt: z.date(),
});

export const workflowsRouter = new ApiRouter("/v1/admin/workflows", "Workflows")
  .route({
    method: "get",
    path: "/triggers",
    summary: "Events a rule can trigger on",
    auth: "admin",
    permission: "workflows.write",
    response: z.object({ triggers: z.array(z.string()) }),
    handler: () => ({ triggers: workflows.TRIGGERS }),
  })
  .route({
    method: "get",
    path: "/",
    summary: "List workflow rules, each with when it last ran",
    auth: "admin",
    permission: "workflows.write",
    response: z.array(rule.extend({ lastRunAt: z.date().nullable() })),
    handler: async () => {
      const [rules, last] = await Promise.all([workflows.listRules(), prisma.workflowRun.groupBy({ by: ["ruleId"], _max: { createdAt: true } })]);
      const lastRun = new Map(last.map((r) => [r.ruleId, r._max.createdAt]));
      return rules.map((r) => ({ ...r, lastRunAt: lastRun.get(r.id) ?? null }));
    },
  })
  .route({
    method: "post",
    path: "/",
    summary: "Create a rule: trigger → conditions → actions (tag, hold, note, notify, webhook, suspend affiliate, hold earnings)",
    auth: "admin",
    permission: "workflows.write",
    body: ruleInput,
    response: rule,
    handler: ({ actor, body }) => workflows.saveRule(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/:id",
    summary: "Update a rule",
    auth: "admin",
    permission: "workflows.write",
    params: idParam,
    body: ruleInput.extend({ version: z.number().int() }),
    response: rule,
    handler: ({ actor, params, body }) => workflows.saveRule(actor!, params.id, body),
  })
  .route({
    method: "delete",
    path: "/:id",
    summary: "Delete a rule",
    auth: "admin",
    permission: "workflows.write",
    params: idParam,
    handler: ({ actor, params }) => workflows.deleteRule(actor!, params.id),
  })
  .route({
    method: "get",
    path: "/:id/runs",
    summary: "Run log: matched or not, and each action's outcome",
    auth: "admin",
    permission: "workflows.write",
    params: idParam,
    query: cursorQuery,
    response: pageOf(run),
    handler: ({ params, query }) => workflows.runs(params.id, query),
  })
  .route({
    method: "post",
    path: "/test",
    summary: "Dry run conditions against sample event data (e.g. { orderId })",
    auth: "admin",
    permission: "workflows.write",
    status: 200,
    body: z.object({ trigger: z.string(), conditions: z.unknown().default({}), data: z.record(z.string(), z.unknown()) }),
    // facts: what conditions can read (event, order, customer, affiliate), built from the data
    response: z.object({ matched: z.boolean(), facts: z.record(z.string(), z.unknown()) }),
    handler: ({ body }) => workflows.test(body),
  });
