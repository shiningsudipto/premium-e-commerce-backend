import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/lib/prisma.js";
import { approveDueEarnings, createEarningsForOrder, processClick, reverseForOrder, startHoldForOrder } from "../src/modules/affiliates/affiliates.service.js";
import {
  api,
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
  withSetting,
} from "./helpers.js";

let owner: Awaited<ReturnType<typeof staffSession>>;
let item: Awaited<ReturnType<typeof stockedProduct>>;

beforeAll(async () => {
  await setup();
  owner = await staffSession("Owner");
  item = await stockedProduct(owner.token, { suffix: "promo", priceMinor: 100000, stock: 100 });
});

afterAll(teardown);

describe("promotions (spec §8)", () => {
  it("a limited automatic promotion can't be used twice, even by orders placed at the same moment", async () => {
    const promo = await api()
      .post("/v1/admin/promotions")
      .set(bearer(owner.token))
      .send({
        name: `Launch ${run}`,
        type: "AUTOMATIC",
        conditions: { type: "contains", filter: { productIds: [item.productId] } },
        actions: [{ type: "percent_off", percent: 20, target: "items", filter: { productIds: [item.productId] } }],
        usageLimit: 1,
      })
      .expect(201);
    expect(promo.body.effectiveStatus).toBe("DRAFT");
    await api().post(`/v1/admin/promotions/${promo.body.id}/status`).set(bearer(owner.token)).send({ status: "ACTIVE" }).expect(200);

    const [a, b] = [await guestToken(), await guestToken()];
    const [cartA, cartB] = [await readyCart(a, item.variantId, 1), await readyCart(b, item.variantId, 1)];
    for (const c of [cartA, cartB]) {
      expect(c.promotions.applied).toMatchObject([{ promotionId: promo.body.id, amountMinor: 20000 }]);
      expect(c.lines[0].discountMinor).toBe(20000);
    }

    const results = await Promise.all([placeOrder(a, cartA.id, `${run}-pa`), placeOrder(b, cartB.id, `${run}-pb`)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)!.body.code).toBe("PROMOTION_LIMIT_REACHED");
    const orderId = results.find((r) => r.status === 201)!.body.orderId;
    created.orders.push(orderId);

    const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { lines: true, redemptions: true } });
    expect(order.discountMinor).toBe(20000);
    expect(order.lines[0]).toMatchObject({ discountMinor: 20000, totalMinor: 80000 });
    expect(order.redemptions).toHaveLength(1);

    // the loser's cart now explains why
    const retry = await api()
      .get(`/v1/store/carts/${results.find((r) => r.status === 409) === results[0] ? cartA.id : cartB.id}`)
      .set(bearer(results[0]!.status === 409 ? a : b))
      .expect(200);
    expect(retry.body.promotions.rejected).toContainEqual(expect.objectContaining({ promotionId: promo.body.id, reason: "USAGE_LIMIT_REACHED" }));

    const perf = await api().get(`/v1/admin/promotions/${promo.body.id}/performance`).set(bearer(owner.token)).expect(200);
    expect(perf.body).toMatchObject({ uses: 1, discountMinor: 20000 });
  });

  it("the simulator runs drafts and explains code results", async () => {
    const draft = await api()
      .post("/v1/admin/promotions")
      .set(bearer(owner.token))
      .send({
        name: `Draft code ${run}`,
        type: "CODE",
        conditions: { type: "subtotal", min: 150000 },
        actions: [{ type: "fixed_off", amountMinor: 5000, target: "order" }],
        codes: [`${run}SAVE`],
      })
      .expect(201);
    const simulate = (quantity: number) =>
      api()
        .post("/v1/admin/promotions/simulate")
        .set(bearer(owner.token))
        .send({ lines: [{ variantId: item.variantId, quantity, unitPriceMinor: 100000 }], codes: [`${run}save`], promotionIds: [draft.body.id] })
        .expect(200);
    const one = await simulate(1);
    expect(one.body.codes[0]).toMatchObject({ status: "rejected", reason: "CONDITIONS_NOT_MET" });
    const two = await simulate(2);
    expect(two.body.applied).toContainEqual(expect.objectContaining({ promotionId: draft.body.id, amountMinor: 5000 }));

    // an inactive code can't be applied to a real cart
    const g = await guestToken();
    const cart = await readyCart(g, item.variantId, 2);
    const refused = await api()
      .post(`/v1/store/carts/${cart.id}/promotion-codes`)
      .set(bearer(g))
      .send({ code: `${run}SAVE` })
      .expect(422);
    expect(refused.body.code).toBe("PROMOTION_CODE_INVALID");
  });

  it("rejects malformed promotion rules", async () => {
    const res = await api()
      .post("/v1/admin/promotions")
      .set(bearer(owner.token))
      .send({ name: `Bad ${run}`, type: "AUTOMATIC", actions: [{ type: "percent_off", percent: 150, target: "order" }] })
      .expect(400);
    expect(res.body.code).toBe("VALIDATION_FAILED");
  });
});

describe("affiliate program (spec §7)", () => {
  let affiliate: Awaited<ReturnType<typeof registerCustomer>>;
  let profileId: string;
  let code: string;
  let orderId: string;
  let flagBefore: { enabled: boolean; targeting: unknown };

  beforeAll(async () => {
    affiliate = await registerCustomer();
    // off by default: everything affiliate-related is inactive
    const off = await api().post("/v1/store/affiliate/apply").set(bearer(affiliate.token)).send({ acceptTerms: true }).expect(404);
    expect(off.body.code).toBe("FEATURE_DISABLED");
    const flag = await prisma.featureFlag.findUniqueOrThrow({ where: { key: "affiliates" } });
    flagBefore = { enabled: flag.enabled, targeting: flag.targeting };
    await api().put("/v1/admin/flags/affiliates").set(bearer(owner.token)).send({ enabled: true, targeting: {} }).expect(200);
  });

  afterAll(async () => {
    await api().put("/v1/admin/flags/affiliates").set(bearer(owner.token)).send(flagBefore).expect(200);
  });

  it("a customer applies; staff approve; the affiliate gets a referral code", async () => {
    const missing = await api().post("/v1/store/affiliate/apply").set(bearer(affiliate.token)).send({ acceptTerms: true, application: {} }).expect(422);
    expect(missing.body.code).toBe("CUSTOM_FIELDS_INVALID");
    const applied = await api()
      .post("/v1/store/affiliate/apply")
      .set(bearer(affiliate.token))
      .send({ acceptTerms: true, application: { website: "https://example.com/me" } })
      .expect(201);
    expect(applied.body.status).toBe("PENDING");
    profileId = applied.body.id;

    // not an affiliate yet
    await api().get("/v1/affiliate/me").set(bearer(affiliate.token)).expect(403);
    await api().post(`/v1/admin/affiliates/${profileId}/status`).set(bearer(owner.token)).send({ status: "ACTIVE" }).expect(200);

    const me = await api().get("/v1/affiliate/me").set(bearer(affiliate.token)).expect(200);
    expect(me.body).toMatchObject({ status: "ACTIVE", termsCurrent: true });
    code = me.body.links[0].code;
    expect(code).toMatch(/^[A-Z0-9]+$/);

    expect((await api().post("/v1/store/affiliate/click").send({ code, subId: "yt" }).expect(202)).body.valid).toBe(true);
    expect((await api().post("/v1/store/affiliate/click").send({ code: "NOPE0000" }).expect(202)).body.valid).toBe(false);
    // what the worker does with the queued click
    await processClick({ affiliateId: profileId, code, subId: "yt", path: "/", visitorHash: null, occurredAt: new Date().toISOString() });
  });

  it("attributes a referred order and blocks self-referral", async () => {
    const buyer = await guestToken();
    const cart = await readyCart(buyer, item.variantId, 2);
    await api()
      .patch(`/v1/store/carts/${cart.id}`)
      .set(bearer(buyer))
      .send({ referral: { last: { code: code.toLowerCase(), clickedAt: new Date().toISOString(), subId: "yt" } } })
      .expect(200);
    const placed = await placeOrder(buyer, cart.id, `${run}-ref`);
    expect(placed.status).toBe(201);
    orderId = placed.body.orderId;
    created.orders.push(orderId);
    const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(order.affiliateId).toBe(profileId);
    expect(order.attribution).toMatchObject({ code, subId: "yt", model: "last_click", rejectedReason: null });

    const selfCart = await readyCart(affiliate.token, item.variantId, 1);
    await api()
      .patch(`/v1/store/carts/${selfCart.id}`)
      .set(bearer(affiliate.token))
      .send({ referral: { last: { code } } })
      .expect(200);
    const self = await placeOrder(affiliate.token, selfCart.id, `${run}-self`);
    expect(self.status).toBe(201);
    created.orders.push(self.body.orderId);
    const selfOrder = await prisma.order.findUniqueOrThrow({ where: { id: self.body.orderId } });
    expect(selfOrder.affiliateId).toBeNull();
    expect(selfOrder.attribution).toMatchObject({ rejectedReason: "SELF_REFERRAL" });
  });

  it("earns commission when paid, approves it after the hold, reverses refunds and pays out", async () => {
    await api().post(`/v1/admin/orders/${orderId}/fulfillments`).set(bearer(owner.token)).send({}).expect(201);
    await api().post(`/v1/admin/orders/${orderId}/mark-paid`).set(bearer(owner.token)).send({ reference: "COD" }).expect(200);
    expect(await createEarningsForOrder(orderId)).toBe(1);
    expect(await createEarningsForOrder(orderId)).toBe(0); // once per order

    const line = (await prisma.orderLine.findFirstOrThrow({ where: { orderId } }))!;
    const [earning] = await prisma.affiliateEarning.findMany({ where: { orderId } });
    // program default 10%; basis excludes tax (D23 default) on a tax-inclusive market, discounts included
    expect(earning!.amountMinor).toBe(Math.round(((line.unitPriceMinor * line.quantity - line.taxMinor) * 10) / 100));
    expect(earning).toMatchObject({ status: "PENDING", approvableAt: null, kind: "COMMISSION" });
    expect(earning!.ruleSnapshot).toMatchObject({ scope: "program", version: 1 });

    await withSetting(owner.token, "affiliate.hold_days", 0, async () => {
      const order = await api().get(`/v1/admin/orders/${orderId}`).set(bearer(owner.token)).expect(200);
      await api().patch(`/v1/admin/orders/fulfillments/${order.body.fulfillments[0].id}`).set(bearer(owner.token)).send({ status: "DELIVERED" }).expect(200);
      await startHoldForOrder(orderId);
      expect(await approveDueEarnings()).toBeGreaterThanOrEqual(1);
    });
    let balance = await api().get("/v1/affiliate/balance").set(bearer(affiliate.token)).expect(200);
    expect(balance.body).toMatchObject({ pendingMinor: 0, payableMinor: earning!.amountMinor });

    // unpaid approved earnings block account deletion (spec §4.5)
    const blocked = await api().post("/v1/store/account/deletion").set(bearer(affiliate.token)).expect(409);
    expect(blocked.body.code).toBe("DELETION_BLOCKED");

    // half the order is refunded: half the commission is reversed by a negative entry
    const refunded = await api()
      .post(`/v1/admin/orders/${orderId}/refunds`)
      .set(bearer(owner.token))
      .set("Idempotency-Key", `${run}-aff-refund`)
      .send({ lines: [{ orderLineId: line.id, quantity: 1, restock: true }] })
      .expect(201);
    await reverseForOrder(orderId, { kind: "refund", refundId: refunded.body.refunds.at(-1).id });
    const reversal = await prisma.affiliateEarning.findFirstOrThrow({ where: { orderId, kind: "REVERSAL" } });
    expect(reversal.amountMinor).toBe(-Math.round(earning!.amountMinor / 2));
    balance = await api().get("/v1/affiliate/balance").set(bearer(affiliate.token)).expect(200);
    const payable = earning!.amountMinor + reversal.amountMinor;
    expect(balance.body.payableMinor).toBe(payable);

    // manual payout: prepared, approved by an Owner, marked paid with a reference
    const payout = await api().post(`/v1/admin/affiliates/${profileId}/payouts`).set(bearer(owner.token)).send({ method: "mobile_wallet" }).expect(201);
    expect(payout.body.amountMinor).toBe(payable);
    const admin = await staffSession("Admin");
    await api().post(`/v1/admin/affiliates/payouts/${payout.body.id}/approve`).set(bearer(admin.token)).expect(403);
    await api().post(`/v1/admin/affiliates/payouts/${payout.body.id}/approve`).set(bearer(owner.token)).expect(200);
    await api().post(`/v1/admin/affiliates/payouts/${payout.body.id}/paid`).set(bearer(owner.token)).send({}).expect(400);
    await api().post(`/v1/admin/affiliates/payouts/${payout.body.id}/paid`).set(bearer(owner.token)).send({ reference: "BKASH-TX-1" }).expect(200);
    balance = await api().get("/v1/affiliate/balance").set(bearer(affiliate.token)).expect(200);
    expect(balance.body).toMatchObject({ payableMinor: 0, paidMinor: payable });
  });

  it("the dashboard shows only the affiliate's own data and never buyer details", async () => {
    const orders = await api().get("/v1/affiliate/orders").set(bearer(affiliate.token)).expect(200);
    expect(orders.body.items).toHaveLength(1);
    expect(orders.body.items[0]).toMatchObject({ id: orderId, subId: "yt" });
    const json = JSON.stringify(orders.body);
    expect(json).not.toContain(`${run}-buyer`);
    expect(json).not.toContain("Ayesha");

    const stats = await api().get("/v1/affiliate/stats").set(bearer(affiliate.token)).expect(200);
    expect(stats.body).toMatchObject({ clicks: 1, conversions: 1 });
    expect(stats.body.subIds).toContainEqual({ subId: "yt", clicks: 1, conversions: 1 });

    // another customer is not an affiliate
    const other = await registerCustomer();
    await api().get("/v1/affiliate/orders").set(bearer(other.token)).expect(403);
  });

  it("asks for the terms again when they change", async () => {
    await withSetting(owner.token, "affiliate.terms_version", "2099-01", async () => {
      const outdated = await api().get("/v1/affiliate/stats").set(bearer(affiliate.token)).expect(403);
      expect(outdated.body.code).toBe("AFFILIATE_TERMS_OUTDATED");
      await api().post("/v1/affiliate/terms/accept").set(bearer(affiliate.token)).expect(200);
      await api().get("/v1/affiliate/stats").set(bearer(affiliate.token)).expect(200);
    });
  });
});
