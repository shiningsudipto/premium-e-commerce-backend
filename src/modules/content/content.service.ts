import { z } from "zod";
import type { Actor, ActorRef } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { Prisma } from "../../generated/prisma/client.js";
import { currentTenantId, prisma } from "../../lib/prisma.js";

type Tx = Prisma.TransactionClient;

// ── Redirects (spec §9.5) ────────────────────────────────────────────────────

export const pathSchema = z.string().regex(/^\/[^\s?#]*$/, "must be a path starting with /");

export async function upsertRedirect(tx: Tx, who: Actor | ActorRef, input: { fromPath: string; toPath: string; statusCode?: 301 | 302; isActive?: boolean }) {
  if (input.fromPath === input.toPath) throw new DomainError("BAD_REQUEST", "Redirect points to itself");
  // collapse chains: anything that pointed at the old path now points at the new one
  await tx.redirect.updateMany({ where: { toPath: input.fromPath }, data: { toPath: input.toPath } });
  // a path that now has real content again must not keep redirecting away
  await tx.redirect.deleteMany({ where: { fromPath: input.toPath } });
  const row = await tx.redirect.upsert({
    where: { tenantId_fromPath: { tenantId: currentTenantId(), fromPath: input.fromPath } },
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
    const tenantId = currentTenantId();
    const before = await tx.menu.findUnique({ where: { tenantId_handle: { tenantId, handle } } });
    if (before && input.version !== undefined && before.version !== input.version) throw new DomainError("VERSION_CONFLICT", "Menu was changed; reload");
    const items = input.items as unknown as Prisma.InputJsonValue;
    const saved = before
      ? await tx.menu.update({ where: { tenantId_handle: { tenantId, handle } }, data: { name: input.name, items, version: { increment: 1 } } })
      : await tx.menu.create({ data: { handle, name: input.name, items } });
    await recordAudit(tx, actor, { action: "menu.updated", entityType: "Menu", entityId: saved.id, before, after: saved });
    await writeEvent(tx, "menu.updated", { handle }, actor);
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
          : await prisma.page.findMany({ ...page, select, where: { status: "ACTIVE", kind: "PAGE" } });
  const items = rows.slice(0, limit);
  return {
    items: items.map((r) => ({ handle: r.handle, updatedAt: r.updatedAt })),
    nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null,
  };
}
