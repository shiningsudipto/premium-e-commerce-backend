import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, bearer, created, guestToken, placeOrder, readyCart, run, setup, staffSession, stockedProduct, stockOf, teardown } from "./helpers.js";

// PROCESSING (staff confirmed the order, it's being prepared) and SHIPPING (everything is
// with the courier): entered by hand or, for SHIPPING, automatically from the shipments.

let owner: Awaited<ReturnType<typeof staffSession>>;
let variantId: string;

beforeAll(async () => {
  await setup();
  owner = await staffSession("Owner");
  ({ variantId } = await stockedProduct(owner.token, { suffix: "statuses", stock: 20 }));
});

afterAll(async () => {
  await teardown();
});

async function newOrder(label: string, quantity = 2) {
  const guest = await guestToken();
  const cart = await readyCart(guest, variantId, quantity);
  const placed = await placeOrder(guest, cart.id, `${run}-${label}`);
  expect(placed.status).toBe(201);
  created.orders.push(placed.body.orderId);
  return placed.body.orderId as string;
}

const admin = (path: string) => api().post(`/v1/admin/orders/${path}`).set(bearer(owner.token));

describe("processing and shipping statuses", () => {
  it("cash on delivery: processing → partly shipped → shipping (automatic) → delivered", async () => {
    const id = await newOrder("cod");
    const processing = await admin(`${id}/processing`).expect(200);
    expect(processing.body.status).toBe("PROCESSING");
    expect(processing.body.events.at(-1)).toMatchObject({ type: "status_changed", data: { from: "PENDING_PAYMENT", to: "PROCESSING" } });

    // hold and release return to processing
    await admin(`${id}/hold`).send({ reason: "customer asked to wait" }).expect(200);
    expect((await admin(`${id}/release`).expect(200)).body.status).toBe("PROCESSING");

    const line = processing.body.lines[0];
    const part = await admin(`${id}/fulfillments`)
      .send({ lines: [{ orderLineId: line.id, quantity: 1 }], status: "SHIPPED" })
      .expect(201);
    expect(part.body.status).toBe("PARTIALLY_FULFILLED");
    // the rest goes as a pending shipment: fulfilled, but not everything has left yet
    const rest = await admin(`${id}/fulfillments`).send({ status: "PENDING" }).expect(201);
    expect(rest.body.status).toBe("FULFILLED");

    // advancing the last shipment to shipped moves the order to shipping by itself
    const pending = rest.body.fulfillments.find((f: { status: string }) => f.status === "PENDING");
    const shipping = await api()
      .patch(`/v1/admin/orders/fulfillments/${pending.id}`)
      .set(bearer(owner.token))
      .send({ status: "SHIPPED" })
      .expect(200);
    expect(shipping.body.status).toBe("SHIPPING");
    // shipping can't be cancelled
    expect((await admin(`${id}/cancel`).send({ reason: "x" }).expect(409)).body.code).toBe("INVALID_STATE_TRANSITION");

    let latest = shipping.body;
    for (const f of shipping.body.fulfillments) {
      latest = (await api().patch(`/v1/admin/orders/fulfillments/${f.id}`).set(bearer(owner.token)).send({ status: "DELIVERED" }).expect(200)).body;
    }
    // received but the cash isn't recorded yet: delivered, and it can't be closed by hand
    expect(latest.status).toBe("DELIVERED");
    expect((await admin(`${id}/complete`).expect(409)).body.code).toBe("CONFLICT");
    // recording the cash closes it
    const paid = await admin(`${id}/mark-paid`).send({ reference: "COD-1" }).expect(200);
    expect(paid.body.status).toBe("COMPLETED");
    expect(paid.body.events.find((e: { data: { to?: string } }) => e.data.to === "COMPLETED")).toMatchObject({
      type: "status_changed",
      data: { from: "DELIVERED", automatic: true },
    });
  });

  it("mark shipping sends the shipments still waiting and moves the order", async () => {
    const id = await newOrder("mark", 1);
    const fulfilled = await admin(`${id}/fulfillments`).send({ status: "PENDING" }).expect(201);
    expect(fulfilled.body.status).toBe("FULFILLED");
    const shipping = await admin(`${id}/shipping`).expect(200);
    expect(shipping.body.status).toBe("SHIPPING");
    expect(shipping.body.fulfillments[0]).toMatchObject({ status: "SHIPPED" });
    expect(shipping.body.fulfillments[0].shippedAt).not.toBeNull();
    // only from fulfilled
    expect((await admin(`${id}/shipping`).expect(409)).body.code).toBe("INVALID_STATE_TRANSITION");
  });

  it("processing can be cancelled, and only an order that's fulfilled can be marked shipping", async () => {
    const id = await newOrder("cancel", 1);
    await admin(`${id}/processing`).expect(200);
    expect((await admin(`${id}/shipping`).expect(409)).body.code).toBe("INVALID_STATE_TRANSITION");
    const cancelled = await admin(`${id}/cancel`).send({ reason: "customer changed their mind" }).expect(200);
    expect(cancelled.body.status).toBe("CANCELLED");
  });

  it("staff set any status directly; going forward records the payment and shipments it implies", async () => {
    const id = await newOrder("set-done", 2);
    const before = await stockOf(variantId);
    const set = (status: string, extra: Record<string, unknown> = {}) => admin(`${id}/status`).send({ status, ...extra });

    // straight from awaiting payment to fulfilled (received and paid)
    const done = (await set("COMPLETED").expect(200)).body;
    expect(done.status).toBe("COMPLETED");
    expect(done.deliveredAt).not.toBeNull();
    expect(done.payments[0]).toMatchObject({ status: "CAPTURED" });
    expect(done.fulfillments).toHaveLength(1);
    expect(done.fulfillments[0]).toMatchObject({ status: "DELIVERED" });
    expect(done.lines[0].fulfilledQuantity).toBe(2);
    // the 2 units left the shelf
    const after = await stockOf(variantId);
    expect(after.onHand).toBe(before.onHand - 2);
    expect(after.reserved).toBe(before.reserved - 2);

    // back again: only the status changes
    const back = (await set("SHIPPING").expect(200)).body;
    expect(back.status).toBe("SHIPPING");
    expect(back.fulfillments).toHaveLength(1);
    expect(back.payments[0].status).toBe("CAPTURED");
    expect(back.events.find((e: { data: { to?: string } }) => e.data.to === "SHIPPING")).toMatchObject({ data: { manual: true } });
    // same status: nothing to do
    await set("SHIPPING").expect(400);
  });

  it("shipping by hand ships what's left without touching the payment; hold and cancel need a reason", async () => {
    const id = await newOrder("set-ship", 1);
    const set = (status: string, extra: Record<string, unknown> = {}) => admin(`${id}/status`).send({ status, ...extra });

    const shipping = (await set("SHIPPING").expect(200)).body;
    expect(shipping.status).toBe("SHIPPING");
    expect(shipping.fulfillments[0]).toMatchObject({ status: "SHIPPED" });
    expect(shipping.payments[0].status).toBe("PENDING");

    expect((await set("PROCESSING").expect(200)).body.status).toBe("PROCESSING");
    await set("ON_HOLD").expect(400);
    expect((await set("ON_HOLD", { reason: "address check" }).expect(200)).body.status).toBe("ON_HOLD");
    expect((await admin(`${id}/release`).expect(200)).body.status).toBe("PROCESSING");

    await set("CANCELLED").expect(400);
    const cancelled = (await set("CANCELLED", { reason: "duplicate order" }).expect(200)).body;
    expect(cancelled).toMatchObject({ status: "CANCELLED", cancelReason: "duplicate order" });
    expect(cancelled.payments[0].status).toBe("VOIDED");
    // a cancelled order stays cancelled
    expect((await set("PAID").expect(409)).body.code).toBe("INVALID_STATE_TRANSITION");

    // staff without orders.write can't
    const editor = await staffSession("Content Editor");
    await api().post(`/v1/admin/orders/${id}/status`).set(bearer(editor.token)).send({ status: "PAID" }).expect(403);
  });
});
