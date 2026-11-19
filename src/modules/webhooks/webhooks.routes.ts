import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import * as webhooks from "./webhooks.service.js";

// The signing secret never appears here; only create and rotate-secret return it, once.
const subscription = z.object({
  id: z.string(),
  url: z.string(),
  description: z.string().nullable(),
  events: z.array(z.string()),
  isActive: z.boolean(),
  consecutiveFailures: z.number(),
  // set when the endpoint was switched off after repeated failures
  disabledAt: z.date().nullable(),
  disabledReason: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

// A Mongo delivery log entry; fields the attempt never reached (e.g. status on a timeout) are absent.
const delivery = z.object({
  id: z.string(),
  subscriptionId: z.string(),
  eventId: z.string(),
  eventType: z.string(),
  url: z.string().nullish(),
  attempt: z.number().nullish(),
  ok: z.boolean().nullish(),
  status: z.number().nullish(),
  error: z.string().nullish(),
  durationMs: z.number().nullish(),
  // the JSON body that was sent
  payload: z.unknown(),
  occurredAt: z.date(),
});

const queued = z.object({ queued: z.literal(true) });

export const webhooksRouter = new ApiRouter("/v1/admin/webhooks", "Webhooks")
  .route({
    method: "get",
    path: "/events",
    summary: "Events a subscription can receive",
    auth: "admin",
    permission: "webhooks.manage",
    response: z.object({ events: z.array(z.string()) }),
    handler: () => ({ events: webhooks.PUBLIC_EVENTS }),
  })
  .route({
    method: "get",
    path: "/",
    summary: "List webhook subscriptions",
    auth: "admin",
    permission: "webhooks.manage",
    response: z.array(subscription),
    handler: () => webhooks.list(),
  })
  .route({
    method: "post",
    path: "/",
    summary: 'Subscribe an HTTPS endpoint to events ("*" for all); the signing secret is returned once',
    auth: "admin",
    permission: "webhooks.manage",
    body: z.object({ url: z.url(), events: z.array(z.string()).min(1).max(60), description: z.string().max(200).optional() }),
    response: z.object({ subscription, secret: z.string() }),
    handler: ({ actor, body }) => webhooks.create(actor!, body),
  })
  .route({
    method: "patch",
    path: "/:id",
    summary: "Change URL or events, or re-enable a disabled subscription",
    auth: "admin",
    permission: "webhooks.manage",
    params: idParam,
    body: z.object({
      url: z.url().optional(),
      events: z.array(z.string()).min(1).max(60).optional(),
      description: z.string().max(200).nullish(),
      isActive: z.boolean().optional(),
    }),
    response: subscription,
    handler: ({ actor, params, body }) => webhooks.update(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/:id/rotate-secret",
    summary: "Issue a new signing secret (returned once)",
    auth: "admin",
    permission: "webhooks.manage",
    params: idParam,
    status: 200,
    response: z.object({ secret: z.string() }),
    handler: ({ actor, params }) => webhooks.rotateSecret(actor!, params.id),
  })
  .route({
    method: "post",
    path: "/:id/ping",
    summary: "Send a test event",
    auth: "admin",
    permission: "webhooks.manage",
    params: idParam,
    status: 202,
    response: queued.extend({ eventId: z.string() }),
    handler: ({ actor, params }) => webhooks.ping(actor!, params.id),
  })
  .route({
    method: "get",
    path: "/:id/deliveries",
    summary: "Delivery log (newest first)",
    auth: "admin",
    permission: "webhooks.manage",
    params: idParam,
    query: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }),
    // available: false when the delivery log store (MongoDB) isn't connected
    response: z.object({ available: z.boolean(), items: z.array(delivery) }),
    handler: ({ params, query }) => webhooks.deliveries(params.id, query.limit),
  })
  .route({
    method: "post",
    path: "/deliveries/:id/replay",
    summary: "Send a logged delivery again",
    auth: "admin",
    permission: "webhooks.manage",
    params: idParam,
    status: 202,
    response: queued,
    handler: ({ actor, params }) => webhooks.replay(actor!, params.id),
  })
  .route({
    method: "delete",
    path: "/:id",
    summary: "Delete a subscription",
    auth: "admin",
    permission: "webhooks.manage",
    params: idParam,
    handler: ({ actor, params }) => webhooks.remove(actor!, params.id),
  });
