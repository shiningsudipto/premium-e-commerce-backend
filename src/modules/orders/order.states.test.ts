import { describe, expect, it } from "vitest";
import { DomainError } from "../../core/errors.js";
import { fulfillmentStates, orderStates, paymentStates } from "./order.states.js";

describe("order state machine (spec §14.1)", () => {
  it("allows the happy path", () => {
    const path = ["DRAFT", "PENDING_PAYMENT", "PAID", "PROCESSING", "PARTIALLY_FULFILLED", "FULFILLED", "SHIPPING", "DELIVERED", "COMPLETED"] as const;
    for (let i = 1; i < path.length; i++) expect(orderStates.can(path[i - 1], path[i])).toBe(true);
  });

  it("fits processing before fulfilment and shipping before delivery", () => {
    expect(orderStates.can("PENDING_PAYMENT", "PROCESSING")).toBe(true);
    expect(orderStates.can("PROCESSING", "FULFILLED")).toBe(true);
    expect(orderStates.can("PROCESSING", "CANCELLED")).toBe(true);
    expect(orderStates.can("ON_HOLD", "PROCESSING")).toBe(true);
    expect(orderStates.can("SHIPPING", "CANCELLED")).toBe(false);
    expect(orderStates.can("PARTIALLY_FULFILLED", "SHIPPING")).toBe(false);
    expect(orderStates.can("SHIPPING", "COMPLETED")).toBe(false);
  });

  it("rejects transitions that aren't listed", () => {
    expect(orderStates.can("DELIVERED", "PAID")).toBe(false);
    expect(orderStates.can("CANCELLED", "PAID")).toBe(false);
    expect(orderStates.can("FULFILLED", "CANCELLED")).toBe(false);
    expect(() => orderStates.assert("COMPLETED", "CANCELLED")).toThrow(DomainError);
    try {
      orderStates.assert("COMPLETED", "CANCELLED");
    } catch (err) {
      expect((err as DomainError).code).toBe("INVALID_STATE_TRANSITION");
    }
  });

  it("only allows hold from paid or partially fulfilled", () => {
    expect(orderStates.can("PAID", "ON_HOLD")).toBe(true);
    expect(orderStates.can("PENDING_PAYMENT", "ON_HOLD")).toBe(false);
  });
});

describe("payment state machine (spec §14.2)", () => {
  it("covers capture, partial and full refunds, and voids", () => {
    expect(paymentStates.can("PENDING", "AUTHORIZED")).toBe(true);
    expect(paymentStates.can("AUTHORIZED", "CAPTURED")).toBe(true);
    expect(paymentStates.can("CAPTURED", "PARTIALLY_REFUNDED")).toBe(true);
    expect(paymentStates.can("PARTIALLY_REFUNDED", "REFUNDED")).toBe(true);
    expect(paymentStates.can("AUTHORIZED", "VOIDED")).toBe(true);
    expect(paymentStates.can("CAPTURED", "VOIDED")).toBe(false);
    expect(paymentStates.can("REFUNDED", "CAPTURED")).toBe(false);
  });
});

describe("fulfillment state machine (spec §14.3)", () => {
  it("allows skipping forward and failed-delivery handling", () => {
    expect(fulfillmentStates.can("PENDING", "SHIPPED")).toBe(true);
    expect(fulfillmentStates.can("SHIPPED", "FAILED_DELIVERY")).toBe(true);
    expect(fulfillmentStates.can("FAILED_DELIVERY", "RETURNED_TO_SENDER")).toBe(true);
    expect(fulfillmentStates.can("DELIVERED", "SHIPPED")).toBe(false);
  });
});
