import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signToken } from "../src/core/tokens.js";
import { prisma } from "../src/lib/prisma.js";
import { detectAbandonedCarts } from "../src/modules/cart/cart.service.js";
import { runJob } from "../src/modules/data-jobs/data-jobs.service.js";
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
  stockOf,
  teardown,
  withFlag,
  withSetting,
} from "./helpers.js";

let owner: Awaited<ReturnType<typeof staffSession>>;
let editor: Awaited<ReturnType<typeof staffSession>>;
let item: Awaited<ReturnType<typeof stockedProduct>>;
let buyer: Awaited<ReturnType<typeof registerCustomer>>;
let orderId: string;

beforeAll(async () => {
  await setup();
  owner = await staffSession("Owner");
  editor = await staffSession("Content Editor");
  item = await stockedProduct(owner.token, { suffix: "growth", priceMinor: 100000, stock: 20 });
  buyer = await registerCustomer();

  // a delivered, paid order of 3 units for the returns and reviews tests
  const cart = await readyCart(buyer.token, item.variantId, 3);
  const placed = await placeOrder(buyer.token, cart.id, `${run}-growth`);
  expect(placed.status).toBe(201);
  orderId = placed.body.orderId;
  created.orders.push(orderId);
  const fulfilled = await api().post(`/v1/admin/orders/${orderId}/fulfillments`).set(bearer(owner.token)).send({}).expect(201);
  await api().post(`/v1/admin/orders/${orderId}/mark-paid`).set(bearer(owner.token)).send({ reference: "COD" }).expect(200);
  await api().patch(`/v1/admin/orders/fulfillments/${fulfilled.body.fulfillments[0].id}`).set(bearer(owner.token)).send({ status: "DELIVERED" }).expect(200);
});

afterAll(teardown);

describe("returns (spec §6.5, §14.4)", () => {
  const lineId = async () => (await prisma.orderLine.findFirstOrThrow({ where: { orderId } })).id;

  it("refuses more units than were shipped, and returns for someone else's order", async () => {
    const over = await api()
      .post(`/v1/store/orders/${orderId}/returns`)
      .set(bearer(buyer.token))
      .send({ resolution: "REFUND", lines: [{ orderLineId: await lineId(), quantity: 4, reason: "too many" }] })
      .expect(422);
    expect(over.body.code).toBe("RETURN_NOT_ELIGIBLE");
    await api()
      .post(`/v1/store/orders/${orderId}/returns`)
      .set(bearer(await guestToken()))
      .send({ resolution: "REFUND", lines: [{ orderLineId: await lineId(), quantity: 1, reason: "x" }] })
      .expect(404);
  });

  it("refund: request → approve → receive → inspect (restock) → complete refunds the line", async () => {
    const before = await stockOf(item.variantId);
    const req = await api()
      .post(`/v1/store/orders/${orderId}/returns`)
      .set(bearer(buyer.token))
      .send({ resolution: "REFUND", lines: [{ orderLineId: await lineId(), quantity: 1, reason: "Wrong size" }], note: "Too small" })
      .expect(201);
    expect(req.body.status).toBe("REQUESTED");
    const id = req.body.id;
    await api().post(`/v1/admin/returns/${id}/decision`).set(bearer(owner.token)).send({ status: "APPROVED" }).expect(200);
    await api().post(`/v1/admin/returns/${id}/shipping`).set(bearer(owner.token)).send({ status: "RECEIVED" }).expect(200);
    const early = await api().post(`/v1/admin/returns/${id}/complete`).set(bearer(owner.token)).set("Idempotency-Key", `${run}-r0`).send({}).expect(409);
    expect(early.body.code).toBe("INVALID_STATE_TRANSITION");
    await api()
      .post(`/v1/admin/returns/${id}/inspection`)
      .set(bearer(owner.token))
      .send({ lines: [{ lineId: req.body.lines[0].id, result: "RESTOCK", acceptedQuantity: 1 }] })
      .expect(200);
    expect((await stockOf(item.variantId)).onHand).toBe(before.onHand + 1);
    const done = await api().post(`/v1/admin/returns/${id}/complete`).set(bearer(owner.token)).set("Idempotency-Key", `${run}-r1`).send({}).expect(200);
    expect(done.body.status).toBe("COMPLETED");
    expect(done.body.refundId).toBeTruthy();
    const payment = await prisma.payment.findFirstOrThrow({ where: { orderId } });
    expect(payment.status).toBe("PARTIALLY_REFUNDED");
    // inspection already restocked; the refund must not restock again
    expect((await stockOf(item.variantId)).onHand).toBe(before.onHand + 1);
  });

  it("store credit: the customer is credited instead of refunded", async () => {
    const req = await api()
      .post(`/v1/store/orders/${orderId}/returns`)
      .set(bearer(buyer.token))
      .send({ resolution: "STORE_CREDIT", lines: [{ orderLineId: await lineId(), quantity: 1, reason: "Changed mind" }] })
      .expect(201);
    const id = req.body.id;
    await api().post(`/v1/admin/returns/${id}/decision`).set(bearer(owner.token)).send({ status: "APPROVED" }).expect(200);
    await api().post(`/v1/admin/returns/${id}/shipping`).set(bearer(owner.token)).send({ status: "RECEIVED" }).expect(200);
    await api()
      .post(`/v1/admin/returns/${id}/inspection`)
      .set(bearer(owner.token))
      .send({ lines: [{ lineId: req.body.lines[0].id, result: "WRITE_OFF", acceptedQuantity: 1 }] })
      .expect(200);
    const done = await api().post(`/v1/admin/returns/${id}/complete`).set(bearer(owner.token)).set("Idempotency-Key", `${run}-r2`).send({}).expect(200);
    expect(done.body.creditMinor).toBeGreaterThan(0);
    const credit = await api().get("/v1/store/account/store-credit").set(bearer(buyer.token)).expect(200);
    expect(credit.body.balances).toContainEqual({ currency: "BDT", balanceMinor: done.body.creditMinor });
  });
});

describe("reviews & Q&A (flags reviews, qna)", () => {
  it("is off until the flag is on", async () => {
    const res = await api().post(`/v1/store/products/${item.handle}/reviews`).set(bearer(buyer.token)).send({ rating: 5, body: "Lovely bag" }).expect(404);
    expect(res.body.code).toBe("FEATURE_DISABLED");
  });

  it("verified buyers review; staff moderate; ratings and helpful votes update", async () => {
    await withFlag(owner.token, "reviews", () =>
      withFlag(owner.token, "qna", async () => {
        const review = await api()
          .post(`/v1/store/products/${item.handle}/reviews`)
          .set(bearer(buyer.token))
          .send({ rating: 4, title: "Solid", body: "Well made and roomy." })
          .expect(201);
        expect(review.body).toMatchObject({ status: "PENDING", verifiedBuyer: true, author: "Test" });
        await api().post(`/v1/store/products/${item.handle}/reviews`).set(bearer(buyer.token)).send({ rating: 1, body: "Second try here" }).expect(409);
        expect((await api().get(`/v1/store/products/${item.handle}/reviews`).expect(200)).body.items).toHaveLength(0);

        const queue = await api().get("/v1/admin/moderation?kind=reviews").set(bearer(owner.token)).expect(200);
        expect(queue.body.items.map((r: { id: string }) => r.id)).toContain(review.body.id);
        await api().get("/v1/admin/moderation").set(bearer(editor.token)).expect(403);
        await api()
          .patch(`/v1/admin/moderation/reviews/${review.body.id}`)
          .set(bearer(owner.token))
          .send({ status: "APPROVED", reply: "Thank you!" })
          .expect(200);

        const list = await api().get(`/v1/store/products/${item.handle}/reviews`).expect(200);
        expect(list.body.summary).toMatchObject({ average: 4, count: 1 });
        expect(list.body.items[0]).toMatchObject({ reply: "Thank you!", verifiedBuyer: true });
        expect(JSON.stringify(list.body)).not.toContain(buyer.email);
        expect((await api().get(`/v1/store/products/${item.handle}`).expect(200)).body.rating).toEqual({ average: 4, count: 1 });

        const voter = await registerCustomer();
        await api().post(`/v1/store/reviews/${review.body.id}/helpful`).set(bearer(voter.token)).expect(200);
        expect((await api().post(`/v1/store/reviews/${review.body.id}/helpful`).set(bearer(voter.token)).expect(200)).body.helpfulCount).toBe(1);

        const q = await api().post(`/v1/store/products/${item.handle}/questions`).set(bearer(voter.token)).send({ body: "Does it fit a laptop?" }).expect(201);
        expect((await api().get(`/v1/store/products/${item.handle}/questions`).expect(200)).body.items).toHaveLength(0);
        await api().patch(`/v1/admin/moderation/questions/${q.body.id}`).set(bearer(owner.token)).send({ answer: "Yes, up to 15 inches." }).expect(200);
        const answered = await api().get(`/v1/store/products/${item.handle}/questions`).expect(200);
        expect(answered.body.items[0].answers[0].body).toBe("Yes, up to 15 inches.");
      }),
    );
  });
});

describe("page builder & themes (spec §9.1, §9.2)", () => {
  const hero = (heading: string) => [{ type: "hero", props: { heading } }];

  it("draft → preview → publish → edit → publish → rollback", async () => {
    const handle = `${run}-about`;
    const page = await api()
      .post("/v1/admin/pages")
      .set(bearer(editor.token))
      .send({ handle, title: "About", blocks: hero("V1") })
      .expect(201);
    const id = page.body.id;
    await api().get(`/v1/store/pages/${handle}`).expect(404);

    const bad = await api()
      .put(`/v1/admin/pages/${id}`)
      .set(bearer(editor.token))
      .send({ handle, title: "About", blocks: [{ type: "hero", props: { heading: 42 } }], version: page.body.version })
      .expect(400);
    expect(bad.body.code).toBe("VALIDATION_FAILED");
    const html = await api()
      .put(`/v1/admin/pages/${id}`)
      .set(bearer(editor.token))
      .send({ handle, title: "About", blocks: [{ type: "custom_html", props: { html: "<b>x</b>" } }], version: page.body.version })
      .expect(403);
    expect(html.body.code).toBe("FORBIDDEN");

    const link = await api().post(`/v1/admin/pages/${id}/preview-link`).set(bearer(editor.token)).send({}).expect(200);
    const preview = await api().get(`/v1/store/pages/${handle}?preview=${link.body.token}`).expect(200);
    expect(preview.body).toMatchObject({ preview: true, blocks: [{ props: { heading: "V1", align: "center" } }] });
    await api().get(`/v1/store/pages/${handle}?preview=nonsense`).expect(404);

    await api().post(`/v1/admin/pages/${id}/publish`).set(bearer(editor.token)).send({ note: "first" }).expect(200);
    const heading = async () => (await api().get(`/v1/store/pages/${handle}`).expect(200)).body.blocks[0].props.heading;
    expect(await heading()).toBe("V1");

    const current = await api().get(`/v1/admin/pages/${id}`).set(bearer(editor.token)).expect(200);
    const saved = await api()
      .put(`/v1/admin/pages/${id}`)
      .set(bearer(editor.token))
      .send({ handle, title: "About", blocks: hero("V2"), version: current.body.version })
      .expect(200);
    expect(saved.body.hasUnpublishedChanges).toBe(true);
    expect(await heading()).toBe("V1");
    await api().post(`/v1/admin/pages/${id}/publish`).set(bearer(editor.token)).send({}).expect(200);
    expect(await heading()).toBe("V2");

    const versions = await api().get(`/v1/admin/pages/${id}/versions`).set(bearer(editor.token)).expect(200);
    expect(versions.body.map((v: { number: number }) => v.number)).toEqual([2, 1]);
    await api().post(`/v1/admin/pages/${id}/rollback`).set(bearer(editor.token)).send({ versionId: versions.body[1].id }).expect(200);
    expect(await heading()).toBe("V1");
    expect((await api().get(`/v1/admin/pages/${id}/versions`).set(bearer(editor.token)).expect(200)).body).toHaveLength(3);
  });

  it("themes report contrast problems and can be previewed and activated", async () => {
    await api().get("/v1/admin/themes").set(bearer(editor.token)).expect(403);
    const base = (await api().get("/v1/admin/themes").set(bearer(owner.token)).expect(200)).body.find((t: { handle: string }) => t.handle === "default");
    const tokens = { ...base.tokens, colors: { ...base.tokens.colors, mutedForeground: "#dddddd" } };
    const theme = await api()
      .post("/v1/admin/themes")
      .set(bearer(owner.token))
      .send({ handle: `${run}-pale`, name: "Pale", tokens, customCss: ".x{color:red}" })
      .expect(201);
    expect(theme.body.contrastWarnings.map((w: { foreground: string }) => w.foreground)).toContain("mutedForeground");
    await api()
      .post("/v1/admin/themes")
      .set(bearer(owner.token))
      .send({ handle: `${run}-bad`, name: "Bad", tokens, customCss: "</style><script>" })
      .expect(400);

    const link = await api().post(`/v1/admin/themes/${theme.body.id}/preview-link`).set(bearer(owner.token)).send({}).expect(200);
    const preview = await api().get(`/v1/store/theme?preview=${link.body.token}`).expect(200);
    expect(preview.body).toMatchObject({ handle: `${run}-pale`, customCss: ".x{color:red}" });
    expect(preview.body.css).toContain("--color-muted-foreground: #dddddd;");

    const web = await prisma.channel.findUniqueOrThrow({ where: { handle: "web" } });
    try {
      await api().post(`/v1/admin/themes/${theme.body.id}/activate`).set(bearer(owner.token)).send({ channelId: web.id }).expect(200);
      expect((await api().get("/v1/store/theme").set("x-channel", "web").expect(200)).body.handle).toBe(`${run}-pale`);
    } finally {
      await prisma.channel.update({ where: { id: web.id }, data: { activeThemeId: web.activeThemeId } });
    }
  });
});

describe("customers: segments and privacy (spec §6.6, §5.8)", () => {
  it("segments match on tags and order history", async () => {
    const c = await api().get(`/v1/admin/customers/${buyer.id}`).set(bearer(owner.token)).expect(200);
    await api()
      .patch(`/v1/admin/customers/${buyer.id}`)
      .set(bearer(owner.token))
      .send({ version: c.body.version, tags: [`${run}-vip`] })
      .expect(200);
    const rules = {
      match: "all",
      conditions: [
        { field: "tag", op: "has", value: `${run}-vip` },
        { field: "order_count", op: "gte", value: 1 },
      ],
    };
    const preview = await api().post("/v1/admin/segments/preview").set(bearer(owner.token)).send({ rules }).expect(200);
    expect(preview.body.count).toBe(1);
    const segment = await api()
      .post("/v1/admin/segments")
      .set(bearer(owner.token))
      .send({ handle: `${run}-vips`, name: "VIPs", rules })
      .expect(201);
    expect(segment.body.memberCount).toBe(1);
    expect(await prisma.segmentMembership.count({ where: { segmentId: segment.body.id, customerId: buyer.id } })).toBe(1);
  });

  it("customers export their data and can delete their account", async () => {
    const c = await registerCustomer();
    const exported = await api().get("/v1/store/account/export").set(bearer(c.token)).expect(200);
    expect(exported.body.profile.email).toBe(c.email);
    expect(JSON.stringify(exported.body)).not.toContain("passwordHash");
    await withSetting(owner.token, "privacy.deletion_grace_days", 0, async () => {
      await api().post("/v1/store/account/deletion").set(bearer(c.token)).expect(202);
    });
    const row = await prisma.customer.findUniqueOrThrow({ where: { id: c.id } });
    expect(row).toMatchObject({ email: null, firstName: null, passwordHash: null });
    expect(row.anonymizedAt).not.toBeNull();
    await api().post("/v1/store/auth/login").send({ email: c.email, password: c.password }).expect(401);
  });
});

describe("import & export (spec §6.2)", () => {
  const csv = (rows: string[]) => ["handle,title,option1_name,option1_value,sku,price,stock,status", ...rows].join("\n");

  it("a dry run reports row errors without writing anything", async () => {
    const job = await api()
      .post("/v1/admin/imports")
      .set(bearer(owner.token))
      .send({ format: "csv", dryRun: true, content: csv([`${run}-imp,Imported,Size,S,${run}-IMP-S,250.00,7,ACTIVE`, `${run}-imp,,Size,M,,abc,1,`]) })
      .expect(202);
    await runJob(job.body.id);
    const report = await api().get(`/v1/admin/data-jobs/${job.body.id}`).set(bearer(owner.token)).expect(200);
    expect(report.body).toMatchObject({ status: "COMPLETED", report: { applied: false, errors: 1 } });
    expect(await prisma.product.count({ where: { handle: `${run}-imp` } })).toBe(0);
  });

  it("imports products with variants, prices and stock, then exports them", async () => {
    const job = await api()
      .post("/v1/admin/imports")
      .set(bearer(owner.token))
      .send({
        format: "csv",
        dryRun: false,
        content: csv([`${run}-imp,Imported,Size,S,${run}-IMP-S,250.00,7,ACTIVE`, `${run}-imp,,Size,M,${run}-IMP-M,260.00,3,`]),
      })
      .expect(202);
    await runJob(job.body.id);
    expect((await api().get(`/v1/admin/data-jobs/${job.body.id}`).set(bearer(owner.token)).expect(200)).body.report).toMatchObject({
      applied: true,
      imported: 1,
    });
    const product = await prisma.product.findUniqueOrThrow({
      where: { handle: `${run}-imp` },
      include: { variants: { include: { prices: true, inventory: true } } },
    });
    expect(product.status).toBe("ACTIVE");
    const s = product.variants.find((v) => v.sku === `${run}-IMP-S`)!;
    expect(s.prices[0]!.amountMinor).toBe(25000);
    expect(s.inventory[0]!.onHand).toBe(7);

    const exp = await api().post("/v1/admin/exports").set(bearer(owner.token)).send({ format: "csv" }).expect(202);
    await runJob(exp.body.id);
    const file = await api().get(`/v1/admin/data-jobs/${exp.body.id}/download`).set(bearer(owner.token)).expect(200);
    expect(file.headers["content-type"]).toContain("text/csv");
    expect(file.text).toContain(`${run}-IMP-M`);
  });
});

describe("reports & cart recovery", () => {
  it("reports aggregate orders and export CSV", async () => {
    const sales = await api().get("/v1/admin/reports/sales").set(bearer(owner.token)).expect(200);
    expect(sales.body.totals.orders).toBeGreaterThanOrEqual(1);
    const products = await api().get("/v1/admin/reports/products?limit=200").set(bearer(owner.token)).expect(200);
    expect(products.body.map((p: { productId: string }) => p.productId)).toContain(item.productId);
    const csvRes = await api().get("/v1/admin/reports/sales?format=csv").set(bearer(owner.token)).expect(200);
    expect(csvRes.headers["content-type"]).toContain("text/csv");
    await api().get("/v1/admin/reports/sales").set(bearer(editor.token)).expect(403);
    await api().get("/v1/admin/reports/affiliates").set(bearer(owner.token)).expect(200);
  });

  it("abandoned carts with marketing consent get one reminder; the link restores the cart", async () => {
    const g = await guestToken();
    const cart = await readyCart(g, item.variantId, 1);
    await api().patch(`/v1/store/carts/${cart.id}`).set(bearer(g)).send({ acceptsMarketing: true }).expect(200);
    await prisma.cart.update({ where: { id: cart.id }, data: { updatedAt: new Date(Date.now() - 2 * 3600_000) } });
    await detectAbandonedCarts();
    const event = await prisma.outboxEvent.findFirst({ where: { type: "checkout.abandoned", payload: { path: ["cartId"], equals: cart.id } } });
    expect(event).not.toBeNull();
    await detectAbandonedCarts();
    expect(await prisma.outboxEvent.count({ where: { type: "checkout.abandoned", payload: { path: ["cartId"], equals: cart.id } } })).toBe(1);

    const other = await guestToken();
    const token = await signToken({ sub: cart.id, aud: "cart-recovery" }, 3600);
    const restored = await api().post("/v1/store/carts/recover").set(bearer(other)).send({ token }).expect(200);
    expect(restored.body.id).toBe(cart.id);
    await api().get(`/v1/store/carts/${cart.id}`).set(bearer(other)).expect(200);
  });
});
