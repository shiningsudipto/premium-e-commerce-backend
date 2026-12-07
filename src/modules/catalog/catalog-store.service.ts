import type { Actor } from "../../core/actor.js";
import { notFound } from "../../core/errors.js";
import type { RequestContext } from "../../core/request-context.js";
import { Prisma } from "../../generated/prisma/client.js";
import { currentTenantId, prisma } from "../../lib/prisma.js";
import { availability } from "../inventory/inventory.service.js";
import type { ResolvedPrice } from "../pricing/pricing.engine.js";
import { orderedListIds, pricingContext, resolvePrices } from "../pricing/pricing.service.js";
import { collectionRules } from "./taxonomy.service.js";
import {
  translateCategory,
  translateCollection,
  translateOptions,
  translateProductText,
  translateVariant,
  type CategoryTranslation,
  type CollectionTranslation,
  type ProductTranslation,
} from "../translations/translations.engine.js";
import { translationFor, translationsFor, wantsTranslation } from "../translations/translations.service.js";

const sql = Prisma.sql;

export type ListingSort = "featured" | "newest" | "price_asc" | "price_desc" | "title_asc" | "relevance";

export type ListingQuery = {
  q?: string;
  // search tuning prepared by the search module: synonym-expanded tsquery and merchandising rules
  search?: { tsquery: string | null; pinnedIds: string[]; boostedIds: string[]; hiddenIds: string[] };
  category?: string;
  collection?: string;
  // product type handle (page-builder product carousels)
  productType?: string;
  minPrice?: number;
  maxPrice?: number;
  vendors?: string[];
  inStock?: boolean;
  options?: Record<string, string[]>;
  attributes?: Record<string, string[]>;
  sort: ListingSort;
  page: number;
  pageSize: number;
  withFacets?: boolean;
};

const groupId = (actor: Actor | undefined) => (actor?.type === "customer" ? actor.groupId : null);

// Products are visible when ACTIVE, not archived, past publishAt, and either listed on no
// channel (= all channels) or on the current one.
const visible = (channelId: string) => sql`
  p."status" = 'ACTIVE' AND p."archivedAt" IS NULL AND (p."publishAt" IS NULL OR p."publishAt" <= now())
  AND (NOT EXISTS (SELECT 1 FROM "ProductChannel" pc WHERE pc."productId" = p."id")
       OR EXISTS (SELECT 1 FROM "ProductChannel" pc WHERE pc."productId" = p."id" AND pc."channelId" = ${channelId}))`;

function ruleCondition(rule: { field: string; op: string; value: string; attribute?: string }): Prisma.Sql {
  const like = `%${rule.value.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  let cond: Prisma.Sql;
  switch (rule.field) {
    case "tag":
      cond = rule.op === "contains" ? sql`EXISTS (SELECT 1 FROM unnest(p."tags") t WHERE t ILIKE ${like})` : sql`${rule.value} = ANY(p."tags")`;
      break;
    case "vendor":
      cond = rule.op === "contains" ? sql`p."vendor" ILIKE ${like}` : sql`p."vendor" = ${rule.value}`;
      break;
    case "product_type":
      cond = sql`p."productTypeId" IN (SELECT "id" FROM "ProductType" WHERE "handle" = ${rule.value})`;
      break;
    case "title":
      cond = rule.op === "contains" ? sql`p."title" ILIKE ${like}` : sql`p."title" = ${rule.value}`;
      break;
    default:
      cond = sql`(p."attributes" -> ${rule.attribute ?? ""}) ? ${rule.value}`;
  }
  return rule.op === "neq" ? sql`NOT COALESCE(${cond}, false)` : cond;
}

type Scope = { where: Prisma.Sql; position: Prisma.Sql; rank: Prisma.Sql };

async function scopeFor(query: ListingQuery, channelId: string): Promise<Scope> {
  const where: Prisma.Sql[] = [sql`p."tenantId" = ${currentTenantId()}`, visible(channelId)];
  let position: Prisma.Sql = sql`NULL::int`;
  let rank: Prisma.Sql = sql`0::float`;

  if (query.category) {
    const category = await prisma.category.findFirst({ where: { handle: query.category, archivedAt: null }, select: { id: true } });
    if (!category) throw notFound("Category");
    // includes products in subcategories
    where.push(sql`p."id" IN (
      SELECT pc2."productId" FROM "ProductCategory" pc2 WHERE pc2."categoryId" IN (
        WITH RECURSIVE tree AS (
          SELECT "id" FROM "Category" WHERE "id" = ${category.id}
          UNION ALL SELECT c."id" FROM "Category" c JOIN tree t ON c."parentId" = t."id" WHERE c."archivedAt" IS NULL
        ) SELECT "id" FROM tree))`);
    position = sql`(SELECT MIN(pc3."position") FROM "ProductCategory" pc3 WHERE pc3."productId" = p."id" AND pc3."categoryId" = ${category.id})`;
  }

  if (query.collection) {
    const collection = await prisma.collection.findFirst({ where: { handle: query.collection, archivedAt: null, isPublished: true } });
    if (!collection) throw notFound("Collection");
    if (collection.type === "MANUAL") {
      where.push(sql`p."id" IN (SELECT cp."productId" FROM "CollectionProduct" cp WHERE cp."collectionId" = ${collection.id})`);
      position = sql`(SELECT MIN(cp2."position") FROM "CollectionProduct" cp2 WHERE cp2."productId" = p."id" AND cp2."collectionId" = ${collection.id})`;
    } else {
      const rules = collectionRules.parse(collection.rules);
      const parts = rules.conditions.map(ruleCondition);
      where.push(parts.length ? sql`(${Prisma.join(parts, rules.match === "all" ? " AND " : " OR ")})` : sql`false`);
    }
  }

  if (query.productType) {
    where.push(sql`p."productTypeId" IN (SELECT "id" FROM "ProductType" WHERE "handle" = ${query.productType})`);
  }

  if (query.q) {
    const t = query.search;
    const tsq = t?.tsquery ? sql`to_tsquery('simple', ${t.tsquery})` : sql`websearch_to_tsquery('simple', ${query.q})`;
    const pinned = t?.pinnedIds ?? [];
    // pinned products show for the query even if their text doesn't match
    where.push(sql`(p."searchVector" @@ ${tsq} OR p."title" % ${query.q} OR p."id" = ANY(${pinned}::text[]))`);
    if (t?.hiddenIds.length) where.push(sql`NOT (p."id" = ANY(${t.hiddenIds}::text[]))`);
    rank = sql`(CASE WHEN array_position(${pinned}::text[], p."id") IS NOT NULL THEN 1000 - array_position(${pinned}::text[], p."id")
      ELSE ts_rank(p."searchVector", ${tsq}) + similarity(p."title", ${query.q}) + CASE WHEN p."id" = ANY(${t?.boostedIds ?? []}::text[]) THEN 1 ELSE 0 END END)`;
  }

  return { where: Prisma.join(where, " AND "), position, rank };
}

// Refinement filters the shopper picks on top of the category/collection/search scope.
function refinements(query: ListingQuery): Prisma.Sql {
  const parts: Prisma.Sql[] = [sql`true`];
  if (query.minPrice !== undefined) parts.push(sql`f."price" >= ${query.minPrice}`);
  if (query.maxPrice !== undefined) parts.push(sql`f."price" <= ${query.maxPrice}`);
  if (query.vendors?.length) parts.push(sql`f."vendor" = ANY(${query.vendors}::text[])`);
  for (const [handle, values] of Object.entries(query.attributes ?? {})) {
    if (values.length) parts.push(sql`(f."attributes" -> ${handle}) ?| ${values}::text[]`);
  }
  const options = Object.entries(query.options ?? {}).filter(([, values]) => values.length);
  if (options.length) {
    // all chosen options must hold on the same variant (Color=Tan AND Size=L)
    const conds = options.map(([name, values]) => sql`v."optionValues" ->> ${name} = ANY(${values}::text[])`);
    parts.push(sql`EXISTS (SELECT 1 FROM "Variant" v WHERE v."productId" = f."id" AND v."archivedAt" IS NULL AND ${Prisma.join(conds, " AND ")})`);
  }
  if (query.inStock) {
    parts.push(sql`(f."oversellPolicy" <> 'DENY' OR EXISTS (
      SELECT 1 FROM "Variant" v JOIN "InventoryLevel" il ON il."variantId" = v."id" JOIN "Location" lo ON lo."id" = il."locationId" AND lo."isActive"
      WHERE v."productId" = f."id" AND v."archivedAt" IS NULL AND il."available" > 0))`);
  }
  return Prisma.join(parts, " AND ");
}

function orderBy(sort: ListingSort, hasQuery: boolean): Prisma.Sql {
  switch (sort) {
    case "price_asc":
      return sql`f."price" ASC, f."id"`;
    case "price_desc":
      return sql`f."price" DESC, f."id"`;
    case "title_asc":
      return sql`f."title" ASC, f."id"`;
    case "newest":
      return sql`f."createdAt" DESC, f."id"`;
    case "relevance":
      return hasQuery ? sql`f."rank" DESC, f."id"` : sql`f."createdAt" DESC, f."id"`;
    default:
      return hasQuery ? sql`f."rank" DESC, f."id"` : sql`f."pos" ASC NULLS LAST, f."createdAt" DESC, f."id"`;
  }
}

export async function listProducts(query: ListingQuery, ctx: RequestContext, actor: Actor | undefined) {
  const pctx = pricingContext(ctx, groupId(actor));
  const lists = await orderedListIds(pctx);
  const scope = await scopeFor(query, ctx.channel.id);

  // `base` = visible products in scope with their lowest effective price (products with
  // no price in this market can't be sold and are left out).
  const base = sql`
    base AS (
      SELECT p."id", p."title", p."vendor", p."attributes", p."oversellPolicy", p."createdAt",
             ${scope.position} AS "pos", ${scope.rank} AS "rank"
      FROM "Product" p WHERE ${scope.where}
    ),
    priced AS (
      SELECT b."id", MIN(pp."amount")::int AS "price"
      FROM base b
      JOIN "Variant" v ON v."productId" = b."id" AND v."archivedAt" IS NULL
      CROSS JOIN LATERAL (
        SELECT pr."amountMinor" AS "amount" FROM "Price" pr
        WHERE pr."variantId" = v."id" AND pr."currency" = ${pctx.currency} AND pr."minQty" = 1 AND pr."priceListId" = ANY(${lists}::text[])
        ORDER BY array_position(${lists}::text[], pr."priceListId") LIMIT 1
      ) pp
      GROUP BY b."id"
    ),
    f AS (SELECT b.*, pr."price" FROM base b JOIN priced pr ON pr."id" = b."id")`;

  const offset = (query.page - 1) * query.pageSize;
  const rows = await prisma.$queryRaw<{ id: string; total: bigint }[]>`
    WITH ${base}
    SELECT f."id", COUNT(*) OVER() AS "total" FROM f
    WHERE ${refinements(query)}
    ORDER BY ${orderBy(query.sort, !!query.q)}
    LIMIT ${query.pageSize} OFFSET ${offset}`;

  const total = rows[0] ? Number(rows[0].total) : 0;
  const [items, facets] = await Promise.all([
    productCards(
      rows.map((r) => r.id),
      ctx,
      actor,
    ),
    query.withFacets === false ? Promise.resolve(null) : computeFacets(base),
  ]);
  return { items, total, page: query.page, pageSize: query.pageSize, pageCount: Math.ceil(total / query.pageSize), facets };
}

// Facet counts over the category/collection/search scope (Phase 1: counts don't narrow as
// other refinements are picked; the search adapter can do disjunctive faceting later).
async function computeFacets(base: Prisma.Sql) {
  const filterable = await prisma.attributeDefinition.findMany({ where: { filterable: true }, orderBy: { position: "asc" } });
  const handles = filterable.map((a) => a.handle);
  const [options, attributes, vendors, price] = await Promise.all([
    prisma.$queryRaw<{ name: string; value: string; count: bigint }[]>`
      WITH ${base}
      SELECT kv."key" AS "name", kv."value", COUNT(DISTINCT f."id") AS "count"
      FROM f JOIN "Variant" v ON v."productId" = f."id" AND v."archivedAt" IS NULL, jsonb_each_text(v."optionValues") kv
      GROUP BY 1, 2 ORDER BY 1, 3 DESC, 2`,
    handles.length
      ? prisma.$queryRaw<{ handle: string; value: string; count: bigint }[]>`
          WITH ${base}
          SELECT a."key" AS "handle", x."value", COUNT(DISTINCT f."id") AS "count"
          FROM f, jsonb_each(f."attributes") a,
               LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(a."value") = 'array' THEN a."value" ELSE jsonb_build_array(a."value") END) AS x("value")
          WHERE a."key" = ANY(${handles}::text[])
          GROUP BY 1, 2 ORDER BY 1, 3 DESC`
      : Promise.resolve([]),
    prisma.$queryRaw<{ value: string; count: bigint }[]>`
      WITH ${base}
      SELECT f."vendor" AS "value", COUNT(*) AS "count" FROM f WHERE f."vendor" IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1`,
    prisma.$queryRaw<{ min: number | null; max: number | null }[]>`WITH ${base} SELECT MIN(f."price") AS "min", MAX(f."price") AS "max" FROM f`,
  ]);

  const group = <T extends { count: bigint; value: string }>(rows: T[], key: (r: T) => string) => {
    const out = new Map<string, { value: string; count: number }[]>();
    for (const r of rows) out.set(key(r), [...(out.get(key(r)) ?? []), { value: r.value, count: Number(r.count) }]);
    return out;
  };
  const byOption = group(options, (r) => r.name);
  const byAttribute = group(attributes, (r) => r.handle);

  return {
    price: { min: price[0]?.min ?? null, max: price[0]?.max ?? null },
    vendors: vendors.map((v) => ({ value: v.value, count: Number(v.count) })),
    options: [...byOption].map(([name, values]) => ({ name, values })),
    attributes: filterable
      .filter((a) => byAttribute.has(a.handle))
      .map((a) => {
        const labels = new Map(((a.values ?? []) as Array<{ value: string; label: string; swatch?: string }>).map((v) => [v.value, v]));
        return {
          handle: a.handle,
          label: a.label,
          displayType: a.displayType,
          values: byAttribute.get(a.handle)!.map((v) => ({ ...v, label: labels.get(v.value)?.label ?? v.value, swatch: labels.get(v.value)?.swatch ?? null })),
        };
      }),
  };
}

type VariantStock = { variantId: string; policy: string; available: number };

function stockState(v: VariantStock, threshold: number) {
  if (v.policy !== "DENY") return { availableForSale: true, stock: v.available > 0 ? "in_stock" : v.policy === "PREORDER" ? "preorder" : "backorder" };
  if (v.available <= 0) return { availableForSale: false, stock: "out_of_stock" };
  return { availableForSale: true, stock: v.available <= threshold ? "low_stock" : "in_stock" };
}

const LOW_STOCK_DISPLAY = 5;

// Card data for listing pages, in the order of `ids`.
export async function productCards(ids: string[], ctx: RequestContext, actor: Actor | undefined) {
  if (!ids.length) return [];
  const products = await prisma.product.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      handle: true,
      title: true,
      vendor: true,
      tags: true,
      options: true,
      oversellPolicy: true,
      media: { orderBy: { position: "asc" }, take: 2, select: { media: { select: { url: true, alt: true, width: true, height: true } } } },
      variants: { where: { archivedAt: null }, orderBy: { position: "asc" }, select: { id: true, optionValues: true } },
    },
  });
  const variantIds = products.flatMap((p) => p.variants.map((v) => v.id));
  const [prices, stock, translations] = await Promise.all([
    resolvePrices(variantIds, pricingContext(ctx, groupId(actor))),
    availability(variantIds),
    // Bangla (or another market language): titles and option values in that language
    wantsTranslation(ctx) ? translationsFor<ProductTranslation>("PRODUCT", ids, ctx.locale) : undefined,
  ]);
  const byId = new Map(products.map((p) => [p.id, p]));

  return ids.flatMap((id) => {
    const p = byId.get(id);
    if (!p) return [];
    const priced = p.variants
      .map((v) => ({ v, price: prices.get(v.id) }))
      .filter((x): x is { v: (typeof p.variants)[number]; price: ResolvedPrice } => !!x.price);
    const cheapest = priced.sort((a, b) => a.price.unitPriceMinor - b.price.unitPriceMinor)[0];
    const amounts = priced.map((x) => x.price.unitPriceMinor);
    const availableForSale = p.variants.some(
      (v) => stockState({ variantId: v.id, policy: p.oversellPolicy, available: stock.get(v.id) ?? 0 }, 0).availableForSale,
    );
    const t = translations?.get(p.id);
    const options = translateOptions(p.options as Array<{ name: string; values: string[] }>, t?.options);
    return [
      {
        id: p.id,
        handle: p.handle,
        title: t?.title || p.title,
        vendor: p.vendor,
        tags: p.tags,
        images: p.media.map((m) => m.media),
        price: cheapest
          ? {
              currency: ctx.market.currency,
              minMinor: Math.min(...amounts),
              maxMinor: Math.max(...amounts),
              compareAtMinor: cheapest.price.compareAtMinor,
            }
          : null,
        // swatches for the first option, e.g. colors
        swatches: (options[0]?.values ?? []).slice(0, 12),
        availableForSale,
        variantCount: p.variants.length,
      },
    ];
  });
}

export async function productByHandle(handle: string, ctx: RequestContext, actor: Actor | undefined) {
  const now = new Date();
  const p = await prisma.product.findFirst({
    where: {
      handle,
      status: "ACTIVE",
      archivedAt: null,
      OR: [{ publishAt: null }, { publishAt: { lte: now } }],
      AND: [{ OR: [{ channels: { none: {} } }, { channels: { some: { channelId: ctx.channel.id } } }] }],
    },
    include: {
      variants: { where: { archivedAt: null }, orderBy: { position: "asc" } },
      media: { orderBy: { position: "asc" }, include: { media: true } },
      categories: { include: { category: { select: { id: true, handle: true, name: true, parentId: true } } } },
      productType: { select: { handle: true, name: true } },
    },
  });
  if (!p) throw notFound("Product");

  const variantIds = p.variants.map((v) => v.id);
  const [prices, stock, visibleFields] = await Promise.all([
    resolvePrices(variantIds, pricingContext(ctx, groupId(actor))),
    availability(variantIds),
    prisma.customFieldDefinition.findMany({ where: { entityType: "PRODUCT", storefrontVisible: true }, select: { key: true, label: true } }),
  ]);
  const customFields = p.customFields as Record<string, unknown>;

  const product = {
    id: p.id,
    handle: p.handle,
    title: p.title,
    description: p.description,
    vendor: p.vendor,
    tags: p.tags,
    productType: p.productType,
    options: p.options as Array<{ name: string; values: string[] }>,
    attributes: p.attributes as Record<string, unknown>,
    customFields: Object.fromEntries(
      visibleFields.filter((f) => customFields[f.key] != null).map((f) => [f.key, { label: f.label, value: customFields[f.key] }]),
    ),
    seo: p.seo,
    categories: p.categories.map((c) => c.category),
    media: p.media.map((m) => ({
      id: m.media.id,
      url: m.media.url,
      alt: m.media.alt,
      width: m.media.width,
      height: m.media.height,
      mimeType: m.media.mimeType,
      variantIds: m.variantIds,
    })),
    variants: p.variants.map((v) => {
      const price = prices.get(v.id) ?? null;
      return {
        id: v.id,
        sku: v.sku,
        title: v.title,
        optionValues: v.optionValues as Record<string, string>,
        weightGrams: v.weightGrams,
        price: price && {
          currency: ctx.market.currency,
          amountMinor: price.unitPriceMinor,
          compareAtMinor: price.compareAtMinor,
          tiers: price.tiers,
        },
        ...(price
          ? stockState({ variantId: v.id, policy: p.oversellPolicy, available: stock.get(v.id) ?? 0 }, LOW_STOCK_DISPLAY)
          : { availableForSale: false, stock: "unavailable" }),
      };
    }),
    rating: { average: p.ratingAverage, count: p.ratingCount },
    updatedAt: p.updatedAt,
  };
  if (!wantsTranslation(ctx)) return product;

  // Bangla (or another market language): the product's text, its options and variants in step, and
  // the names of its categories
  const [t, categoryNames] = await Promise.all([
    translationFor<ProductTranslation>("PRODUCT", p.id, ctx.locale),
    translationsFor<CategoryTranslation>(
      "CATEGORY",
      product.categories.map((c) => c.id),
      ctx.locale,
    ),
  ]);
  const translated = translateProductText(product, t);
  return {
    ...translated,
    variants: product.variants.map((v) => translateVariant(v, product.options, t?.options)),
    categories: product.categories.map((c) => translateCategory(c, categoryNames.get(c.id))),
  };
}

// Live stock for a PDP (fetched client-side so the PDP itself stays cacheable, spec §5.5).
export async function productAvailability(handle: string) {
  const p = await prisma.product.findFirst({
    where: { handle, status: "ACTIVE", archivedAt: null },
    select: { oversellPolicy: true, variants: { where: { archivedAt: null }, select: { id: true } } },
  });
  if (!p) throw notFound("Product");
  const stock = await availability(p.variants.map((v) => v.id));
  return p.variants.map((v) => ({
    variantId: v.id,
    ...stockState({ variantId: v.id, policy: p.oversellPolicy, available: stock.get(v.id) ?? 0 }, LOW_STOCK_DISPLAY),
  }));
}

export async function categoryTree(ctx?: Pick<RequestContext, "locale">) {
  const found = await prisma.category.findMany({
    where: { archivedAt: null },
    orderBy: [{ position: "asc" }, { name: "asc" }],
    select: { id: true, handle: true, name: true, parentId: true },
  });
  const names =
    ctx && wantsTranslation(ctx)
      ? await translationsFor<CategoryTranslation>(
          "CATEGORY",
          found.map((r) => r.id),
          ctx.locale,
        )
      : undefined;
  const rows = names ? found.map((r) => translateCategory(r, names.get(r.id))) : found;
  type Node = (typeof rows)[number] & { children: Node[] };
  const nodes = new Map<string, Node>(rows.map((r) => [r.id, { ...r, children: [] }]));
  const roots: Node[] = [];
  for (const node of nodes.values()) {
    const parent = node.parentId ? nodes.get(node.parentId) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

export async function categoryByHandle(handle: string, ctx?: Pick<RequestContext, "locale">) {
  const c = await prisma.category.findFirst({ where: { handle, archivedAt: null } });
  if (!c) throw notFound("Category");
  // breadcrumbs from the root down (spec §5.2)
  const breadcrumbs: { id: string; handle: string; name: string }[] = [];
  let parentId = c.parentId;
  for (let i = 0; parentId && i < 20; i++) {
    const parent: { id: string; handle: string; name: string; parentId: string | null } | null = await prisma.category.findUnique({
      where: { id: parentId },
      select: { id: true, handle: true, name: true, parentId: true },
    });
    if (!parent) break;
    breadcrumbs.unshift({ id: parent.id, handle: parent.handle, name: parent.name });
    parentId = parent.parentId;
  }
  const category = { id: c.id, handle: c.handle, name: c.name, description: c.description, seo: c.seo, updatedAt: c.updatedAt };
  if (!ctx || !wantsTranslation(ctx)) return { ...category, breadcrumbs: breadcrumbs.map(({ handle: h, name }) => ({ handle: h, name })) };
  const names = await translationsFor<CategoryTranslation>("CATEGORY", [c.id, ...breadcrumbs.map((b) => b.id)], ctx.locale);
  return {
    ...translateCategory(category, names.get(c.id)),
    breadcrumbs: breadcrumbs.map((b) => ({ handle: b.handle, name: translateCategory(b, names.get(b.id)).name })),
  };
}

export async function collectionsList(ctx?: Pick<RequestContext, "locale">) {
  const found = await prisma.collection.findMany({
    where: { archivedAt: null, isPublished: true },
    orderBy: [{ title: "asc" }],
    select: { id: true, handle: true, title: true },
  });
  if (!ctx || !wantsTranslation(ctx)) return found;
  const names = await translationsFor<CollectionTranslation>(
    "COLLECTION",
    found.map((r) => r.id),
    ctx.locale,
  );
  return found.map((r) => translateCollection(r, names.get(r.id)));
}

export async function collectionByHandle(handle: string, ctx?: Pick<RequestContext, "locale">) {
  const c = await prisma.collection.findFirst({ where: { handle, archivedAt: null, isPublished: true } });
  if (!c) throw notFound("Collection");
  const collection = { id: c.id, handle: c.handle, title: c.title, description: c.description, seo: c.seo, updatedAt: c.updatedAt };
  if (!ctx || !wantsTranslation(ctx)) return collection;
  return translateCollection(collection, await translationFor<CollectionTranslation>("COLLECTION", c.id, ctx.locale));
}
