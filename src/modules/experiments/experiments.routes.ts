import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { enqueue, queueNames } from "../../core/queue.js";
import { variantsSchema } from "./experiments.engine.js";
import * as experiments from "./experiments.service.js";

const visitorId = z.string().min(8).max(100);

const experimentInput = z.object({
  key: z
    .string()
    .regex(/^[a-z0-9_-]+$/)
    .max(60),
  name: z.string().min(1).max(200),
  variants: variantsSchema,
  trafficPercent: z.number().int().min(1).max(100).default(100),
});

const eventInput = z.object({
  type: z.enum(["page_view", "product_view", "add_to_cart", "checkout_started", "experiment_exposure", "search", "click"]),
  path: z.string().max(500).optional(),
  productId: z.string().max(60).optional(),
  experiments: z.record(z.string(), z.string()).optional(),
  occurredAt: z.coerce.date().optional(),
});

export const storeExperimentsRouter = new ApiRouter("/v1/store", "Store analytics")
  .route({
    method: "get",
    path: "/experiments",
    summary: "Variant assignments for a visitor across running experiments ({ experimentKey: variant })",
    auth: "public",
    query: z.object({ visitorId }),
    response: z.record(z.string(), z.string()),
    handler: ({ query }) => experiments.assignments(query.visitorId),
  })
  .route({
    method: "post",
    path: "/events",
    summary: "Analytics beacon: page and product views, add-to-cart, checkout start, experiment exposures",
    auth: "public",
    rateLimit: "search",
    status: 202,
    body: z.object({ visitorId, events: z.array(eventInput).min(1).max(25) }),
    response: z.object({ accepted: z.number() }),
    handler: async ({ body, actor, ctx }) => {
      const now = Date.now();
      await enqueue(queueNames.analyticsEvents, {
        events: body.events.map((e) => ({
          ...e,
          visitorId: body.visitorId,
          customerId: actor?.type === "customer" ? actor.id : undefined,
          market: ctx.market?.handle,
          // clients may batch; never trust a timestamp far from now
          occurredAt: (e.occurredAt && Math.abs(e.occurredAt.getTime() - now) < 3600_000 ? e.occurredAt : new Date(now)).toISOString(),
        })),
      });
      return { accepted: body.events.length };
    },
  });

export const adminExperimentsRouter = new ApiRouter("/v1/admin/experiments", "Experiments")
  .route({ method: "get", path: "/", summary: "List experiments", auth: "admin", permission: "analytics.read", handler: () => experiments.listExperiments() })
  .route({
    method: "post",
    path: "/",
    summary: "Create an experiment (draft)",
    auth: "admin",
    permission: "flags.write",
    body: experimentInput,
    handler: ({ actor, body }) => experiments.saveExperiment(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/:id",
    summary: "Update an experiment (variants are fixed while it runs)",
    auth: "admin",
    permission: "flags.write",
    params: idParam,
    body: experimentInput.extend({ version: z.number().int() }),
    handler: ({ actor, params, body }) => experiments.saveExperiment(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/:id/status",
    summary: "Start or stop an experiment",
    auth: "admin",
    permission: "flags.write",
    params: idParam,
    status: 200,
    body: z.object({ status: z.enum(["RUNNING", "STOPPED"]) }),
    handler: ({ actor, params, body }) => experiments.setStatus(actor!, params.id, body.status),
  })
  .route({
    method: "get",
    path: "/:id/results",
    summary: "Visitors, orders, conversion, revenue per variant with lift and p-value vs control",
    auth: "admin",
    permission: "analytics.read",
    params: idParam,
    handler: ({ params }) => experiments.results(params.id),
  });
