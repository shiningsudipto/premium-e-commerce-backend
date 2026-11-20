import { describe, expect, it } from "vitest";
import { addRate, popularIds, signalsFor, sortRows, type ActivityRow } from "./activity.engine.js";

const row = (id: string, over: Partial<ActivityRow> = {}): ActivityRow => ({
  productId: id,
  views: 0,
  viewers: 0,
  adds: 0,
  adders: 0,
  addedUnits: 0,
  unitsSold: 0,
  available: null,
  ...over,
});

describe("product activity hints", () => {
  it("add rate is adders over viewers, capped at 100%", () => {
    expect(addRate(row("a", { viewers: 40, adders: 4 }))).toBe(0.1);
    expect(addRate(row("a", { viewers: 2, adders: 3 }))).toBe(1);
    expect(addRate(row("a"))).toBeNull();
  });

  it("popular: the most-added products, needing 3+ different visitors", () => {
    const rows = [
      row("a", { adds: 10, adders: 9 }),
      row("b", { adds: 6, adders: 5 }),
      row("c", { adds: 2, adders: 2 }),
      row("d", { adds: 1, adders: 1 }),
      row("e", { adds: 1, adders: 1 }),
    ];
    // 5 products with adds → top 1 (a fifth), and only 3+ adders qualify
    expect([...popularIds(rows)]).toEqual(["a"]);
    expect(popularIds([row("x", { adds: 2, adders: 2 })]).size).toBe(0);
  });

  it("flags many views with few adds, adds without sales, and popular items running low", () => {
    const popular = new Set(["hot"]);
    expect(signalsFor(row("p", { viewers: 100, adders: 2 }), popular, 5)).toEqual(["viewed_not_added"]);
    expect(signalsFor(row("p", { viewers: 10, adders: 0 }), popular, 5)).toEqual([]); // too few viewers to judge
    expect(signalsFor(row("p", { viewers: 30, adders: 6, unitsSold: 0 }), popular, 5)).toEqual(["added_not_bought"]);
    expect(signalsFor(row("hot", { viewers: 30, adders: 12, unitsSold: 4, available: 3 }), popular, 5)).toEqual(["popular", "popular_low_stock"]);
    expect(signalsFor(row("hot", { viewers: 30, adders: 12, unitsSold: 4, available: null }), popular, 5)).toEqual(["popular"]);
  });

  it("sorts by the chosen measure, ties by views", () => {
    const rows = [row("a", { views: 5, viewers: 10, adders: 1 }), row("b", { views: 9, viewers: 10, adders: 5 }), row("c", { views: 7 })];
    expect(sortRows(rows, "views").map((r) => r.productId)).toEqual(["b", "c", "a"]);
    expect(sortRows(rows, "addRate").map((r) => r.productId)).toEqual(["b", "a", "c"]);
  });
});
