import { z } from "zod";
import type { Prisma, SettingScope } from "../generated/prisma/client.js";
import { currentTenantId, prisma } from "../lib/prisma.js";
import { TtlCache } from "./cache.js";
import { DomainError } from "./errors.js";

// Settings registry (spec §10.1): every setting is declared in code with its schema,
// default, allowed scopes and the permission needed to change it.
export type SettingDef<T extends z.ZodType = z.ZodType> = {
  schema: T;
  default: z.output<T>;
  scopes: Array<"global" | "channel" | "market">;
  permission: string;
  description: string;
  secret?: boolean;
};

export function defineSettings<T extends Record<string, SettingDef<any>>>(defs: T): T {
  return defs;
}

export type ScopeContext = { marketId?: string; channelId?: string };

const scopeKey: Record<"global" | "channel" | "market", SettingScope> = {
  global: "GLOBAL",
  channel: "CHANNEL",
  market: "MARKET",
};

const cache = new TtlCache<Map<string, unknown>>(60_000);

export function clearSettingsCache() {
  cache.clear();
}

// All stored values keyed "key|SCOPE|scopeId"; the table stays small (one row per override).
async function storedValues(): Promise<Map<string, unknown>> {
  return cache.get(currentTenantId(), async () => {
    const rows = await prisma.setting.findMany();
    return new Map(rows.map((r) => [`${r.key}|${r.scope}|${r.scopeId}`, r.value]));
  });
}

export function createSettings<R extends Record<string, SettingDef<any>>>(registry: R) {
  type Key = keyof R & string;
  type Value<K extends Key> = z.output<R[K]["schema"]>;

  const defOf = (key: string): SettingDef => {
    const def = registry[key];
    if (!def) throw new DomainError("NOT_FOUND", `Unknown setting ${key}`);
    return def;
  };

  // Resolution: market → channel → global → default (most specific wins).
  async function get<K extends Key>(key: K, scope: ScopeContext = {}): Promise<Value<K>> {
    const def = defOf(key);
    const values = await storedValues();
    const candidates = [
      scope.marketId && def.scopes.includes("market") ? `${key}|MARKET|${scope.marketId}` : null,
      scope.channelId && def.scopes.includes("channel") ? `${key}|CHANNEL|${scope.channelId}` : null,
      `${key}|GLOBAL|`,
    ];
    for (const c of candidates) {
      if (c && values.has(c)) {
        const parsed = def.schema.safeParse(values.get(c));
        // a stored value that no longer matches the schema falls back to the default
        if (parsed.success) return parsed.data as Value<K>;
      }
    }
    return def.default as Value<K>;
  }

  function validate(key: string, scope: "global" | "channel" | "market", value: unknown) {
    const def = defOf(key);
    if (!def.scopes.includes(scope)) {
      throw new DomainError("BAD_REQUEST", `Setting ${key} cannot be set at ${scope} scope`);
    }
    const parsed = def.schema.safeParse(value);
    if (!parsed.success) {
      throw new DomainError("VALIDATION_FAILED", `Invalid value for ${key}`, z.flattenError(parsed.error));
    }
    return { def, value: parsed.data as Prisma.InputJsonValue, scope: scopeKey[scope] };
  }

  return { registry, get, validate, defOf };
}
