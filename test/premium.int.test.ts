import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DomainEvent } from "../src/core/outbox.js";
import { prisma } from "../src/lib/prisma.js";
import { AnalyticsEventModel } from "../src/mongo/models.js";
import { evaluateTiers } from "../src/modules/affiliates/affiliates-growth.service.js";
import { createEarningsForOrder, processClick } from "../src/modules/affiliates/affiliates.service.js";
import { sendDueReports } from "../src/modules/reports/builder.service.js";
import { deliver, fanOut, sign } from "../src/modules/webhooks/webhooks.service.js";
import { runForEvent } from "../src/modules/workflows/workflows.service.js";
import { decryptSecret } from "../src/core/crypto.js";
import {
  api,
  app,
  bearer,
  created,
  guestToken,
  placeOrder,
  readyCart,
  registerCustomer,
  run,
  setup,
  staffSession,
  stockedProduct,
  teardown,
  withFlag,
  withSetting,
} from "./helpers.js";

let owner: Awaited<ReturnType<typeof staffSession>>;
let admin: Awaited<ReturnType<typeof staffSession>>;
let editor: Awaited<ReturnType<typeof staffSession>>;
let item: Awaited<ReturnType<typeof stockedProduct>>;
let sofa: Awaited<ReturnType<typeof stockedProduct>>;
let paidOrderId: string;

const eventFor = async (type: string, orderId: string): Promise<DomainEvent> => {
  // filter on the order in the database: on a busy shared database the test's own event may not be
  // among the latest few of its type
  const row = (await prisma.outboxEvent.findFirst({
    where: { type, payload: { path: ["orderId"], equals: orderId } },
    orderBy: { occurredAt: "desc" },
  }))!;
  return {
    id: row.id,
    type: row.type,
    version: row.version,
    occurredAt: row.occurredAt.toISOString(),
    actor: row.actor as DomainEvent["actor"],
    data: row.payload as Record<string, unknown>,
  };
};

// a paid order with both products (for recommendations, approvals, webhooks, workflows)
async function paidOrder() {
  const g = await guestToken();
  const cart = await readyCart(g, item.variantId, 2);
  await api().post(`/v1/store/carts/${cart.id}/lines`).set(bearer(g)).send({ variantId: sofa.variantId, quantity: 1 }).expect(200);
  const placed = await placeOrder(g, cart.id, `${run}-paid-${Math.random()}`);
  expect(placed.status).toBe(201);
  created.orders.push(placed.body.orderId);
  await api().post(`/v1/admin/orders/${placed.body.orderId}/fulfillments`).set(bearer(owner.token)).send({}).expect(201);
  await api().post(`/v1/admin/orders/${placed.body.orderId}/mark-paid`).set(bearer(owner.token)).send({ reference: "COD" }).expect(200);
  return placed.body.orderId as string;
}

beforeAll(async () => {
  await setup();
  owner = await staffSession("Owner");
  admin = await staffSession("Admin");
  editor = await staffSession("Content Editor");
  item = await stockedProduct(owner.token, { suffix: "lamp", stock: 200 });
  sofa = await stockedProduct(owner.token, { suffix: "sofa", stock: 200, tags: ["furniture"] });
  paidOrderId = await paidOrder();
});

afterAll(teardown);

describe("advanced search (spec §5.4)", () => {
  it("synonyms, pins and query redirects", async () => {
    const word = `${run}couch`;
    await api()
      .post("/v1/admin/search/synonyms")
      .set(bearer(owner.token))
      .send({ terms: ["sofa", word] })
      .expect(201);
    const found = await api().get(`/v1/store/search?q=${word}`).expect(200);
    expect(found.body.items.map((p: { handle: string }) => p.handle)).toContain(sofa.handle);

    await api()
      .put("/v1/admin/search/rules")
      .set(bearer(owner.token))
      .send({ query: word, pinnedIds: [item.productId] })
      .expect(200);
    const pinned = await api().get(`/v1/store/search?q=${word}`).expect(200);
    expect(pinned.body.items[0].handle).toBe(item.handle);

    await api()
      .put("/v1/admin/search/redirects")
      .set(bearer(owner.token))
      .send({ query: `${run} returns`, target: "/pages/returns" })
      .expect(200);
    expect(
      (
        await api()
          .get(`/v1/store/search?q=${encodeURIComponent(`${run} RETURNS`)}`)
          .expect(200)
      ).body.redirect,
    ).toBe("/pages/returns");
    await api().put("/v1/admin/search/rules").set(bearer(editor.token)).send({ query: "x" }).expect(403);
  });
});

describe("recommendations (spec §6.2)", () => {
  it("manual relations first, then co-purchases", async () => {
    const fbt = await api().get(`/v1/store/recommendations?placement=frequently_bought_together&productId=${item.productId}`).expect(200);
    expect(fbt.body.items.map((p: { id: string }) => p.id)).toContain(sofa.productId);

    await api()
      .put(`/v1/admin/products/${sofa.productId}/relations`)
      .set(bearer(owner.token))
      .send({ kind: "UPSELL", relatedIds: [item.productId] })
      .expect(200);
    const upsell = await api().get(`/v1/store/recommendations?placement=upsell&productId=${sofa.productId}`).expect(200);
    expect(upsell.body.items.map((p: { id: string }) => p.id)).toEqual([item.productId]);

    const recent = await api().get(`/v1/store/recommendations?placement=recently_viewed&productIds=${sofa.productId},nope,${item.productId}`).expect(200);
    expect(recent.body.items.map((p: { id: string }) => p.id)).toEqual([sofa.productId, item.productId]);

    // without hand-picked relations, related and complete-the-look fall back to products sharing
    // categories or tags (this query used to fail with "operator does not exist: text = text[]")
    for (const placement of ["related", "complete_the_look"]) {
      const res = await api().get(`/v1/store/recommendations?placement=${placement}&productId=${item.productId}&limit=4`).expect(200);
      expect(Array.isArray(res.body.items)).toBe(true);
      expect(res.body.items.map((p: { id: string }) => p.id)).not.toContain(item.productId);
    }
  });
});

describe("A/B testing (spec §5.1)", () => {
  it("assigns variants, joins orders to them and reports results", async () => {
    const exp = await api()
      .post("/v1/admin/experiments")
      .set(bearer(owner.token))
      .send({
        key: `${run}-hero`,
        name: "Hero copy",
        variants: [
          { key: "control", weight: 50 },
          { key: "bold", weight: 50 },
        ],
      })
      .expect(201);
    const running = await api().post(`/v1/admin/experiments/${exp.body.id}/status`).set(bearer(owner.token)).send({ status: "RUNNING" }).expect(200);

    const visitor = `${run}-visitor-1`;
    const assigned = await api().get(`/v1/store/experiments?visitorId=${visitor}`).expect(200);
    const variant = assigned.body[`${run}-hero`];
    expect(["control", "bold"]).toContain(variant);
    expect((await api().get(`/v1/store/experiments?visitorId=${visitor}`).expect(200)).body[`${run}-hero`]).toBe(variant);

    await api()
      .post("/v1/store/events")
      .send({ visitorId: visitor, events: [{ type: "experiment_exposure", experiments: { [`${run}-hero`]: variant } }] })
      .expect(202);
    // what the worker does with the queued beacon
    await AnalyticsEventModel.create({ type: "experiment_exposure", visitorId: visitor, experiments: { [`${run}-hero`]: variant }, occurredAt: new Date() });

    const g = await guestToken();
    const cart = await readyCart(g, item.variantId, 1);
    await api()
      .patch(`/v1/store/carts/${cart.id}`)
      .set(bearer(g))
      .send({ experiments: { [`${run}-hero`]: variant } })
      .expect(200);
    const placed = await placeOrder(g, cart.id, `${run}-exp`);
    expect(placed.status).toBe(201);
    created.orders.push(placed.body.orderId);

    const results = await api().get(`/v1/admin/experiments/${exp.body.id}/results`).set(bearer(owner.token)).expect(200);
    const row = results.body.variants.find((v: { variant: string }) => v.variant === variant);
    expect(row).toMatchObject({ visitors: 1, orders: 1 });
    const changed = await api()
      .put(`/v1/admin/experiments/${exp.body.id}`)
      .set(bearer(owner.token))
      .send({
        key: `${run}-hero`,
        name: "x",
        variants: [
          { key: "a", weight: 1 },
          { key: "b", weight: 1 },
        ],
        version: running.body.version,
      })
      .expect(409);
    expect(changed.body.code).toBe("CONFLICT");
  });
});

describe("workflow rules and second approvers (spec §10.4)", () => {
  it("tags matching orders once per event and logs the run", async () => {
    await api()
      .post("/v1/admin/workflows")
      .set(bearer(owner.token))
      .send({ name: `${run} bad`, trigger: "order.placed", actions: [{ type: "call_webhook", url: "https://10.0.0.5/hook" }] })
      .expect(400);
    const rule = await api()
      .post("/v1/admin/workflows")
      .set(bearer(owner.token))
      .send({
        name: `${run} big orders`,
        trigger: "order.placed",
        conditions: { match: "all", conditions: [{ field: "order.totalMinor", op: "gte", value: 100000 }] },
        actions: [
          { type: "tag_order", tag: `${run}-big` },
          { type: "add_order_note", note: "Big order {{order.number}}" },
        ],
      })
      .expect(201);
    const event = await eventFor("order.placed", paidOrderId);
    await runForEvent(event);
    await runForEvent(event);
    const order = await prisma.order.findUniqueOrThrow({ where: { id: paidOrderId }, include: { events: true } });
    expect(order.tags).toContain(`${run}-big`);
    expect(order.events.filter((e) => e.type === "note" && e.message.startsWith("Big order"))).toHaveLength(1);
    const runs = await api().get(`/v1/admin/workflows/${rule.body.id}/runs`).set(bearer(owner.token)).expect(200);
    expect(runs.body.items[0]).toMatchObject({ matched: true });

    const dry = await api()
      .post("/v1/admin/workflows/test")
      .set(bearer(owner.token))
      .send({
        trigger: "order.placed",
        conditions: { match: "all", conditions: [{ field: "order.totalMinor", op: "lt", value: 1 }] },
        data: { orderId: paidOrderId },
      })
      .expect(200);
    expect(dry.body.matched).toBe(false);
  });

  it("refunds above the threshold wait for a different staff member", async () => {
    await withSetting(owner.token, "approvals.refund_threshold_minor", 1000, async () => {
      const line = await prisma.orderLine.findFirstOrThrow({ where: { orderId: paidOrderId, productId: item.productId } });
      const pending = await api()
        .post(`/v1/admin/orders/${paidOrderId}/refunds`)
        .set(bearer(owner.token))
        .set("Idempotency-Key", `${run}-approval`)
        .send({ lines: [{ orderLineId: line.id, quantity: 1, restock: false }] })
        .expect(202);
      expect(pending.body.approvalRequired).toBe(true);
      expect(await prisma.refund.count({ where: { orderId: paidOrderId } })).toBe(0);

      const id = pending.body.approval.id;
      const self = await api().post(`/v1/admin/approvals/${id}/decision`).set(bearer(owner.token)).send({ decision: "APPROVED" }).expect(403);
      expect(self.body.code).toBe("FORBIDDEN");
      const approved = await api().post(`/v1/admin/approvals/${id}/decision`).set(bearer(admin.token)).send({ decision: "APPROVED" }).expect(200);
      expect(approved.body.status).toBe("APPROVED");
      expect(await prisma.refund.count({ where: { orderId: paidOrderId } })).toBe(1);
      await api().post(`/v1/admin/approvals/${id}/decision`).set(bearer(admin.token)).send({ decision: "APPROVED" }).expect(409);
    });
  });
});

describe("outbound webhooks and the public API (spec §11.3–11.4)", () => {
  let server: Server;
  let received: Array<{ headers: IncomingMessage["headers"]; body: string }> = [];
  let failing = false;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push({ headers: req.headers, body });
        res.statusCode = failing ? 500 : 200;
        res.end("ok");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("delivers signed events, logs them, and disables a failing endpoint", async () => {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
    await api()
      .post("/v1/admin/webhooks")
      .set(bearer(admin.token))
      .send({ url, events: ["order.placed"] })
      .expect(403);
    await api()
      .post("/v1/admin/webhooks")
      .set(bearer(owner.token))
      .send({ url: "http://example.com/x", events: ["order.placed"] })
      .expect(400);
    const sub = await api()
      .post("/v1/admin/webhooks")
      .set(bearer(owner.token))
      .send({ url, events: ["order.placed"], description: `${run} hook` })
      .expect(201);
    expect(sub.body.secret).toMatch(/^whsec_/);
    expect(JSON.stringify(sub.body.subscription)).not.toContain("whsec_");

    const event = await eventFor("order.placed", paidOrderId);
    // only active subscriptions for the event type get a job
    expect(await fanOut(event)).toBeGreaterThanOrEqual(1);
    received = [];
    await deliver({ subscriptionId: sub.body.subscription.id, event }, 1);
    expect(received).toHaveLength(1);
    const [, t, v1] = /t=(\d+),v1=([0-9a-f]+)/.exec(String(received[0]!.headers["x-premium-signature"]))!;
    expect(v1).toBe(sign(sub.body.secret, Number(t), received[0]!.body));
    expect(JSON.parse(received[0]!.body)).toMatchObject({ id: event.id, type: "order.placed", data: { orderId: paidOrderId } });

    const log = await api().get(`/v1/admin/webhooks/${sub.body.subscription.id}/deliveries`).set(bearer(owner.token)).expect(200);
    expect(log.body.items[0]).toMatchObject({ ok: true, status: 200, eventId: event.id });
    await api().post(`/v1/admin/webhooks/deliveries/${log.body.items[0].id}/replay`).set(bearer(owner.token)).expect(202);

    failing = true;
    await withSetting(owner.token, "webhooks.max_failures", 2, async () => {
      await expect(deliver({ subscriptionId: sub.body.subscription.id, event }, 1)).rejects.toThrow("HTTP 500");
      await deliver({ subscriptionId: sub.body.subscription.id, event }, 2);
    });
    const stored = await prisma.webhookSubscription.findUniqueOrThrow({ where: { id: sub.body.subscription.id } });
    expect(stored).toMatchObject({ isActive: false, consecutiveFailures: 2 });
    expect(decryptSecret(stored.secret)).toBe(sub.body.secret);
  });

  it("API keys reach inventory and fulfillment routes within their scopes", async () => {
    const key = await api()
      .post("/v1/admin/api-keys")
      .set(bearer(owner.token))
      .send({ name: `${run} 3pl`, scopes: ["inventory.read", "inventory.write"] })
      .expect(201);
    try {
      await api().get(`/v1/admin/inventory/variants/${item.variantId}`).set(bearer(key.body.secret)).expect(200);
      await api()
        .post("/v1/admin/inventory/adjustments")
        .set(bearer(key.body.secret))
        .send({ variantId: item.variantId, delta: 5, reason: "RECEIVED" })
        .expect(201);
      await api().get("/v1/admin/orders").set(bearer(key.body.secret)).expect(403);
    } finally {
      await prisma.apiKey.delete({ where: { id: key.body.key.id } });
    }
  });
});

describe("affiliate growth (spec §7, Phases 3–4)", () => {
  let affiliate: Awaited<ReturnType<typeof registerCustomer>>;
  let profileId: string;
  let flagBefore: { enabled: boolean; targeting: unknown };

  beforeAll(async () => {
    const flag = await prisma.featureFlag.findUniqueOrThrow({ where: { key: "affiliates" } });
    flagBefore = { enabled: flag.enabled, targeting: flag.targeting };
    await api().put("/v1/admin/flags/affiliates").set(bearer(owner.token)).send({ enabled: true, targeting: {} }).expect(200);
    affiliate = await registerCustomer();
    const applied = await api()
      .post("/v1/store/affiliate/apply")
      .set(bearer(affiliate.token))
      .send({ acceptTerms: true, application: { website: "https://example.com" } })
      .expect(201);
    profileId = applied.body.id;
    await api().post(`/v1/admin/affiliates/${profileId}/status`).set(bearer(owner.token)).send({ status: "ACTIVE" }).expect(200);
  });
  afterAll(async () => {
    await api().put("/v1/admin/flags/affiliates").set(bearer(owner.token)).send(flagBefore).expect(200);
  });

  it("an affiliate coupon code attributes the order; using your own is flagged", async () => {
    const promo = await api()
      .post("/v1/admin/promotions")
      .set(bearer(owner.token))
      .send({ name: `Partner code ${run}`, type: "CODE", actions: [{ type: "percent_off", percent: 10, target: "order" }] })
      .expect(201);
    await api().post(`/v1/admin/promotions/${promo.body.id}/status`).set(bearer(owner.token)).send({ status: "ACTIVE" }).expect(200);
    const code = `${run}AFF`.toUpperCase();
    await api()
      .post(`/v1/admin/affiliate-program/affiliates/${profileId}/coupon-codes`)
      .set(bearer(owner.token))
      .send({ promotionId: promo.body.id, code })
      .expect(201);
    expect((await api().get("/v1/affiliate/coupon-codes").set(bearer(affiliate.token)).expect(200)).body[0].code).toBe(code);

    const g = await guestToken();
    const cart = await readyCart(g, item.variantId, 1);
    await api().post(`/v1/store/carts/${cart.id}/promotion-codes`).set(bearer(g)).send({ code }).expect(200);
    const placed = await placeOrder(g, cart.id, `${run}-coupon`);
    created.orders.push(placed.body.orderId);
    const order = await prisma.order.findUniqueOrThrow({ where: { id: placed.body.orderId } });
    expect(order.affiliateId).toBe(profileId);
    expect(order.attribution).toMatchObject({ source: "code", code });

    const own = await readyCart(affiliate.token, item.variantId, 1);
    await api().post(`/v1/store/carts/${own.id}/promotion-codes`).set(bearer(affiliate.token)).send({ code }).expect(200);
    const self = await placeOrder(affiliate.token, own.id, `${run}-coupon-self`);
    created.orders.push(self.body.orderId);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: self.body.orderId } })).affiliateId).toBeNull();
    const flags = await api().get(`/v1/admin/affiliate-program/fraud-flags?affiliateId=${profileId}`).set(bearer(owner.token)).expect(200);
    expect(flags.body.items.map((f: { kind: string }) => f.kind)).toContain("SELF_REFERRAL");

    // automatic tiers: the attributed sale qualifies for a 1-minor-unit threshold
    const tier = await api()
      .post("/v1/admin/affiliates/config/tiers")
      .set(bearer(owner.token))
      .send({ handle: `${run}-gold`, name: "Gold", rewardType: "CASH", minSalesMinor: 1 })
      .expect(201);
    await evaluateTiers();
    expect((await prisma.affiliateProfile.findUniqueOrThrow({ where: { id: profileId } })).tierId).toBe(tier.body.id);
  });

  it("the margin cap reduces commission that would eat the minimum margin", async () => {
    const current = await api().get(`/v1/admin/products/${item.productId}`).set(bearer(owner.token)).expect(200);
    const v = current.body.variants[0];
    await api().patch(`/v1/admin/variants/${v.id}`).set(bearer(owner.token)).send({ version: v.version, costMinor: 85000 }).expect(200);
    const g = await guestToken();
    const cart = await readyCart(g, item.variantId, 1);
    await api()
      .patch(`/v1/store/carts/${cart.id}`)
      .set(bearer(g))
      .send({ referral: { last: { code: (await api().get("/v1/affiliate/me").set(bearer(affiliate.token))).body.links[0].code } } })
      .expect(200);
    const placed = await placeOrder(g, cart.id, `${run}-margin`);
    created.orders.push(placed.body.orderId);
    await api().post(`/v1/admin/orders/${placed.body.orderId}/fulfillments`).set(bearer(owner.token)).send({}).expect(201);
    await api().post(`/v1/admin/orders/${placed.body.orderId}/mark-paid`).set(bearer(owner.token)).send({}).expect(200);
    await withSetting(owner.token, "affiliate.margin_cap_enabled", true, async () => {
      // net ≈ 87,000 after VAT, floor 85,000 × 1.10 = 93,500 → nothing may be paid
      expect(await createEarningsForOrder(placed.body.orderId)).toBe(0);
    });
    const flag = await prisma.affiliateFraudFlag.findFirst({ where: { affiliateId: profileId, kind: "MARGIN_CAP", orderId: placed.body.orderId } });
    expect(flag).not.toBeNull();
  });

  it("payout methods are encrypted; payouts go through requests or Owner-approved batches", async () => {
    await api()
      .post("/v1/affiliate/payout-methods")
      .set(bearer(affiliate.token))
      .send({ type: "mobile_wallet", label: "bKash", details: { accountName: "Test Affiliate", walletNumber: "01712345678" } })
      .expect(201);
    const listed = await api().get("/v1/affiliate/payout-methods").set(bearer(affiliate.token)).expect(200);
    expect(listed.body[0]).toMatchObject({ masked: "•••• 5678", isDefault: true });
    expect(JSON.stringify(listed.body)).not.toContain("01712345678");
    await api().get(`/v1/admin/affiliate-program/affiliates/${profileId}/payout-methods?reveal=true`).set(bearer(admin.token)).expect(403);
    const revealed = await api().get(`/v1/admin/affiliate-program/affiliates/${profileId}/payout-methods?reveal=true`).set(bearer(owner.token)).expect(200);
    expect(revealed.body[0].details.walletNumber).toBe("01712345678");

    // a second method can become the default; renaming never touches the encrypted number
    const nagad = await api()
      .post("/v1/affiliate/payout-methods")
      .set(bearer(affiliate.token))
      .send({ type: "mobile_wallet", label: "Nagad", details: { accountName: "Test Affiliate", walletNumber: "01812345679" } })
      .expect(201);
    const renamed = await api()
      .patch(`/v1/affiliate/payout-methods/${nagad.body.id}`)
      .set(bearer(affiliate.token))
      .send({ label: "Rocket", isDefault: true })
      .expect(200);
    expect(renamed.body).toMatchObject({ label: "Rocket", isDefault: true, masked: "•••• 5679" });
    const afterSwitch = await api().get("/v1/affiliate/payout-methods").set(bearer(affiliate.token)).expect(200);
    expect(afterSwitch.body.filter((m: { isDefault: boolean }) => m.isDefault)).toHaveLength(1);
    // removing the default hands it back to the remaining method
    await api().delete(`/v1/affiliate/payout-methods/${nagad.body.id}`).set(bearer(affiliate.token)).expect(204);
    const afterRemove = await api().get("/v1/affiliate/payout-methods").set(bearer(affiliate.token)).expect(200);
    expect(afterRemove.body).toHaveLength(1);
    expect(afterRemove.body[0]).toMatchObject({ label: "bKash", isDefault: true });

    // the affiliate's tier, with the period it's measured over and what the next tier needs
    const tier = await api().get("/v1/affiliate/tier").set(bearer(affiliate.token)).expect(200);
    expect(tier.body).toHaveProperty("current");
    expect(typeof tier.body.periodSalesMinor).toBe("number");
    expect(tier.body).toHaveProperty("next");

    // the balance tells the affiliate the payout minimum and schedule
    const balance = await api().get("/v1/affiliate/balance").set(bearer(affiliate.token)).expect(200);
    expect(balance.body).toHaveProperty("payoutMinMinor");
    expect(["weekly", "monthly", "on_request"]).toContain(balance.body.payoutSchedule);

    await api()
      .post(`/v1/admin/affiliates/${profileId}/adjustments`)
      .set(bearer(owner.token))
      .send({ amountMinor: 5000, currency: "BDT", reason: "Launch bonus" })
      .expect(201);
    const scheduled = await api().post("/v1/affiliate/payouts/request").set(bearer(affiliate.token)).expect(403);
    expect(scheduled.body.code).toBe("FORBIDDEN");
    await withSetting(owner.token, "affiliate.payout_schedule", "on_request", async () => {
      const requested = await api().post("/v1/affiliate/payouts/request").set(bearer(affiliate.token)).expect(201);
      expect(requested.body).toMatchObject({ amountMinor: 5000, method: "mobile_wallet", status: "DRAFT" });
      await api().post("/v1/affiliate/payouts/request").set(bearer(affiliate.token)).expect(409);
      await api().post(`/v1/admin/affiliates/payouts/${requested.body.id}/cancel`).set(bearer(owner.token)).expect(200);
    });

    const batch = await api().post("/v1/admin/affiliate-program/payout-batches").set(bearer(admin.token)).send({ currency: "BDT" }).expect(201);
    const mine = batch.body.payouts.find((p: { affiliateId: string }) => p.affiliateId === profileId);
    expect(mine.amountMinor).toBe(5000);
    await api().post(`/v1/admin/affiliate-program/payout-batches/${batch.body.id}/approve`).set(bearer(admin.token)).expect(403);
    await api().post(`/v1/admin/affiliate-program/payout-batches/${batch.body.id}/approve`).set(bearer(owner.token)).expect(200);
    const masked = await api().get(`/v1/admin/affiliate-program/payout-batches/${batch.body.id}/export`).set(bearer(admin.token)).expect(200);
    expect(masked.text).toContain("•••• 5678");
    expect(masked.text).not.toContain("01712345678");
    const full = await api().get(`/v1/admin/affiliate-program/payout-batches/${batch.body.id}/export`).set(bearer(owner.token)).expect(200);
    expect(full.text).toContain("01712345678");
    const references = Object.fromEntries(batch.body.payouts.map((p: { id: string }) => [p.id, `REF-${p.id.slice(-6)}`]));
    const paid = await api().post(`/v1/admin/affiliate-program/payout-batches/${batch.body.id}/paid`).set(bearer(owner.token)).send({ references }).expect(200);
    expect(paid.body.status).toBe("PAID");
    expect((await api().get("/v1/affiliate/balance").set(bearer(affiliate.token)).expect(200)).body.paidMinor).toBeGreaterThanOrEqual(5000);
  });

  it("marketing assets are downloaded with tracked links and measured", async () => {
    const asset = await api()
      .post("/v1/admin/affiliate-program/assets")
      .set(bearer(editor.token))
      .send({ title: `Launch copy ${run}`, kind: "copy", body: "Our lamps light up any room.", productId: item.productId })
      .expect(201);
    const list = await api().get("/v1/affiliate/assets").set(bearer(affiliate.token)).expect(200);
    expect(list.body.map((a: { id: string }) => a.id)).toContain(asset.body.id);
    const dl = await api().post(`/v1/affiliate/assets/${asset.body.id}/download`).set(bearer(affiliate.token)).expect(200);
    expect(dl.body.trackedPath).toBe(`/products/${item.handle}?ref=${encodeURIComponent(dl.body.trackedPath.match(/ref=([^&]+)/)[1])}&asset=${asset.body.id}`);
    const code = (await api().get("/v1/affiliate/me").set(bearer(affiliate.token))).body.links[0].code;
    await processClick({ affiliateId: profileId, code, subId: "", assetId: asset.body.id, path: "/", visitorHash: null, occurredAt: new Date().toISOString() });
    const stats = await api().get("/v1/affiliate/assets/analytics").set(bearer(affiliate.token)).expect(200);
    expect(stats.body.find((a: { id: string }) => a.id === asset.body.id)).toMatchObject({ downloads: 1, clicks: 1 });
  });

  it("staff can flag by hand, confirm and suspend", async () => {
    const f = await api()
      .post(`/v1/admin/affiliate-program/affiliates/${profileId}/fraud-flags`)
      .set(bearer(owner.token))
      .send({ kind: "COUPON_LEAK", note: "Code on a coupon site" })
      .expect(201);
    await api()
      .post(`/v1/admin/affiliate-program/fraud-flags/${f.body.id}/resolve`)
      .set(bearer(owner.token))
      .send({ status: "CONFIRMED", suspend: true, note: "Confirmed" })
      .expect(200);
    expect((await prisma.affiliateProfile.findUniqueOrThrow({ where: { id: profileId } })).status).toBe("SUSPENDED");
    await api().post(`/v1/admin/affiliate-program/fraud-flags/${f.body.id}/resolve`).set(bearer(owner.token)).send({ status: "DISMISSED" }).expect(409);
  });
});

describe("reports and dashboard (spec §6.1, §6.12)", () => {
  it("runs ad-hoc and saved reports, and emails scheduled ones", async () => {
    const definition = { source: "order_lines", dimensions: ["product"], metrics: ["units", "revenue", "margin"], sort: { by: "units" }, lastDays: 2 };
    const res = await api().post("/v1/admin/report-builder/run").set(bearer(owner.token)).send({ definition }).expect(200);
    expect(res.body.columns).toEqual(["product", "units", "revenue", "margin"]);
    expect(res.body.rows.some((r: { product: string }) => r.product === `Item lamp ${run}`)).toBe(true);
    const bad = await api()
      .post("/v1/admin/report-builder/run")
      .set(bearer(owner.token))
      .send({ definition: { source: "orders", metrics: ["secrets"] } })
      .expect(400);
    expect(bad.body.code).toBe("VALIDATION_FAILED");
    const csv = await api().post("/v1/admin/report-builder/run").set(bearer(owner.token)).send({ definition, format: "csv" }).expect(200);
    expect(csv.text.split("\n")[0]).toBe("product,units,revenue,margin");

    const saved = await api()
      .post("/v1/admin/report-builder/reports")
      .set(bearer(owner.token))
      .send({
        name: `Daily sales ${run}`,
        definition: { source: "orders", dimensions: ["day"], metrics: ["orders", "net"] },
        schedule: "daily",
        recipients: ["ops@example.com"],
      })
      .expect(201);
    expect(await sendDueReports()).toBeGreaterThanOrEqual(1);
    expect((await prisma.savedReport.findUniqueOrThrow({ where: { id: saved.body.id } })).lastRunAt).not.toBeNull();
    await api().get("/v1/admin/report-builder/funnel").set(bearer(owner.token)).expect(200);
  });

  it("the dashboard summarizes today and streams updates when the flag is on", async () => {
    const summary = await api().get("/v1/admin/dashboard").set(bearer(owner.token)).expect(200);
    expect(summary.body.today.find((t: { currency: string }) => t.currency === "BDT").orders).toBeGreaterThanOrEqual(1);
    expect(summary.body.alerts).toHaveProperty("openAffiliateFraudFlags");
    const off = await api().get("/v1/admin/dashboard/stream").set(bearer(owner.token)).expect(404);
    expect(off.body.code).toBe("FEATURE_DISABLED");

    await withFlag(owner.token, "realtime_dashboard", async () => {
      const server = app.listen(0);
      try {
        const port = (server.address() as AddressInfo).port;
        const abort = new AbortController();
        const res = await fetch(`http://127.0.0.1:${port}/v1/admin/dashboard/stream`, { headers: bearer(owner.token), signal: abort.signal });
        expect(res.headers.get("content-type")).toContain("text/event-stream");
        const reader = res.body!.getReader();
        const { value } = await reader.read();
        expect(new TextDecoder().decode(value)).toContain("event: summary");
        abort.abort();
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    });
  });
});
