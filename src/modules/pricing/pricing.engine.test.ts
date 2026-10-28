import { describe, expect, it } from "vitest";
import { applicablePriceLists, resolveUnitPrice, type PriceListInfo, type PricingContext } from "./pricing.engine.js";

const now = new Date("2026-10-27T12:00:00Z");
const ctx: PricingContext = { currency: "BDT", channelId: "web", customerGroupId: null, baseListId: "base", now };

const list = (id: string, extra: Partial<PriceListInfo> = {}): PriceListInfo => ({
  id,
  currency: "BDT",
  status: "ACTIVE",
  priority: 0,
  channelId: null,
  customerGroupId: null,
  startsAt: null,
  endsAt: null,
  ...extra,
});

describe("applicablePriceLists", () => {
  it("puts overrides first by priority and the base list last", () => {
    const lists = [list("base"), list("sale", { priority: 5 }), list("vip", { priority: 10, customerGroupId: "vip" })];
    expect(applicablePriceLists(lists, ctx)).toEqual(["sale", "base"]);
    expect(applicablePriceLists(lists, { ...ctx, customerGroupId: "vip" })).toEqual(["vip", "sale", "base"]);
  });

  it("drops lists outside their date window, other currencies, channels and drafts", () => {
    const lists = [
      list("base"),
      list("future", { startsAt: new Date("2026-11-01") }),
      list("past", { endsAt: new Date("2026-10-01") }),
      list("usd", { currency: "USD" }),
      list("app", { channelId: "app" }),
      list("draft", { status: "DRAFT" }),
    ];
    expect(applicablePriceLists(lists, ctx)).toEqual(["base"]);
  });

  it("prefers the more specific list at equal priority", () => {
    const lists = [list("base"), list("generic", { priority: 1 }), list("channel", { priority: 1, channelId: "web" })];
    expect(applicablePriceLists(lists, ctx)).toEqual(["channel", "generic", "base"]);
  });
});

describe("resolveUnitPrice", () => {
  const prices = [
    { priceListId: "base", currency: "BDT", amountMinor: 1000, compareAtMinor: null, minQty: 1 },
    { priceListId: "base", currency: "BDT", amountMinor: 900, compareAtMinor: null, minQty: 3 },
    { priceListId: "sale", currency: "BDT", amountMinor: 800, compareAtMinor: null, minQty: 1 },
  ];

  it("uses the base price when no override has a price", () => {
    expect(resolveUnitPrice(prices, ["base"], "BDT", 1)?.unitPriceMinor).toBe(1000);
  });

  it("applies tier pricing from the largest qualifying minQty", () => {
    const r = resolveUnitPrice(prices, ["base"], "BDT", 5);
    expect(r?.unitPriceMinor).toBe(900);
    expect(r?.tiers).toEqual([
      { minQty: 1, amountMinor: 1000 },
      { minQty: 3, amountMinor: 900 },
    ]);
  });

  it("lets an override win and shows the base as the compare-at price", () => {
    const r = resolveUnitPrice(prices, ["sale", "base"], "BDT", 1);
    expect(r).toMatchObject({ unitPriceMinor: 800, compareAtMinor: 1000, priceListId: "sale" });
  });

  it("returns null when nothing is priced in the currency", () => {
    expect(resolveUnitPrice(prices, ["base"], "USD", 1)).toBeNull();
  });

  it("ignores a compare-at price that isn't higher", () => {
    const r = resolveUnitPrice([{ priceListId: "base", currency: "BDT", amountMinor: 1000, compareAtMinor: 900, minQty: 1 }], ["base"], "BDT", 1);
    expect(r?.compareAtMinor).toBeNull();
  });
});
