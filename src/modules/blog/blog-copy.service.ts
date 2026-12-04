import type { AiImage, AiSchema } from "../../adapters/ai.js";
import { settings } from "../../contracts/settings.js";
import { logger } from "../../core/logger.js";
import { prisma } from "../../lib/prisma.js";
import { generateJson } from "../ai/ai.service.js";
import { docToText, type RichDoc } from "../catalog/product-copy.engine.js";

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);

const smaller = (url: string) =>
  url.includes("/image/upload/") ? url.replace("/image/upload/", "/image/upload/w_768,c_limit,f_jpg,q_80/") : url;

export type BlogAiInput = {
  title: string;
  category?: string;
  tags?: string[];
  excerpt?: string;
  currentContent?: unknown;
  coverImageMediaId?: string | null;
  mode?: "write" | "refine";
  tone?: "editorial" | "storytelling" | "casual" | "guide";
  notes?: string;
  model?: string;
  keyId?: string;
};

export type BlogAiSuggestion = {
  title: string;
  excerpt: string;
  content: RichDoc;
  tags: string[];
  seoTitle: string;
  seoDescription: string;
  imagesUsed: number;
};

const BLOG_SCHEMA: AiSchema = {
  type: "OBJECT",
  properties: {
    title: { type: "STRING", description: "Compelling blog post headline, up to 90 characters." },
    excerpt: { type: "STRING", description: "1 to 2 sentence summary for listing cards, 80 to 200 characters." },
    sections: {
      type: "ARRAY",
      description: "Ordered sections of the article. Each section has an optional H2 heading, 1-3 paragraphs, and optional bullet points.",
      minItems: 2,
      maxItems: 7,
      items: {
        type: "OBJECT",
        properties: {
          heading: { type: "STRING", description: "Section H2 heading (empty string for opening intro)." },
          paragraphs: {
            type: "ARRAY",
            items: { type: "STRING" },
            minItems: 1,
            maxItems: 4,
          },
          bullets: {
            type: "ARRAY",
            items: { type: "STRING" },
            maxItems: 6,
          },
        },
        required: ["heading", "paragraphs"],
      },
    },
    tags: {
      type: "ARRAY",
      description: "3 to 6 short lowercase topic tags.",
      items: { type: "STRING" },
      minItems: 2,
      maxItems: 6,
    },
    seoTitle: { type: "STRING", description: "Search engine title, at most 60 characters." },
    seoDescription: { type: "STRING", description: "Search engine meta description, 110 to 155 characters." },
  },
  required: ["title", "excerpt", "sections", "tags", "seoTitle", "seoDescription"],
};

async function loadCoverImage(mediaId: string | null | undefined): Promise<AiImage[]> {
  if (!mediaId) return [];
  const m = await prisma.media.findUnique({ where: { id: mediaId } });
  if (!m || m.archivedAt || !m.mimeType.startsWith("image/")) return [];
  try {
    const res = await fetch(smaller(m.url), { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return [];
    const type = (res.headers.get("content-type") ?? m.mimeType).split(";")[0]!.trim();
    if (!IMAGE_TYPES.has(type)) return [];
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_IMAGE_BYTES) return [];
    return [{ mimeType: type, data: bytes.toString("base64") }];
  } catch (err) {
    logger.debug({ mediaId, err: (err as Error).message }, "blog cover image skipped for AI");
    return [];
  }
}

const clean = (v: unknown, max?: number) => {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  return max && s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
};

const paragraphNode = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

export async function suggestBlogCopy(input: BlogAiInput): Promise<BlogAiSuggestion> {
  const [storeName, images] = await Promise.all([
    settings.get("store.name"),
    loadCoverImage(input.coverImageMediaId),
  ]);

  const currentText = input.currentContent ? docToText(input.currentContent).trim() : "";
  const mode = input.mode ?? (currentText.length > 40 ? "refine" : "write");
  const tone = input.tone ?? "editorial";

  const system = [
    `You write and refine blog articles for ${storeName}, an online brand and store.`,
    `Tone: ${tone}. Write clear, engaging, well-structured prose in natural British English. No emojis, no ALL CAPS, no fluff.`,
    mode === "refine"
      ? "The author already wrote a draft. Preserve their core ideas and facts while improving clarity, structure, flow, headings, and readability."
      : "Write a complete, thoughtful, reader-friendly article with a strong opening, clear subheadings, and a practical closing.",
  ].join(" ");

  const promptLines = [
    `Mode: ${mode === "refine" ? "Refine existing draft" : "Write new article"}`,
    `Title / Topic: ${input.title.trim()}`,
    input.category?.trim() ? `Category: ${input.category.trim()}` : null,
    input.tags?.length ? `Existing tags: ${input.tags.join(", ")}` : null,
    input.excerpt?.trim() ? `Current excerpt: ${input.excerpt.trim()}` : null,
    input.notes?.trim() ? `Author instructions / key points:\n${input.notes.trim()}` : null,
    currentText ? `Current draft body:\n${currentText.slice(0, 6000)}` : null,
    images.length ? "A cover image is attached for visual context." : null,
  ].filter((x): x is string => Boolean(x));

  const raw = (await generateJson({
    system,
    prompt: promptLines.join("\n\n"),
    images,
    schema: BLOG_SCHEMA,
    model: input.model,
    keyId: input.keyId,
  })) as Record<string, unknown>;

  const title = clean(raw.title, 120) || clean(input.title, 120);
  const excerpt = clean(raw.excerpt, 300) || clean(input.excerpt, 300);
  const rawSections = Array.isArray(raw.sections) ? raw.sections : [];
  const docNodes: unknown[] = [];

  for (const sec of rawSections) {
    if (!sec || typeof sec !== "object") continue;
    const s = sec as { heading?: unknown; paragraphs?: unknown; bullets?: unknown };
    const heading = clean(s.heading, 120);
    if (heading) {
      docNodes.push({ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: heading }] });
    }
    const paragraphs = Array.isArray(s.paragraphs) ? s.paragraphs : [];
    for (const p of paragraphs) {
      const text = clean(p);
      if (text) docNodes.push(paragraphNode(text));
    }
    const bullets = Array.isArray(s.bullets) ? s.bullets.map((b) => clean(b)).filter(Boolean) : [];
    if (bullets.length) {
      docNodes.push({
        type: "bulletList",
        content: bullets.map((b) => ({ type: "listItem", content: [paragraphNode(b)] })),
      });
    }
  }

  const tags = (Array.isArray(raw.tags) ? raw.tags : [])
    .map((t) => clean(t, 40).toLowerCase())
    .filter(Boolean)
    .slice(0, 8);

  return {
    title,
    excerpt,
    content: { type: "doc", content: docNodes.length ? docNodes : [paragraphNode(title)] },
    tags,
    seoTitle: clean(raw.seoTitle, 60) || clean(title, 60),
    seoDescription: clean(raw.seoDescription, 155) || clean(excerpt, 155),
    imagesUsed: images.length,
  };
}
