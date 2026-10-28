import { describe, expect, it } from "vitest";
import { calculateCommission, resolveRule, reversalFractions, type RuleRow } from "./affiliates.engine.js";

const now = new Date("2026-10-28T12:00:00Z");
const ctx = { affiliateId: "aff1", tierId: "gold", isFirstOrder: true, now };

let n = 0;
const rule = (scope: RuleRow["scope"], scopeId: string, r: RuleRow["rule"], extra: Partial<RuleRow> = {}): RuleRow => ({
  id: `r${++n}`,
  scope,
  scopeId,
  rule: r,
  priority: 0,
  version: 1,
  activeFrom: null,
  activeTo: null,
  ...extra,
});
const pct = (percent: number, appliesTo: "all" | "first_order" | "returning" = "all") => ({ type: "percent" as const, percent, appliesTo });

const line = (id: string, productId: string, basisMinor: number, extra: { categoryIds?: string[]; quantity?: number } = {}) => ({
  orderLineId: id,
  productId,
  categoryIds: extra.categoryIds ?? [],
  quantity: extra.quantity ?? 1,
  basisMinor,
});

describe("resolveRule (spec §7.4: most specific wins)", () => {
  const rules = [
    rule("program", "", pct(5)),
    rule("tier", "gold", pct(8)),
    rule("affiliate", "aff1", pct(9)),
    rule("category", "bags", pct(12)),
    rule("product", "p-gift-card", pct(0)),
    rule("affiliate_product", "aff1:p-special", pct(20)),
  ];

  it("walks affiliate+product → product → category → affiliate → tier → program", () => {
    expect(resolveRule(line("l", "p-special", 0), rules, ctx)!.rule.percent).toBe(20);
    expect(resolveRule(line("l", "p-gift-card", 0, { categoryIds: ["bags"] }), rules, ctx)!.rule.percent).toBe(0);
    expect(resolveRule(line("l", "p-x", 0, { categoryIds: ["bags"] }), rules, ctx)!.rule.percent).toBe(12);
    expect(resolveRule(line("l", "p-x", 0), rules, ctx)!.rule.percent).toBe(9);
    expect(resolveRule(line("l", "p-x", 0), rules, { ...ctx, affiliateId: "other" })!.rule.percent).toBe(8);
    expect(resolveRule(line("l", "p-x", 0), rules, { ...ctx, affiliateId: "other", tierId: null })!.rule.percent).toBe(5);
  });

  it("skips rules outside their window or for the other buyer type", () => {
    const r = [
      rule("program", "", pct(5)),
      rule("tier", "gold", pct(15, "returning")),
      rule("affiliate", "aff1", pct(30), { activeTo: new Date("2026-01-01") }),
    ];
    expect(resolveRule(line("l", "p", 0), r, ctx)!.rule.percent).toBe(5);
    expect(resolveRule(line("l", "p", 0), r, { ...ctx, isFirstOrder: false })!.rule.percent).toBe(15);
  });
});

describe("calculateCommission", () => {
  it("computes percent and per-item amounts, skips 0% lines, pays per-order rules once", () => {
    const rules = [
      rule("program", "", pct(10)),
      rule("product", "p-gift", pct(0)),
      rule("product", "p-item", { type: "fixed_per_item", amountMinor: 50, appliesTo: "all" }),
      rule("category", "bundles", { type: "fixed_per_order", amountMinor: 300, appliesTo: "all" }),
    ];
    const { entries, totalMinor } = calculateCommission(
      [
        line("a", "p-x", 10_000),
        line("b", "p-gift", 5_000),
        line("c", "p-item", 2_000, { quantity: 3 }),
        line("d", "p-b1", 1_000, { categoryIds: ["bundles"] }),
        line("e", "p-b2", 1_000, { categoryIds: ["bundles"] }),
      ],
      rules,
      ctx,
    );
    expect(entries.map((e) => [e.orderLineId, e.amountMinor])).toEqual([
      ["a", 1000],
      ["c", 150],
      [null, 300],
    ]);
    expect(totalMinor).toBe(1450);
    // the snapshot records which rule and version produced the amount
    expect(entries[0]).toMatchObject({ ruleVersion: 1, scope: "program" });
  });
});

describe("reversalFractions (spec §7.6)", () => {
  const lines = [
    { id: "a", quantity: 2 },
    { id: "b", quantity: 1 },
  ];
  it("reverses refunded lines by quantity", () => {
    const f = reversalFractions(lines, { lines: [{ orderLineId: "a", quantity: 1 }], amountMinor: 0, orderTotalMinor: 100 });
    expect(f.get("a")).toBe(0.5);
    expect(f.has("b")).toBe(false);
  });
  it("reverses every line proportionally for an amount-only refund", () => {
    const f = reversalFractions(lines, { lines: [], amountMinor: 25, orderTotalMinor: 100 });
    expect([f.get("a"), f.get("b"), f.get(null)]).toEqual([0.25, 0.25, 0.25]);
  });
});
