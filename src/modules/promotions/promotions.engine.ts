import { z } from "zod";

// Promotion engine (spec §8.3): a pure function with no DB access, so it is fully
// unit-testable and the simulator runs exactly what checkout runs. Condition and action
// types live in registries below; adding a type = a schema + an entry.

// ── Schemas ──────────────────────────────────────────────────────────────────

export const itemFilter = z
  .object({
    productIds: z.array(z.string()).optional(),
    variantIds: z.array(z.string()).optional(),
    collectionIds: z.array(z.string()).optional(),
    categoryIds: z.array(z.string()).optional(),
    tags: z.array(z.string()).optional(),
    vendors: z.array(z.string()).optional(),
  })
  .default({});
export type ItemFilter = z.infer<typeof itemFilter>;

const range = { min: z.number().optional(), max: z.number().optional() };

export type Condition =
  | { type: "all" | "any"; conditions: Condition[] }
  | { type: "subtotal" | "item_count" | "weight"; min?: number; max?: number }
  | { type: "contains"; filter: ItemFilter; minQuantity?: number; minAmountMinor?: number }
  | { type: "customer"; loggedIn?: boolean; groupIds?: string[]; segmentIds?: string[]; firstOrder?: boolean }
  | { type: "currency" | "country" | "channel"; in: string[] }
  | { type: "shipping_method"; rateIds: string[] }
  | { type: "affiliate"; attributed: boolean; tierIds?: string[] };

export const condition: z.ZodType<Condition> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.object({ type: z.enum(["all", "any"]), conditions: z.array(condition).max(50) }),
    z.object({ type: z.enum(["subtotal", "item_count", "weight"]), ...range }),
    z.object({ type: z.literal("contains"), filter: itemFilter, minQuantity: z.number().int().min(1).optional(), minAmountMinor: z.number().int().optional() }),
    z.object({
      type: z.literal("customer"),
      loggedIn: z.boolean().optional(),
      groupIds: z.array(z.string()).optional(),
      segmentIds: z.array(z.string()).optional(),
      firstOrder: z.boolean().optional(),
    }),
    z.object({ type: z.enum(["currency", "country", "channel"]), in: z.array(z.string()).min(1) }),
    z.object({ type: z.literal("shipping_method"), rateIds: z.array(z.string()).min(1) }),
    z.object({ type: z.literal("affiliate"), attributed: z.boolean(), tierIds: z.array(z.string()).optional() }),
  ]),
) as z.ZodType<Condition>;

// Stored root: an empty object means "no conditions".
export const rootConditions = z.union([z.object({}).strict(), condition]);

const target = z.enum(["order", "items", "cheapest", "most_expensive"]);

export const action = z.discriminatedUnion("type", [
  z.object({ type: z.literal("percent_off"), percent: z.number().gt(0).max(100), target, filter: itemFilter }),
  z.object({
    type: z.literal("fixed_off"),
    amountMinor: z.number().int().positive(),
    target,
    filter: itemFilter,
    // items target: amount per unit instead of once across the items
    perItem: z.boolean().default(false),
  }),
  z.object({
    type: z.literal("bogo"),
    buy: z.object({ quantity: z.number().int().min(1), filter: itemFilter }),
    get: z.object({ quantity: z.number().int().min(1), filter: itemFilter, percent: z.number().gt(0).max(100).default(100) }),
    maxApplications: z.number().int().min(1).optional(),
  }),
  z.object({
    type: z.literal("tiered"),
    basis: z.enum(["subtotal", "quantity"]),
    filter: itemFilter,
    tiers: z
      .array(z.object({ threshold: z.number().min(0), percent: z.number().gt(0).max(100).optional(), amountMinor: z.number().int().positive().optional() }))
      .min(1),
  }),
  z.object({ type: z.literal("free_shipping"), rateIds: z.array(z.string()).optional(), maxShippingMinor: z.number().int().positive().optional() }),
]);
export type Action = z.infer<typeof action>;
export const actions = z.array(action).min(1).max(10);

// ── Inputs and outputs ───────────────────────────────────────────────────────

export type EngineLine = {
  key: string;
  variantId: string;
  productId: string;
  quantity: number;
  unitPriceMinor: number;
  compareAtMinor: number | null;
  categoryIds: string[];
  collectionIds: string[];
  tags: string[];
  vendor: string | null;
  weightGrams: number;
};

export type EngineCart = {
  lines: EngineLine[];
  currency: string;
  country: string | null;
  channelId: string;
  shippingRateId: string | null;
  shippingMinor: number;
};

export type EngineContext = {
  now: Date;
  customer: { loggedIn: boolean; groupId: string | null; segmentIds: string[]; isFirstOrder: boolean; known: boolean };
  affiliate: { attributed: boolean; tierId: string | null };
  // redemptions so far by this customer/email, per promotion (only when the shopper is known)
  customerUsage: Record<string, number>;
};

export type EnginePromotion = {
  id: string;
  name: string;
  type: "AUTOMATIC" | "CODE";
  status: "DRAFT" | "ACTIVE" | "ARCHIVED";
  priority: number;
  stopFurther: boolean;
  exclusivityGroup: string | null;
  combinesWithSalePrices: boolean;
  conditions: unknown;
  actions: unknown;
  startsAt: Date | null;
  endsAt: Date | null;
  usageLimit: number | null;
  usageCount: number;
  perCustomerLimit: number | null;
  maxDiscountMinor: number | null;
  // set for code promotions: the code the shopper entered
  code?: { id: string; code: string; usageLimit: number | null; usageCount: number; isActive: boolean };
};

export type RejectReason =
  | "INACTIVE"
  | "NOT_STARTED"
  | "EXPIRED"
  | "USAGE_LIMIT_REACHED"
  | "CUSTOMER_LIMIT_REACHED"
  | "CONDITIONS_NOT_MET"
  | "NO_ELIGIBLE_ITEMS"
  | "EXCLUSIVE_GROUP"
  | "STOPPED_BY_HIGHER_PRIORITY"
  | "INVALID_RULES";

export type Applied = {
  promotionId: string;
  name: string;
  code: string | null;
  codeId: string | null;
  itemsMinor: number;
  shippingMinor: number;
  amountMinor: number;
};

export type Rejected = { promotionId: string; name: string; code: string | null; reason: RejectReason; detail?: string };

export type EngineResult = {
  lines: Array<{ key: string; discountMinor: number; allocations: Array<{ promotionId: string; amountMinor: number }> }>;
  itemsDiscountMinor: number;
  shippingDiscountMinor: number;
  totalDiscountMinor: number;
  applied: Applied[];
  rejected: Rejected[];
};

// ── Conditions ───────────────────────────────────────────────────────────────

const lineTotal = (l: EngineLine) => l.unitPriceMinor * l.quantity;

export function matchesFilter(line: EngineLine, f: ItemFilter): boolean {
  const any = (list: string[] | undefined, values: (string | null)[]) => !list?.length || values.some((v) => v !== null && list.includes(v));
  return (
    any(f.productIds, [line.productId]) &&
    any(f.variantIds, [line.variantId]) &&
    any(f.collectionIds, line.collectionIds) &&
    any(f.categoryIds, line.categoryIds) &&
    any(f.tags, line.tags) &&
    any(f.vendors, [line.vendor])
  );
}

type Check = { ok: true } | { ok: false; detail: string };
const pass: Check = { ok: true };
const fail = (detail: string): Check => ({ ok: false, detail });

function inRange(value: number, c: { min?: number; max?: number }, label: string): Check {
  if (c.min !== undefined && value < c.min) return fail(`${label} must be at least ${c.min}`);
  if (c.max !== undefined && value > c.max) return fail(`${label} must be at most ${c.max}`);
  return pass;
}

type ConditionHandler = (c: any, cart: EngineCart, ctx: EngineContext) => Check;

// Condition registry (extension point, spec §11.5).
export const conditionHandlers: Record<string, ConditionHandler> = {
  all: (c: { conditions: Condition[] }, cart, ctx) => {
    for (const child of c.conditions) {
      const r = checkCondition(child, cart, ctx);
      if (!r.ok) return r;
    }
    return pass;
  },
  any: (c: { conditions: Condition[] }, cart, ctx) => {
    if (!c.conditions.length) return pass;
    const results = c.conditions.map((child) => checkCondition(child, cart, ctx));
    return results.some((r) => r.ok) ? pass : fail(results.map((r) => (r.ok ? "" : r.detail)).join(" or "));
  },
  subtotal: (c, cart) =>
    inRange(
      cart.lines.reduce((s, l) => s + lineTotal(l), 0),
      c,
      "subtotal",
    ),
  item_count: (c, cart) =>
    inRange(
      cart.lines.reduce((s, l) => s + l.quantity, 0),
      c,
      "item count",
    ),
  weight: (c, cart) =>
    inRange(
      cart.lines.reduce((s, l) => s + l.weightGrams * l.quantity, 0),
      c,
      "weight",
    ),
  contains: (c: { filter: ItemFilter; minQuantity?: number; minAmountMinor?: number }, cart) => {
    const lines = cart.lines.filter((l) => matchesFilter(l, c.filter));
    const qty = lines.reduce((s, l) => s + l.quantity, 0);
    if (qty < (c.minQuantity ?? 1)) return fail(`needs ${c.minQuantity ?? 1} qualifying item(s)`);
    if (c.minAmountMinor !== undefined && lines.reduce((s, l) => s + lineTotal(l), 0) < c.minAmountMinor) {
      return fail(`qualifying items must total at least ${c.minAmountMinor}`);
    }
    return pass;
  },
  customer: (c: { loggedIn?: boolean; groupIds?: string[]; segmentIds?: string[]; firstOrder?: boolean }, _cart, ctx) => {
    if (c.loggedIn !== undefined && ctx.customer.loggedIn !== c.loggedIn) return fail(c.loggedIn ? "sign in required" : "guests only");
    if (c.groupIds?.length && !(ctx.customer.groupId && c.groupIds.includes(ctx.customer.groupId))) return fail("customer group not eligible");
    if (c.segmentIds?.length && !ctx.customer.segmentIds.some((s) => c.segmentIds!.includes(s))) return fail("customer segment not eligible");
    if (c.firstOrder !== undefined && ctx.customer.isFirstOrder !== c.firstOrder) return fail(c.firstOrder ? "first order only" : "returning customers only");
    return pass;
  },
  currency: (c: { in: string[] }, cart) => (c.in.includes(cart.currency) ? pass : fail("currency not eligible")),
  country: (c: { in: string[] }, cart) =>
    cart.country && c.in.map((x) => x.toUpperCase()).includes(cart.country.toUpperCase()) ? pass : fail("shipping country not eligible"),
  channel: (c: { in: string[] }, cart) => (c.in.includes(cart.channelId) ? pass : fail("channel not eligible")),
  shipping_method: (c: { rateIds: string[] }, cart) =>
    cart.shippingRateId && c.rateIds.includes(cart.shippingRateId) ? pass : fail("shipping method not eligible"),
  affiliate: (c: { attributed: boolean; tierIds?: string[] }, _cart, ctx) => {
    if (ctx.affiliate.attributed !== c.attributed) return fail(c.attributed ? "affiliate referral required" : "not for referred orders");
    if (c.tierIds?.length && !(ctx.affiliate.tierId && c.tierIds.includes(ctx.affiliate.tierId))) return fail("affiliate tier not eligible");
    return pass;
  },
};

export function checkCondition(c: Condition, cart: EngineCart, ctx: EngineContext): Check {
  const handler = conditionHandlers[c.type];
  return handler ? handler(c, cart, ctx) : fail(`unknown condition ${c.type}`);
}

// ── Actions ──────────────────────────────────────────────────────────────────

type Remaining = Map<string, number>;
type Discounts = Map<string, number>;
type ActionInput = { cart: EngineCart; eligible: EngineLine[]; remaining: Remaining };
type ActionResult = { items: Discounts; shippingMinor: number };

const add = (m: Discounts, key: string, amount: number) => m.set(key, (m.get(key) ?? 0) + amount);

// Spreads `amount` across lines proportionally to their remaining value; the rounding
// remainder goes to the largest line so the parts always add up exactly.
export function allocate(amount: number, lines: EngineLine[], remaining: Remaining): Discounts {
  const out: Discounts = new Map();
  const base = lines.reduce((s, l) => s + (remaining.get(l.key) ?? 0), 0);
  if (base <= 0 || amount <= 0) return out;
  const capped = Math.min(Math.round(amount), base);
  let given = 0;
  for (const l of lines) {
    const share = Math.floor((capped * (remaining.get(l.key) ?? 0)) / base);
    out.set(l.key, share);
    given += share;
  }
  const largest = [...lines].sort((a, b) => (remaining.get(b.key) ?? 0) - (remaining.get(a.key) ?? 0))[0]!;
  out.set(largest.key, (out.get(largest.key) ?? 0) + capped - given);
  return out;
}

type Unit = { key: string; price: number };

function units(lines: EngineLine[], remaining: Remaining): Unit[] {
  return lines.flatMap((l) => {
    const price = (remaining.get(l.key) ?? 0) / l.quantity;
    return Array.from({ length: l.quantity }, () => ({ key: l.key, price }));
  });
}

function unitDiscount(unit: Unit, a: { type: string; percent?: number; amountMinor?: number }) {
  return a.type === "percent_off" ? Math.round((unit.price * a.percent!) / 100) : Math.min(a.amountMinor!, Math.round(unit.price));
}

type ActionHandler = (a: any, input: ActionInput) => ActionResult;

function percentOrFixed(
  a: { type: "percent_off" | "fixed_off"; percent?: number; amountMinor?: number; perItem?: boolean; target: string },
  { eligible, remaining }: ActionInput,
): ActionResult {
  const items: Discounts = new Map();
  if (a.target === "cheapest" || a.target === "most_expensive") {
    const sorted = units(eligible, remaining).sort((x, y) => (a.target === "cheapest" ? x.price - y.price : y.price - x.price));
    if (sorted[0]) add(items, sorted[0].key, unitDiscount(sorted[0], a));
    return { items, shippingMinor: 0 };
  }
  if (a.type === "percent_off" && a.target === "order") {
    // one percentage of the total, then allocated, so rounding happens once
    const base = eligible.reduce((s, l) => s + (remaining.get(l.key) ?? 0), 0);
    return { items: allocate(Math.round((base * a.percent!) / 100), eligible, remaining), shippingMinor: 0 };
  }
  if (a.type === "percent_off") {
    for (const l of eligible) add(items, l.key, Math.round(((remaining.get(l.key) ?? 0) * a.percent!) / 100));
    return { items, shippingMinor: 0 };
  }
  if (a.target === "items" && a.perItem) {
    for (const l of eligible) add(items, l.key, Math.min(a.amountMinor! * l.quantity, remaining.get(l.key) ?? 0));
    return { items, shippingMinor: 0 };
  }
  return { items: allocate(a.amountMinor!, eligible, remaining), shippingMinor: 0 };
}

export const actionHandlers: Record<string, ActionHandler> = {
  percent_off: percentOrFixed,
  fixed_off: percentOrFixed,
  bogo: (
    a: { buy: { quantity: number; filter: ItemFilter }; get: { quantity: number; filter: ItemFilter; percent: number }; maxApplications?: number },
    { cart, remaining, eligible },
  ) => {
    const items: Discounts = new Map();
    const eligibleKeys = new Set(eligible.map((l) => l.key));
    const all = units(
      cart.lines.filter((l) => eligibleKeys.has(l.key)),
      remaining,
    ).map((u, i) => ({ ...u, id: i, line: cart.lines.find((l) => l.key === u.key)! }));
    const used = new Set<number>();
    let applications = 0;
    while (!a.maxApplications || applications < a.maxApplications) {
      // buy the most expensive qualifying units, get the cheapest qualifying ones
      const buy = all
        .filter((u) => !used.has(u.id) && matchesFilter(u.line, a.buy.filter))
        .sort((x, y) => y.price - x.price)
        .slice(0, a.buy.quantity);
      if (buy.length < a.buy.quantity) break;
      const buyIds = new Set(buy.map((u) => u.id));
      const get = all
        .filter((u) => !used.has(u.id) && !buyIds.has(u.id) && matchesFilter(u.line, a.get.filter))
        .sort((x, y) => x.price - y.price)
        .slice(0, a.get.quantity);
      if (get.length < a.get.quantity) break;
      for (const u of [...buy, ...get]) used.add(u.id);
      for (const u of get) add(items, u.key, Math.round((u.price * a.get.percent) / 100));
      applications++;
    }
    return { items, shippingMinor: 0 };
  },
  tiered: (a: { basis: "subtotal" | "quantity"; tiers: Array<{ threshold: number; percent?: number; amountMinor?: number }> }, { eligible, remaining }) => {
    const basis = a.basis === "subtotal" ? eligible.reduce((s, l) => s + (remaining.get(l.key) ?? 0), 0) : eligible.reduce((s, l) => s + l.quantity, 0);
    const tier = [...a.tiers].sort((x, y) => y.threshold - x.threshold).find((t) => basis >= t.threshold);
    if (!tier) return { items: new Map(), shippingMinor: 0 };
    const base = eligible.reduce((s, l) => s + (remaining.get(l.key) ?? 0), 0);
    const amount = tier.percent !== undefined ? Math.round((base * tier.percent) / 100) : (tier.amountMinor ?? 0);
    return { items: allocate(amount, eligible, remaining), shippingMinor: 0 };
  },
  free_shipping: (a: { rateIds?: string[]; maxShippingMinor?: number }, { cart }) => {
    if (!cart.shippingRateId || (a.rateIds?.length && !a.rateIds.includes(cart.shippingRateId))) return { items: new Map(), shippingMinor: 0 };
    return { items: new Map(), shippingMinor: Math.min(cart.shippingMinor, a.maxShippingMinor ?? Number.POSITIVE_INFINITY) };
  },
};

// bogo and free_shipping carry their own item rules; the others narrow by `filter`
const filterOf = (a: Action): ItemFilter => ("filter" in a ? a.filter : {});

// ── Evaluation ───────────────────────────────────────────────────────────────

export function orderPromotions(promotions: EnginePromotion[], mode: "layers" | "priority"): EnginePromotion[] {
  const layer = (p: EnginePromotion) => (mode === "layers" ? (p.type === "AUTOMATIC" ? 0 : 1) : 0);
  return [...promotions].sort((a, b) => layer(a) - layer(b) || b.priority - a.priority || a.id.localeCompare(b.id));
}

export function evaluate(
  cart: EngineCart,
  promotions: EnginePromotion[],
  ctx: EngineContext,
  options: { mode: "layers" | "priority"; includeInactive?: boolean },
): EngineResult {
  const remaining: Remaining = new Map(cart.lines.map((l) => [l.key, lineTotal(l)]));
  let shippingRemaining = cart.shippingMinor;
  const allocations = new Map<string, Array<{ promotionId: string; amountMinor: number }>>();
  const applied: Applied[] = [];
  const rejected: Rejected[] = [];
  const groupsUsed = new Set<string>();
  let stopped = false;

  for (const p of orderPromotions(promotions, options.mode)) {
    const reject = (reason: RejectReason, detail?: string) => rejected.push({ promotionId: p.id, name: p.name, code: p.code?.code ?? null, reason, detail });

    if (stopped) {
      reject("STOPPED_BY_HIGHER_PRIORITY");
      continue;
    }
    if (p.status !== "ACTIVE" && !options.includeInactive) {
      reject("INACTIVE");
      continue;
    }
    if (p.code && !p.code.isActive) {
      reject("INACTIVE", "code disabled");
      continue;
    }
    if (p.startsAt && p.startsAt > ctx.now) {
      reject("NOT_STARTED");
      continue;
    }
    if (p.endsAt && p.endsAt <= ctx.now) {
      reject("EXPIRED");
      continue;
    }
    if ((p.usageLimit !== null && p.usageCount >= p.usageLimit) || (p.code?.usageLimit != null && p.code.usageCount >= p.code.usageLimit)) {
      reject("USAGE_LIMIT_REACHED");
      continue;
    }
    if (p.perCustomerLimit !== null && ctx.customer.known && (ctx.customerUsage[p.id] ?? 0) >= p.perCustomerLimit) {
      reject("CUSTOMER_LIMIT_REACHED");
      continue;
    }
    if (p.exclusivityGroup && groupsUsed.has(p.exclusivityGroup)) {
      reject("EXCLUSIVE_GROUP", p.exclusivityGroup);
      continue;
    }

    const parsedConditions = rootConditions.safeParse(p.conditions ?? {});
    const parsedActions = actions.safeParse(p.actions);
    if (!parsedConditions.success || !parsedActions.success) {
      reject("INVALID_RULES");
      continue;
    }
    if ("type" in parsedConditions.data) {
      const check = checkCondition(parsedConditions.data as Condition, cart, ctx);
      if (!check.ok) {
        reject("CONDITIONS_NOT_MET", check.detail);
        continue;
      }
    }

    const items: Discounts = new Map();
    let shipping = 0;
    for (const a of parsedActions.data) {
      const filter = filterOf(a);
      const eligible = cart.lines.filter(
        (l) =>
          (remaining.get(l.key) ?? 0) > 0 &&
          matchesFilter(l, filter) &&
          (p.combinesWithSalePrices || !(l.compareAtMinor && l.compareAtMinor > l.unitPriceMinor)),
      );
      // later actions of the same promotion see what earlier ones left
      const view: Remaining = new Map([...remaining].map(([k, v]) => [k, v - (items.get(k) ?? 0)]));
      const result = actionHandlers[a.type]!(a, { cart, eligible, remaining: view });
      for (const [k, v] of result.items) add(items, k, Math.max(0, Math.min(v, view.get(k) ?? 0)));
      shipping += result.shippingMinor;
    }
    shipping = Math.min(shipping, shippingRemaining);

    // cap at maxDiscountMinor, items first
    let itemsTotal = [...items.values()].reduce((s, v) => s + v, 0);
    if (p.maxDiscountMinor !== null && itemsTotal + shipping > p.maxDiscountMinor) {
      const itemCap = Math.max(0, p.maxDiscountMinor - shipping);
      if (itemsTotal > itemCap) {
        const scaled = allocate(
          itemCap,
          cart.lines.filter((l) => (items.get(l.key) ?? 0) > 0),
          items,
        );
        items.clear();
        for (const [k, v] of scaled) items.set(k, v);
        itemsTotal = itemCap;
      }
      shipping = Math.min(shipping, p.maxDiscountMinor - itemsTotal);
    }

    if (itemsTotal + shipping <= 0) {
      reject("NO_ELIGIBLE_ITEMS");
      continue;
    }

    for (const [k, v] of items) {
      if (v <= 0) continue;
      remaining.set(k, (remaining.get(k) ?? 0) - v);
      allocations.set(k, [...(allocations.get(k) ?? []), { promotionId: p.id, amountMinor: v }]);
    }
    shippingRemaining -= shipping;
    applied.push({
      promotionId: p.id,
      name: p.name,
      code: p.code?.code ?? null,
      codeId: p.code?.id ?? null,
      itemsMinor: itemsTotal,
      shippingMinor: shipping,
      amountMinor: itemsTotal + shipping,
    });
    if (p.exclusivityGroup) groupsUsed.add(p.exclusivityGroup);
    if (p.stopFurther) stopped = true;
  }

  const lines = cart.lines.map((l) => {
    const allocs = allocations.get(l.key) ?? [];
    return { key: l.key, discountMinor: allocs.reduce((s, a) => s + a.amountMinor, 0), allocations: allocs };
  });
  const itemsDiscountMinor = lines.reduce((s, l) => s + l.discountMinor, 0);
  const shippingDiscountMinor = cart.shippingMinor - shippingRemaining;
  return { lines, itemsDiscountMinor, shippingDiscountMinor, totalDiscountMinor: itemsDiscountMinor + shippingDiscountMinor, applied, rejected };
}
