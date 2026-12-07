import { z } from "zod";
import { settings, settingsRegistry } from "../../contracts/settings.js";
import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { clearFlagCache, flagTargeting, type FlagTargeting } from "../../core/flags.js";
import { writeEvent } from "../../core/outbox.js";
import { hasPermission } from "../../core/permissions.js";
import { clearSettingsCache } from "../../core/settings.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { currentTenantId, prisma } from "../../lib/prisma.js";

const SECRET_MASK = "••••••••";

type Scope = "global" | "channel" | "market";

const toScope = (s: string): Scope => s.toLowerCase() as Scope;

// Registry + stored values for the generated admin settings screens.
export async function listSettings(actor: Actor) {
  const rows = await prisma.setting.findMany();
  const canSeeSecrets = "permissions" in actor && hasPermission(actor.permissions, "settings.secrets.write");
  return Object.entries(settingsRegistry).map(([key, def]) => ({
    key,
    group: key.split(".")[0]!,
    description: def.description,
    scopes: def.scopes,
    permission: def.permission,
    secret: !!(def as { secret?: boolean }).secret,
    default: def.default,
    schema: z.toJSONSchema(def.schema, { unrepresentable: "any" }),
    values: rows
      .filter((r) => r.key === key)
      .map((r) => ({
        scope: toScope(r.scope),
        scopeId: r.scopeId || null,
        value: (def as { secret?: boolean }).secret && !canSeeSecrets ? SECRET_MASK : r.value,
        version: r.version,
        updatedAt: r.updatedAt,
      })),
  }));
}

function assertCanWrite(actor: Actor, key: string) {
  const def = settings.defOf(key);
  const perms = "permissions" in actor ? actor.permissions : [];
  if (!hasPermission(perms, def.permission)) throw new DomainError("FORBIDDEN", `Missing permission ${def.permission}`);
  if (def.secret && !hasPermission(perms, "settings.secrets.write")) {
    throw new DomainError("FORBIDDEN", "Missing permission settings.secrets.write");
  }
}

export async function setSetting(actor: Actor, input: { key: string; scope: Scope; scopeId?: string | null; value: unknown; version?: number }) {
  assertCanWrite(actor, input.key);
  const { value, scope } = settings.validate(input.key, input.scope, input.value);
  const scopeId = input.scope === "global" ? "" : (input.scopeId ?? "");
  if (input.scope !== "global" && !scopeId) throw new DomainError("BAD_REQUEST", "scopeId is required for channel/market scope");

  const row = await prisma.$transaction(async (tx) => {
    const where = { tenantId_key_scope_scopeId: { tenantId: currentTenantId(), key: input.key, scope, scopeId } };
    const before = await tx.setting.findUnique({ where });
    if (before && input.version !== undefined && before.version !== input.version) {
      throw new DomainError("VERSION_CONFLICT", "Setting was changed by someone else; reload");
    }
    const saved = before
      ? await tx.setting.update({ where, data: { value, version: { increment: 1 }, updatedBy: actor.id } })
      : await tx.setting.create({ data: { key: input.key, scope, scopeId, value, updatedBy: actor.id } });
    await recordAudit(tx, actor, {
      action: "setting.updated",
      entityType: "Setting",
      entityId: `${input.key}|${scope}|${scopeId}`,
      before: before?.value,
      after: saved.value,
    });
    await writeEvent(tx, "setting.updated", { key: input.key, scope: input.scope, scopeId }, actor);
    return saved;
  });
  clearSettingsCache();
  return { key: row.key, scope: input.scope, scopeId: scopeId || null, value: row.value, version: row.version };
}

// Removing the stored value reverts to the next scope up (or the default).
export async function resetSetting(actor: Actor, input: { key: string; scope: Scope; scopeId?: string | null }) {
  assertCanWrite(actor, input.key);
  const scope = input.scope.toUpperCase() as "GLOBAL" | "CHANNEL" | "MARKET";
  const scopeId = input.scope === "global" ? "" : (input.scopeId ?? "");
  await prisma.$transaction(async (tx) => {
    const before = await tx.setting.findUnique({
      where: { tenantId_key_scope_scopeId: { tenantId: currentTenantId(), key: input.key, scope, scopeId } },
    });
    if (!before) return;
    await tx.setting.delete({ where: { id: before.id } });
    await recordAudit(tx, actor, { action: "setting.reset", entityType: "Setting", entityId: `${input.key}|${scope}|${scopeId}`, before: before.value });
    await writeEvent(tx, "setting.updated", { key: input.key, scope: input.scope, scopeId }, actor);
  });
  clearSettingsCache();
}

// Export/import between environments (spec §10.1). Secrets are never exported.
export async function exportSettings() {
  const rows = await prisma.setting.findMany({ orderBy: [{ key: "asc" }, { scope: "asc" }] });
  return {
    exportedAt: new Date().toISOString(),
    settings: rows
      .filter((r) => !(settingsRegistry as Record<string, { secret?: boolean }>)[r.key]?.secret)
      .map((r) => ({ key: r.key, scope: toScope(r.scope), scopeId: r.scopeId || null, value: r.value })),
  };
}

export async function importSettings(actor: Actor, entries: Array<{ key: string; scope: Scope; scopeId?: string | null; value: unknown }>, dryRun: boolean) {
  const results = entries.map((e) => {
    try {
      assertCanWrite(actor, e.key);
      settings.validate(e.key, e.scope, e.value);
      return { key: e.key, scope: e.scope, scopeId: e.scopeId ?? null, ok: true as const };
    } catch (err) {
      return { key: e.key, scope: e.scope, scopeId: e.scopeId ?? null, ok: false as const, error: (err as Error).message };
    }
  });
  if (dryRun || results.some((r) => !r.ok)) return { applied: false, results };
  for (const e of entries) await setSetting(actor, e);
  return { applied: true, results };
}

// ── Feature flags ────────────────────────────────────────────────────────────

export const listFlags = () => prisma.featureFlag.findMany({ orderBy: { key: "asc" } });

export async function upsertFlag(
  actor: Actor,
  key: string,
  input: { description?: string; owner?: string | null; enabled?: boolean; killSwitch?: boolean; targeting?: FlagTargeting; version?: number },
) {
  const flag = await prisma.$transaction(async (tx) => {
    const tenantId = currentTenantId();
    const before = await tx.featureFlag.findUnique({ where: { tenantId_key: { tenantId, key } } });
    if (before && input.version !== undefined && before.version !== input.version) {
      throw new DomainError("VERSION_CONFLICT", "Flag was changed by someone else; reload");
    }
    if (!before && !input.description) throw new DomainError("BAD_REQUEST", "description is required for a new flag");
    const targeting = (input.targeting ? flagTargeting.parse(input.targeting) : undefined) as Prisma.InputJsonValue | undefined;
    const saved = before
      ? await tx.featureFlag.update({
          where: { id: before.id },
          data: {
            description: input.description,
            owner: input.owner,
            enabled: input.enabled,
            killSwitch: input.killSwitch,
            targeting,
            version: { increment: 1 },
          },
        })
      : await tx.featureFlag.create({
          data: {
            key,
            description: input.description!,
            owner: input.owner,
            enabled: input.enabled ?? false,
            killSwitch: input.killSwitch ?? false,
            targeting: targeting ?? {},
          },
        });
    await recordAudit(tx, actor, { action: "flag.updated", entityType: "FeatureFlag", entityId: key, before, after: saved });
    await writeEvent(tx, "flag.updated", { key }, actor);
    return saved;
  });
  clearFlagCache();
  return flag;
}

export async function getFlagOrThrow(key: string) {
  const flag = await prisma.featureFlag.findUnique({ where: { tenantId_key: { tenantId: currentTenantId(), key } } });
  if (!flag) throw notFound("Flag");
  return flag;
}
