import { describe, expect, it } from "vitest";
import { freeShippingThreshold, quoteRates, zoneFor, type RateInfo, type ZoneInfo } from "./shipping.engine.js";

const rate = (id: string, extra: Partial<RateInfo> = {}): RateInfo => ({
  id,
  name: id,
  type: "FLAT",
  currency: "BDT",
  amountMinor: 10000,
  minSubtotalMinor: null,
  maxSubtotalMinor: null,
  minWeightGrams: null,
  maxWeightGrams: null,
  freeAboveMinor: null,
  minDeliveryDays: null,
  maxDeliveryDays: null,
  position: 0,
  isActive: true,
  ...extra,
});

const zones: ZoneInfo[] = [
  { id: "world", countries: ["*"], isActive: true, rates: [rate("intl", { amountMinor: 500000 })] },
  { id: "south-asia", countries: ["BD", "IN", "NP"], isActive: true, rates: [rate("regional")] },
  {
    id: "bd",
    countries: ["BD"],
    isActive: true,
    rates: [
      rate("standard", { freeAboveMinor: 500000, position: 0 }),
      rate("bulky", { type: "WEIGHT", amountMinor: 30000, minWeightGrams: 5000, position: 1 }),
      rate("small-order", { type: "PRICE", amountMinor: 15000, maxSubtotalMinor: 100000, position: 2 }),
      rate("usd-only", { currency: "USD" }),
      rate("off", { isActive: false }),
    ],
  },
];

const q = { country: "BD", currency: "BDT", subtotalMinor: 200000, weightGrams: 1000 };

describe("zoneFor", () => {
  it("prefers the most specific matching zone, then rest of world", () => {
    expect(zoneFor(zones, "bd")?.id).toBe("bd");
    expect(zoneFor(zones, "IN")?.id).toBe("south-asia");
    expect(zoneFor(zones, "FR")?.id).toBe("world");
  });
});

describe("quoteRates", () => {
  it("returns active rates in the cart currency whose conditions match", () => {
    expect(quoteRates(zones, q).map((r) => r.id)).toEqual(["standard"]);
    expect(quoteRates(zones, { ...q, weightGrams: 6000 }).map((r) => r.id)).toEqual(["standard", "bulky"]);
    expect(quoteRates(zones, { ...q, subtotalMinor: 50000 }).map((r) => r.id)).toEqual(["standard", "small-order"]);
  });

  it("makes a rate free above its threshold", () => {
    expect(quoteRates(zones, { ...q, subtotalMinor: 500000 })[0]!.amountMinor).toBe(0);
  });

  it("reports the free-shipping threshold for the progress bar", () => {
    expect(freeShippingThreshold(zones, "BD", "BDT")).toBe(500000);
    expect(freeShippingThreshold(zones, "FR", "BDT")).toBeNull();
  });
});
