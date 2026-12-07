import { createHash } from "node:crypto";
import { z } from "zod";
import { currentTenantId, prisma } from "../lib/prisma.js";
import type { Actor } from "./actor.js";
import { TtlCache } from "./cache.js";
import { DomainError } from "./errors.js";
import type { RequestContext } from "./request-context.js";

// Feature flags (spec §10.3). Stored in Postgres, cached in memory, cleared on `flag.updated`.
export const launchFlags = [
  "reviews",
  "qna",
  "loyalty",
  "gift_cards",
  "subscriptions",
  "b2b",
  "affiliates",
  "split_shipments",
  "cart_reservation",
  "social_proof",
  "live_chat",
  "ar_viewer",
  "appointments",
  "product_compare",
  "gift_registry",
  "popup_builder",
  "realtime_dashboard",
] as const;

export const flagTargeting = z.object({
  markets: z.array(z.string()).optional(),
  channels: z.array(z.string()).optional(),
  customerIds: z.array(z.string()).optional(),
  groups: z.array(z.string()).optional(),
  // 0–100; bucketed by actor id so a shopper keeps the same answer
  percentage: z.number().min(0).max(100).optional(),
});

export type FlagTargeting = z.infer<typeof flagTargeting>;
type FlagRow = { key: string; enabled: boolean; killSwitch: boolean; targeting: FlagTargeting };

const cache = new TtlCache<Map<string, FlagRow>>(30_000);

export function clearFlagCache() {
  cache.clear();
}

async function allFlags() {
  return cache.get(currentTenantId(), async () => {
    const rows = await prisma.featureFlag.findMany();
    return new Map(rows.map((r) => [r.key, { ...r, targeting: flagTargeting.catch({}).parse(r.targeting) } satisfies FlagRow]));
  });
}

export type FlagContext = { marketHandle?: string; channelHandle?: string; actor?: Actor };

function bucket(key: string, id: string): number {
  return createHash("sha1").update(`${key}:${id}`).digest().readUInt16BE(0) % 100;
}

// Pure evaluation, unit-tested separately from storage.
export function evaluateFlag(flag: FlagRow | undefined, ctx: FlagContext): boolean {
  if (!flag || flag.killSwitch || !flag.enabled) return false;
  const t = flag.targeting;
  if (t.markets?.length && !(ctx.marketHandle && t.markets.includes(ctx.marketHandle))) return false;
  if (t.channels?.length && !(ctx.channelHandle && t.channels.includes(ctx.channelHandle))) return false;
  const actor = ctx.actor;
  if (t.customerIds?.length && !(actor?.type === "customer" && t.customerIds.includes(actor.id))) return false;
  if (t.groups?.length && !(actor?.type === "customer" && actor.groupId && t.groups.includes(actor.groupId))) return false;
  if (t.percentage !== undefined && t.percentage < 100) {
    // anonymous traffic has no stable id, so partial rollouts exclude it
    if (!actor?.id) return false;
    return bucket(flag.key, actor.id) < t.percentage;
  }
  return true;
}

export async function isEnabled(key: string, ctx: FlagContext = {}): Promise<boolean> {
  return evaluateFlag((await allFlags()).get(key), ctx);
}

export async function evaluateAll(ctx: FlagContext): Promise<Record<string, boolean>> {
  const flags = await allFlags();
  return Object.fromEntries([...flags.values()].map((f) => [f.key, evaluateFlag(f, ctx)]));
}

export function flagContext(ctx: RequestContext | undefined, actor: Actor | undefined): FlagContext {
  return { marketHandle: ctx?.market?.handle, channelHandle: ctx?.channel?.handle, actor };
}

export async function requireFlag(key: string, ctx: RequestContext, actor: Actor | undefined) {
  if (!(await isEnabled(key, flagContext(ctx, actor)))) {
    throw new DomainError("FEATURE_DISABLED", `Feature ${key} is not enabled`);
  }
}
