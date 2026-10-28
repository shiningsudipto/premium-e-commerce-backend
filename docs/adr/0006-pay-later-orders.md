# 0006 — Pay-later orders (cash on delivery)

**Context.** Phase 1 ships only the manual payment provider (cash on delivery or bank transfer). The spec's order state machine (§14.1) requires `PAID` before fulfillment, but cash on delivery is only collected at delivery.

**Decision.** Each payment provider declares `payLater`. When an order's active payment is pay-later, the order may move from `PENDING_PAYMENT` straight to `PARTIALLY_FULFILLED` or `FULFILLED`. Staff record the cash with `POST /v1/admin/orders/:id/mark-paid`. That captures the payment and emits `order.paid` without changing the fulfillment status. The job that cancels unpaid orders skips pay-later orders.

This adds two transitions to the spec's tables:

- **Order:** `PENDING_PAYMENT → PARTIALLY_FULFILLED | FULFILLED`, taken only for pay-later payments.
- **Payment:** `PENDING → VOIDED`, when an order is cancelled before any money moved.

**Consequences.** Phase 2 affiliate earnings must start from the `order.paid` event, not from the order status, because cash-on-delivery orders reach `FULFILLED` before they are paid.
