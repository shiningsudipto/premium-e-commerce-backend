import { z } from "zod";

// Workflow rules (spec §10.4), pure part: conditions over a "facts" object built from the
// triggering event (order, customer, affiliate), and the action schemas.

const value = z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]);

export const workflowCondition = z.object({
  // dot path into the facts, e.g. "order.totalMinor", "order.shippingCountry", "customer.orderCount"
  field: z.string().regex(/^[a-zA-Z]+(\.[a-zA-Z]+)*$/),
  op: z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "contains", "exists"]),
  value: value.optional(),
});

export const workflowConditions = z.union([
  z.object({}).strict(),
  z.object({ match: z.enum(["all", "any"]).default("all"), conditions: z.array(workflowCondition).min(1).max(20) }),
]);

export const workflowAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("tag_order"), tag: z.string().min(1).max(50) }),
  z.object({ type: z.literal("tag_customer"), tag: z.string().min(1).max(50) }),
  z.object({ type: z.literal("hold_order"), reason: z.string().min(1).max(200) }),
  z.object({ type: z.literal("add_order_note"), note: z.string().min(1).max(1000) }),
  z.object({ type: z.literal("notify"), to: z.array(z.email()).min(1).max(10), subject: z.string().min(1).max(200), message: z.string().min(1).max(5000) }),
  z.object({ type: z.literal("call_webhook"), url: z.url() }),
  z.object({ type: z.literal("suspend_affiliate"), reason: z.string().min(1).max(200) }),
  z.object({ type: z.literal("hold_affiliate_earnings"), reason: z.string().min(1).max(200) }),
]);
export const workflowActions = z.array(workflowAction).min(1).max(10);
export type WorkflowAction = z.infer<typeof workflowAction>;

export function readPath(facts: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((obj, key) => (obj && typeof obj === "object" ? (obj as Record<string, unknown>)[key] : undefined), facts);
}

export function checkCondition(facts: unknown, c: z.infer<typeof workflowCondition>): boolean {
  const actual = readPath(facts, c.field);
  const expected = c.value;
  const num = (v: unknown) => (typeof v === "number" ? v : Number(v));
  switch (c.op) {
    case "exists":
      return (actual !== undefined && actual !== null) === (expected ?? true);
    case "eq":
      return actual === expected;
    case "neq":
      return actual !== expected;
    case "gt":
      return num(actual) > num(expected);
    case "gte":
      return num(actual) >= num(expected);
    case "lt":
      return num(actual) < num(expected);
    case "lte":
      return num(actual) <= num(expected);
    case "in":
      return Array.isArray(expected) && expected.includes(actual as string | number);
    case "not_in":
      return Array.isArray(expected) && !expected.includes(actual as string | number);
    case "contains":
      return Array.isArray(actual)
        ? actual.includes(expected)
        : typeof actual === "string" && typeof expected === "string" && actual.toLowerCase().includes(expected.toLowerCase());
  }
}

export function matches(facts: unknown, conditions: z.infer<typeof workflowConditions>): boolean {
  if (!("conditions" in conditions)) return true;
  const results = conditions.conditions.map((c) => checkCondition(facts, c));
  return conditions.match === "any" ? results.some(Boolean) : results.every(Boolean);
}

// {{order.number}}-style placeholders in notify messages
export function interpolate(template: string, facts: unknown) {
  return template.replace(/\{\{\s*([a-zA-Z.]+)\s*\}\}/g, (_, path: string) => {
    const v = readPath(facts, path);
    return v === undefined || v === null ? "" : String(v);
  });
}
