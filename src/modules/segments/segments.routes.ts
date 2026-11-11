import { z } from "zod";
import { handle, idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import * as segments from "./segments.service.js";

const segment = z.object({
  id: z.string(),
  handle: z.string(),
  name: z.string(),
  rules: segments.segmentRules,
  memberCount: z.number(),
  refreshedAt: z.date().nullable(),
  version: z.number(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const segmentsRouter = new ApiRouter("/v1/admin/segments", "Customers")
  .route({
    method: "get",
    path: "/",
    summary: "List segments with member counts",
    auth: "admin",
    permission: "customers.read",
    response: z.array(segment),
    handler: () => segments.listSegments(),
  })
  .route({
    method: "post",
    path: "/preview",
    summary: "Count and sample the customers a rule set would match",
    auth: "admin",
    permission: "customers.read",
    status: 200,
    body: z.object({ rules: segments.segmentRules }),
    response: z.object({
      count: z.number(),
      sample: z.array(z.object({ id: z.string(), email: z.string().nullable(), firstName: z.string().nullable(), lastName: z.string().nullable() })),
    }),
    handler: ({ body }) => segments.preview(body.rules),
  })
  .route({
    method: "post",
    path: "/",
    summary: "Create a segment (membership is computed immediately, then hourly)",
    auth: "admin",
    permission: "customers.write",
    body: z.object({ handle, name: z.string().min(1), rules: segments.segmentRules }),
    response: segment,
    handler: ({ actor, body }) => segments.saveSegment(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/:id",
    summary: "Update a segment's rules",
    auth: "admin",
    permission: "customers.write",
    params: idParam,
    body: z.object({ handle, name: z.string().min(1), rules: segments.segmentRules, version: z.number().int() }),
    response: segment,
    handler: ({ actor, params, body }) => segments.saveSegment(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/:id/refresh",
    summary: "Recompute membership now",
    auth: "admin",
    permission: "customers.write",
    params: idParam,
    status: 200,
    response: z.object({ memberCount: z.number(), entered: z.number(), exited: z.number() }),
    handler: ({ actor, params }) => segments.refreshSegment(params.id, actor!),
  })
  .route({
    method: "delete",
    path: "/:id",
    summary: "Delete a segment",
    auth: "admin",
    permission: "customers.write",
    params: idParam,
    handler: ({ actor, params }) => segments.deleteSegment(actor!, params.id),
  });
