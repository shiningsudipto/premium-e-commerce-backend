import { createHash } from "node:crypto";
import { z } from "zod";

// A/B testing (spec §5.1), pure: deterministic bucketing and result statistics.

export const variantsSchema = z
  .array(z.object({ key: z.string().regex(/^[a-z0-9_-]+$/), weight: z.number().int().min(0).max(100) }))
  .min(2)
  .max(6)
  .refine((v) => new Set(v.map((x) => x.key)).size === v.length, "variant keys must be unique")
  .refine((v) => v.reduce((s, x) => s + x.weight, 0) > 0, "weights must add up to more than 0");
export type Variant = z.infer<typeof variantsSchema>[number];

// 0–9999 bucket from a hash, so the same visitor always lands in the same place.
const bucket = (seed: string) => createHash("sha1").update(seed).digest().readUInt32BE(0) % 10_000;

// Returns the variant for a visitor, or null when they're outside the experiment's traffic.
export function assign(experimentKey: string, visitorId: string, variants: Variant[], trafficPercent: number): string | null {
  if (bucket(`${experimentKey}:traffic:${visitorId}`) >= trafficPercent * 100) return null;
  const total = variants.reduce((s, v) => s + v.weight, 0);
  let point = (bucket(`${experimentKey}:variant:${visitorId}`) / 10_000) * total;
  for (const v of variants) {
    if (point < v.weight) return v.key;
    point -= v.weight;
  }
  return variants.at(-1)!.key;
}

// Standard normal CDF (Abramowitz–Stegun approximation, error < 1e-7).
function normalCdf(z: number) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}

// Two-proportion z-test of a variant's conversion rate against control; two-sided p-value.
export function compareConversion(control: { visitors: number; conversions: number }, variant: { visitors: number; conversions: number }) {
  if (!control.visitors || !variant.visitors) return { lift: null, pValue: null };
  const p1 = control.conversions / control.visitors;
  const p2 = variant.conversions / variant.visitors;
  const pooled = (control.conversions + variant.conversions) / (control.visitors + variant.visitors);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / control.visitors + 1 / variant.visitors));
  const lift = p1 > 0 ? (p2 - p1) / p1 : null;
  if (se === 0) return { lift, pValue: null };
  const z = (p2 - p1) / se;
  return { lift, pValue: 2 * (1 - normalCdf(Math.abs(z))) };
}
