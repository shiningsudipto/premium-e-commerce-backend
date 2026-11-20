import { describe, expect, it } from "vitest";
import {
  cleanFields,
  menuLabels,
  mergeSeo,
  overlayBlocks,
  translateCategory,
  translateMenuItems,
  translatePage,
  translateProductText,
  translateVariant,
  translationFields,
} from "./translations.engine.js";

const options = [
  { name: "Colour", values: ["Tan", "Black"] },
  { name: "Size", values: ["Small", "Large"] },
];
const t = {
  title: "লেদার ব্যাগ",
  seo: { title: "লেদার ব্যাগ | দোকান" },
  options: { Colour: { name: "রং", values: { Tan: "ট্যান" } }, Size: { values: { Large: "বড়" } } },
};

describe("product translations", () => {
  it("lays translated text over the source and keeps what isn't translated", () => {
    const out = translateProductText(
      { title: "Leather bag", description: { type: "doc" }, seo: { title: "Leather bag", description: "Hand-stitched" }, options },
      t,
    );
    expect(out.title).toBe("লেদার ব্যাগ");
    expect(out.description).toEqual({ type: "doc" });
    expect(out.seo).toEqual({ title: "লেদার ব্যাগ | দোকান", description: "Hand-stitched" });
    expect(out.options).toEqual([
      { name: "রং", values: ["ট্যান", "Black"] },
      { name: "Size", values: ["Small", "বড়"] },
    ]);
  });

  it("translates variant option values the same way as the options, and rebuilds the usual title", () => {
    const v = translateVariant({ title: "Tan / Large", optionValues: { Colour: "Tan", Size: "Large" } }, options, t.options);
    expect(v.optionValues).toEqual({ রং: "ট্যান", Size: "বড়" });
    expect(v.title).toBe("ট্যান / বড়");
    const custom = translateVariant({ title: "Limited edition", optionValues: { Colour: "Tan" } }, options, t.options);
    expect(custom.title).toBe("Limited edition");
  });

  it("returns the source untouched without a translation", () => {
    const p = { title: "Bag", options };
    expect(translateProductText(p, undefined)).toBe(p);
  });
});

describe("other content", () => {
  it("categories, pages and menus fall back per field", () => {
    expect(translateCategory({ name: "Bags", description: null, seo: {} }, { name: "ব্যাগ" })).toEqual({
      name: "ব্যাগ",
      description: null,
      seo: {},
    });
    const page = translatePage({ title: "About", seo: {}, blocks: [{ type: "hero" }] }, { title: "আমাদের কথা", blocks: [] });
    expect(page).toEqual({ title: "আমাদের কথা", seo: {}, blocks: [{ type: "hero" }] });
    const items = [
      { label: "Bags", type: "category", children: [{ label: "Totes", type: "category" }] },
      { label: "Sale", type: "url" },
    ];
    expect(translateMenuItems(items, { Bags: "ব্যাগ", Totes: "টোট" })).toEqual([
      { label: "ব্যাগ", type: "category", children: [{ label: "টোট", type: "category" }] },
      { label: "Sale", type: "url" },
    ]);
    expect(menuLabels(items)).toEqual(["Bags", "Totes", "Sale"]);
  });

  it("merges SEO without blanking the source", () => {
    expect(mergeSeo({ title: "A", description: "B" }, { title: " ", description: "খ" })).toEqual({ title: "A", description: "খ" });
  });
});

describe("cleaning and validation", () => {
  it("drops blank fields so an emptied field falls back to the source again", () => {
    expect(
      cleanFields("PRODUCT", {
        title: "  ",
        seo: { title: "", description: "বিবরণ" },
        options: { Colour: { name: "", values: { Tan: "", Black: "কালো" } }, Size: { values: {} } },
      }),
    ).toEqual({ seo: { description: "বিবরণ" }, options: { Colour: { values: { Black: "কালো" } } } });
    expect(cleanFields("MENU", { labels: { Bags: "ব্যাগ", Sale: " " } })).toEqual({ labels: { Bags: "ব্যাগ" } });
  });

  it("only accepts the fields each kind can translate", () => {
    expect(translationFields.CATEGORY.safeParse({ name: "ব্যাগ" }).success).toBe(true);
    expect(translationFields.CATEGORY.safeParse({ title: "ব্যাগ" }).success).toBe(false);
    expect(translationFields.MENU.safeParse({ labels: { Bags: "x".repeat(201) } }).success).toBe(false);
  });
});

describe("translated page blocks", () => {
  const english = [
    { id: "h", type: "hero", props: { heading: "Made by hand", ctaLabel: "Shop", ctaHref: "/collections/new" } },
    { type: "faq", props: { title: "Questions", items: [{ question: "Delivery?", answer: "2 days" }] } },
    { id: "x", type: "custom_html", props: { html: "<b>Sale</b>" } },
    { id: "cols", type: "columns", props: {}, children: [{ id: "img", type: "image", props: { mediaId: "m1", alt: "Bag" } }] },
  ];

  it("takes only the text from the translation; links, HTML, media and settings stay English", () => {
    const bangla = [
      { id: "h", type: "hero", props: { heading: "হাতে তৈরি", ctaLabel: "কিনুন", ctaHref: "https://evil.test" }, settings: { hideOn: ["mobile"] } },
      { type: "faq", props: { title: "প্রশ্ন", items: [{ question: "ডেলিভারি?", answer: "২ দিন" }] } },
      { id: "x", type: "custom_html", props: { html: "<script>alert(1)</script>" } },
      { id: "cols", type: "columns", props: {}, children: [{ id: "img", type: "image", props: { mediaId: "m2", alt: "ব্যাগ" } }] },
    ];
    expect(overlayBlocks(english, bangla)).toEqual([
      { id: "h", type: "hero", props: { heading: "হাতে তৈরি", ctaLabel: "কিনুন", ctaHref: "/collections/new" } },
      { type: "faq", props: { title: "প্রশ্ন", items: [{ question: "ডেলিভারি?", answer: "২ দিন" }] } },
      { id: "x", type: "custom_html", props: { html: "<b>Sale</b>" } },
      { id: "cols", type: "columns", props: {}, children: [{ id: "img", type: "image", props: { mediaId: "m1", alt: "ব্যাগ" } }] },
    ]);
  });

  it("translates a text section's elements, including details rows, but keeps links and layout", () => {
    const en = [
      {
        id: "s",
        type: "content_stack",
        props: {
          background: "light",
          elements: [
            { kind: "heading", text: "Talk to the *workshop*", size: "lg" },
            { kind: "details", rows: [{ label: "Phone", value: "+880 1", href: "tel:+8801" }] },
            { kind: "button", label: "Send us a message", href: "/contact", style: "link" },
          ],
        },
      },
    ];
    const bn = [
      {
        id: "s",
        type: "content_stack",
        props: {
          background: "none",
          elements: [
            { kind: "heading", text: "*ওয়ার্কশপের* সাথে কথা বলুন", size: "xl" },
            { kind: "details", rows: [{ label: "ফোন", value: "+৮৮০ ১", href: "tel:evil" }] },
            { kind: "button", label: "বার্তা পাঠান", href: "https://evil.test", style: "primary" },
          ],
        },
      },
    ];
    expect(overlayBlocks(en, bn)).toEqual([
      {
        id: "s",
        type: "content_stack",
        props: {
          background: "light",
          elements: [
            { kind: "heading", text: "*ওয়ার্কশপের* সাথে কথা বলুন", size: "lg" },
            { kind: "details", rows: [{ label: "ফোন", value: "+৮৮০ ১", href: "tel:+8801" }] },
            { kind: "button", label: "বার্তা পাঠান", href: "/contact", style: "link" },
          ],
        },
      },
    ]);
  });

  it("follows the English tree: moved blocks keep their text, new blocks show in English", () => {
    const bangla = [{ id: "h", type: "hero", props: { heading: "হাতে তৈরি" } }];
    const reordered = [{ id: "new", type: "hero", props: { heading: "New arrivals" } }, english[0]!];
    expect(overlayBlocks(reordered, bangla)).toEqual([
      { id: "new", type: "hero", props: { heading: "New arrivals" } },
      { id: "h", type: "hero", props: { heading: "হাতে তৈরি", ctaLabel: "Shop", ctaHref: "/collections/new" } },
    ]);
    // a list whose length changed no longer lines up, so it stays English
    const longer = [{ type: "faq", props: { title: "Questions", items: [{ question: "A" }, { question: "B" }] } }];
    expect(overlayBlocks(longer, [{ type: "faq", props: { title: "প্রশ্ন", items: [{ question: "ক" }] } }])).toEqual([
      { type: "faq", props: { title: "প্রশ্ন", items: [{ question: "A" }, { question: "B" }] } },
    ]);
  });
});
