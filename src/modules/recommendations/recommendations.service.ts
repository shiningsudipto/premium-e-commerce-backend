import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import type { RequestContext } from "../../core/request-context.js";
import { Prisma, type RelationKind } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { productCards } from "../catalog/catalog-store.service.js";

// RecommendationEngine adapter, Postgres implementation (spec §5.5, §6.2, §11.4). Manual
// relations come first, then algorithmic fill: shared categories/tags, co-purchases, trending.
// A dedicated engine later replaces `candidates`, not the endpoint.

export type Placement = "related" | "complete_the_look" | "upsell" | "frequently_bought_together" | "trending" | "cart" | "recently_viewed";

const sql = Prisma.sql;
const visible = sql`p."status" = 'ACTIVE' AND p."archivedAt" IS NULL AND (p."publishAt" IS NULL OR p."publishAt" <= now())`;

async function manual(productId: string, kind: RelationKind, limit: number) {
  const rows = await prisma.productRelation.findMany({ where: { productId, kind }, orderBy: { position: "asc" }, take: limit, select: { relatedId: true } });
  return rows.map((r) => r.relatedId);
}

// products sharing categories (weighted) or tags with the source product
async function similar(productId: string, exclude: string[], limit: number) {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    WITH src AS (SELECT "tags" FROM "Product" WHERE "id" = ${productId}),
         cats AS (SELECT "categoryId" FROM "ProductCategory" WHERE "productId" = ${productId})
    SELECT p."id",
      (SELECT COUNT(*) FROM "ProductCategory" pc WHERE pc."productId" = p."id" AND pc."categoryId" IN (SELECT "categoryId" FROM cats)) * 2
      -- the source's tags as rows: comparing a tag with the whole array (= ANY(subquery)) fails
      + (SELECT COUNT(*) FROM unnest(p."tags") t WHERE t IN (SELECT unnest("tags") FROM src)) AS "score"
    FROM "Product" p
    WHERE ${visible} AND p."id" <> ALL(${exclude}::text[])
    ORDER BY "score" DESC, p."publishedAt" DESC NULLS LAST
    LIMIT ${limit}`;
  return rows.map((r) => r.id);
}

// bought in the same orders as the source products (last 180 days)
async function coPurchased(productIds: string[], exclude: string[], limit: number) {
  if (!productIds.length) return [];
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT other."productId" AS "id", COUNT(DISTINCT other."orderId") AS "together"
    FROM "OrderLine" src
    JOIN "OrderLine" other ON other."orderId" = src."orderId" AND other."productId" <> src."productId"
    JOIN "Order" o ON o."id" = src."orderId" AND o."status" NOT IN ('CANCELLED', 'DRAFT') AND o."createdAt" > now() - interval '180 days'
    JOIN "Product" p ON p."id" = other."productId"
    WHERE src."productId" = ANY(${productIds}::text[]) AND ${visible} AND other."productId" <> ALL(${exclude}::text[])
    GROUP BY 1 ORDER BY 2 DESC LIMIT ${limit}`;
  return rows.map((r) => r.id);
}

async function trending(exclude: string[], limit: number) {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT l."productId" AS "id", SUM(l."quantity") AS "units"
    FROM "OrderLine" l
    JOIN "Order" o ON o."id" = l."orderId" AND o."status" NOT IN ('CANCELLED', 'DRAFT') AND o."createdAt" > now() - interval '7 days'
    JOIN "Product" p ON p."id" = l."productId"
    WHERE ${visible} AND l."productId" <> ALL(${exclude}::text[])
    GROUP BY 1 ORDER BY 2 DESC LIMIT ${limit}`;
  return rows.map((r) => r.id);
}

async function onlyVisible(ids: string[]) {
  if (!ids.length) return [];
  const rows = await prisma.$queryRaw<{ id: string }[]>`SELECT p."id" FROM "Product" p WHERE p."id" = ANY(${ids}::text[]) AND ${visible}`;
  const ok = new Set(rows.map((r) => r.id));
  return ids.filter((id) => ok.has(id));
}

const fill = async (base: string[], limit: number, ...more: Array<(exclude: string[], n: number) => Promise<string[]>>) => {
  const out = [...new Set(base)];
  for (const next of more) {
    if (out.length >= limit) break;
    out.push(...(await next(out, limit - out.length)).filter((id) => !out.includes(id)));
  }
  return out.slice(0, limit);
};

export async function candidates(placement: Placement, input: { productId?: string; productIds?: string[]; limit: number }): Promise<string[]> {
  const { productId, limit } = input;
  const context = productId ? [productId] : (input.productIds ?? []);
  switch (placement) {
    case "related":
    case "complete_the_look":
    case "upsell": {
      if (!productId) return [];
      const kind = ({ related: "RELATED", complete_the_look: "COMPLETE_THE_LOOK", upsell: "UPSELL" } as const)[placement];
      const picked = await onlyVisible(await manual(productId, kind, limit));
      if (placement === "upsell") return picked;
      return fill(picked, limit, (ex, n) => similar(productId, [productId, ...ex], n));
    }
    case "frequently_bought_together":
    case "cart":
      return fill(
        [],
        limit,
        (ex, n) => coPurchased(context, [...context, ...ex], n),
        (ex, n) => trending([...context, ...ex], n),
      );
    case "trending":
      return trending(context, limit);
    case "recently_viewed":
      return (await onlyVisible(context)).slice(0, limit);
  }
}

export async function recommend(
  placement: Placement,
  input: { productId?: string; productIds?: string[]; limit: number },
  ctx: RequestContext,
  actor: Actor | undefined,
) {
  if (input.productId && !(await prisma.product.findUnique({ where: { id: input.productId }, select: { id: true } }))) throw notFound("Product");
  const ids = await candidates(placement, input);
  return { placement, items: await productCards(ids, ctx, actor) };
}

export async function setRelations(actor: Actor, productId: string, kind: RelationKind, relatedIds: string[]) {
  return prisma.$transaction(async (tx) => {
    const product = await tx.product.findUnique({ where: { id: productId }, select: { id: true, handle: true } });
    if (!product) throw notFound("Product");
    const before = await tx.productRelation.findMany({ where: { productId, kind } });
    await tx.productRelation.deleteMany({ where: { productId, kind } });
    const ids = [...new Set(relatedIds)].filter((id) => id !== productId);
    await tx.productRelation.createMany({ data: ids.map((relatedId, position) => ({ productId, relatedId, kind, position })) });
    await recordAudit(tx, actor, { action: "product.relations_set", entityType: "Product", entityId: productId, before, after: { kind, relatedIds: ids } });
    await writeEvent(tx, "product.updated", { productId, handle: product.handle }, actor);
    return { productId, kind, relatedIds: ids };
  });
}
