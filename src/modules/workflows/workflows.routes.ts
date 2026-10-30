import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery } from "../../core/pagination.js";
import * as workflows from "./workflows.service.js";

const ruleInput = z.object({
  name: z.string().min(1).max(200),
  trigger: z.string(),
  conditions: z.unknown().default({}),
  actions: z.unknown(),
  isActive: z.boolean().optional(),
});

export const workflowsRouter = new ApiRouter("/v1/admin/workflows", "Workflows")
  .route({
    method: "get",
    path: "/triggers",
    summary: "Events a rule can trigger on",
    auth: "admin",
    permission: "workflows.write",
    handler: () => ({ triggers: workflows.TRIGGERS }),
  })
  .route({ method: "get", path: "/", summary: "List workflow rules", auth: "admin", permission: "workflows.write", handler: () => workflows.listRules() })
  .route({
    method: "post",
    path: "/",
    summary: "Create a rule: trigger → conditions → actions (tag, hold, note, notify, webhook, suspend affiliate, hold earnings)",
    auth: "admin",
    permission: "workflows.write",
    body: ruleInput,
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
    handler: ({ body }) => workflows.test(body),
  });
