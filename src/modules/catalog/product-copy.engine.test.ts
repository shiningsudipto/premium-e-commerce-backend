import { describe, expect, it } from "vitest";
import { buildPrompt, docToText, LIMITS, toSuggestion } from "./product-copy.engine.js";

describe("AI product copy", () => {
  it("builds the prompt from what the merchant entered, leaving out empty details", () => {
    const prompt = buildPrompt({
      title: "leather wallet",
      vendor: "Premium EC",
      tags: ["wallet", "leather"],
      options: [
        { name: "Color", values: ["Tan", "Black"] },
        { name: "Size", values: [] },
      ],
      notes: "Full-grain cow leather, hand-stitched in Dhaka",
      storeName: "Premium EC",
      imageCount: 2,
    });
    expect(prompt).toContain("Current title: leather wallet");
    expect(prompt).toContain("Tags: wallet, leather");
    expect(prompt).toContain("Available Color: Tan, Black");
    expect(prompt).not.toContain("Available Size");
    expect(prompt).toContain("Facts from the merchant (use these): Full-grain cow leather");
    expect(prompt).toContain("2 product photos are attached");
    expect(buildPrompt({ title: "x", storeName: "S", imageCount: 0 })).toContain("No photos are available");
  });

  it("turns the model's answer into a Tiptap document and capped SEO fields", () => {
    const s = toSuggestion(
      {
        title: "Handmade Full-Grain Leather Card Wallet",
        intro: "A slim wallet  for everyday carry.",
        highlights: ["- Holds six cards", "• Hand-stitched edges", ""],
        closing: "",
        seoTitle: "x".repeat(80),
        seoDescription: "Slim handmade leather card wallet with hand-stitched edges, made to soften and darken with use.",
      },
      "fallback",
    );
    expect(s.title).toBe("Handmade Full-Grain Leather Card Wallet");
    expect(s.description).toEqual({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "A slim wallet for everyday carry." }] },
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Holds six cards" }] }] },
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Hand-stitched edges" }] }] },
          ],
        },
      ],
    });
    expect(s.seoTitle.length).toBeLessThanOrEqual(LIMITS.seoTitle);
  });

  it("falls back to the input when the answer is empty or odd", () => {
    const s = toSuggestion({ title: 42, highlights: "nope" }, "Canvas Tote");
    expect(s).toMatchObject({ title: "Canvas Tote", seoTitle: "Canvas Tote" });
    expect(s).not.toHaveProperty("handle");
    expect(s.description.content).toHaveLength(1);
    // titles are cut at a word, not mid-word
    const long = toSuggestion({ title: "Leather ".repeat(20) }, "x");
    expect(long.title.length).toBeLessThanOrEqual(LIMITS.title);
    expect(long.title.endsWith("Leather")).toBe(true);
  });

  it("reads plain text out of a rich text document", () => {
    expect(
      docToText({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Soft " },
              { type: "text", text: "leather." },
            ],
          },
          { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Six cards" }] }] }] },
        ],
      }),
    ).toBe("Soft leather.\nSix cards");
    expect(docToText("plain")).toBe("plain");
  });
});
