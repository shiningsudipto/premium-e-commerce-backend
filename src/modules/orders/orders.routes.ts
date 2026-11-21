import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter, HttpResult } from "../../core/http.js";
import { cursorQuery, pageOf } from "../../core/pagination.js";
import { refundWithApproval } from "../approvals/approvals.service.js";
import type { Actor } from "../../core/actor.js";
import { DomainError } from "../../core/errors.js";
import { hasPermission } from "../../core/permissions.js";
import * as orders from "./orders.service.js";

const orderStatus = z.enum([
  "DRAFT",
  "PENDING_PAYMENT",
  "PAID",
  "PROCESSING",
  "ON_HOLD",
  "PARTIALLY_FULFILLED",
  "FULFILLED",
  "SHIPPING",
  "DELIVERED",
  "COMPLETED",
  "CANCELLED",
]);
const paymentStatus = z.enum(["PENDING", "AUTHORIZED", "CAPTURED", "PARTIALLY_REFUNDED", "REFUNDED", "FAILED", "VOIDED"]);
const fulfillmentStatus = z.enum(["PENDING", "PICKING", "PACKED", "SHIPPED", "IN_TRANSIT", "DELIVERED", "FAILED_DELIVERY", "RETURNED_TO_SENDER"]);

const orderListItem = z.object({
  id: z.string(),
  number: z.number(),
  displayNumber: z.string(),
  status: orderStatus,
  email: z.string(),
  currency: z.string(),
  totalMinor: z.number(),
  placedAt: z.date().nullable(),
  createdAt: z.date(),
  channelId: z.string(),
  lineCount: z.number(),
  paymentStatus: paymentStatus.nullable(),
  paymentProvider: z.string().nullable(),
});

// Address snapshot taken from the cart at checkout (validated as addressInput there).
const orderAddress = z.object({
  firstName: z.string(),
  lastName: z.string(),
  company: z.string().nullish(),
  line1: z.string(),
  line2: z.string().nullish(),
  city: z.string(),
  region: z.string().nullish(),
  postalCode: z.string().nullish(),
  country: z.string(),
  phone: z.string().nullish(),
});

// Staff view of an order. Payment session data and raw provider payloads stay internal.
export const adminOrderDetail = z.object({
  id: z.string(),
  number: z.number(),
  displayNumber: z.string(),
  status: orderStatus,
  holdPreviousStatus: orderStatus.nullable(),
  customerId: z.string().nullable(),
  customer: z.object({ id: z.string(), email: z.string().nullable(), firstName: z.string().nullable(), lastName: z.string().nullable() }).nullable(),
  email: z.string(),
  currency: z.string(),
  taxInclusive: z.boolean(),
  subtotalMinor: z.number(),
  discountMinor: z.number(),
  shippingMinor: z.number(),
  taxMinor: z.number(),
  totalMinor: z.number(),
  marketId: z.string(),
  channelId: z.string(),
  locale: z.string().nullable(),
  shippingAddress: orderAddress,
  billingAddress: orderAddress,
  shippingMethod: z.object({ rateId: z.string().nullish(), name: z.string(), amountMinor: z.number() }),
  notes: z.string().nullable(),
  tags: z.array(z.string()),
  customFields: z.unknown(),
  cancelReason: z.string().nullable(),
  cancelledAt: z.date().nullable(),
  placedAt: z.date().nullable(),
  deliveredAt: z.date().nullable(),
  affiliateId: z.string().nullable(),
  // [{ promotionId, name, code, amountMinor }]
  promotions: z.unknown(),
  version: z.number(),
  createdAt: z.date(),
  updatedAt: z.date(),
  lines: z.array(
    z.object({
      id: z.string(),
      productId: z.string(),
      variantId: z.string(),
      titleSnapshot: z.string(),
      variantTitle: z.string(),
      skuSnapshot: z.string(),
      unitPriceMinor: z.number(),
      compareAtMinor: z.number().nullable(),
      quantity: z.number(),
      discountMinor: z.number(),
      taxMinor: z.number(),
      totalMinor: z.number(),
      costMinor: z.number().nullable(),
      marginMinor: z.number().nullable(),
      customizations: z.unknown(),
      fulfilledQuantity: z.number(),
      refundedQuantity: z.number(),
    }),
  ),
  events: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      message: z.string(),
      data: z.unknown(),
      actorType: z.string(),
      actorId: z.string().nullable(),
      createdAt: z.date(),
    }),
  ),
  payments: z.array(
    z.object({
      id: z.string(),
      provider: z.string(),
      status: paymentStatus,
      amountMinor: z.number(),
      currency: z.string(),
      capturedMinor: z.number(),
      refundedMinor: z.number(),
      providerRef: z.string().nullable(),
      createdAt: z.date(),
      updatedAt: z.date(),
      transactions: z.array(
        z.object({
          id: z.string(),
          kind: z.enum(["AUTHORIZE", "CAPTURE", "VOID", "REFUND"]),
          status: z.enum(["SUCCESS", "FAILED", "PENDING"]),
          amountMinor: z.number(),
          providerRef: z.string().nullable(),
          createdAt: z.date(),
        }),
      ),
    }),
  ),
  fulfillments: z.array(
    z.object({
      id: z.string(),
      locationId: z.string(),
      status: fulfillmentStatus,
      carrier: z.string().nullable(),
      trackingNumber: z.string().nullable(),
      trackingUrl: z.string().nullable(),
      shippedAt: z.date().nullable(),
      deliveredAt: z.date().nullable(),
      version: z.number(),
      createdAt: z.date(),
      updatedAt: z.date(),
      lines: z.array(z.object({ id: z.string(), orderLineId: z.string(), quantity: z.number() })),
    }),
  ),
  refunds: z.array(
    z.object({
      id: z.string(),
      paymentId: z.string().nullable(),
      amountMinor: z.number(),
      currency: z.string(),
      method: z.enum(["ORIGINAL", "STORE_CREDIT", "MANUAL"]),
      reason: z.string().nullable(),
      lines: z.array(z.object({ orderLineId: z.string(), quantity: z.number(), restock: z.boolean() })),
      createdById: z.string().nullable(),
      createdAt: z.date(),
    }),
  ),
});

const approvalRequest = z.object({
  id: z.string(),
  action: z.string(),
  entityType: z.string(),
  entityId: z.string(),
  payload: z.unknown(),
  reason: z.string().nullable(),
  status: z.enum(["PENDING", "APPROVED", "REJECTED", "EXPIRED"]),
  requestedBy: z.string(),
  createdAt: z.date(),
});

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
    response: pageOf(orderListItem),
    handler: ({ query }) => orders.listAdminOrders(query),
  })
  .route({
    method: "get",
    path: "/:id",
    summary: "Order detail: lines with margin, timeline, payments, fulfillments, refunds",
    auth: "adminOrApiKey",
    permission: "orders.read",
    params: idParam,
    response: adminOrderDetail,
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
    response: adminOrderDetail,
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
    response: adminOrderDetail,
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
    response: adminOrderDetail,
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
    // above approvals.refund_threshold_minor the refund waits for a second approver (202 with the request)
    response: z.union([adminOrderDetail, z.object({ approvalRequired: z.literal(true), approval: approvalRequest })]),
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
    response: adminOrderDetail,
    handler: ({ actor, params, body }) => orders.cancel(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/:id/status",
    summary: "Set the order's status directly (staff override)",
    // Any status except Draft, either direction. Forward, what it implies is recorded too (see
    // orders.setStatus). Cancelled needs a reason and orders.cancel; On hold needs a reason.
    auth: "admin",
    permission: "orders.write",
    params: idParam,
    status: 200,
    body: z.object({
      status: orderStatus.exclude(["DRAFT"]),
      reason: z.string().trim().min(1).max(500).optional(),
      refund: z.boolean().default(false),
    }),
    response: adminOrderDetail,
    handler: ({ actor, params, body }) => {
      // cancelling keeps its own permission
      if (body.status === "CANCELLED" && !hasPermission("permissions" in actor! ? actor!.permissions : [], "orders.cancel")) {
        throw new DomainError("FORBIDDEN", "Missing permission orders.cancel");
      }
      return orders.setStatus(actor as Actor, params.id, body);
    },
  })
  .route({
    method: "post",
    path: "/:id/processing",
    summary: "Start processing the order (confirmed, being prepared)",
    auth: "admin",
    permission: "orders.write",
    params: idParam,
    status: 200,
    response: adminOrderDetail,
    handler: ({ actor, params }) => orders.startProcessing(actor!, params.id),
  })
  .route({
    method: "post",
    path: "/:id/shipping",
    summary: "Mark a fulfilled order as shipping (unsent shipments are marked shipped)",
    auth: "admin",
    permission: "orders.fulfill",
    params: idParam,
    status: 200,
    response: adminOrderDetail,
    handler: ({ actor, params }) => orders.markShipping(actor!, params.id),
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
    response: adminOrderDetail,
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
    response: adminOrderDetail,
    handler: ({ actor, params }) => orders.releaseHold(actor!, params.id),
  })
  .route({
    method: "post",
    path: "/:id/complete",
    summary: "Mark a delivered, paid order completed (shown as Fulfilled); happens automatically when both are true",
    auth: "admin",
    permission: "orders.write",
    params: idParam,
    status: 200,
    response: adminOrderDetail,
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
    response: adminOrderDetail,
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
    response: adminOrderDetail,
    handler: ({ actor, params, body }) => orders.setTags(actor!, params.id, body.tags),
  });

// What a shopper sees of their own order: no costs, margins or internal notes.
const storeOrder = z.object({
  id: z.string(),
  number: z.string(),
  status: orderStatus,
  email: z.string().nullable(),
  currency: z.string(),
  taxInclusive: z.boolean(),
  subtotalMinor: z.number(),
  discountMinor: z.number(),
  shippingMinor: z.number(),
  taxMinor: z.number(),
  totalMinor: z.number(),
  shippingAddress: z.unknown(),
  billingAddress: z.unknown(),
  shippingMethod: z.unknown(),
  placedAt: z.date().nullable(),
  lines: z.array(
    z.object({
      id: z.string(),
      variantId: z.string().nullable(),
      title: z.string(),
      variantTitle: z.string().nullable(),
      sku: z.string().nullable(),
      quantity: z.number(),
      unitPriceMinor: z.number(),
      totalMinor: z.number(),
      fulfilledQuantity: z.number(),
      refundedQuantity: z.number(),
    }),
  ),
  payments: z.array(z.object({ provider: z.string(), status: z.string(), amountMinor: z.number() })),
  fulfillments: z.array(
    z.object({
      id: z.string(),
      status: z.string(),
      carrier: z.string().nullable(),
      trackingNumber: z.string().nullable(),
      trackingUrl: z.string().nullable(),
      shippedAt: z.date().nullable(),
      deliveredAt: z.date().nullable(),
      lines: z.array(z.object({ orderLineId: z.string(), quantity: z.number() })),
    }),
  ),
  timeline: z.array(z.object({ type: z.string(), message: z.string(), createdAt: z.date() })),
});

export const storeOrdersRouter = new ApiRouter("/v1/store", "Store orders")
  .route({
    method: "get",
    path: "/account/orders",
    summary: "The signed-in customer's order history",
    auth: "customer",
    permission: "self.orders.read",
    query: cursorQuery,
    response: z.object({
      items: z.array(
        z.object({
          id: z.string(),
          number: z.string(),
          status: orderStatus,
          currency: z.string(),
          totalMinor: z.number(),
          placedAt: z.date().nullable(),
          createdAt: z.date(),
          lineCount: z.number(),
        }),
      ),
      nextCursor: z.string().nullable(),
    }),
    handler: ({ actor, query }) => orders.listCustomerOrders(actor!.id!, query),
  })
  .route({
    method: "get",
    path: "/orders/:id",
    summary: "An order the shopper placed (customers: any of theirs; guests: the one their cart became)",
    auth: "shopper",
    params: idParam,
    response: storeOrder,
    handler: ({ actor, params, res }) => {
      res.setHeader("cache-control", "no-store");
      return orders.shopperOrder(actor!, params.id);
    },
  });
