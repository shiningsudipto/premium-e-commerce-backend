// Product activity report, pure part: rates and the hints shown next to each product, so staff
// can see at a glance what to act on. Thresholds are deliberately simple and explained in the UI.

export type ActivityRow = {
  productId: string;
  views: number;
  viewers: number;
  adds: number;
  adders: number;
  addedUnits: number;
  unitsSold: number;
  // sellable units across variants and locations; null when the product doesn't track stock
  available: number | null;
};

export type Signal = "popular" | "viewed_not_added" | "added_not_bought" | "popular_low_stock";
export const SIGNALS: readonly Signal[] = ["popular", "viewed_not_added", "added_not_bought", "popular_low_stock"];

// Minimums before a hint is worth showing; below these, numbers are mostly noise.
export const MIN_VIEWERS_FOR_RATE = 20;
export const LOW_ADD_RATE = 0.05;
export const MIN_ADDERS_NOT_BOUGHT = 5;

// Share of viewers who added it to the bag (0..1), or null with no viewers.
export const addRate = (r: Pick<ActivityRow, "viewers" | "adders">) => (r.viewers > 0 ? Math.min(1, r.adders / r.viewers) : null);

// "Popular" = among the most-added products in the period: the top fifth of products with any
// adds (at least one product, at most 10), and only those added by 3+ different visitors.
export function popularIds(rows: ActivityRow[]): Set<string> {
  const ranked = rows.filter((r) => r.adders >= 3).sort((a, b) => b.adders - a.adders || b.views - a.views);
  const take = Math.min(10, Math.max(1, Math.ceil(rows.filter((r) => r.adds > 0).length / 5)));
  return new Set(ranked.slice(0, take).map((r) => r.productId));
}

export function signalsFor(row: ActivityRow, popular: Set<string>, lowStockThreshold: number): Signal[] {
  const out: Signal[] = [];
  const rate = addRate(row);
  const isPopular = popular.has(row.productId);
  if (isPopular) out.push("popular");
  if (isPopular && row.available !== null && row.available <= lowStockThreshold) out.push("popular_low_stock");
  if (row.viewers >= MIN_VIEWERS_FOR_RATE && rate !== null && rate < LOW_ADD_RATE) out.push("viewed_not_added");
  if (row.adders >= MIN_ADDERS_NOT_BOUGHT && row.unitsSold === 0) out.push("added_not_bought");
  return out;
}

export type ActivitySort = "views" | "viewers" | "adds" | "addRate" | "unitsSold";

export function sortRows<T extends ActivityRow>(rows: T[], sort: ActivitySort): T[] {
  const key = (r: T) => (sort === "addRate" ? (addRate(r) ?? -1) : r[sort]);
  return [...rows].sort((a, b) => key(b) - key(a) || b.views - a.views || a.productId.localeCompare(b.productId));
}
