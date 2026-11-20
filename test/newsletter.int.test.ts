import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signToken } from "../src/core/tokens.js";
import { prisma } from "../src/lib/prisma.js";
import { api, bearer, registerCustomer, run, setup, staffSession, teardown, withSetting } from "./helpers.js";

// Newsletter sign-ups: double opt-in (pending → confirmed → unsubscribed), the customer's
// "accepts marketing" flag following along, staff list / export / unsubscribe / delete, and
// instant sign-up when double opt-in is off. Addresses are on test domains, so nothing is mailed.

let owner: Awaited<ReturnType<typeof staffSession>>;
const created: string[] = [];
const store = { "x-market": "bd", "x-locale": "bn" };

beforeAll(async () => {
  await setup();
  owner = await staffSession("Owner");
});

afterAll(async () => {
  await prisma.newsletterSubscriber.deleteMany({ where: { email: { contains: run } } });
  await teardown();
});

async function rowFor(email: string) {
  return prisma.newsletterSubscriber.findUniqueOrThrow({ where: { email } });
}

describe("newsletter", () => {
  it("with double opt-in on: pending, confirmed, then unsubscribed, keeping the customer's marketing flag in step", async () => {
    const customer = await registerCustomer();
    const email = customer.email.toUpperCase(); // stored lower-cased
    const row = await withSetting(owner.token, "newsletter.double_opt_in", true, async () => {
      const res = await api()
        .post("/v1/store/newsletter")
        .set(store)
        .send({ email, source: "/bn-bd/pages/about-us", consentText: "Only new pieces and offers." })
        .expect(200);
      expect(res.body).toEqual({ status: "pending" });
      const pending = await rowFor(customer.email);
      expect(pending).toMatchObject({ status: "PENDING", locale: "bn", source: "/bn-bd/pages/about-us", customerId: customer.id });
      expect(pending.confirmSentAt).not.toBeNull();
      // signing up again soon doesn't send another email
      await api().post("/v1/store/newsletter").set(store).send({ email: customer.email }).expect(200);
      expect((await rowFor(customer.email)).confirmSentAt?.getTime()).toBe(pending.confirmSentAt!.getTime());
      return pending;
    });
    created.push(row.id);

    const confirmToken = await signToken({ sub: row.id, aud: "newsletter-confirm" }, 600);
    await api().post("/v1/store/newsletter/confirm").send({ token: confirmToken }).expect(200, { status: "subscribed" });
    expect((await rowFor(customer.email)).status).toBe("SUBSCRIBED");
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: customer.id } })).acceptsMarketing).toBe(true);
    // already subscribed: answers "subscribed" without a new email
    await api().post("/v1/store/newsletter").set(store).send({ email: customer.email }).expect(200, { status: "subscribed" });

    const unsubToken = await signToken({ sub: row.id, aud: "newsletter-unsubscribe" }, 600);
    await api().post("/v1/store/newsletter/unsubscribe").send({ token: unsubToken }).expect(200, { status: "unsubscribed" });
    expect((await rowFor(customer.email)).status).toBe("UNSUBSCRIBED");
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: customer.id } })).acceptsMarketing).toBe(false);
  });

  it("refuses bad or mismatched links", async () => {
    await api().post("/v1/store/newsletter/confirm").send({ token: "nope" }).expect(400);
    const wrongKind = await signToken({ sub: "x", aud: "newsletter-unsubscribe" }, 600);
    await api().post("/v1/store/newsletter/confirm").send({ token: wrongKind }).expect(400);
    await api().post("/v1/store/newsletter").set(store).send({ email: "not-an-email" }).expect(400);
  });

  it("by default subscribes straight away, with no confirmation email", async () => {
    const email = `${run}-instant@example.com`;
    await api().post("/v1/store/newsletter").set(store).send({ email, source: "/en-bd" }).expect(200, { status: "subscribed" });
    const row = await rowFor(email);
    expect(row).toMatchObject({ status: "SUBSCRIBED", source: "/en-bd", confirmSentAt: null });
    expect(row.confirmedAt).not.toBeNull();
  });

  it("staff list, count, export, unsubscribe and delete sign-ups", async () => {
    const email = `${run}-staff@example.com`;
    await api().post("/v1/store/newsletter").set(store).send({ email }).expect(200);
    const row = await rowFor(email);

    const list = await api().get(`/v1/admin/newsletter/subscribers?q=${run}-staff`).set(bearer(owner.token)).expect(200);
    expect(list.body.items.map((i: { email: string }) => i.email)).toEqual([email]);
    const counts = await api().get("/v1/admin/newsletter/subscribers/counts").set(bearer(owner.token)).expect(200);
    expect(counts.body.subscribed).toBeGreaterThanOrEqual(1);
    const csv = await api().get(`/v1/admin/newsletter/subscribers/export?q=${run}-staff`).set(bearer(owner.token)).expect(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.text).toContain(email);

    await api().post(`/v1/admin/newsletter/subscribers/${row.id}/unsubscribe`).set(bearer(owner.token)).expect(200);
    expect((await rowFor(email)).status).toBe("UNSUBSCRIBED");
    await api().delete(`/v1/admin/newsletter/subscribers/${row.id}`).set(bearer(owner.token)).expect(204);
    expect(await prisma.newsletterSubscriber.findUnique({ where: { email } })).toBeNull();

    // customers without customers.read can't see the list
    const customer = await registerCustomer();
    await api().get("/v1/admin/newsletter/subscribers").set(bearer(customer.token)).expect(403);
  });
});
