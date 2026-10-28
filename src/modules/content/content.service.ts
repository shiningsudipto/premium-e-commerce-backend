import { z } from "zod";
import type { Actor, ActorRef } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";

type Tx = Prisma.TransactionClient;

function taken(err: unknown, what: string): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new DomainError("ALREADY_EXISTS", `${what} already exists`);
  throw err;
}

// ── Redirects (spec §9.5) ────────────────────────────────────────────────────

export const pathSchema = z.string().regex(/^\/[^\s?#]*$/, "must be a path starting with /");

export async function upsertRedirect(tx: Tx, who: Actor | ActorRef, input: { fromPath: string; toPath: string; statusCode?: 301 | 302; isActive?: boolean }) {
  if (input.fromPath === input.toPath) throw new DomainError("BAD_REQUEST", "Redirect points to itself");
  // collapse chains: anything that pointed at the old path now points at the new one
  await tx.redirect.updateMany({ where: { toPath: input.fromPath }, data: { toPath: input.toPath } });
  // a path that now has real content again must not keep redirecting away
  await tx.redirect.deleteMany({ where: { fromPath: input.toPath } });
  const row = await tx.redirect.upsert({
    where: { fromPath: input.fromPath },
    create: { fromPath: input.fromPath, toPath: input.toPath, statusCode: input.statusCode ?? 301, isActive: input.isActive ?? true },
    update: { toPath: input.toPath, statusCode: input.statusCode ?? 301, isActive: input.isActive ?? true },
  });
  await writeEvent(tx, "redirect.updated", { fromPath: row.fromPath }, who);
  return row;
}

// Automatic 301 when a product/category/collection/page handle changes (spec §9.5).
export async function redirectOnHandleChange(tx: Tx, who: Actor | ActorRef, prefix: string, oldHandle: string, newHandle: string) {
  if (oldHandle !== newHandle) await upsertRedirect(tx, who, { fromPath: `${prefix}/${oldHandle}`, toPath: `${prefix}/${newHandle}` });
}

export async function deleteRedirect(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const before = await tx.redirect.findUnique({ where: { id } });
    if (!before) throw notFound("Redirect");
    await tx.redirect.delete({ where: { id } });
    await recordAudit(tx, actor, { action: "redirect.deleted", entityType: "Redirect", entityId: id, before });
    await writeEvent(tx, "redirect.updated", { fromPath: before.fromPath }, actor);
  });
}

export const activeRedirects = () => prisma.redirect.findMany({ where: { isActive: true }, select: { fromPath: true, toPath: true, statusCode: true } });

// ── Menus ────────────────────────────────────────────────────────────────────

type MenuItem = { label: string; type: "category" | "collection" | "page" | "product" | "url"; ref?: string; url?: string; children?: MenuItem[] };

export const menuItem: z.ZodType<MenuItem> = z.lazy(() =>
  z.object({
    label: z.string().min(1).max(100),
    type: z.enum(["category", "collection", "page", "product", "url"]),
    ref: z.string().optional(),
    url: z.string().optional(),
    children: z.array(menuItem).max(50).optional(),
  }),
);

export async function upsertMenu(actor: Actor, handle: string, input: { name: string; items: MenuItem[]; version?: number }) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.menu.findUnique({ where: { handle } });
    if (before && input.version !== undefined && before.version !== input.version) throw new DomainError("VERSION_CONFLICT", "Menu was changed; reload");
    const items = input.items as unknown as Prisma.InputJsonValue;
    const saved = before
      ? await tx.menu.update({ where: { handle }, data: { name: input.name, items, version: { increment: 1 } } })
      : await tx.menu.create({ data: { handle, name: input.name, items } });
    await recordAudit(tx, actor, { action: "menu.updated", entityType: "Menu", entityId: saved.id, before, after: saved });
    await writeEvent(tx, "menu.updated", { handle }, actor);
    return saved;
  });
}

// ── Pages (Phase 1: one block tree, publish = status ACTIVE) ─────────────────

export const phase1Block = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hero"),
    props: z.object({
      heading: z.string(),
      subheading: z.string().optional(),
      imageMediaId: z.string().optional(),
      ctaLabel: z.string().optional(),
      ctaHref: z.string().optional(),
    }),
  }),
  z.object({ type: z.literal("rich_text"), props: z.object({ document: z.unknown() }) }),
  z.object({
    type: z.literal("product_grid"),
    props: z.object({
      title: z.string().optional(),
      source: z.enum(["collection", "category", "products"]),
      ref: z.string().optional(),
      productIds: z.array(z.string()).optional(),
      limit: z.number().int().min(1).max(48).default(8),
    }),
  }),
]);

export type PageInput = {
  handle: string;
  title: string;
  blocks: z.infer<typeof phase1Block>[];
  seo?: Record<string, unknown>;
  version?: number;
};

export async function savePage(actor: Actor, id: string | null, input: PageInput) {
  return prisma.$transaction(async (tx) => {
    const before = id ? await tx.page.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Page");
    if (before && input.version !== undefined && before.version !== input.version) throw new DomainError("VERSION_CONFLICT", "Page was changed; reload");
    const data = {
      handle: input.handle,
      title: input.title,
      blocks: input.blocks as unknown as Prisma.InputJsonValue,
      seo: (input.seo ?? {}) as Prisma.InputJsonValue,
    };
    const saved = await (before ? tx.page.update({ where: { id: before.id }, data: { ...data, version: { increment: 1 } } }) : tx.page.create({ data })).catch(
      (e) => taken(e, "Page handle"),
    );
    if (before) await redirectOnHandleChange(tx, actor, "/pages", before.handle, saved.handle);
    await recordAudit(tx, actor, { action: before ? "page.updated" : "page.created", entityType: "Page", entityId: saved.id, before, after: saved });
    if (saved.status === "ACTIVE") await writeEvent(tx, "page.published", { pageId: saved.id, handle: saved.handle }, actor);
    return saved;
  });
}

export async function setPageStatus(actor: Actor, id: string, status: "ACTIVE" | "DRAFT" | "ARCHIVED") {
  return prisma.$transaction(async (tx) => {
    const before = await tx.page.findUnique({ where: { id } });
    if (!before) throw notFound("Page");
    const saved = await tx.page.update({
      where: { id },
      data: { status, publishedAt: status === "ACTIVE" ? new Date() : before.publishedAt, version: { increment: 1 } },
    });
    await recordAudit(tx, actor, { action: `page.${status.toLowerCase()}`, entityType: "Page", entityId: id, before, after: saved });
    // unpublishing also needs the storefront cache cleared, so it uses the same event
    await writeEvent(tx, "page.published", { pageId: id, handle: saved.handle, status }, actor);
    return saved;
  });
}

// ── Sitemap data (spec §9.5) ─────────────────────────────────────────────────

export async function sitemapEntries(kind: "products" | "categories" | "collections" | "pages", cursor: string | undefined, limit: number) {
  const now = new Date();
  const page = { take: limit + 1, orderBy: { id: "asc" as const }, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) };
  const select = { id: true, handle: true, updatedAt: true };
  const rows =
    kind === "products"
      ? await prisma.product.findMany({
          ...page,
          select,
          where: { status: "ACTIVE", archivedAt: null, OR: [{ publishAt: null }, { publishAt: { lte: now } }] },
        })
      : kind === "categories"
        ? await prisma.category.findMany({ ...page, select, where: { archivedAt: null } })
        : kind === "collections"
          ? await prisma.collection.findMany({ ...page, select, where: { archivedAt: null, isPublished: true } })
          : await prisma.page.findMany({ ...page, select, where: { status: "ACTIVE" } });
  const items = rows.slice(0, limit);
  return {
    items: items.map((r) => ({ handle: r.handle, updatedAt: r.updatedAt })),
    nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null,
  };
}
