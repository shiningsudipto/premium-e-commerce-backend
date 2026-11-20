import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/lib/prisma.js";
import { api, bearer, run, setup, staffSession, teardown } from "./helpers.js";

// Deleting CMS pages: refused while a menu links to the page or another page includes the
// section; otherwise the page goes with its versions and translations, and the delete is audited.

let owner: Awaited<ReturnType<typeof staffSession>>;
const menuHandle = `${run}-menu`;

async function createPage(body: Record<string, unknown>) {
  const res = await api()
    .post("/v1/admin/pages")
    .set(bearer(owner.token))
    .send({ blocks: [], seo: {}, ...body })
    .expect(201);
  return res.body as { id: string; handle: string };
}

beforeAll(async () => {
  await setup();
  owner = await staffSession("Owner");
});

afterAll(async () => {
  await prisma.menu.deleteMany({ where: { handle: menuHandle } });
  await prisma.page.deleteMany({ where: { handle: { startsWith: run } } });
  await teardown();
});

describe("page deletion", () => {
  it("is refused while a menu links to the page, then deletes it with versions and translations", async () => {
    const page = await createPage({ handle: `${run}-about`, title: "About us", blocks: [{ type: "hero", props: { heading: "Hi" } }] });
    await api().post(`/v1/admin/pages/${page.id}/publish`).set(bearer(owner.token)).send({}).expect(200);
    await prisma.contentTranslation.create({
      data: { entityType: "PAGE", entityId: page.id, locale: "bn", fields: { title: "আমাদের সম্পর্কে" } },
    });
    await api()
      .put(`/v1/admin/menus/${menuHandle}`)
      .set(bearer(owner.token))
      .send({ name: "Test menu", items: [{ label: "About", type: "page", ref: page.handle }] })
      .expect(200);

    const usage = await api().get(`/v1/admin/pages/${page.id}/usage`).set(bearer(owner.token)).expect(200);
    expect(usage.body.menus).toEqual([{ handle: menuHandle, name: "Test menu" }]);
    const refused = await api().delete(`/v1/admin/pages/${page.id}`).set(bearer(owner.token)).expect(409);
    expect(refused.body.message).toContain("Test menu");

    // unlink it, then delete
    await api().put(`/v1/admin/menus/${menuHandle}`).set(bearer(owner.token)).send({ name: "Test menu", items: [] }).expect(200);
    await api().delete(`/v1/admin/pages/${page.id}`).set(bearer(owner.token)).expect(204);
    expect(await prisma.page.findUnique({ where: { id: page.id } })).toBeNull();
    expect(await prisma.pageVersion.count({ where: { pageId: page.id } })).toBe(0);
    expect(await prisma.contentTranslation.count({ where: { entityType: "PAGE", entityId: page.id } })).toBe(0);
    await api().get(`/v1/store/pages/${page.handle}`).set({ "x-market": "bd" }).expect(404);
    const event = await prisma.outboxEvent.findFirst({ where: { type: "page.deleted", payload: { path: ["pageId"], equals: page.id } } });
    expect(event).not.toBeNull();
  });

  it("is refused while another page includes the global section", async () => {
    const section = await createPage({ handle: `${run}-promo`, title: "Promo bar", kind: "SECTION" });
    const host = await createPage({
      handle: `${run}-home`,
      title: "Landing",
      blocks: [{ type: "section_ref", props: { sectionHandle: section.handle } }],
    });
    const refused = await api().delete(`/v1/admin/pages/${section.id}`).set(bearer(owner.token)).expect(409);
    expect(refused.body.details.pages).toEqual([{ id: host.id, title: "Landing" }]);
    // the host page itself can go
    await api().delete(`/v1/admin/pages/${host.id}`).set(bearer(owner.token)).expect(204);
    await api().delete(`/v1/admin/pages/${section.id}`).set(bearer(owner.token)).expect(204);
  });

  it("answers 404 for a page that doesn't exist", async () => {
    await api().delete("/v1/admin/pages/does-not-exist").set(bearer(owner.token)).expect(404);
  });
});
