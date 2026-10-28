// Manual TaxCalculator (spec §6.9, §11.4). Pure: rates are loaded by tax.service.
// Rates matching the address stack (country-level + region-level). Products with a
// tax class use only that class's rates; products without one use the default (null) rates.

export type TaxRateInfo = {
  taxClassId: string | null;
  country: string;
  region: string | null;
  rateBps: number;
  shipping: boolean;
};

export type TaxableLine = { key: string; amountMinor: number; taxClassId: string | null };

export type TaxInput = {
  lines: TaxableLine[];
  shippingMinor: number;
  address: { country: string; region?: string | null } | null;
  // D1: prices include tax in this market
  inclusive: boolean;
  rates: TaxRateInfo[];
};

export type TaxResult = {
  lines: Array<{ key: string; taxMinor: number; rateBps: number }>;
  shippingTaxMinor: number;
  totalTaxMinor: number;
};

function matching(rates: TaxRateInfo[], address: NonNullable<TaxInput["address"]>) {
  const country = address.country.toUpperCase();
  const region = address.region?.toUpperCase() ?? null;
  return rates.filter((r) => r.country.toUpperCase() === country && (r.region === null || r.region.toUpperCase() === region));
}

function taxOn(amount: number, rateBps: number, inclusive: boolean) {
  if (rateBps <= 0 || amount <= 0) return 0;
  return inclusive ? Math.round((amount * rateBps) / (10_000 + rateBps)) : Math.round((amount * rateBps) / 10_000);
}

export function calculateTax(input: TaxInput): TaxResult {
  // no address yet: show prices without tax estimate
  if (!input.address) {
    return { lines: input.lines.map((l) => ({ key: l.key, taxMinor: 0, rateBps: 0 })), shippingTaxMinor: 0, totalTaxMinor: 0 };
  }
  const rates = matching(input.rates, input.address);
  const rateFor = (taxClassId: string | null) => rates.filter((r) => r.taxClassId === taxClassId).reduce((sum, r) => sum + r.rateBps, 0);

  const lines = input.lines.map((l) => {
    const rateBps = rateFor(l.taxClassId);
    return { key: l.key, rateBps, taxMinor: taxOn(l.amountMinor, rateBps, input.inclusive) };
  });
  const shippingBps = rates.filter((r) => r.shipping && r.taxClassId === null).reduce((s, r) => s + r.rateBps, 0);
  const shippingTaxMinor = taxOn(input.shippingMinor, shippingBps, input.inclusive);
  return { lines, shippingTaxMinor, totalTaxMinor: lines.reduce((s, l) => s + l.taxMinor, 0) + shippingTaxMinor };
}
