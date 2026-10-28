// Pricing layers 1–3 (spec §8.1): base price from the market's default list, price-list
// overrides (channel / customer group / date window, highest priority wins), and tier
// pricing (largest minQty not above the quantity). Pure: no DB access.

export type PriceRow = {
  priceListId: string;
  currency: string;
  amountMinor: number;
  compareAtMinor: number | null;
  minQty: number;
};

export type PriceListInfo = {
  id: string;
  currency: string;
  status: "DRAFT" | "ACTIVE" | "ARCHIVED";
  priority: number;
  channelId: string | null;
  customerGroupId: string | null;
  startsAt: Date | null;
  endsAt: Date | null;
};

export type PricingContext = {
  currency: string;
  channelId: string;
  customerGroupId: string | null;
  baseListId: string | null;
  now: Date;
};

export type ResolvedPrice = {
  unitPriceMinor: number;
  compareAtMinor: number | null;
  priceListId: string;
  // tiers of the winning list, for "buy 3+ and save" messaging
  tiers: Array<{ minQty: number; amountMinor: number }>;
};

// Override lists that apply in this context, highest priority first, then the base list.
export function applicablePriceLists(lists: PriceListInfo[], ctx: PricingContext): string[] {
  const overrides = lists
    .filter(
      (l) =>
        l.id !== ctx.baseListId &&
        l.status === "ACTIVE" &&
        l.currency === ctx.currency &&
        (l.channelId === null || l.channelId === ctx.channelId) &&
        (l.customerGroupId === null || l.customerGroupId === ctx.customerGroupId) &&
        (l.startsAt === null || l.startsAt <= ctx.now) &&
        (l.endsAt === null || l.endsAt > ctx.now),
    )
    // more specific lists (group, channel) beat generic ones at equal priority
    .sort((a, b) => b.priority - a.priority || specificity(b) - specificity(a));
  return [...overrides.map((l) => l.id), ...(ctx.baseListId ? [ctx.baseListId] : [])];
}

const specificity = (l: PriceListInfo) => (l.customerGroupId ? 2 : 0) + (l.channelId ? 1 : 0);

export function resolveUnitPrice(prices: PriceRow[], orderedListIds: string[], currency: string, quantity: number): ResolvedPrice | null {
  const basePrice = pick(prices, orderedListIds.at(-1), currency, quantity);
  for (const listId of orderedListIds) {
    const winner = pick(prices, listId, currency, quantity);
    if (!winner) continue;
    let compareAtMinor = winner.compareAtMinor;
    // an override below the base price shows the base as the "was" price
    if (compareAtMinor === null && basePrice && listId !== orderedListIds.at(-1) && basePrice.amountMinor > winner.amountMinor) {
      compareAtMinor = basePrice.amountMinor;
    }
    return {
      unitPriceMinor: winner.amountMinor,
      compareAtMinor: compareAtMinor !== null && compareAtMinor > winner.amountMinor ? compareAtMinor : null,
      priceListId: listId,
      tiers: prices
        .filter((p) => p.priceListId === listId && p.currency === currency)
        .sort((a, b) => a.minQty - b.minQty)
        .map((p) => ({ minQty: p.minQty, amountMinor: p.amountMinor })),
    };
  }
  return null;
}

function pick(prices: PriceRow[], listId: string | undefined, currency: string, quantity: number) {
  if (!listId) return undefined;
  return prices.filter((p) => p.priceListId === listId && p.currency === currency && p.minQty <= quantity).sort((a, b) => b.minQty - a.minQty)[0];
}
