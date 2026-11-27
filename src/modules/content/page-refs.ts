import type { Actor } from "../../core/actor.js";
import type { RequestContext } from "../../core/request-context.js";
import { prisma } from "../../lib/prisma.js";
import { productCards } from "../catalog/catalog-store.service.js";
import type { Block } from "./blocks.schemas.js";
import { overlayBlocks, type PageTranslation } from "../translations/translations.engine.js";
import { translationsFor, wantsTranslation } from "../translations/translations.service.js";

// What a page's blocks point at, resolved for the storefront in the same response: image URLs
// for media IDs, the blocks of global sections (`section_ref`), and product cards for hand-picked
// product grids. The storefront renders the page from one cached fetch.

export type Refs = { mediaIds: Set<string>; sectionHandles: Set<string>; productIds: Set<string> };

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

// Pure: walks the tree (and nested containers) and collects every reference.
export function collectRefs(blocks: unknown, refs: Refs = { mediaIds: new Set(), sectionHandles: new Set(), productIds: new Set() }): Refs {
  if (!Array.isArray(blocks)) return refs;
  for (const raw of blocks) {
    if (!raw || typeof raw !== "object") continue;
    const block = raw as Block;
    const p = (block.props ?? {}) as Record<string, unknown>;
    for (const key of ["mediaId", "imageMediaId", "posterMediaId", "beforeImageMediaId", "afterImageMediaId"]) {
      const id = str(p[key]);
      if (id) refs.mediaIds.add(id);
    }
    if (block.type === "carousel" && Array.isArray(p.slides)) {
      for (const slide of p.slides) {
        const id = str((slide as { mediaId?: unknown } | null)?.mediaId);
        if (id) refs.mediaIds.add(id);
      }
    }
    if (block.type === "customer_logos" && Array.isArray(p.logos)) {
      for (const logo of p.logos) {
        const id = str((logo as { imageMediaId?: unknown } | null)?.imageMediaId);
        if (id) refs.mediaIds.add(id);
      }
    }
    if (block.type === "section_ref") {
      const handle = str(p.sectionHandle);
      if (handle) refs.sectionHandles.add(handle);
    }
    const handPicked =
      (block.type === "product_grid" && p.source === "products") ||
      (block.type === "carousel" && p.content === "products" && p.source === "products");
    if (handPicked && Array.isArray(p.productIds)) {
      for (const id of p.productIds.slice(0, 48)) if (str(id)) refs.productIds.add(id as string);
    }
    if (block.children) collectRefs(block.children, refs);
  }
  return refs;
}

// Global sections are published SECTION pages. Their own references are resolved too, but a
// section can't pull in further sections (no cycles, bounded work).
async function loadSections(handles: Set<string>, locale: string | undefined) {
  if (!handles.size) return {};
  const pages = await prisma.page.findMany({
    where: { handle: { in: [...handles] }, kind: "SECTION", status: "ACTIVE", publishedVersionId: { not: null } },
    select: { id: true, handle: true, publishedVersionId: true },
  });
  const translated = locale
    ? await translationsFor<PageTranslation>(
        "PAGE",
        pages.map((p) => p.id),
        locale,
      )
    : undefined;
  const versions = await prisma.pageVersion.findMany({
    where: { id: { in: pages.map((p) => p.publishedVersionId!) } },
    select: { id: true, blocks: true },
  });
  const byVersion = new Map(versions.map((v) => [v.id, v.blocks]));
  const out: Record<string, unknown> = {};
  for (const p of pages) {
    // translated text laid over the English section (links, media and structure stay English)
    const blocks = overlayBlocks(byVersion.get(p.publishedVersionId!), translated?.get(p.id)?.blocks);
    if (!Array.isArray(blocks)) continue;
    out[p.handle] = (blocks as Block[]).filter((b) => b?.type !== "section_ref");
  }
  return out;
}

export async function resolveRefs(blocks: unknown, ctx: RequestContext, actor: Actor | undefined) {
  const refs = collectRefs(blocks);
  const sections = await loadSections(refs.sectionHandles, wantsTranslation(ctx) ? ctx.locale : undefined);
  for (const sectionBlocks of Object.values(sections)) collectRefs(sectionBlocks, refs);

  const [media, live] = await Promise.all([
    refs.mediaIds.size
      ? prisma.media.findMany({
          where: { id: { in: [...refs.mediaIds] } },
          select: { id: true, url: true, alt: true, width: true, height: true },
        })
      : [],
    refs.productIds.size
      ? prisma.product.findMany({ where: { id: { in: [...refs.productIds] }, status: "ACTIVE", archivedAt: null }, select: { id: true } })
      : [],
  ]);
  const cards = await productCards(
    live.map((p) => p.id),
    ctx,
    actor,
  );
  return {
    media: Object.fromEntries(media.map(({ id, ...m }) => [id, m])),
    sections,
    products: Object.fromEntries(cards.map((c) => [c.id, c])),
  };
}
