import { createStateMachine } from "../../core/state-machine.js";
import type { FulfillmentStatus, OrderStatus, PaymentStatus } from "../../generated/prisma/enums.js";

// Spec §14.1, plus PENDING_PAYMENT → (PARTIALLY_)FULFILLED for pay-later payment methods
// (cash on delivery). The service only takes that path when the order's payment provider
// is pay-later; see docs/adr/0006-pay-later-orders.md.
export const orderStates = createStateMachine<OrderStatus>("Order", {
  DRAFT: ["PENDING_PAYMENT", "CANCELLED"],
  PENDING_PAYMENT: ["PAID", "CANCELLED", "PARTIALLY_FULFILLED", "FULFILLED"],
  PAID: ["PARTIALLY_FULFILLED", "FULFILLED", "ON_HOLD", "CANCELLED"],
  PARTIALLY_FULFILLED: ["FULFILLED", "ON_HOLD"],
  // release returns to the status recorded in holdPreviousStatus
  ON_HOLD: ["PAID", "PARTIALLY_FULFILLED"],
  FULFILLED: ["DELIVERED"],
  DELIVERED: ["COMPLETED"],
  COMPLETED: [],
  CANCELLED: [],
});

// Spec §14.2, plus PENDING → VOIDED when an order is cancelled before any money moved.
export const paymentStates = createStateMachine<PaymentStatus>("Payment", {
  PENDING: ["AUTHORIZED", "FAILED", "VOIDED"],
  AUTHORIZED: ["CAPTURED", "VOIDED"],
  CAPTURED: ["PARTIALLY_REFUNDED", "REFUNDED"],
  PARTIALLY_REFUNDED: ["PARTIALLY_REFUNDED", "REFUNDED"],
  REFUNDED: [],
  FAILED: [],
  VOIDED: [],
});

// Spec §14.3. Steps may be skipped forward (e.g. PENDING → SHIPPED for a single-person shop).
export const fulfillmentStates = createStateMachine<FulfillmentStatus>("Fulfillment", {
  PENDING: ["PICKING", "PACKED", "SHIPPED"],
  PICKING: ["PACKED", "SHIPPED"],
  PACKED: ["SHIPPED"],
  SHIPPED: ["IN_TRANSIT", "DELIVERED", "FAILED_DELIVERY"],
  IN_TRANSIT: ["DELIVERED", "FAILED_DELIVERY"],
  FAILED_DELIVERY: ["RETURNED_TO_SENDER", "SHIPPED"],
  DELIVERED: [],
  RETURNED_TO_SENDER: [],
});
