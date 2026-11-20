import { settings } from "../../contracts/settings.js";
import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { mongoReady } from "../../mongo/connection.js";
import { AnalyticsEventModel } from "../../mongo/models.js";
import { addRate, popularIds, signalsFor, sortRows, type ActivityRow, type ActivitySort, type Signal } from "./activity.engine.js";

// Product activity (views and bag adds from the storefront, units sold from orders), per product
// over a date range, with filters. Events live in MongoDB (analytics_events); products, stock and
// orders in Postgres.

export type ActivityQuery = {
  from: Date;
  to: Date;
  q?: string;
  categoryId?: string;
  collectionId?: string;
  signal?: Signal;
  minViews: number;
  sort: ActivitySort;
  limit: number;
};

type EventTotals = { productId: string; views: number; viewers: number; adds: number; adders: number; addedUnits: number; customers: number };

async function eventTotals(from: Date, to: Date): Promise<EventTotals[]> {
  return AnalyticsEventModel.aggregate<EventTotals>([
    { $match: { type: { $in: ["product_view", "add_to_cart"] }, productId: { $type: "string" }, occurredAt: { $gte: from, $lte: to } } },
    {
      $group: {
        _id: "$productId",
        views: { $sum: { $cond: [{ $eq: ["$type", "product_view"] }, 1, 0] } },
        viewerIds: { $addToSet: { $cond: [{ $eq: ["$type", "product_view"] }, "$visitorId", "$$REMOVE"] } },
        adds: { $sum: { $cond: [{ $eq: ["$type", "add_to_cart"] }, 1, 0] } },
        adderIds: { $addToSet: { $cond: [{ $eq: ["$type", "add_to_cart"] }, "$visitorId", "$$REMOVE"] } },
        addedUnits: { $sum: { $cond: [{ $eq: ["$type", "add_to_cart"] }, { $ifNull: ["$quantity", 1] }, 0] } },
        // signed-in shoppers (events carry the customer ID when the shopper was signed in)
        customerIds: { $addToSet: { $ifNull: ["$customerId", "$REMOVE"] } },
      },
    },
    {
      $project: {
        _id: 0,
        productId: "$_id",
        views: 1,
        viewers: { $size: "$viewerIds" },
        adds: 1,
        adders: { $size: "$adderIds" },
        addedUnits: 1,
        customers: { $size: "$customerIds" },
      },
    },
  ]);
}

// Distinct visitors across the given products (a visitor who viewed three of them counts once).
async function uniqueVisitors(from: Date, to: Date, productIds: string[]) {
  const [row] = await AnalyticsEventModel.aggregate<{ viewers: number; adders: number }>([
    { $match: { type: { $in: ["product_view", "add_to_cart"] }, productId: { $in: productIds }, occurredAt: { $gte: from, $lte: to } } },
    {
      $group: {
        _id: null,
        viewers: { $addToSet: { $cond: [{ $eq: ["$type", "product_view"] }, "$visitorId", "$$REMOVE"] } },
        adders: { $addToSet: { $cond: [{ $eq: ["$type", "add_to_cart"] }, "$visitorId", "$$REMOVE"] } },
      },
    },
    { $project: { _id: 0, viewers: { $size: "$viewers" }, adders: { $size: "$adders" } } },
  ]);
  return row ?? { viewers: 0, adders: 0 };
}

export async function productActivity(query: ActivityQuery) {
  const enabled = await settings.get("analytics.product_activity_enabled");
  const available = mongoReady();
  const empty = { enabled, available, totals: { views: 0, viewers: 0, adds: 0, adders: 0, unitsSold: 0, addRate: null }, items: [], matched: 0 };
  if (!available) return empty;

  const events = await eventTotals(query.from, query.to);
  if (!events.length) return empty;
  const ids = events.map((e) => e.productId);

  // product details, narrowed by the text / category / collection filters
  const q = query.q?.trim();
  const products = await prisma.product.findMany({
    where: {
      id: { in: ids },
      ...(q ? { OR: [{ title: { contains: q, mode: "insensitive" } }, { handle: { contains: q, mode: "insensitive" } }] } : {}),
      ...(query.categoryId ? { categories: { some: { categoryId: query.categoryId } } } : {}),
      ...(query.collectionId ? { collections: { some: { collectionId: query.collectionId } } } : {}),
    },
    select: {
      id: true,
      title: true,
      handle: true,
      status: true,
      media: { orderBy: { position: "asc" }, take: 1, select: { media: { select: { url: true, mimeType: true } } } },
    },
  });
  const productIds = products.map((p) => p.id);
  if (!productIds.length) return { ...empty, matched: 0 };

  const [sold, stock, lowStockThreshold] = await Promise.all([
    prisma.$queryRaw<Array<{ productId: string; units: bigint }>>`
      SELECT l."productId", SUM(l."quantity") AS "units"
      FROM "OrderLine" l JOIN "Order" o ON o."id" = l."orderId"
      WHERE o."status" NOT IN ('CANCELLED', 'DRAFT') AND o."placedAt" BETWEEN ${query.from} AND ${query.to}
        AND l."productId" IN (${Prisma.join(productIds)})
      GROUP BY l."productId"`,
    prisma.$queryRaw<Array<{ productId: string; available: bigint }>>`
      SELECT v."productId", SUM(il."available") AS "available"
      FROM "InventoryLevel" il JOIN "Variant" v ON v."id" = il."variantId"
      WHERE v."archivedAt" IS NULL AND v."productId" IN (${Prisma.join(productIds)})
      GROUP BY v."productId"`,
    settings.get("inventory.low_stock_threshold"),
  ]);
  const soldBy = new Map(sold.map((s) => [s.productId, Number(s.units)]));
  const stockBy = new Map(stock.map((s) => [s.productId, Number(s.available)]));
  const eventsBy = new Map(events.map((e) => [e.productId, e]));

  const rows: ActivityRow[] = products.map((p) => {
    const e = eventsBy.get(p.id)!;
    return {
      productId: p.id,
      views: e.views,
      viewers: e.viewers,
      adds: e.adds,
      adders: e.adders,
      addedUnits: e.addedUnits,
      unitsSold: soldBy.get(p.id) ?? 0,
      available: stockBy.has(p.id) ? stockBy.get(p.id)! : null,
    };
  });
  // "popular" is judged against every product with activity in the range, not just this page
  const popular = popularIds(rows);
  const byId = new Map(products.map((p) => [p.id, p]));
  const withSignals = rows.map((r) => ({ ...r, addRate: addRate(r), signals: signalsFor(r, popular, lowStockThreshold) }));
  const filtered = withSignals.filter((r) => r.views >= query.minViews && (!query.signal || r.signals.includes(query.signal)));

  const visitors = await uniqueVisitors(query.from, query.to, productIds);
  const totals = {
    views: rows.reduce((s, r) => s + r.views, 0),
    viewers: visitors.viewers,
    adds: rows.reduce((s, r) => s + r.adds, 0),
    adders: visitors.adders,
    unitsSold: rows.reduce((s, r) => s + r.unitsSold, 0),
    addRate: visitors.viewers ? Math.min(1, visitors.adders / visitors.viewers) : null,
  };

  const items = sortRows(filtered, query.sort)
    .slice(0, query.limit)
    .map((r) => {
      const p = byId.get(r.productId)!;
      const image = p.media[0]?.media;
      return {
        ...r,
        customers: eventsBy.get(r.productId)!.customers,
        title: p.title,
        handle: p.handle,
        status: p.status,
        imageUrl: image && image.mimeType.startsWith("image/") ? image.url : null,
      };
    });
  return { enabled, available, totals, items, matched: filtered.length };
}

// Signed-in shoppers who viewed or added one product in the range, newest activity first, with
// their contact details (staff need customers.read; checked by the route).
export async function productActivityCustomers(productId: string, from: Date, to: Date, limit = 100) {
  if (!mongoReady()) return { available: false, items: [] };
  const rows = await AnalyticsEventModel.aggregate<{ customerId: string; views: number; adds: number; addedUnits: number; lastAt: Date }>([
    { $match: { productId, type: { $in: ["product_view", "add_to_cart"] }, customerId: { $type: "string" }, occurredAt: { $gte: from, $lte: to } } },
    {
      $group: {
        _id: "$customerId",
        views: { $sum: { $cond: [{ $eq: ["$type", "product_view"] }, 1, 0] } },
        adds: { $sum: { $cond: [{ $eq: ["$type", "add_to_cart"] }, 1, 0] } },
        addedUnits: { $sum: { $cond: [{ $eq: ["$type", "add_to_cart"] }, { $ifNull: ["$quantity", 1] }, 0] } },
        lastAt: { $max: "$occurredAt" },
      },
    },
    { $sort: { lastAt: -1 } },
    { $limit: limit },
    { $project: { _id: 0, customerId: "$_id", views: 1, adds: 1, addedUnits: 1, lastAt: 1 } },
  ]);
  const customers = await prisma.customer.findMany({
    where: { id: { in: rows.map((r) => r.customerId) } },
    select: { id: true, firstName: true, lastName: true, email: true, phone: true, anonymizedAt: true },
  });
  const byId = new Map(customers.map((c) => [c.id, c]));
  return {
    available: true,
    items: rows.map((r) => {
      const c = byId.get(r.customerId);
      // deleted (anonymized) or removed accounts keep their activity but show no details
      const gone = !c || !!c.anonymizedAt;
      return {
        ...r,
        name: gone ? null : [c.firstName, c.lastName].filter(Boolean).join(" ") || null,
        email: gone ? null : c.email,
        phone: gone ? null : c.phone,
        deleted: gone,
      };
    }),
  };
}
