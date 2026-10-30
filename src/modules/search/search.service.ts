import { settings } from "../../contracts/settings.js";
import type { Actor } from "../../core/actor.js";
import { DomainError } from "../../core/errors.js";
import { logger } from "../../core/logger.js";
import { enqueue, queueNames } from "../../core/queue.js";
import type { RequestContext } from "../../core/request-context.js";
import { prefixTsQuery } from "../../core/text.js";
import { TtlCache } from "../../core/cache.js";
import { prisma } from "../../lib/prisma.js";
import { buildTsQuery } from "./search.engine.js";
import { mongoReady } from "../../mongo/connection.js";
import { SearchLogModel } from "../../mongo/models.js";
import { listProducts, productCards, type ListingQuery } from "../catalog/catalog-store.service.js";

// SearchIndex adapter, Postgres implementation (spec §5.4): tsvector + pg_trgm. Swapping to
// a dedicated engine later replaces this module's internals, not its endpoints.

export const normalizeQuery = (q: string) => q.trim().toLowerCase().replace(/\s+/g, " ");

async function assertQuery(q: string) {
  const min = await settings.get("search.min_query_length");
  if (q.trim().length < min) throw new DomainError("VALIDATION_FAILED", `Search needs at least ${min} characters`);
}

// Search logs go to Mongo via the worker (D14); a queue failure never fails the search.
function logSearch(kind: "search" | "suggest", q: string, resultCount: number, ctx: RequestContext, actor: Actor | undefined) {
  enqueue(queueNames.searchLog, {
    kind,
    query: q.slice(0, 200),
    normalized: normalizeQuery(q).slice(0, 200),
    resultCount,
    market: ctx.market?.handle,
    locale: ctx.locale,
    actorType: actor?.type ?? "anonymous",
    occurredAt: new Date().toISOString(),
  }).catch((err) => logger.warn({ err }, "search log enqueue failed"));
}

// ── Tuning: synonyms, stop words, redirects, per-query rules (spec §5.4) ──

const tuningCache = new TtlCache<{
  synonyms: string[][];
  redirects: Map<string, string>;
  rules: Map<string, { pinnedIds: string[]; boostedIds: string[]; hiddenIds: string[] }>;
}>(30_000);

export function clearSearchTuning() {
  tuningCache.clear();
}

async function tuning() {
  return tuningCache.get("all", async () => {
    const [synonyms, redirects, rules] = await Promise.all([prisma.searchSynonym.findMany(), prisma.searchRedirect.findMany(), prisma.searchRule.findMany()]);
    return {
      synonyms: synonyms.map((s) => s.terms),
      redirects: new Map(redirects.map((r) => [r.query, r.target])),
      rules: new Map(rules.map((r) => [r.query, { pinnedIds: r.pinnedIds, boostedIds: r.boostedIds, hiddenIds: r.hiddenIds }])),
    };
  });
}

export async function prepareQuery(q: string) {
  const t = await tuning();
  const normalized = normalizeQuery(q);
  const rule = t.rules.get(normalized);
  return {
    normalized,
    redirect: t.redirects.get(normalized) ?? null,
    search: {
      tsquery: buildTsQuery(q, t.synonyms, await settings.get("search.stop_words")),
      pinnedIds: rule?.pinnedIds ?? [],
      boostedIds: rule?.boostedIds ?? [],
      hiddenIds: rule?.hiddenIds ?? [],
    },
  };
}

export async function search(query: Omit<ListingQuery, "q"> & { q: string }, ctx: RequestContext, actor: Actor | undefined) {
  await assertQuery(query.q);
  const prepared = await prepareQuery(query.q);
  const result = await listProducts({ ...query, search: prepared.search, sort: query.sort === "featured" ? "relevance" : query.sort }, ctx, actor);
  logSearch("search", query.q, result.total, ctx, actor);
  // zero-result handling (spec §5.4): offer the closest product titles by trigram similarity
  const suggestions =
    result.total === 0
      ? (
          await prisma.$queryRaw<{ title: string }[]>`
            SELECT "title" FROM "Product"
            WHERE "status" = 'ACTIVE' AND "archivedAt" IS NULL AND similarity("title", ${query.q}) > 0.1
            ORDER BY similarity("title", ${query.q}) DESC LIMIT 5`
        ).map((r) => r.title)
      : [];
  // a redirect tells the storefront to navigate instead of showing results
  return { ...result, query: query.q, suggestions, redirect: prepared.redirect };
}

export async function suggest(q: string, ctx: RequestContext, actor: Actor | undefined) {
  await assertQuery(q);
  const tsq = prefixTsQuery(q);
  const [productRows, categories, pages, queries] = await Promise.all([
    prisma.$queryRaw<{ id: string }[]>`
      SELECT p."id" FROM "Product" p
      WHERE p."status" = 'ACTIVE' AND p."archivedAt" IS NULL AND (p."publishAt" IS NULL OR p."publishAt" <= now())
        AND ((${tsq}::text IS NOT NULL AND p."searchVector" @@ to_tsquery('simple', ${tsq})) OR p."title" % ${q})
      ORDER BY similarity(p."title", ${q}) DESC LIMIT 6`,
    prisma.category.findMany({ where: { archivedAt: null, name: { contains: q, mode: "insensitive" } }, select: { handle: true, name: true }, take: 4 }),
    prisma.page.findMany({ where: { status: "ACTIVE", title: { contains: q, mode: "insensitive" } }, select: { handle: true, title: true }, take: 3 }),
    popularQueries(q),
  ]);
  const products = await productCards(
    productRows.map((r) => r.id),
    ctx,
    actor,
  );
  logSearch("suggest", q, products.length, ctx, actor);
  return {
    products: products.map((p) => ({ handle: p.handle, title: p.title, image: p.images[0] ?? null, price: p.price })),
    categories,
    pages,
    queries,
  };
}

// Suggested queries: popular past searches with results that start with what was typed.
async function popularQueries(q: string): Promise<string[]> {
  if (!mongoReady()) return [];
  const prefix = normalizeQuery(q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    const rows = await SearchLogModel.aggregate<{ _id: string }>([
      {
        $match: { kind: "search", resultCount: { $gt: 0 }, normalized: { $regex: `^${prefix}` }, occurredAt: { $gte: new Date(Date.now() - 30 * 86400_000) } },
      },
      { $group: { _id: "$normalized", n: { $sum: 1 } } },
      { $sort: { n: -1 } },
      { $limit: 5 },
    ]);
    return rows.map((r) => r._id);
  } catch (err) {
    logger.warn({ err }, "popular query lookup failed");
    return [];
  }
}
