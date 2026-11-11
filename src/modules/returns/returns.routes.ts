import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery } from "../../core/pagination.js";
import * as returns from "./returns.service.js";

const returnStatus = z.enum(["REQUESTED", "APPROVED", "REJECTED", "LABEL_ISSUED", "IN_TRANSIT", "RECEIVED", "INSPECTED", "COMPLETED", "PARTIALLY_ACCEPTED"]);

// What shoppers see of a return. Staff notes, refund IDs, inspection results and the customer ID
// stay internal; only the fields listed here are sent.
const shopperReturnLine = z.object({
  id: z.string(),
  orderLineId: z.string(),
  quantity: z.number().int(),
  reason: z.string(),
  exchangeVariantId: z.string().nullable(),
  acceptedQuantity: z.number().int().nullable(),
});
export const shopperReturn = z.object({
  id: z.string(),
  number: z.number().int(),
  orderId: z.string(),
  status: returnStatus,
  resolution: z.enum(["REFUND", "STORE_CREDIT", "EXCHANGE"]),
  customerNote: z.string().nullable(),
  photoUrls: z.array(z.string()),
  carrier: z.string().nullable(),
  trackingNumber: z.string().nullable(),
  labelUrl: z.string().nullable(),
  creditMinor: z.number().int().nullable(),
  exchangeOrderId: z.string().nullable(),
  lines: z.array(shopperReturnLine),
  createdAt: z.date(),
  updatedAt: z.date(),
});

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
    response: shopperReturn,
    handler: ({ actor, params, body }) => returns.requestReturn(actor!, params.id, body),
  })
  .route({
    method: "get",
    path: "/:id/returns",
    summary: "Returns for an order",
    auth: "shopper",
    params: idParam,
    response: z.array(shopperReturn),
    handler: ({ actor, params }) => returns.shopperReturns(actor!, params.id),
  });

// All of the signed-in customer's returns, newest first, with their order number.
export const accountReturnsRouter = new ApiRouter("/v1/store/account", "Store returns").route({
  method: "get",
  path: "/returns",
  summary: "The signed-in customer's returns across all orders, newest first",
  auth: "customer",
  permission: "self.orders.read",
  query: cursorQuery,
  response: z.object({
    items: z.array(shopperReturn.extend({ orderNumber: z.number().int(), orderCurrency: z.string() })),
    nextCursor: z.string().nullable(),
  }),
  handler: ({ actor, query }) => returns.customerReturns(actor!.id!, query),
});

// Staff view of a return: everything the shopper sees plus notes, inspection and settlement.
const adminReturn = z.object({
  id: z.string(),
  number: z.number().int(),
  orderId: z.string(),
  customerId: z.string().nullable(),
  status: returnStatus,
  resolution: z.enum(["REFUND", "STORE_CREDIT", "EXCHANGE"]),
  customerNote: z.string().nullable(),
  photoUrls: z.array(z.string()),
  staffNote: z.string().nullable(),
  carrier: z.string().nullable(),
  trackingNumber: z.string().nullable(),
  labelUrl: z.string().nullable(),
  refundId: z.string().nullable(),
  creditMinor: z.number().int().nullable(),
  exchangeOrderId: z.string().nullable(),
  version: z.number().int(),
  createdAt: z.date(),
  updatedAt: z.date(),
  lines: z.array(
    z.object({
      id: z.string(),
      orderLineId: z.string(),
      quantity: z.number().int(),
      reason: z.string(),
      exchangeVariantId: z.string().nullable(),
      inspection: z.enum(["RESTOCK", "WRITE_OFF", "REJECT"]).nullable(),
      acceptedQuantity: z.number().int().nullable(),
    }),
  ),
});

export const adminReturnsRouter = new ApiRouter("/v1/admin/returns", "Returns")
  .route({
    method: "get",
    path: "/",
    summary: "Returns queue",
    auth: "admin",
    permission: "orders.read",
    query: cursorQuery.extend({ status: returnStatus.optional() }),
    response: z.object({
      items: z.array(adminReturn.extend({ order: z.object({ number: z.number().int(), email: z.string() }) })),
      nextCursor: z.string().nullable(),
    }),
    handler: ({ query }) => returns.listReturns(query),
  })
  .route({
    method: "get",
    path: "/:id",
    summary: "A return with its order lines",
    auth: "admin",
    permission: "orders.read",
    params: idParam,
    response: adminReturn.extend({
      order: z.object({
        id: z.string(),
        number: z.number().int(),
        email: z.string(),
        currency: z.string(),
        taxInclusive: z.boolean(),
        customerId: z.string().nullable(),
        lines: z.array(
          z.object({
            id: z.string(),
            productId: z.string(),
            variantId: z.string(),
            titleSnapshot: z.string(),
            variantTitle: z.string(),
            skuSnapshot: z.string(),
            unitPriceMinor: z.number().int(),
            quantity: z.number().int(),
            discountMinor: z.number().int(),
            taxMinor: z.number().int(),
            totalMinor: z.number().int(),
            fulfilledQuantity: z.number().int(),
            refundedQuantity: z.number().int(),
          }),
        ),
      }),
    }),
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
    response: adminReturn,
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
    response: adminReturn,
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
    response: adminReturn,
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
    response: adminReturn,
    handler: ({ actor, params, body }) => returns.complete(actor!, params.id, body),
  });
