import { describe, expect, it } from "vitest";
import { allocate, evaluate, type EngineCart, type EngineContext, type EngineLine, type EnginePromotion } from "./promotions.engine.js";

const now = new Date("2026-10-28T12:00:00Z");

const line = (key: string, unitPriceMinor: number, quantity = 1, extra: Partial<EngineLine> = {}): EngineLine => ({
  key,
  variantId: `v-${key}`,
  productId: `p-${key}`,
  quantity,
  unitPriceMinor,
  compareAtMinor: null,
  categoryIds: [],
  collectionIds: [],
  tags: [],
  vendor: null,
  weightGrams: 100,
  ...extra,
});

const cart = (lines: EngineLine[], extra: Partial<EngineCart> = {}): EngineCart => ({
  lines,
  currency: "BDT",
  country: "BD",
  channelId: "web",
  shippingRateId: "std",
  shippingMinor: 10000,
  ...extra,
});

const ctx = (extra: Partial<EngineContext> = {}): EngineContext => ({
  now,
  customer: { loggedIn: false, groupId: null, segmentIds: [], isFirstOrder: true, known: false },
  affiliate: { attributed: false, tierId: null },
  customerUsage: {},
  ...extra,
});

let n = 0;
const promo = (actions: unknown[], extra: Partial<EnginePromotion> = {}): EnginePromotion => ({
  id: `promo-${++n}`,
  name: `Promo ${n}`,
  type: "AUTOMATIC",
  status: "ACTIVE",
  priority: 0,
  stopFurther: false,
  exclusivityGroup: null,
  combinesWithSalePrices: true,
  conditions: {},
  actions,
  startsAt: null,
  endsAt: null,
  usageLimit: null,
  usageCount: 0,
  perCustomerLimit: null,
  maxDiscountMinor: null,
  ...extra,
});

const run = (c: EngineCart, ps: EnginePromotion[], context = ctx(), mode: "layers" | "priority" = "layers") => evaluate(c, ps, context, { mode });

describe("actions", () => {
  it("percent off the order is allocated across lines and adds up exactly", () => {
    const r = run(cart([line("a", 3333), line("b", 6667, 2)]), [promo([{ type: "percent_off", percent: 10, target: "order" }])]);
    expect(r.itemsDiscountMinor).toBe(1667);
    expect(r.lines.reduce((s, l) => s + l.discountMinor, 0)).toBe(1667);
  });

  it("fixed off is capped at what's left to discount", () => {
    const r = run(cart([line("a", 500)]), [promo([{ type: "fixed_off", amountMinor: 2000, target: "order" }])]);
    expect(r.itemsDiscountMinor).toBe(500);
  });

  it("fixed off per item multiplies by quantity on matching items only", () => {
    const r = run(cart([line("a", 1000, 3, { tags: ["sale"] }), line("b", 1000)]), [
      promo([{ type: "fixed_off", amountMinor: 100, target: "items", perItem: true, filter: { tags: ["sale"] } }]),
    ]);
    expect(r.lines.find((l) => l.key === "a")!.discountMinor).toBe(300);
    expect(r.lines.find((l) => l.key === "b")!.discountMinor).toBe(0);
  });

  it("cheapest-item targeting discounts one unit", () => {
    const r = run(cart([line("a", 5000), line("b", 2000, 2)]), [promo([{ type: "percent_off", percent: 50, target: "cheapest" }])]);
    expect(r.lines.find((l) => l.key === "b")!.discountMinor).toBe(1000);
    expect(r.itemsDiscountMinor).toBe(1000);
  });

  it("buy 2 get 1 free gives the cheapest unit free, repeating", () => {
    const r = run(cart([line("a", 3000, 3), line("b", 1000, 3)]), [promo([{ type: "bogo", buy: { quantity: 2 }, get: { quantity: 1 } }])]);
    // 6 units: buy (3000,3000) get 1000; buy (3000,1000) get 1000
    expect(r.itemsDiscountMinor).toBe(2000);
    const limited = run(cart([line("a", 3000, 3), line("b", 1000, 3)]), [
      promo([{ type: "bogo", buy: { quantity: 2 }, get: { quantity: 1 }, maxApplications: 1 }]),
    ]);
    expect(limited.itemsDiscountMinor).toBe(1000);
  });

  it("tiered discounts use the highest tier reached", () => {
    const tiers = [
      {
        type: "tiered",
        basis: "quantity",
        tiers: [
          { threshold: 2, percent: 5 },
          { threshold: 4, percent: 10 },
        ],
      },
    ];
    expect(run(cart([line("a", 1000, 3)]), [promo(tiers)]).itemsDiscountMinor).toBe(150);
    expect(run(cart([line("a", 1000, 4)]), [promo(tiers)]).itemsDiscountMinor).toBe(400);
    expect(run(cart([line("a", 1000, 1)]), [promo(tiers)]).rejected[0]!.reason).toBe("NO_ELIGIBLE_ITEMS");
  });

  it("free shipping applies to the matching method only", () => {
    expect(run(cart([line("a", 1000)]), [promo([{ type: "free_shipping" }])]).shippingDiscountMinor).toBe(10000);
    const r = run(cart([line("a", 1000)]), [promo([{ type: "free_shipping", rateIds: ["express"] }])]);
    expect(r.shippingDiscountMinor).toBe(0);
    expect(r.rejected[0]!.reason).toBe("NO_ELIGIBLE_ITEMS");
  });

  it("skips items already on sale when the promotion doesn't combine with sale prices", () => {
    const r = run(cart([line("a", 1000, 1, { compareAtMinor: 1500 }), line("b", 1000)]), [
      promo([{ type: "percent_off", percent: 10, target: "items" }], { combinesWithSalePrices: false }),
    ]);
    expect(r.lines.find((l) => l.key === "a")!.discountMinor).toBe(0);
    expect(r.lines.find((l) => l.key === "b")!.discountMinor).toBe(100);
  });

  it("caps the total at maxDiscountMinor", () => {
    const r = run(cart([line("a", 10000), line("b", 10000)]), [promo([{ type: "percent_off", percent: 50, target: "items" }], { maxDiscountMinor: 3000 })]);
    expect(r.itemsDiscountMinor).toBe(3000);
  });
});

describe("conditions", () => {
  it("checks nested all/any groups and explains failures", () => {
    const conditions = {
      type: "all",
      conditions: [
        { type: "subtotal", min: 5000 },
        {
          type: "any",
          conditions: [
            { type: "customer", loggedIn: true },
            { type: "contains", filter: { tags: ["vip"] } },
          ],
        },
      ],
    };
    const p = () => promo([{ type: "percent_off", percent: 10, target: "order" }], { conditions });
    expect(run(cart([line("a", 4000)]), [p()]).rejected[0]).toMatchObject({ reason: "CONDITIONS_NOT_MET", detail: "subtotal must be at least 5000" });
    expect(run(cart([line("a", 6000)]), [p()]).rejected[0]!.reason).toBe("CONDITIONS_NOT_MET");
    expect(run(cart([line("a", 6000, 1, { tags: ["vip"] })]), [p()]).applied).toHaveLength(1);
    expect(
      run(cart([line("a", 6000)]), [p()], ctx({ customer: { loggedIn: true, groupId: null, segmentIds: [], isFirstOrder: false, known: true } })).applied,
    ).toHaveLength(1);
  });

  it("supports affiliate and segment conditions", () => {
    const p = promo([{ type: "percent_off", percent: 10, target: "order" }], { conditions: { type: "affiliate", attributed: true } });
    expect(run(cart([line("a", 1000)]), [p]).applied).toHaveLength(0);
    expect(run(cart([line("a", 1000)]), [p], ctx({ affiliate: { attributed: true, tierId: null } })).applied).toHaveLength(1);
  });

  it("rejects invalid stored rules instead of crashing", () => {
    expect(run(cart([line("a", 1000)]), [promo([{ type: "teleport" }])]).rejected[0]!.reason).toBe("INVALID_RULES");
  });
});

describe("eligibility and stacking", () => {
  it("rejects promotions outside their window, over their limits, or inactive", () => {
    const action = [{ type: "percent_off", percent: 10, target: "order" }];
    const r = run(
      cart([line("a", 1000)]),
      [
        promo(action, { startsAt: new Date("2026-11-01") }),
        promo(action, { endsAt: new Date("2026-10-01") }),
        promo(action, { usageLimit: 5, usageCount: 5 }),
        promo(action, { status: "DRAFT" }),
        promo(action, { perCustomerLimit: 1, id: "once" }),
      ],
      ctx({ customer: { loggedIn: true, groupId: null, segmentIds: [], isFirstOrder: false, known: true }, customerUsage: { once: 1 } }),
    );
    expect(r.rejected.map((x) => x.reason).sort()).toEqual(["CUSTOMER_LIMIT_REACHED", "EXPIRED", "INACTIVE", "NOT_STARTED", "USAGE_LIMIT_REACHED"]);
    expect(r.applied).toHaveLength(0);
  });

  it("compounds in priority order, honours stop-further and exclusivity groups", () => {
    const tenPct = [{ type: "percent_off", percent: 10, target: "order" }];
    const r = run(cart([line("a", 10000)]), [
      promo(tenPct, { priority: 10, exclusivityGroup: "site" }),
      promo(tenPct, { priority: 5, exclusivityGroup: "site" }),
      promo(tenPct, { priority: 1 }),
    ]);
    // 10% of 10000, then 10% of 9000
    expect(r.applied.map((a) => a.amountMinor)).toEqual([1000, 900]);
    expect(r.rejected[0]!.reason).toBe("EXCLUSIVE_GROUP");

    const stopped = run(cart([line("a", 10000)]), [promo(tenPct, { priority: 10, stopFurther: true }), promo(tenPct, { priority: 1 })]);
    expect(stopped.applied).toHaveLength(1);
    expect(stopped.rejected[0]!.reason).toBe("STOPPED_BY_HIGHER_PRIORITY");
  });

  it("runs automatic before code promotions in layered mode (D5)", () => {
    const auto = promo([{ type: "fixed_off", amountMinor: 1000, target: "order" }], { priority: 0, name: "auto" });
    const code = promo([{ type: "percent_off", percent: 50, target: "order" }], {
      priority: 100,
      type: "CODE",
      name: "code",
      code: { id: "c1", code: "HALF", usageLimit: null, usageCount: 0, isActive: true },
    });
    expect(run(cart([line("a", 10000)]), [code, auto], ctx(), "layers").applied.map((a) => a.name)).toEqual(["auto", "code"]);
    expect(run(cart([line("a", 10000)]), [code, auto], ctx(), "priority").applied.map((a) => a.name)).toEqual(["code", "auto"]);
  });
});

describe("allocate", () => {
  it("never gives more than the base and always sums exactly", () => {
    const lines = [line("a", 1), line("b", 1), line("c", 1)];
    const out = allocate(
      100,
      lines,
      new Map([
        ["a", 33],
        ["b", 33],
        ["c", 34],
      ]),
    );
    expect([...out.values()].reduce((s, v) => s + v, 0)).toBe(100);
    expect(
      [
        ...allocate(
          500,
          lines,
          new Map([
            ["a", 10],
            ["b", 10],
            ["c", 10],
          ]),
        ).values(),
      ].reduce((s, v) => s + v, 0),
    ).toBe(30);
  });
});
