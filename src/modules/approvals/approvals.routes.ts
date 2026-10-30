import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery } from "../../core/pagination.js";
import * as approvals from "./approvals.service.js";

export const approvalsRouter = new ApiRouter("/v1/admin/approvals", "Approvals")
  .route({
    method: "get",
    path: "/",
    summary: "Second-approver requests (refunds above the threshold)",
    auth: "admin",
    permission: "orders.refund",
    query: cursorQuery.extend({ status: z.enum(["PENDING", "APPROVED", "REJECTED", "EXPIRED"]).optional() }),
    handler: ({ query }) => approvals.list(query),
  })
  .route({
    method: "post",
    path: "/:id/decision",
    summary: "Approve (runs the action) or reject; the requester can't decide their own request",
    auth: "admin",
    permission: "orders.refund",
    params: idParam,
    status: 200,
    body: z.object({ decision: z.enum(["APPROVED", "REJECTED"]), note: z.string().max(500).optional() }),
    handler: ({ actor, params, body }) => approvals.decide(actor!, params.id, body.decision, body.note),
  });
