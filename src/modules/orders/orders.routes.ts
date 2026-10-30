import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter, HttpResult } from "../../core/http.js";
import { cursorQuery } from "../../core/pagination.js";
import { refundWithApproval } from "../approvals/approvals.service.js";
import * as orders from "./orders.service.js";

const orderStatus = z.enum(["DRAFT", "PENDING_PAYMENT", "PAID", "ON_HOLD", "PARTIALLY_FULFILLED", "FULFILLED", "DELIVERED", "COMPLETED", "CANCELLED"]);

export const adminOrdersRouter = new ApiRouter("/v1/admin/orders", "Orders")
  .route({
    method: "get",
    path: "/",
    summary: "List orders (filter by status, number/email search, customer, date range)",
    auth: "adminOrApiKey",
    permission: "orders.read",
    query: cursorQuery.extend({
      status: orderStatus.optional(),
      q: z.string().optional(),
      customerId: z.string().optional(),
      from: z.coerce.date().optional(),
      to: z.coerce.date().optional(),
    }),
    handler: ({ query }) => orders.listAdminOrders(query),
  })
  .route({
    method: "get",
    path: "/:id",
    summary: "Order detail: lines with margin, timeline, payments, fulfillments, refunds",
    auth: "adminOrApiKey",
    permission: "orders.read",
    params: idParam,
    handler: ({ params }) => orders.adminOrder(params.id),
  })
  .route({
    method: "post",
    path: "/:id/mark-paid",
    summary: "Record a manual payment as received (captures it)",
    auth: "adminOrApiKey",
    permission: "orders.write",
    idempotency: "optional",
    params: idParam,
    status: 200,
    body: z.object({ paymentId: z.string().optional(), reference: z.string().max(200).optional() }),
    handler: ({ actor, params, body }) => orders.markPaid(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/:id/fulfillments",
    summary: "Fulfill all remaining items, or the given lines (partial)",
    auth: "adminOrApiKey",
    permission: "orders.fulfill",
    idempotency: "optional",
    params: idParam,
    body: z.object({
      lines: z.array(z.object({ orderLineId: z.string(), quantity: z.number().int().min(1) })).optional(),
      status: z.enum(["PENDING", "SHIPPED"]).optional(),
      carrier: z.string().max(100).optional(),
      trackingNumber: z.string().max(100).optional(),
      trackingUrl: z.url().optional(),
    }),
    handler: ({ actor, params, body }) => orders.fulfill(actor!, params.id, body),
  })
  .route({
    method: "patch",
    path: "/fulfillments/:id",
    summary: "Advance a fulfillment (picking → packed → shipped → delivered) or set tracking",
    auth: "adminOrApiKey",
    permission: "orders.fulfill",
    params: idParam,
    body: z.object({
      status: z.enum(["PICKING", "PACKED", "SHIPPED", "IN_TRANSIT", "DELIVERED", "FAILED_DELIVERY", "RETURNED_TO_SENDER"]).optional(),
      carrier: z.string().max(100).optional(),
      trackingNumber: z.string().max(100).optional(),
      trackingUrl: z.url().optional(),
    }),
    handler: ({ actor, params, body }) => orders.updateFulfillment(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/:id/refunds",
    summary: "Refund an amount or specific lines, optionally restocking",
    auth: "admin",
    permission: "orders.refund",
    idempotency: "required",
    params: idParam,
    body: z
      .object({
        amountMinor: z.number().int().positive().optional(),
        lines: z.array(z.object({ orderLineId: z.string(), quantity: z.number().int().min(1), restock: z.boolean().default(true) })).optional(),
        reason: z.string().max(500).optional(),
        reference: z.string().max(200).optional(),
        method: z.enum(["ORIGINAL", "MANUAL"]).optional(),
      })
      .refine((b) => b.amountMinor !== undefined || b.lines?.length, "Give an amount or lines"),
    // above approvals.refund_threshold_minor the refund waits for a second approver (202)
    handler: async ({ actor, params, body }) => {
      const res = await refundWithApproval(actor!, params.id, body);
      return res.executed ? res.order : new HttpResult(202, { approvalRequired: true, approval: res.approval });
    },
  })
  .route({
    method: "post",
    path: "/:id/cancel",
    summary: "Cancel the order, release stock and void pending payments (refund: true refunds captured money first)",
    auth: "admin",
    permission: "orders.cancel",
    params: idParam,
    status: 200,
    body: z.object({ reason: z.string().min(1).max(500), refund: z.boolean().default(false) }),
    handler: ({ actor, params, body }) => orders.cancel(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/:id/hold",
    summary: "Put the order on hold",
    auth: "admin",
    permission: "orders.write",
    params: idParam,
    status: 200,
    body: z.object({ reason: z.string().min(1).max(500) }),
    handler: ({ actor, params, body }) => orders.hold(actor!, params.id, body.reason),
  })
  .route({
    method: "post",
    path: "/:id/release",
    summary: "Release a hold (returns to the previous status)",
    auth: "admin",
    permission: "orders.write",
    params: idParam,
    status: 200,
    handler: ({ actor, params }) => orders.releaseHold(actor!, params.id),
  })
  .route({
    method: "post",
    path: "/:id/complete",
    summary: "Mark a delivered order completed",
    auth: "admin",
    permission: "orders.write",
    params: idParam,
    status: 200,
    handler: ({ actor, params }) => orders.complete(actor!, params.id),
  })
  .route({
    method: "post",
    path: "/:id/notes",
    summary: "Add an internal note to the timeline",
    auth: "admin",
    permission: "orders.write",
    params: idParam,
    body: z.object({ note: z.string().min(1).max(2000) }),
    handler: ({ actor, params, body }) => orders.addNote(actor!, params.id, body.note),
  })
  .route({
    method: "put",
    path: "/:id/tags",
    summary: "Replace the order's tags",
    auth: "admin",
    permission: "orders.write",
    params: idParam,
    body: z.object({ tags: z.array(z.string().max(50)).max(50) }),
    handler: ({ actor, params, body }) => orders.setTags(actor!, params.id, body.tags),
  });

export const storeOrdersRouter = new ApiRouter("/v1/store", "Store orders")
  .route({
    method: "get",
    path: "/account/orders",
    summary: "The signed-in customer's order history",
    auth: "customer",
    permission: "self.orders.read",
    query: cursorQuery,
    handler: ({ actor, query }) => orders.listCustomerOrders(actor!.id!, query),
  })
  .route({
    method: "get",
    path: "/orders/:id",
    summary: "An order the shopper placed (customers: any of theirs; guests: the one their cart became)",
    auth: "shopper",
    params: idParam,
    handler: ({ actor, params, res }) => {
      res.setHeader("cache-control", "no-store");
      return orders.shopperOrder(actor!, params.id);
    },
  });
