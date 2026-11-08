import { randomBytes } from "node:crypto";
import type { Actor } from "../../core/actor.js";
import { DomainError, notFound } from "../../core/errors.js";
import type { RequestContext } from "../../core/request-context.js";
import { prisma } from "../../lib/prisma.js";
import { productCards } from "../catalog/catalog-store.service.js";

// Customer wishlists (spec: multiple named lists, shareable). The heart button on product cards
// and pages saves to the customer's default list, created on first use; the account area manages
// all lists. A shared list is readable by anyone holding its link, without the owner's details.

export const MAX_LISTS = 20;
export const MAX_ITEMS = 200;
export const DEFAULT_NAME = "Saved items";

const summarySelect = {
  id: true,
  name: true,
  isDefault: true,
  shareToken: true,
  createdAt: true,
  _count: { select: { items: true } },
} as const;

type SummaryRow = {
  id: string;
  name: string;
  isDefault: boolean;
  shareToken: string | null;
  createdAt: Date;
  _count: { items: number };
};

const toSummary = (w: SummaryRow) => ({
  id: w.id,
  name: w.name,
  isDefault: w.isDefault,
  shareToken: w.shareToken,
  itemCount: w._count.items,
  createdAt: w.createdAt.toISOString(),
});

const newShareToken = () => randomBytes(18).toString("base64url");

async function owned(customerId: string, id: string) {
  const list = await prisma.wishlist.findFirst({ where: { id, customerId }, select: { id: true } });
  if (!list) throw notFound("Wishlist");
  return list;
}

export async function listWishlists(customerId: string) {
  const lists = await prisma.wishlist.findMany({
    where: { customerId },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    select: summarySelect,
  });
  return lists.map(toSummary);
}

export async function createWishlist(customerId: string, name: string) {
  if ((await prisma.wishlist.count({ where: { customerId } })) >= MAX_LISTS) {
    throw new DomainError("BAD_REQUEST", `You can keep up to ${MAX_LISTS} wishlists`);
  }
  const hasDefault = await prisma.wishlist.count({ where: { customerId, isDefault: true } });
  const list = await prisma.wishlist.create({
    data: { customerId, name, isDefault: hasDefault === 0 },
    select: summarySelect,
  });
  return toSummary(list);
}

export async function updateWishlist(customerId: string, id: string, patch: { name?: string; shared?: boolean }) {
  await owned(customerId, id);
  const current = await prisma.wishlist.findUniqueOrThrow({ where: { id }, select: { shareToken: true } });
  const shareToken = patch.shared === undefined ? undefined : patch.shared ? (current.shareToken ?? newShareToken()) : null;
  const list = await prisma.wishlist.update({
    where: { id },
    data: { ...(patch.name !== undefined ? { name: patch.name } : {}), ...(shareToken !== undefined ? { shareToken } : {}) },
    select: summarySelect,
  });
  return toSummary(list);
}

// Deleting the default list makes the oldest remaining list the default.
export async function deleteWishlist(customerId: string, id: string) {
  await owned(customerId, id);
  await prisma.$transaction(async (tx) => {
    const removed = await tx.wishlist.delete({ where: { id }, select: { isDefault: true } });
    if (!removed.isDefault) return;
    const next = await tx.wishlist.findFirst({ where: { customerId }, orderBy: { createdAt: "asc" }, select: { id: true } });
    if (next) await tx.wishlist.update({ where: { id: next.id }, data: { isDefault: true } });
  });
  return { ok: true as const };
}

// Items with current product cards (price and stock for the shopper's market). Products that are
// no longer on sale stay in the list with `product: null`, so the shopper can remove them.
async function withProducts<T extends { productId: string }>(items: T[], ctx: RequestContext, actor: Actor | undefined) {
  const live = await prisma.product.findMany({
    where: { id: { in: items.map((i) => i.productId) }, status: "ACTIVE", archivedAt: null },
    select: { id: true },
  });
  const cards = await productCards(
    live.map((p) => p.id),
    ctx,
    actor,
  );
  const byId = new Map(cards.map((c) => [c.id, c]));
  return items.map((item) => ({ ...item, product: byId.get(item.productId) ?? null }));
}

export async function getWishlist(customerId: string, id: string, ctx: RequestContext, actor: Actor | undefined) {
  const list = await prisma.wishlist.findFirst({
    where: { id, customerId },
    select: {
      ...summarySelect,
      items: { orderBy: { createdAt: "desc" }, select: { id: true, productId: true, variantId: true, createdAt: true } },
    },
  });
  if (!list) throw notFound("Wishlist");
  const items = await withProducts(
    list.items.map((i) => ({ ...i, createdAt: i.createdAt.toISOString() })),
    ctx,
    actor,
  );
  return { ...toSummary(list), items };
}

async function addItem(wishlistId: string, productId: string, variantId: string | undefined) {
  const product = await prisma.product.findFirst({
    where: { id: productId, status: "ACTIVE", archivedAt: null },
    select: { id: true, variants: variantId ? { where: { id: variantId }, select: { id: true } } : false },
  });
  if (!product) throw notFound("Product");
  if (variantId && !product.variants?.length) throw new DomainError("BAD_REQUEST", "That option isn't part of this product");
  if ((await prisma.wishlistItem.count({ where: { wishlistId } })) >= MAX_ITEMS) {
    throw new DomainError("BAD_REQUEST", `A wishlist can hold up to ${MAX_ITEMS} pieces`);
  }
  await prisma.wishlistItem.upsert({
    where: { wishlistId_productId: { wishlistId, productId } },
    create: { wishlistId, productId, variantId: variantId ?? null },
    update: variantId ? { variantId } : {},
  });
}

export async function addToWishlist(
  customerId: string,
  id: string,
  input: { productId: string; variantId?: string },
  ctx: RequestContext,
  actor: Actor | undefined,
) {
  await owned(customerId, id);
  await addItem(id, input.productId, input.variantId);
  return getWishlist(customerId, id, ctx, actor);
}

export async function removeFromWishlist(customerId: string, id: string, itemId: string, ctx: RequestContext, actor: Actor | undefined) {
  await owned(customerId, id);
  await prisma.wishlistItem.deleteMany({ where: { id: itemId, wishlistId: id } });
  return getWishlist(customerId, id, ctx, actor);
}

// ── The heart button: "saved" means in any of the customer's lists ──

export async function savedProductIds(customerId: string) {
  const items = await prisma.wishlistItem.findMany({
    where: { wishlist: { customerId } },
    select: { productId: true },
    distinct: ["productId"],
  });
  return { productIds: items.map((i) => i.productId) };
}

async function defaultList(customerId: string) {
  const existing = await prisma.wishlist.findFirst({
    where: { customerId },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    select: { id: true, isDefault: true },
  });
  if (existing) {
    if (!existing.isDefault) await prisma.wishlist.update({ where: { id: existing.id }, data: { isDefault: true } });
    return existing.id;
  }
  const created = await prisma.wishlist.create({
    data: { customerId, name: DEFAULT_NAME, isDefault: true },
    select: { id: true },
  });
  return created.id;
}

export async function saveProduct(customerId: string, productId: string, variantId?: string) {
  await addItem(await defaultList(customerId), productId, variantId);
  return savedProductIds(customerId);
}

// Un-hearting removes the piece from every list, so the heart and the lists never disagree.
export async function unsaveProduct(customerId: string, productId: string) {
  await prisma.wishlistItem.deleteMany({ where: { productId, wishlist: { customerId } } });
  return savedProductIds(customerId);
}

// ── Shared lists: read-only, no owner details ──

export async function sharedWishlist(token: string, ctx: RequestContext, actor: Actor | undefined) {
  const list = await prisma.wishlist.findUnique({
    where: { shareToken: token },
    select: {
      name: true,
      items: { orderBy: { createdAt: "desc" }, select: { productId: true, variantId: true } },
    },
  });
  if (!list) throw notFound("Wishlist");
  const items = (await withProducts(list.items, ctx, actor)).filter((i) => i.product !== null);
  return { name: list.name, items };
}
