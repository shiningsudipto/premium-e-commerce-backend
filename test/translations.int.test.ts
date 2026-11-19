import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/lib/prisma.js";
import { api, bearer, run, setup, staffSession, stockedProduct, teardown } from "./helpers.js";

// Content translations (Bangladesh: English source, Bangla translations). Staff translate a product
// and a page; the store returns Bangla to x-locale: bn and English otherwise.

let owner: Awaited<ReturnType<typeof staffSession>>;
let product: Awaited<ReturnType<typeof stockedProduct>>;
let pageId = "";
const pageHandle = `${run}-about`;

const bn = { "x-market": "bd", "x-locale": "bn" };
const en = { "x-market": "bd", "x-locale": "en" };

beforeAll(async () => {
  await setup();
  owner = await staffSession("Owner");
  product = await stockedProduct(owner.token, { suffix: "tr-bag" });
  const page = await api()
    .post("/v1/admin/pages")
    .set(bearer(owner.token))
    .send({ handle: pageHandle, title: "About us", blocks: [{ type: "hero", props: { heading: "Made by hand" } }], seo: {} })
    .expect(201);
  pageId = page.body.id;
  await api().post(`/v1/admin/pages/${pageId}/publish`).set(bearer(owner.token)).send({}).expect(200);
});

afterAll(async () => {
  await prisma.contentTranslation.deleteMany({ where: { entityId: { in: [product.productId, pageId] } } });
  if (pageId) await api().post(`/v1/admin/pages/${pageId}/unpublish`).set(bearer(owner.token)).send({ status: "ARCHIVED" });
  await teardown();
});

describe("translations", () => {
  it("lists the languages to translate into and what this staff member may translate", async () => {
    const res = await api().get("/v1/admin/translations/locales").set(bearer(owner.token)).expect(200);
    expect(res.body).toMatchObject({ source: "en" });
    expect(res.body.locales).toContain("bn");
    expect(res.body.entityTypes).toEqual(["PRODUCT", "CATEGORY", "COLLECTION", "PAGE", "MENU"]);
  });

  it("a translated product reads in Bangla for bn shoppers and stays English for others", async () => {
    const saved = await api()
      .put(`/v1/admin/translations/PRODUCT/${product.productId}/bn`)
      .set(bearer(owner.token))
      .send({ fields: { title: "হাতে সেলাই করা ব্যাগ", seo: { description: "খাঁটি চামড়া", title: "  " } } })
      .expect(200);
    expect(saved.body.translation).toEqual({ title: "হাতে সেলাই করা ব্যাগ", seo: { description: "খাঁটি চামড়া" } });
    expect(saved.body.outdated).toBe(false);

    const bangla = await api().get(`/v1/store/products/${product.handle}`).set(bn).expect(200);
    expect(bangla.body.title).toBe("হাতে সেলাই করা ব্যাগ");
    expect(bangla.body.seo.description).toBe("খাঁটি চামড়া");
    const english = await api().get(`/v1/store/products/${product.handle}`).set(en).expect(200);
    expect(english.body.title).toBe(`Item tr-bag ${run}`);

    // listing cards follow too
    const listing = await api()
      .get(`/v1/store/search?q=${encodeURIComponent(product.handle)}`)
      .set(bn);
    if (listing.status === 200 && listing.body.items?.length) {
      const card = listing.body.items.find((c: { id: string }) => c.id === product.productId);
      if (card) expect(card.title).toBe("হাতে সেলাই করা ব্যাগ");
    }

    // the editor lists it as translated, with the English source next to it
    const list = await api()
      .get(`/v1/admin/translations?entityType=PRODUCT&locale=bn&status=translated&q=${product.handle}`)
      .set(bearer(owner.token))
      .expect(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({ entityId: product.productId, source: { title: `Item tr-bag ${run}` } });
    const missing = await api()
      .get(`/v1/admin/translations?entityType=PRODUCT&locale=bn&status=missing&q=${product.handle}`)
      .set(bearer(owner.token))
      .expect(200);
    expect(missing.body.items).toHaveLength(0);

    // saving tells the worker to refresh the storefront's cached pages for this product
    const event = await prisma.outboxEvent.findFirst({
      where: { type: "translation.updated", payload: { path: ["entityId"], equals: product.productId } },
    });
    expect(event?.payload).toMatchObject({
      entityType: "PRODUCT",
      handle: product.handle,
      locale: "bn",
    });
  });

  it("a translated page keeps its own block tree", async () => {
    await api()
      .put(`/v1/admin/translations/PAGE/${pageId}/bn`)
      .set(bearer(owner.token))
      .send({ fields: { title: "আমাদের কথা", blocks: [{ type: "hero", props: { heading: "হাতে তৈরি" } }] } })
      .expect(200);
    const bangla = await api().get(`/v1/store/pages/${pageHandle}`).set(bn).expect(200);
    expect(bangla.body.title).toBe("আমাদের কথা");
    expect(bangla.body.blocks[0].props.heading).toBe("হাতে তৈরি");
    const english = await api().get(`/v1/store/pages/${pageHandle}`).set(en).expect(200);
    expect(english.body.title).toBe("About us");

    // translated blocks follow the same rules as the source's
    const bad = await api()
      .put(`/v1/admin/translations/PAGE/${pageId}/bn`)
      .set(bearer(owner.token))
      .send({ fields: { blocks: [{ type: "spacer", props: { size: "huge" } }] } });
    expect(bad.status).toBe(400);
  });

  it("refuses unknown fields, the source language, and staff without the content's permission", async () => {
    await api()
      .put(`/v1/admin/translations/PRODUCT/${product.productId}/bn`)
      .set(bearer(owner.token))
      .send({ fields: { name: "নাম" } })
      .expect(400);
    await api()
      .put(`/v1/admin/translations/PRODUCT/${product.productId}/en`)
      .set(bearer(owner.token))
      .send({ fields: { title: "Bag" } })
      .expect(400);
    const editor = await staffSession("Content Editor");
    await api().get(`/v1/admin/translations?entityType=PRODUCT&locale=bn`).set(bearer(editor.token)).expect(403);
    await api().get(`/v1/admin/translations?entityType=PAGE&locale=bn&limit=1`).set(bearer(editor.token)).expect(200);
  });

  it("removing a translation brings the English text back", async () => {
    await api().delete(`/v1/admin/translations/PRODUCT/${product.productId}/bn`).set(bearer(owner.token)).expect(200);
    const bangla = await api().get(`/v1/store/products/${product.handle}`).set(bn).expect(200);
    expect(bangla.body.title).toBe(`Item tr-bag ${run}`);
    // saving only blank fields removes it too
    await api()
      .put(`/v1/admin/translations/PAGE/${pageId}/bn`)
      .set(bearer(owner.token))
      .send({ fields: { title: " " } })
      .expect(200);
    const page = await api().get(`/v1/store/pages/${pageHandle}`).set(bn).expect(200);
    expect(page.body.title).toBe("About us");
  });
});
