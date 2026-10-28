import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { TtlCache } from "../../core/cache.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import type { RequestContext } from "../../core/request-context.js";
import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { applicablePriceLists, resolveUnitPrice, type PriceListInfo, type PricingContext, type ResolvedPrice } from "./pricing.engine.js";

type Tx = Prisma.TransactionClient;

const listCache = new TtlCache<PriceListInfo[]>(30_000);

export function clearPriceListCache() {
  listCache.clear();
}

async function priceLists(): Promise<PriceListInfo[]> {
  return listCache.get("all", () =>
    prisma.priceList.findMany({
      select: { id: true, currency: true, status: true, priority: true, channelId: true, customerGroupId: true, startsAt: true, endsAt: true },
    }),
  );
}

export function pricingContext(ctx: Pick<RequestContext, "market" | "channel">, customerGroupId: string | null): PricingContext {
  return {
    currency: ctx.market.currency,
    channelId: ctx.channel.id,
    customerGroupId,
    baseListId: ctx.market.priceListId,
    now: new Date(),
  };
}

export async function orderedListIds(pctx: PricingContext): Promise<string[]> {
  return applicablePriceLists(await priceLists(), pctx);
}

// Resolves unit prices for many variants at once (one query). `quantities` defaults to 1.
export async function resolvePrices(
  variantIds: string[],
  pctx: PricingContext,
  quantities: Map<string, number> = new Map(),
  db: Tx | typeof prisma = prisma,
): Promise<Map<string, ResolvedPrice | null>> {
  const lists = await orderedListIds(pctx);
  const rows = variantIds.length
    ? await db.price.findMany({ where: { variantId: { in: variantIds }, currency: pctx.currency, priceListId: { in: lists } } })
    : [];
  const byVariant = new Map<string, typeof rows>();
  for (const r of rows) byVariant.set(r.variantId, [...(byVariant.get(r.variantId) ?? []), r]);
  return new Map(variantIds.map((id) => [id, resolveUnitPrice(byVariant.get(id) ?? [], lists, pctx.currency, quantities.get(id) ?? 1)]));
}

// ── Admin ────────────────────────────────────────────────────────────────────

export type PriceListInput = {
  handle: string;
  name: string;
  currency: string;
  status?: "DRAFT" | "ACTIVE" | "ARCHIVED";
  priority?: number;
  channelId?: string | null;
  customerGroupId?: string | null;
  startsAt?: Date | null;
  endsAt?: Date | null;
};

export const listPriceLists = () => prisma.priceList.findMany({ orderBy: [{ priority: "desc" }, { name: "asc" }] });

export async function upsertPriceList(actor: Actor, id: string | null, input: PriceListInput & { version?: number }) {
  const { version, ...data } = input;
  const row = await prisma.$transaction(async (tx) => {
    const before = id ? await tx.priceList.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Price list");
    if (before && version !== undefined && before.version !== version) throw new DomainError("VERSION_CONFLICT", "Price list was changed; reload");
    if (before && before.currency !== data.currency) throw new DomainError("BAD_REQUEST", "A price list's currency cannot change");
    const saved = await (id ? tx.priceList.update({ where: { id }, data: { ...data, version: { increment: 1 } } }) : tx.priceList.create({ data })).catch(
      (err) => {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new DomainError("ALREADY_EXISTS", "Handle taken");
        throw err;
      },
    );
    await recordAudit(tx, actor, {
      action: id ? "price_list.updated" : "price_list.created",
      entityType: "PriceList",
      entityId: saved.id,
      before,
      after: saved,
    });
    await writeEvent(tx, id ? "price_list.updated" : "price_list.created", { priceListId: saved.id }, actor);
    return saved;
  });
  clearPriceListCache();
  return row;
}

export type PriceInput = { priceListId: string; amountMinor: number; compareAtMinor?: number | null; minQty?: number };

// Replaces the variant's prices in the given lists (lists not mentioned are untouched).
export async function setVariantPrices(actor: Actor, variantId: string, prices: PriceInput[], tx?: Tx) {
  const run = async (t: Tx) => {
    const variant = await t.variant.findUnique({ where: { id: variantId }, include: { prices: true } });
    if (!variant) throw notFound("Variant");
    const listIds = [...new Set(prices.map((p) => p.priceListId))];
    const lists = await t.priceList.findMany({ where: { id: { in: listIds } } });
    if (lists.length !== listIds.length) throw new DomainError("BAD_REQUEST", "Unknown price list");
    const currencyOf = new Map(lists.map((l) => [l.id, l.currency]));

    await t.price.deleteMany({ where: { variantId, priceListId: { in: listIds } } });
    if (prices.length) {
      await t.price.createMany({
        data: prices.map((p) => ({
          variantId,
          priceListId: p.priceListId,
          currency: currencyOf.get(p.priceListId)!,
          amountMinor: p.amountMinor,
          compareAtMinor: p.compareAtMinor ?? null,
          minQty: p.minQty ?? 1,
        })),
      });
    }
    const after = await t.price.findMany({ where: { variantId } });
    await recordAudit(t, actor, { action: "variant.prices_set", entityType: "Variant", entityId: variantId, before: variant.prices, after });
    await writeEvent(t, "variant.price_changed", { variantId, productId: variant.productId }, actor);
    return after;
  };
  return tx ? run(tx) : prisma.$transaction(run);
}
