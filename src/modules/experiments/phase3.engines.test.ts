import { describe, expect, it } from "vitest";
import { applyMarginCap, calculateCommission, tieredPercent, type RuleRow } from "../affiliates/affiliates.engine.js";
import { reportDefinition } from "../reports/builder.engine.js";
import { buildTsQuery } from "../search/search.engine.js";
import { checkCondition, interpolate, matches } from "../workflows/workflows.engine.js";
import { assign, compareConversion } from "./experiments.engine.js";

describe("search query building (spec §5.4)", () => {
  it("drops stop words, expands synonyms and prefixes the last word", () => {
    expect(buildTsQuery("the leather sofa", [["sofa", "couch", "settee"]], ["the"])).toBe("leather & (sofa:* | couch | settee)");
    expect(buildTsQuery("tee", [["tee", "t shirt"]], [])).toBe("(tee:* | t <-> shirt)");
    expect(buildTsQuery("the", [], ["the"])).toBeNull();
    expect(buildTsQuery("bag's & <script>", [], [])).toBe("bag & s & script:*");
  });
});

describe("A/B bucketing and statistics (spec §5.1)", () => {
  const variants = [
    { key: "control", weight: 50 },
    { key: "b", weight: 50 },
  ];

  it("assigns the same visitor to the same variant, splitting traffic by weight", () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `visitor-${i}`);
    const picks = ids.map((id) => assign("hero", id, variants, 100));
    expect(picks.every((p, i) => p === assign("hero", ids[i]!, variants, 100))).toBe(true);
    const b = picks.filter((p) => p === "b").length;
    expect(b).toBeGreaterThan(850);
    expect(b).toBeLessThan(1150);
  });

  it("leaves visitors outside the traffic share unassigned", () => {
    const assigned = Array.from({ length: 2000 }, (_, i) => assign("hero", `v${i}`, variants, 20)).filter(Boolean).length;
    expect(assigned).toBeGreaterThan(300);
    expect(assigned).toBeLessThan(500);
  });

  it("reports lift and a p-value against control", () => {
    const same = compareConversion({ visitors: 1000, conversions: 50 }, { visitors: 1000, conversions: 50 });
    expect(same.lift).toBe(0);
    expect(same.pValue).toBeCloseTo(1, 5);
    const better = compareConversion({ visitors: 5000, conversions: 250 }, { visitors: 5000, conversions: 350 });
    expect(better.lift).toBeCloseTo(0.4, 5);
    expect(better.pValue!).toBeLessThan(0.001);
    expect(compareConversion({ visitors: 0, conversions: 0 }, { visitors: 10, conversions: 1 }).pValue).toBeNull();
  });
});

describe("workflow conditions (spec §10.4)", () => {
  const facts = { order: { totalMinor: 900000, shippingCountry: "BD", tags: ["vip"], email: "A@Example.com" }, customer: { orderCount: 0 } };

  it("compares numbers, lists and text", () => {
    expect(checkCondition(facts, { field: "order.totalMinor", op: "gte", value: 500000 })).toBe(true);
    expect(checkCondition(facts, { field: "order.shippingCountry", op: "in", value: ["BD", "IN"] })).toBe(true);
    expect(checkCondition(facts, { field: "order.tags", op: "contains", value: "vip" })).toBe(true);
    expect(checkCondition(facts, { field: "order.email", op: "contains", value: "example.com" })).toBe(true);
    expect(checkCondition(facts, { field: "affiliate.id", op: "exists" })).toBe(false);
  });

  it("combines with all/any, and no conditions always match", () => {
    const big = { field: "order.totalMinor", op: "gt" as const, value: 1_000_000 };
    const first = { field: "customer.orderCount", op: "eq" as const, value: 0 };
    expect(matches(facts, { match: "all", conditions: [big, first] })).toBe(false);
    expect(matches(facts, { match: "any", conditions: [big, first] })).toBe(true);
    expect(matches(facts, {})).toBe(true);
  });

  it("fills placeholders in messages", () => {
    expect(interpolate("Order {{order.totalMinor}} from {{ order.shippingCountry }}{{missing.x}}", facts)).toBe("Order 900000 from BD");
  });
});

describe("affiliate commission extras (spec §7.4–7.5)", () => {
  const ctx = { affiliateId: "a", tierId: null, isFirstOrder: false, now: new Date() };
  const tiered: RuleRow = {
    id: "t",
    scope: "program",
    scopeId: "",
    rule: {
      type: "tiered",
      tiers: [
        { minSalesMinor: 0, percent: 5 },
        { minSalesMinor: 1_000_000, percent: 10 },
      ],
      appliesTo: "all",
    },
    priority: 0,
    version: 1,
    activeFrom: null,
    activeTo: null,
  };

  it("tiered rules pay by the affiliate's period sales", () => {
    expect(tieredPercent(tiered.rule.tiers!, 999_999)).toBe(5);
    const line = [{ orderLineId: "l", productId: "p", categoryIds: [], quantity: 1, basisMinor: 10_000 }];
    expect(calculateCommission(line, [tiered], { ...ctx, periodSalesMinor: 0 }).totalMinor).toBe(500);
    expect(calculateCommission(line, [tiered], { ...ctx, periodSalesMinor: 2_000_000 }).totalMinor).toBe(1000);
  });

  it("the margin cap reduces or flags commission that eats the minimum margin", () => {
    const entries = [
      {
        orderLineId: "l",
        amountMinor: 3000,
        basisMinor: 10_000,
        ruleId: "r",
        ruleVersion: 1,
        scope: "program" as const,
        rule: { type: "percent" as const, percent: 30, appliesTo: "all" as const },
      },
    ];
    // net 10,000; cost 6,000 → floor at 10% margin = 6,600 → at most 3,400 left... and 3,000 fits
    const lines = (cost: number) => [{ orderLineId: "l", quantity: 1, netMinor: 10_000, costMinor: cost }];
    expect(applyMarginCap(entries, lines(6000), 10, "reduce").capped).toHaveLength(0);
    // cost 8,000 → floor 8,800 → only 1,200 may be paid
    const reduced = applyMarginCap(entries, lines(8000), 10, "reduce");
    expect(reduced.entries[0]!.amountMinor).toBe(1200);
    const flagged = applyMarginCap(entries, lines(8000), 10, "flag");
    expect(flagged.entries[0]!.amountMinor).toBe(3000);
    expect(flagged.capped).toEqual([{ orderLineId: "l", commissionMinor: 3000, allowedMinor: 1200 }]);
    expect(applyMarginCap(entries, [{ orderLineId: "l", quantity: 1, netMinor: 10_000, costMinor: null }], 10, "reduce").capped).toHaveLength(0);
  });
});

describe("report builder definitions (spec §6.12)", () => {
  it("accepts whitelisted fields only", () => {
    expect(reportDefinition.safeParse({ source: "orders", dimensions: ["month", "country"], metrics: ["orders", "net"], sort: { by: "net" } }).success).toBe(
      true,
    );
    const bad = reportDefinition.safeParse({
      source: "orders",
      dimensions: ["password"],
      metrics: ["orders; DROP TABLE"],
      filters: [{ field: "x", op: "eq", value: "1" }],
    });
    expect(bad.success).toBe(false);
    expect(bad.error!.issues.map((i) => i.message)).toEqual(expect.arrayContaining(["Unknown dimension password for orders", "Unknown filter x for orders"]));
  });
});
