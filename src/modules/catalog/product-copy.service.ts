import type { AiImage } from "../../adapters/ai.js";
import { settings } from "../../contracts/settings.js";
import { logger } from "../../core/logger.js";
import { prisma } from "../../lib/prisma.js";
import { generateJson } from "../ai/ai.service.js";
import { buildPrompt, docToText, RESPONSE_SCHEMA, SYSTEM_PROMPT, toSuggestion, type CopySuggestion } from "./product-copy.engine.js";

// "Suggest with AI" in the product editor: title, description and SEO fields from what
// the merchant has entered so far (title, tags, vendor, categories, options, notes) and the
// product's first two photos. Nothing is saved; staff review the suggestion and apply what they like.

// the first two photos (main image first) are enough to describe the product, and keep it quick
const MAX_IMAGES = 2;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);

export type SuggestInput = {
  productId?: string;
  title: string;
  vendor?: string | null;
  tags?: string[];
  categoryIds?: string[];
  productTypeId?: string | null;
  options?: { name: string; values: string[] }[];
  notes?: string;
  currentDescription?: unknown;
  mediaIds?: string[];
  /** a Gemini model id; the default when left out */
  model?: string;
  /** an AI key id; every key in turn when left out */
  keyId?: string;
};

// Cloudinary serves a downsized copy on request: enough detail for the model, far fewer bytes.
const smaller = (url: string) => (url.includes("/image/upload/") ? url.replace("/image/upload/", "/image/upload/w_768,c_limit,f_jpg,q_80/") : url);

async function loadImages(productId: string | undefined, mediaIds: string[] | undefined): Promise<AiImage[]> {
  const wanted = mediaIds?.slice(0, MAX_IMAGES) ?? [];
  const media = wanted.length
    ? // findMany doesn't keep the order asked for; the main image goes first
      (await prisma.media.findMany({ where: { id: { in: wanted }, archivedAt: null } })).sort((a, b) => wanted.indexOf(a.id) - wanted.indexOf(b.id))
    : productId
      ? (
          await prisma.productMedia.findMany({
            where: { productId, media: { archivedAt: null } },
            include: { media: true },
            orderBy: { position: "asc" },
            take: MAX_IMAGES,
          })
        ).map((pm) => pm.media)
      : [];
  const images = await Promise.all(
    media
      .filter((m) => m.mimeType.startsWith("image/"))
      .map(async (m): Promise<AiImage | null> => {
        try {
          const res = await fetch(smaller(m.url), { signal: AbortSignal.timeout(10_000) });
          if (!res.ok) return null;
          const type = (res.headers.get("content-type") ?? m.mimeType).split(";")[0]!.trim();
          if (!IMAGE_TYPES.has(type)) return null;
          const bytes = Buffer.from(await res.arrayBuffer());
          if (bytes.length > MAX_IMAGE_BYTES) return null;
          return { mimeType: type, data: bytes.toString("base64") };
        } catch (err) {
          // a photo that can't be fetched just isn't sent
          logger.debug({ mediaId: m.id, err: (err as Error).message }, "product photo skipped for AI copy");
          return null;
        }
      }),
  );
  return images.filter((i): i is AiImage => i !== null);
}

export async function suggestProductCopy(input: SuggestInput): Promise<CopySuggestion & { imagesUsed: number }> {
  const [storeName, categories, productType, images] = await Promise.all([
    settings.get("store.name"),
    input.categoryIds?.length ? prisma.category.findMany({ where: { id: { in: input.categoryIds } }, select: { name: true } }) : Promise.resolve([]),
    input.productTypeId ? prisma.productType.findUnique({ where: { id: input.productTypeId }, select: { name: true } }) : null,
    loadImages(input.productId, input.mediaIds),
  ]);
  const raw = await generateJson({
    system: SYSTEM_PROMPT,
    prompt: buildPrompt({
      title: input.title,
      vendor: input.vendor,
      tags: input.tags,
      productType: productType?.name,
      categories: categories.map((c) => c.name),
      options: input.options,
      notes: input.notes,
      currentDescription: input.currentDescription == null ? undefined : docToText(input.currentDescription),
      storeName,
      imageCount: images.length,
    }),
    images,
    schema: RESPONSE_SCHEMA,
    model: input.model,
    keyId: input.keyId,
  });
  return { ...toSuggestion(raw, input.title), imagesUsed: images.length };
}
