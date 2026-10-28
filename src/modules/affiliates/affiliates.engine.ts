import { z } from "zod";

// Commission calculation (spec §7.4): pure, like the promotion engine.

export const commissionRule = z
  .object({
    type: z.enum(["percent", "fixed_per_item", "fixed_per_order"]),
    percent: z.number().min(0).max(100).optional(),
    amountMinor: z.number().int().min(0).optional(),
    appliesTo: z.enum(["all", "first_order", "returning"]).default("all"),
  })
  .refine(
    (r) => (r.type === "percent" ? r.percent !== undefined : r.amountMinor !== undefined),
    "percent rules need `percent`; fixed rules need `amountMinor`",
  );
export type CommissionRule = z.infer<typeof commissionRule>;

export const RULE_SCOPES = ["affiliate_product", "product", "category", "affiliate", "tier", "program"] as const;
export type RuleScope = (typeof RULE_SCOPES)[number];

export type RuleRow = {
  id: string;
  scope: RuleScope;
  scopeId: string;
  rule: CommissionRule;
  priority: number;
  version: number;
  activeFrom: Date | null;
  activeTo: Date | null;
};

export type CommissionLine = { orderLineId: string; productId: string; categoryIds: string[]; quantity: number; basisMinor: number };

export type CommissionContext = { affiliateId: string; tierId: string | null; isFirstOrder: boolean; now: Date };

export type CommissionEntry = {
  orderLineId: string | null;
  amountMinor: number;
  basisMinor: number;
  ruleId: string;
  ruleVersion: number;
  scope: RuleScope;
  rule: CommissionRule;
};

const applies = (r: RuleRow, ctx: CommissionContext) =>
  (!r.activeFrom || r.activeFrom <= ctx.now) &&
  (!r.activeTo || r.activeTo > ctx.now) &&
  (r.rule.appliesTo === "all" || (r.rule.appliesTo === "first_order") === ctx.isFirstOrder);

// Most specific rule wins: affiliate+product → product → category → affiliate → tier →
// program default. Within a scope the highest priority wins. A 0% rule is how a product is
// made ineligible (gift cards, for example).
export function resolveRule(line: CommissionLine, rules: RuleRow[], ctx: CommissionContext): RuleRow | null {
  const scopeIds: Record<RuleScope, string[]> = {
    affiliate_product: [`${ctx.affiliateId}:${line.productId}`],
    product: [line.productId],
    category: line.categoryIds,
    affiliate: [ctx.affiliateId],
    tier: ctx.tierId ? [ctx.tierId] : [],
    program: [""],
  };
  for (const scope of RULE_SCOPES) {
    const match = rules
      .filter((r) => r.scope === scope && scopeIds[scope].includes(r.scopeId) && applies(r, ctx))
      .sort((a, b) => b.priority - a.priority || b.version - a.version)[0];
    if (match) return match;
  }
  return null;
}

export function calculateCommission(lines: CommissionLine[], rules: RuleRow[], ctx: CommissionContext): { entries: CommissionEntry[]; totalMinor: number } {
  const entries: CommissionEntry[] = [];
  const perOrderRules = new Map<string, { rule: RuleRow; basis: number }>();
  for (const line of lines) {
    const r = resolveRule(line, rules, ctx);
    if (!r) continue;
    if (r.rule.type === "fixed_per_order") {
      // paid once per order, however many lines resolve to it
      const prev = perOrderRules.get(r.id);
      perOrderRules.set(r.id, { rule: r, basis: (prev?.basis ?? 0) + line.basisMinor });
      continue;
    }
    const amount = r.rule.type === "percent" ? Math.round((line.basisMinor * r.rule.percent!) / 100) : r.rule.amountMinor! * line.quantity;
    if (amount > 0) {
      entries.push({
        orderLineId: line.orderLineId,
        amountMinor: amount,
        basisMinor: line.basisMinor,
        ruleId: r.id,
        ruleVersion: r.version,
        scope: r.scope,
        rule: r.rule,
      });
    }
  }
  for (const { rule: r, basis } of perOrderRules.values()) {
    if (r.rule.amountMinor! > 0) {
      entries.push({
        orderLineId: null,
        amountMinor: r.rule.amountMinor!,
        basisMinor: basis,
        ruleId: r.id,
        ruleVersion: r.version,
        scope: r.scope,
        rule: r.rule,
      });
    }
  }
  return { entries, totalMinor: entries.reduce((s, e) => s + e.amountMinor, 0) };
}

// The share of each commission to reverse after a refund (spec §7.6: partial refunds reverse
// proportionally). Line refunds reverse those lines; an amount-only refund reverses the same
// fraction of every line.
export function reversalFractions(
  lines: Array<{ id: string; quantity: number }>,
  refund: { lines: Array<{ orderLineId: string; quantity: number }>; amountMinor: number; orderTotalMinor: number },
): Map<string | null, number> {
  const out = new Map<string | null, number>();
  if (refund.lines.length) {
    for (const r of refund.lines) {
      const line = lines.find((l) => l.id === r.orderLineId);
      if (line) out.set(line.id, Math.min(1, r.quantity / line.quantity));
    }
    return out;
  }
  const fraction = refund.orderTotalMinor > 0 ? Math.min(1, refund.amountMinor / refund.orderTotalMinor) : 0;
  for (const l of lines) out.set(l.id, fraction);
  out.set(null, fraction);
  return out;
}
