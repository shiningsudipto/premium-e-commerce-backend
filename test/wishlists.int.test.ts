import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, bearer, guestToken, registerCustomer, setup, staffSession, stockedProduct, teardown } from "./helpers.js";

// Customer wishlists: the heart button's default list, named lists, sharing, and that one
// customer can't see or change another's lists.

let owner: Awaited<ReturnType<typeof staffSession>>;
let shopper: Awaited<ReturnType<typeof registerCustomer>>;
let tote: Awaited<ReturnType<typeof stockedProduct>>;
let wallet: Awaited<ReturnType<typeof stockedProduct>>;

beforeAll(async () => {
  await setup();
  owner = await staffSession("Owner");
  shopper = await registerCustomer();
  tote = await stockedProduct(owner.token, { suffix: "wl-tote" });
  wallet = await stockedProduct(owner.token, { suffix: "wl-wallet" });
});
afterAll(teardown);

describe("wishlists", () => {
  it("are for signed-in customers only", async () => {
    await api().get("/v1/store/wishlists").expect(401);
    const guest = await guestToken();
    const res = await api().get("/v1/store/wishlists").set(bearer(guest));
    expect([401, 403]).toContain(res.status);
  });

  it("the heart saves to a default list created on first use, and un-hearting removes it everywhere", async () => {
    const saved = await api().put(`/v1/store/wishlists/saved/${tote.productId}`).set(bearer(shopper.token)).send({ variantId: tote.variantId }).expect(200);
    expect(saved.body.productIds).toEqual([tote.productId]);

    const lists = await api().get("/v1/store/wishlists").set(bearer(shopper.token)).expect(200);
    expect(lists.body).toHaveLength(1);
    expect(lists.body[0]).toMatchObject({ name: "Saved items", isDefault: true, itemCount: 1, shareToken: null });

    // saving again doesn't duplicate
    await api().put(`/v1/store/wishlists/saved/${tote.productId}`).set(bearer(shopper.token)).send({}).expect(200);
    const detail = await api().get(`/v1/store/wishlists/${lists.body[0].id}`).set(bearer(shopper.token)).expect(200);
    expect(detail.body.items).toHaveLength(1);
    expect(detail.body.items[0]).toMatchObject({ productId: tote.productId, variantId: tote.variantId });
    expect(detail.body.items[0].product).toMatchObject({ id: tote.productId, handle: tote.handle });

    // put it in a second list too, then un-heart: gone from both
    const gifts = await api().post("/v1/store/wishlists").set(bearer(shopper.token)).send({ name: "Gifts" }).expect(201);
    expect(gifts.body.isDefault).toBe(false);
    await api().post(`/v1/store/wishlists/${gifts.body.id}/items`).set(bearer(shopper.token)).send({ productId: tote.productId }).expect(201);
    const unsaved = await api().delete(`/v1/store/wishlists/saved/${tote.productId}`).set(bearer(shopper.token)).expect(200);
    expect(unsaved.body.productIds).toEqual([]);
    const after = await api().get("/v1/store/wishlists").set(bearer(shopper.token)).expect(200);
    expect(after.body.map((l: { itemCount: number }) => l.itemCount)).toEqual([0, 0]);
  });

  it("a shared list is readable by link, without owner details, until sharing is turned off", async () => {
    const list = await api().post("/v1/store/wishlists").set(bearer(shopper.token)).send({ name: "Birthday" }).expect(201);
    await api().post(`/v1/store/wishlists/${list.body.id}/items`).set(bearer(shopper.token)).send({ productId: wallet.productId }).expect(201);

    const shared = await api().patch(`/v1/store/wishlists/${list.body.id}`).set(bearer(shopper.token)).send({ shared: true }).expect(200);
    const token = shared.body.shareToken as string;
    expect(token).toMatch(/^[\w-]{16,}$/);

    const view = await api().get(`/v1/store/wishlists/shared/${token}`).expect(200);
    expect(view.body.name).toBe("Birthday");
    expect(view.body.items.map((i: { productId: string }) => i.productId)).toEqual([wallet.productId]);
    expect(JSON.stringify(view.body)).not.toContain(shopper.email);
    expect(view.body).not.toHaveProperty("customerId");

    await api().patch(`/v1/store/wishlists/${list.body.id}`).set(bearer(shopper.token)).send({ shared: false }).expect(200);
    await api().get(`/v1/store/wishlists/shared/${token}`).expect(404);
  });

  it("another customer can't read or change someone else's list", async () => {
    const lists = await api().get("/v1/store/wishlists").set(bearer(shopper.token)).expect(200);
    const other = await registerCustomer();
    const id = lists.body[0].id;
    await api().get(`/v1/store/wishlists/${id}`).set(bearer(other.token)).expect(404);
    await api().patch(`/v1/store/wishlists/${id}`).set(bearer(other.token)).send({ name: "mine" }).expect(404);
    await api().delete(`/v1/store/wishlists/${id}`).set(bearer(other.token)).expect(404);
    await api().post(`/v1/store/wishlists/${id}/items`).set(bearer(other.token)).send({ productId: wallet.productId }).expect(404);
  });

  it("deleting the default list hands the default to the next one", async () => {
    const before = await api().get("/v1/store/wishlists").set(bearer(shopper.token)).expect(200);
    const def = before.body.find((l: { isDefault: boolean }) => l.isDefault);
    await api().delete(`/v1/store/wishlists/${def.id}`).set(bearer(shopper.token)).expect(200);
    const after = await api().get("/v1/store/wishlists").set(bearer(shopper.token)).expect(200);
    expect(after.body.filter((l: { isDefault: boolean }) => l.isDefault)).toHaveLength(1);
  });
});
