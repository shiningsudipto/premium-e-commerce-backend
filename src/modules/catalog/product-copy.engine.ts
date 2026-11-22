import type { AiSchema } from "../../adapters/ai.js";

// AI product copy (admin "Suggest with AI"): the prompt, the response shape we ask the model
// for, and turning its answer into what the product form uses: a title, a rich text description (the same ProseMirror/Tiptap JSON the storefront renders) and SEO fields.
// Pure, so it's tested without calling the model.

export type CopyInput = {
  title: string;
  vendor?: string | null;
  tags?: string[];
  productType?: string | null;
  categories?: string[];
  options?: { name: string; values: string[] }[];
  /** facts the merchant wants used (materials, size, origin…) */
  notes?: string;
  /** the current description as plain text, to improve rather than start over */
  currentDescription?: string;
  storeName: string;
  imageCount: number;
};

export type RichDoc = { type: "doc"; content: unknown[] };
export type CopySuggestion = {
  title: string;
  description: RichDoc;
  seoTitle: string;
  seoDescription: string;
};

export const LIMITS = { title: 70, seoTitle: 60, seoDescription: 155, highlights: 6 };

export const SYSTEM_PROMPT = [
  "You write product copy for an online store in Bangladesh that sells premium, handmade goods.",
  "Write in clear, warm British English for shoppers: concrete, honest and easy to scan. No hype, no emojis, no ALL CAPS.",
  "Only state facts that are given to you or clearly visible in the photos. Never invent materials, sizes, weights, origins, warranties or certifications; leave them out if unknown.",
  "Optimise for search naturally: put the most important words (what it is, key material, who it's for) early in the title and the first sentence, without keyword stuffing.",
].join(" ");

export const RESPONSE_SCHEMA: AiSchema = {
  type: "OBJECT",
  properties: {
    title: { type: "STRING", description: `Product title, at most ${LIMITS.title} characters, no store name.` },
    intro: { type: "STRING", description: "Opening paragraph, 2 to 3 sentences: what it is and why it's worth having." },
    highlights: {
      type: "ARRAY",
      description: "Short benefit-led points, each under 90 characters.",
      items: { type: "STRING" },
      minItems: 3,
      maxItems: LIMITS.highlights,
    },
    closing: { type: "STRING", description: "Optional last paragraph: care, use or gifting. Empty string if nothing useful." },
    seoTitle: { type: "STRING", description: `Search result title, at most ${LIMITS.seoTitle} characters.` },
    seoDescription: { type: "STRING", description: `Search result description, 120 to ${LIMITS.seoDescription} characters.` },
  },
  required: ["title", "intro", "highlights", "closing", "seoTitle", "seoDescription"],
  propertyOrdering: ["title", "intro", "highlights", "closing", "seoTitle", "seoDescription"],
};

const line = (label: string, value: string | undefined | null) => (value && value.trim() ? `${label}: ${value.trim()}` : null);

export function buildPrompt(input: CopyInput): string {
  const facts = [
    line("Current title", input.title),
    line("Brand / vendor", input.vendor),
    line("Product type", input.productType),
    input.categories?.length ? line("Categories", input.categories.join(", ")) : null,
    input.tags?.length ? line("Tags", input.tags.join(", ")) : null,
    ...(input.options ?? []).filter((o) => o.values.length).map((o) => line(`Available ${o.name}`, o.values.join(", "))),
    line("Facts from the merchant (use these)", input.notes),
    line("Current description (improve it, keep its facts)", input.currentDescription?.slice(0, 2000)),
  ].filter(Boolean);
  return [
    `Write the product page copy for this product sold by ${input.storeName}.`,
    ...facts,
    input.imageCount
      ? `${input.imageCount} product photo${input.imageCount === 1 ? " is" : "s are"} attached; describe only what you can actually see (colour, shape, finish, details).`
      : "No photos are available, so rely on the details above only.",
    "Return the title, an intro paragraph, highlights, an optional closing paragraph, and the search title and description.",
  ].join("\n");
}

const clean = (v: unknown, max?: number) => {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  if (!max || s.length <= max) return s;
  // cut at a word boundary
  const cut = s.slice(0, max + 1);
  const space = cut.lastIndexOf(" ");
  return (space > max * 0.6 ? cut.slice(0, space) : s.slice(0, max)).replace(/[\s,;:–-]+$/, "");
};
const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

// The model's answer → the product form's fields. Anything missing falls back to the input
// title, so the result is always usable.
export function toSuggestion(raw: unknown, fallbackTitle: string): CopySuggestion {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const title = clean(r.title, LIMITS.title) || clean(fallbackTitle, LIMITS.title);
  const highlights = (Array.isArray(r.highlights) ? r.highlights : [])
    .map((h) => clean(h, 140).replace(/^[-•*]\s*/, ""))
    .filter(Boolean)
    .slice(0, LIMITS.highlights);
  const content: unknown[] = [];
  const intro = clean(r.intro);
  if (intro) content.push(paragraph(intro));
  if (highlights.length) {
    content.push({ type: "bulletList", content: highlights.map((h) => ({ type: "listItem", content: [paragraph(h)] })) });
  }
  const closing = clean(r.closing);
  if (closing) content.push(paragraph(closing));
  return {
    title,
    description: { type: "doc", content: content.length ? content : [paragraph(title)] },
    seoTitle: clean(r.seoTitle, LIMITS.seoTitle) || clean(title, LIMITS.seoTitle),
    seoDescription: clean(r.seoDescription, LIMITS.seoDescription) || clean(intro, LIMITS.seoDescription),
  };
}

// Plain text of a rich text document (or a plain string), for the prompt.
export function docToText(doc: unknown): string {
  if (typeof doc === "string") return doc;
  const parts: string[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const n = node as { type?: string; text?: string; content?: unknown[] };
    if (typeof n.text === "string") parts.push(n.text);
    n.content?.forEach(walk);
    if (n.type === "paragraph" || n.type === "heading" || n.type === "listItem") parts.push("\n");
  };
  walk(doc);
  return parts
    .join("")
    .replace(/\n{2,}/g, "\n")
    .trim();
}
