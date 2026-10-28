// Zone-based shipping rates (spec §6.8, Phase 1 subset). Pure.

export type RateInfo = {
  id: string;
  name: string;
  type: "FLAT" | "PRICE" | "WEIGHT";
  currency: string;
  amountMinor: number;
  minSubtotalMinor: number | null;
  maxSubtotalMinor: number | null;
  minWeightGrams: number | null;
  maxWeightGrams: number | null;
  freeAboveMinor: number | null;
  minDeliveryDays: number | null;
  maxDeliveryDays: number | null;
  position: number;
  isActive: boolean;
};

export type ZoneInfo = { id: string; countries: string[]; isActive: boolean; rates: RateInfo[] };

export type RateQuery = { country: string; currency: string; subtotalMinor: number; weightGrams: number };

export type QuotedRate = {
  id: string;
  name: string;
  amountMinor: number;
  minDeliveryDays: number | null;
  maxDeliveryDays: number | null;
};

const inRange = (value: number, min: number | null, max: number | null) => (min === null || value >= min) && (max === null || value < max);

// The most specific zone wins: an exact country match beats the "*" (rest of world) zone,
// and among matches the zone listing fewer countries wins.
export function zoneFor(zones: ZoneInfo[], country: string): ZoneInfo | undefined {
  const c = country.toUpperCase();
  const active = zones.filter((z) => z.isActive);
  const exact = active.filter((z) => z.countries.map((x) => x.toUpperCase()).includes(c));
  if (exact.length) return exact.sort((a, b) => a.countries.length - b.countries.length)[0];
  return active.find((z) => z.countries.includes("*"));
}

export function quoteRates(zones: ZoneInfo[], q: RateQuery): QuotedRate[] {
  const zone = zoneFor(zones, q.country);
  if (!zone) return [];
  return zone.rates
    .filter(
      (r) =>
        r.isActive &&
        r.currency === q.currency &&
        (r.type !== "PRICE" || inRange(q.subtotalMinor, r.minSubtotalMinor, r.maxSubtotalMinor)) &&
        (r.type !== "WEIGHT" || inRange(q.weightGrams, r.minWeightGrams, r.maxWeightGrams)),
    )
    .sort((a, b) => a.position - b.position)
    .map((r) => ({
      id: r.id,
      name: r.name,
      amountMinor: r.freeAboveMinor !== null && q.subtotalMinor >= r.freeAboveMinor ? 0 : r.amountMinor,
      minDeliveryDays: r.minDeliveryDays,
      maxDeliveryDays: r.maxDeliveryDays,
    }));
}

// Lowest "free above" threshold among the zone's rates, for the cart's free-shipping progress bar.
export function freeShippingThreshold(zones: ZoneInfo[], country: string, currency: string): number | null {
  const zone = zoneFor(zones, country);
  const thresholds = (zone?.rates ?? []).filter((r) => r.isActive && r.currency === currency && r.freeAboveMinor !== null).map((r) => r.freeAboveMinor!);
  return thresholds.length ? Math.min(...thresholds) : null;
}
