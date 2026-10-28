import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery } from "../../core/pagination.js";
import * as returns from "./returns.service.js";

const returnStatus = z.enum(["REQUESTED", "APPROVED", "REJECTED", "LABEL_ISSUED", "IN_TRANSIT", "RECEIVED", "INSPECTED", "COMPLETED", "PARTIALLY_ACCEPTED"]);

// Customer portal (spec §6.5): own orders only (guests: the order their cart became).
export const storeReturnsRouter = new ApiRouter("/v1/store/orders", "Store returns")
  .route({
    method: "post",
    path: "/:id/returns",
    summary: "Request a return or exchange",
    auth: "shopper",
    params: idParam,
    body: z.object({
      resolution: z.enum(["REFUND", "STORE_CREDIT", "EXCHANGE"]),
      lines: z
        .array(
          z.object({
            orderLineId: z.string(),
            quantity: z.number().int().min(1),
            reason: z.string().min(1).max(200),
            exchangeVariantId: z.string().optional(),
          }),
        )
        .min(1),
      note: z.string().max(2000).optional(),
      photoUrls: z.array(z.url()).max(10).optional(),
    }),
    handler: ({ actor, params, body }) => returns.requestReturn(actor!, params.id, body),
  })
  .route({
    method: "get",
    path: "/:id/returns",
    summary: "Returns for an order",
    auth: "shopper",
    params: idParam,
    handler: ({ actor, params }) => returns.shopperReturns(actor!, params.id),
  });

export const adminReturnsRouter = new ApiRouter("/v1/admin/returns", "Returns")
  .route({
    method: "get",
    path: "/",
    summary: "Returns queue",
    auth: "admin",
    permission: "orders.read",
    query: cursorQuery.extend({ status: returnStatus.optional() }),
    handler: ({ query }) => returns.listReturns(query),
  })
  .route({
    method: "get",
    path: "/:id",
    summary: "A return with its order lines",
    auth: "admin",
    permission: "orders.read",
    params: idParam,
    handler: ({ params }) => returns.getReturn(params.id),
  })
  .route({
    method: "post",
    path: "/:id/decision",
    summary: "Approve or reject a return request",
    auth: "admin",
    permission: "orders.write",
    params: idParam,
    status: 200,
    body: z.object({ status: z.enum(["APPROVED", "REJECTED"]), note: z.string().max(1000).optional() }),
    handler: ({ actor, params, body }) => returns.decide(actor!, params.id, body.status, body.note),
  })
  .route({
    method: "post",
    path: "/:id/shipping",
    summary: "Issue a label, mark in transit, or mark received",
    auth: "admin",
    permission: "orders.write",
    params: idParam,
    status: 200,
    body: z.object({
      status: z.enum(["LABEL_ISSUED", "IN_TRANSIT", "RECEIVED"]),
      carrier: z.string().max(100).optional(),
      trackingNumber: z.string().max(100).optional(),
      labelUrl: z.url().optional(),
    }),
    handler: ({ actor, params, body }) => returns.updateShipping(actor!, params.id, body.status, body),
  })
  .route({
    method: "post",
    path: "/:id/inspection",
    summary: "Record inspection per line: restock, write off or reject",
    auth: "admin",
    permission: "orders.write",
    params: idParam,
    status: 200,
    body: z.object({
      lines: z.array(z.object({ lineId: z.string(), result: z.enum(["RESTOCK", "WRITE_OFF", "REJECT"]), acceptedQuantity: z.number().int().min(0) })).min(1),
    }),
    handler: ({ actor, params, body }) => returns.inspect(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/:id/complete",
    summary: "Settle the return: refund, store credit or exchange order",
    auth: "admin",
    permission: "orders.refund",
    idempotency: "required",
    params: idParam,
    status: 200,
    body: z.object({ reference: z.string().max(200).optional() }),
    handler: ({ actor, params, body }) => returns.complete(actor!, params.id, body),
  });
