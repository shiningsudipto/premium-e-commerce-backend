import { describe, expect, it } from "vitest";
import { collectRefs } from "./page-refs.js";

describe("collectRefs", () => {
  it("finds media, sections and hand-picked products anywhere in the tree", () => {
    const refs = collectRefs([
      { type: "hero", props: { heading: "Hi", imageMediaId: "m-hero" } },
      { type: "image", props: { mediaId: "m-img" } },
      { type: "video", props: { url: "https://v.test/a.mp4", posterMediaId: "m-poster" } },
      { type: "carousel", props: { slides: [{ mediaId: "m-s1" }, { mediaId: "m-s2" }, null] } },
      { type: "section_ref", props: { sectionHandle: "promo-strip" } },
      { type: "product_grid", props: { source: "products", productIds: ["p1", "p2", 7] } },
      { type: "product_grid", props: { source: "collection", ref: "new", productIds: ["ignored"] } },
      { type: "carousel", props: { content: "products", source: "products", productIds: ["p3"] } },
      { type: "carousel", props: { content: "slides", source: "products", productIds: ["ignored-too"], slides: [] } },
      { type: "columns", props: {}, children: [{ type: "image", props: { mediaId: "m-nested" } }] },
    ]);
    expect([...refs.mediaIds].sort()).toEqual(["m-hero", "m-img", "m-nested", "m-poster", "m-s1", "m-s2"]);
    expect([...refs.sectionHandles]).toEqual(["promo-strip"]);
    expect([...refs.productIds]).toEqual(["p1", "p2", "p3"]);
  });

  it("tolerates trees that aren't arrays or have broken blocks", () => {
    expect(collectRefs(null).mediaIds.size).toBe(0);
    expect(collectRefs([null, 3, { type: "image" }]).mediaIds.size).toBe(0);
  });
});
