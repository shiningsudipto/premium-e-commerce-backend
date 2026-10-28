import { describe, expect, it } from "vitest";
import { calculateTax, type TaxRateInfo } from "./tax.engine.js";

const rates: TaxRateInfo[] = [
  { taxClassId: null, country: "BD", region: null, rateBps: 1500, shipping: true },
  { taxClassId: "reduced", country: "BD", region: null, rateBps: 500, shipping: false },
  { taxClassId: null, country: "US", region: null, rateBps: 400, shipping: false },
  { taxClassId: null, country: "US", region: "NY", rateBps: 450, shipping: false },
];

describe("calculateTax", () => {
  it("extracts tax from tax-inclusive prices", () => {
    const r = calculateTax({
      lines: [{ key: "a", amountMinor: 11500, taxClassId: null }],
      shippingMinor: 0,
      address: { country: "BD" },
      inclusive: true,
      rates,
    });
    expect(r.lines[0]).toMatchObject({ taxMinor: 1500, rateBps: 1500 });
  });

  it("adds tax on top of exclusive prices, including shipping when the rate says so", () => {
    const r = calculateTax({
      lines: [{ key: "a", amountMinor: 10000, taxClassId: null }],
      shippingMinor: 1000,
      address: { country: "BD" },
      inclusive: false,
      rates,
    });
    expect(r.lines[0]!.taxMinor).toBe(1500);
    expect(r.shippingTaxMinor).toBe(150);
    expect(r.totalTaxMinor).toBe(1650);
  });

  it("uses only the product's tax class rates", () => {
    const r = calculateTax({
      lines: [{ key: "a", amountMinor: 10000, taxClassId: "reduced" }],
      shippingMinor: 0,
      address: { country: "BD" },
      inclusive: false,
      rates,
    });
    expect(r.lines[0]!.taxMinor).toBe(500);
  });

  it("stacks country and region rates", () => {
    const r = calculateTax({
      lines: [{ key: "a", amountMinor: 10000, taxClassId: null }],
      shippingMinor: 0,
      address: { country: "us", region: "ny" },
      inclusive: false,
      rates,
    });
    expect(r.lines[0]).toMatchObject({ rateBps: 850, taxMinor: 850 });
  });

  it("charges nothing without an address or a matching rate", () => {
    expect(
      calculateTax({ lines: [{ key: "a", amountMinor: 10000, taxClassId: null }], shippingMinor: 0, address: null, inclusive: false, rates }).totalTaxMinor,
    ).toBe(0);
    expect(
      calculateTax({ lines: [{ key: "a", amountMinor: 10000, taxClassId: null }], shippingMinor: 0, address: { country: "DE" }, inclusive: false, rates })
        .totalTaxMinor,
    ).toBe(0);
  });
});
