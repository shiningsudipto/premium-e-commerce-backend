import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import * as webhooks from "./webhooks.service.js";

export const webhooksRouter = new ApiRouter("/v1/admin/webhooks", "Webhooks")
  .route({
    method: "get",
    path: "/events",
    summary: "Events a subscription can receive",
    auth: "admin",
    permission: "webhooks.manage",
    handler: () => ({ events: webhooks.PUBLIC_EVENTS }),
  })
  .route({ method: "get", path: "/", summary: "List webhook subscriptions", auth: "admin", permission: "webhooks.manage", handler: () => webhooks.list() })
  .route({
    method: "post",
    path: "/",
    summary: 'Subscribe an HTTPS endpoint to events ("*" for all); the signing secret is returned once',
    auth: "admin",
    permission: "webhooks.manage",
    body: z.object({ url: z.url(), events: z.array(z.string()).min(1).max(60), description: z.string().max(200).optional() }),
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
