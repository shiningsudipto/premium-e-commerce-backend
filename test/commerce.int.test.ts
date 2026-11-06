import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DomainEvent } from "../src/core/outbox.js";
import { subscribersFor } from "../src/jobs/subscribers.js";
import { prisma } from "../src/lib/prisma.js";
import { api, bearer, created, guestToken, readyCart, registerCustomer, run, setup, staffSession, stockOf, teardown } from "./helpers.js";

// Phase 0 + 1 exit criteria (plan A-Phase 0/1): staff sign in with MFA, change a setting,
// audit lands in Mongo; a guest browses, searches, checks out and pays; staff fulfil and
// refund; stock stays correct, including two shoppers racing for the last unit.

let owner: Awaited<ReturnType<typeof staffSession>>;
let editor: Awaited<ReturnType<typeof staffSession>>;
let priceListId: string;
let product: { id: string; handle: string; variants: Array<{ id: string; sku: string }> };
let red: string;
let blue: string;
let orderId: string;
let guest: string;

beforeAll(async () => {
  await setup();
  owner = await staffSession("Owner");
  editor = await staffSession("Content Editor");
  const market = await prisma.market.findFirstOrThrow({ where: { isDefault: true } });
  priceListId = market.priceListId!;
});

afterAll(async () => {
  await teardown();
});

describe("catalog", () => {
  it("staff create and publish a product with priced, stocked variants", async () => {
    const res = await api()
      .post("/v1/admin/products")
      .set(bearer(owner.token))
      .send({
        handle: `${run}-duffel`,
        title: `Duffel ${run}`,
        vendor: "Test Vendor",
        tags: ["test"],
        options: [{ name: "Color", values: ["Red", "Blue"] }],
        attributes: { material: "canvas" },
        variants: [
          {
            sku: `${run}-RED`,
            optionValues: { Color: "Red" },
            costMinor: 50000,
            weightGrams: 900,
            prices: [{ priceListId, amountMinor: 200000 }],
            initialStock: 5,
          },
          {
            sku: `${run}-BLUE`,
            optionValues: { Color: "Blue" },
            costMinor: 50000,
            weightGrams: 900,
            prices: [{ priceListId, amountMinor: 200000 }],
            initialStock: 1,
          },
        ],
      })
      .expect(201);
    product = res.body;
    created.products.push(product.id);
    red = product.variants.find((v) => v.sku.endsWith("RED"))!.id;
    blue = product.variants.find((v) => v.sku.endsWith("BLUE"))!.id;
    expect(res.body.status).toBe("DRAFT");
    expect((await stockOf(red)).available).toBe(5);

    // drafts are invisible to the storefront
    await api().get(`/v1/store/products/${product.handle}`).expect(404);
    const published = await api().post(`/v1/admin/products/${product.id}/status`).set(bearer(owner.token)).send({ status: "ACTIVE" }).expect(200);
    expect(published.body.status).toBe("ACTIVE");
  });

  it("rejects a stale version (optimistic concurrency)", async () => {
    const res = await api().patch(`/v1/admin/products/${product.id}`).set(bearer(owner.token)).send({ version: 0, title: "stale" }).expect(409);
    expect(res.body.code).toBe("VERSION_CONFLICT");
  });

  it("a handle change creates a 301 redirect", async () => {
    const current = await api().get(`/v1/admin/products/${product.id}`).set(bearer(owner.token)).expect(200);
    const renamed = await api()
      .patch(`/v1/admin/products/${product.id}`)
      .set(bearer(owner.token))
      .send({ version: current.body.version, handle: `${run}-duffel-bag` })
      .expect(200);
    product.handle = renamed.body.handle;
    const redirects = await api().get("/v1/store/redirects").expect(200);
    expect(redirects.body).toContainEqual({ fromPath: `/products/${run}-duffel`, toPath: `/products/${run}-duffel-bag`, statusCode: 301 });
  });

  it("the storefront lists, filters, searches and shows it", async () => {
    const pdp = await api().get(`/v1/store/products/${product.handle}`).expect(200);
    expect(pdp.body.variants).toHaveLength(2);
    expect(pdp.body.variants[0].price).toMatchObject({ currency: "BDT", amountMinor: 200000 });
    expect(pdp.body.variants.find((v: { id: string }) => v.id === blue).stock).toBe("low_stock");
    // internal fields never reach the storefront
    expect(JSON.stringify(pdp.body)).not.toContain("costMinor");

    const filtered = await api().get(`/v1/store/products?option.Color=Red&attr.material=canvas&vendor=Test%20Vendor`).expect(200);
    expect(filtered.body.items.map((i: { handle: string }) => i.handle)).toContain(product.handle);
    const none = await api().get(`/v1/store/products?option.Color=Green&vendor=Test%20Vendor`).expect(200);
    expect(none.body.total).toBe(0);

    const search = await api()
      .get(`/v1/store/search?q=${encodeURIComponent(`Duffel ${run}`)}`)
      .expect(200);
    expect(search.body.items.map((i: { handle: string }) => i.handle)).toContain(product.handle);

    const availability = await api().get(`/v1/store/products/${product.handle}/availability`).expect(200);
    expect(availability.headers["cache-control"]).toBe("no-store");
  });
});

describe("platform", () => {
  it("every admin mutation is audited, and the audit record reaches Mongo", async () => {
    const rows = await prisma.outboxEvent.findMany({ where: { type: "audit.recorded", occurredAt: { gte: new Date(Date.now() - 600_000) } } });
    const row = rows.find((r) => (r.payload as { entityId?: string }).entityId === product.id);
    expect(row).toBeDefined();
    const event: DomainEvent = {
      id: row!.id,
      type: row!.type,
      version: row!.version,
      occurredAt: row!.occurredAt.toISOString(),
      actor: row!.actor as DomainEvent["actor"],
      data: row!.payload as Record<string, unknown>,
    };
    // what the worker does for this event
    for (const sub of subscribersFor(event.type)) await sub.handle(event);

    const audit = await api().get(`/v1/admin/audit?entityType=Product&entityId=${product.id}`).set(bearer(owner.token)).expect(200);
    expect(audit.body.items.length).toBeGreaterThan(0);
    expect(audit.body.items[0].actor).toMatchObject({ type: "admin", id: owner.id });
    // staff with audit.read_own only see their own actions
    const own = await api().get(`/v1/admin/audit?entityType=Product&entityId=${product.id}`).set(bearer(editor.token)).expect(200);
    expect(own.body.items).toHaveLength(0);
  });

  it("enforces permissions and account types", async () => {
    await api().get("/v1/admin/orders").expect(401);
    await api().get("/v1/admin/orders").set(bearer(editor.token)).expect(403);
    await api().get("/v1/admin/products").set(bearer(editor.token)).expect(200);
    const g = await guestToken();
    await api().get("/v1/admin/orders").set(bearer(g)).expect(403);
    await api().get("/v1/store/account").set(bearer(owner.token)).expect(403);
  });

  it("settings resolve per scope and apply immediately", async () => {
    const market = await prisma.market.findFirstOrThrow({ where: { isDefault: true } });
    const g = await guestToken();
    const cart = await readyCart(g, red, 1);
    try {
      await api()
        .put("/v1/admin/settings/checkout.guest_enabled")
        .set(bearer(owner.token))
        .send({ scope: "market", scopeId: market.id, value: false })
        .expect(200);
      const denied = await api()
        .post(`/v1/store/checkout/${cart.id}/place-order`)
        .set(bearer(g))
        .set("Idempotency-Key", `${run}-guest-off`)
        .send({ paymentProvider: "manual" })
        .expect(403);
      expect(denied.body.code).toBe("GUEST_CHECKOUT_DISABLED");
    } finally {
      await api().delete(`/v1/admin/settings/checkout.guest_enabled?scope=market&scopeId=${market.id}`).set(bearer(owner.token)).expect(204);
    }
    const bad = await api().put("/v1/admin/settings/checkout.guest_enabled").set(bearer(owner.token)).send({ scope: "global", value: "yes" }).expect(400);
    expect(bad.body.code).toBe("VALIDATION_FAILED");
  });

  it("feature flags are evaluated with targeting", async () => {
    const before = await prisma.featureFlag.findUniqueOrThrow({ where: { key: "reviews" } });
    try {
      await api()
        .put("/v1/admin/flags/reviews")
        .set(bearer(owner.token))
        .send({ enabled: true, targeting: { customerIds: ["someone-else"] } })
        .expect(200);
      expect((await api().get("/v1/store/flags").expect(200)).body.reviews).toBe(false);
      await api().put("/v1/admin/flags/reviews").set(bearer(owner.token)).send({ targeting: {} }).expect(200);
      expect((await api().get("/v1/store/flags").expect(200)).body.reviews).toBe(true);
    } finally {
      await api()
        .put("/v1/admin/flags/reviews")
        .set(bearer(owner.token))
        .send({ enabled: before.enabled, targeting: before.targeting as object })
        .expect(200);
    }
  });
});

describe("checkout", () => {
  it("a guest builds a cart; the API reprices it and quotes shipping and tax", async () => {
    guest = await guestToken();
    const cart = await readyCart(guest, red, 2);
    expect(cart.subtotalMinor).toBe(400000);
    expect(cart.readyForCheckout).toBe(true);
    expect(cart.shippingMinor).toBeGreaterThanOrEqual(0);
    // seeded market is tax-inclusive: tax is shown but not added
    expect(cart.totalMinor).toBe(cart.subtotalMinor + cart.shippingMinor);

    const tooMany = await api().post(`/v1/store/carts/${cart.id}/lines`).set(bearer(guest)).send({ variantId: blue, quantity: 2 }).expect(409);
    expect(tooMany.body.code).toBe("INSUFFICIENT_STOCK");

    // another shopper can't see this cart
    await api()
      .get(`/v1/store/carts/${cart.id}`)
      .set(bearer(await guestToken()))
      .expect(404);

    const summary = await api().get(`/v1/store/checkout/${cart.id}`).set(bearer(guest)).expect(200);
    expect(summary.body.paymentMethods.map((m: { key: string }) => m.key)).toContain("manual");
    created.carts.push(cart.id);
  });

  it("placing an order requires an Idempotency-Key and replays on retry", async () => {
    const cart = await api().post("/v1/store/carts").set(bearer(guest)).expect(200);
    const missing = await api().post(`/v1/store/checkout/${cart.body.id}/place-order`).set(bearer(guest)).send({ paymentProvider: "manual" }).expect(400);
    expect(missing.body.code).toBe("IDEMPOTENCY_KEY_REQUIRED");

    const key = `${run}-place-1`;
    const first = await api()
      .post(`/v1/store/checkout/${cart.body.id}/place-order`)
      .set(bearer(guest))
      .set("Idempotency-Key", key)
      .send({ paymentProvider: "manual" })
      .expect(201);
    orderId = first.body.orderId;
    created.orders.push(orderId);
    expect(first.body.status).toBe("PENDING_PAYMENT");
    expect(first.body.payment.session).toMatchObject({ type: "manual" });

    const replay = await api()
      .post(`/v1/store/checkout/${cart.body.id}/place-order`)
      .set(bearer(guest))
      .set("Idempotency-Key", key)
      .send({ paymentProvider: "manual" })
      .expect(201);
    expect(replay.body.orderId).toBe(orderId);
    const reused = await api()
      .post(`/v1/store/checkout/${cart.body.id}/place-order`)
      .set(bearer(guest))
      .set("Idempotency-Key", key)
      .send({ paymentProvider: "manual", notes: "different" })
      .expect(422);
    expect(reused.body.code).toBe("IDEMPOTENCY_KEY_REUSED");

    // stock reserved at placement; the event committed with the order
    expect(await stockOf(red)).toMatchObject({ onHand: 5, reserved: 2, available: 3 });
    const events = await prisma.outboxEvent.findMany({ where: { type: "order.placed" }, orderBy: { occurredAt: "desc" }, take: 20 });
    expect(events.some((e) => (e.payload as { orderId: string }).orderId === orderId)).toBe(true);

    // the guest can see their confirmation; nobody else can
    const view = await api().get(`/v1/store/orders/${orderId}`).set(bearer(guest)).expect(200);
    expect(view.body.number).toMatch(/\d{4,}$/);
    expect(JSON.stringify(view.body)).not.toContain("costMinor");
    await api()
      .get(`/v1/store/orders/${orderId}`)
      .set(bearer(await guestToken()))
      .expect(404);
  });

  it("two shoppers racing for the last unit: exactly one wins", async () => {
    const [a, b] = [await guestToken(), await guestToken()];
    const [cartA, cartB] = [await readyCart(a, blue, 1), await readyCart(b, blue, 1)];
    const place = (token: string, cartId: string) =>
      api()
        .post(`/v1/store/checkout/${cartId}/place-order`)
        .set(bearer(token))
        .set("Idempotency-Key", `${run}-race-${cartId}`)
        .send({ paymentProvider: "manual" });
    const results = await Promise.all([place(a, cartA.id), place(b, cartB.id)]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)!.body.code).toBe("INSUFFICIENT_STOCK");
    const winner = results.find((r) => r.status === 201)!.body.orderId as string;
    created.orders.push(winner);
    expect(await stockOf(blue)).toMatchObject({ onHand: 1, reserved: 1, available: 0 });

    // cancelling releases the reservation
    const cancelled = await api().post(`/v1/admin/orders/${winner}/cancel`).set(bearer(owner.token)).send({ reason: "test" }).expect(200);
    expect(cancelled.body.status).toBe("CANCELLED");
    expect(cancelled.body.payments[0].status).toBe("VOIDED");
    expect(await stockOf(blue)).toMatchObject({ onHand: 1, reserved: 0, available: 1 });
  });
});

describe("order management", () => {
  it("pay-later orders can ship before payment; staff then record payment", async () => {
    const fulfilled = await api()
      .post(`/v1/admin/orders/${orderId}/fulfillments`)
      .set(bearer(owner.token))
      .send({ carrier: "Pathao", trackingNumber: "PX1" })
      .expect(201);
    expect(fulfilled.body.status).toBe("FULFILLED");
    expect(await stockOf(red)).toMatchObject({ onHand: 3, reserved: 0, available: 3 });
    expect(fulfilled.body.lines[0].marginMinor).toBe(2 * (200000 - 50000));

    // a fully fulfilled order can't be fulfilled again
    const again = await api().post(`/v1/admin/orders/${orderId}/fulfillments`).set(bearer(owner.token)).send({}).expect(409);
    expect(again.body.code).toBe("INVALID_STATE_TRANSITION");

    const paid = await api().post(`/v1/admin/orders/${orderId}/mark-paid`).set(bearer(owner.token)).send({ reference: "COD-123" }).expect(200);
    expect(paid.body.status).toBe("FULFILLED");
    expect(paid.body.payments[0]).toMatchObject({ status: "CAPTURED", capturedMinor: paid.body.totalMinor });
  });

  it("refunds a line with restock and blocks over-refunds", async () => {
    const order = await api().get(`/v1/admin/orders/${orderId}`).set(bearer(owner.token)).expect(200);
    const line = order.body.lines[0];
    // the response schema keeps provider session data and raw payloads out of the admin view
    expect(order.body.payments[0]).not.toHaveProperty("session");
    expect(order.body.payments[0].transactions[0]).not.toHaveProperty("raw");
    const list = await api().get("/v1/admin/orders").query({ q: String(order.body.number) }).set(bearer(owner.token)).expect(200);
    expect(list.body.items[0]).toMatchObject({ id: orderId, displayNumber: order.body.displayNumber, lineCount: order.body.lines.length });
    const refunded = await api()
      .post(`/v1/admin/orders/${orderId}/refunds`)
      .set(bearer(owner.token))
      .set("Idempotency-Key", `${run}-refund-1`)
      .send({ lines: [{ orderLineId: line.id, quantity: 1, restock: true }], reason: "damaged box" })
      .expect(201);
    expect(refunded.body.payments[0].status).toBe("PARTIALLY_REFUNDED");
    expect(refunded.body.refunds).toHaveLength(1);
    expect(await stockOf(red)).toMatchObject({ onHand: 4, available: 4 });

    const tooMuch = await api()
      .post(`/v1/admin/orders/${orderId}/refunds`)
      .set(bearer(owner.token))
      .set("Idempotency-Key", `${run}-refund-2`)
      .send({ amountMinor: refunded.body.totalMinor })
      .expect(422);
    expect(tooMuch.body.code).toBe("REFUND_EXCEEDS_CAPTURED");
  });

  it("delivery completes the order lifecycle", async () => {
    const order = await api().get(`/v1/admin/orders/${orderId}`).set(bearer(owner.token)).expect(200);
    const delivered = await api()
      .patch(`/v1/admin/orders/fulfillments/${order.body.fulfillments[0].id}`)
      .set(bearer(owner.token))
      .send({ status: "DELIVERED" })
      .expect(200);
    expect(delivered.body.status).toBe("DELIVERED");
    const done = await api().post(`/v1/admin/orders/${orderId}/complete`).set(bearer(owner.token)).expect(200);
    expect(done.body.status).toBe("COMPLETED");
    const invalid = await api().post(`/v1/admin/orders/${orderId}/hold`).set(bearer(owner.token)).send({ reason: "x" }).expect(409);
    expect(invalid.body.code).toBe("INVALID_STATE_TRANSITION");
  });
});

describe("customer account", () => {
  it("customers manage their own profile and addresses only", async () => {
    const c = await registerCustomer();
    const me = await api().get("/v1/store/account").set(bearer(c.token)).expect(200);
    expect(me.body.email).toBe(c.email);
    expect(me.body).not.toHaveProperty("passwordHash");

    const addr = await api()
      .post("/v1/store/account/addresses")
      .set(bearer(c.token))
      .send({ firstName: "T", lastName: "C", line1: "1 Road", city: "Dhaka", country: "bd", isDefaultShipping: true })
      .expect(201);
    expect(addr.body.country).toBe("BD");

    const other = await registerCustomer();
    await api().delete(`/v1/store/account/addresses/${addr.body.id}`).set(bearer(other.token)).expect(404);
    await api().get(`/v1/store/orders/${orderId}`).set(bearer(other.token)).expect(404);

    const orders = await api().get("/v1/store/account/orders").set(bearer(c.token)).expect(200);
    expect(orders.body.items).toEqual([]);
  });
});
