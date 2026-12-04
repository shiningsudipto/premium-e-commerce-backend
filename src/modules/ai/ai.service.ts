import {
  geminiGenerate,
  geminiModels,
  TOKENHARBOR_DEFAULT_MODEL,
  tokenharborGenerate,
  tokenharborModels,
  type AiRequest,
  type GeminiModel,
} from "../../adapters/ai.js";
import { env } from "../../config/env.js";
import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { decryptSecret, encryptSecret } from "../../core/crypto.js";
import { DomainError, notFound } from "../../core/errors.js";
import { logger } from "../../core/logger.js";
import { prisma } from "../../lib/prisma.js";

// AI keys and generation (admin → Integrations → AI). Staff add several Gemini keys; each is
// checked with Google, encrypted with APP_ENCRYPTION_KEY and never returned (only its last 4
// characters). A request tries the keys in turn, recently rate-limited ones last, so when one
// key runs out of quota the next one is used. GEMINI_API_KEY in the environment is the last
// resort when no keys were added.

export type AiProvider = "gemini" | "tokenharbor";
const PROVIDERS: AiProvider[] = ["gemini", "tokenharbor"];
const QUOTA_COOLDOWN_MS = 60 * 60_000;
// the first model gets less time: when it's overloaded it tends to hang rather than refuse
const TIMEOUT_MS = { first: 15_000, last: 25_000 };

export type AiKeyView = {
  id: string;
  provider: string;
  name: string;
  last4: string;
  lastUsedAt: Date | null;
  lastError: string | null;
  lastErrorAt: Date | null;
  createdAt: Date;
};

const view = (k: AiKeyView): AiKeyView => ({
  id: k.id,
  provider: k.provider,
  name: k.name,
  last4: k.last4,
  lastUsedAt: k.lastUsedAt,
  lastError: k.lastError,
  lastErrorAt: k.lastErrorAt,
  createdAt: k.createdAt,
});

export async function listKeys() {
  const keys = await prisma.aiKey.findMany({ where: { provider: { in: PROVIDERS } }, orderBy: { createdAt: "asc" } });
  return {
    keys: keys.map(view),
    // a key in the environment still works when none were added here
    envKey: Boolean(env.GEMINI_API_KEY),
    defaultModel: env.GEMINI_MODEL,
    fallbackModel: env.GEMINI_FALLBACK_MODEL,
  };
}

export async function addKey(actor: Actor, input: { name: string; key: string; provider?: AiProvider }) {
  const key = input.key.trim();
  const provider: AiProvider = input.provider === "tokenharbor" ? "tokenharbor" : "gemini";
  // checked with the provider first, so a mistyped key never gets saved
  if (provider === "tokenharbor") {
    await tokenharborModels(key);
  } else {
    await geminiModels(key);
  }
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.aiKey.create({
      data: { provider, name: input.name.trim(), encryptedKey: encryptSecret(key), last4: key.slice(-4), createdById: actor.id },
    });
    await recordAudit(tx, actor, { action: "ai_key.created", entityType: "AiKey", entityId: created.id, after: { provider, name: created.name, last4: created.last4 } });
    return created;
  });
  modelCache = null;
  return view(row);
}

export async function removeKey(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const row = await tx.aiKey.findUnique({ where: { id } });
    if (!row) throw notFound("AI key");
    await tx.aiKey.delete({ where: { id } });
    await recordAudit(tx, actor, { action: "ai_key.deleted", entityType: "AiKey", entityId: id, before: { name: row.name, last4: row.last4 } });
  });
  modelCache = null;
}

type UsableKey = { id: string | null; provider: AiProvider; name: string; key: string };

// The keys to try, in order: ones that worked or haven't failed lately first, ones that hit
// their quota within the last hour last; the environment key at the very end.
async function usableKeys(): Promise<UsableKey[]> {
  const rows = await prisma.aiKey.findMany({ where: { provider: { in: PROVIDERS } }, orderBy: { createdAt: "asc" } });
  const now = Date.now();
  const cooling = (r: (typeof rows)[number]) => !!r.lastErrorAt && now - r.lastErrorAt.getTime() < QUOTA_COOLDOWN_MS;
  const ordered = [...rows.filter((r) => !cooling(r)), ...rows.filter(cooling)];
  const keys: UsableKey[] = [];
  for (const r of ordered) {
    try {
      const provider: AiProvider = r.provider === "tokenharbor" ? "tokenharbor" : "gemini";
      keys.push({ id: r.id, provider, name: r.name, key: decryptSecret(r.encryptedKey) });
    } catch {
      // encrypted with another APP_ENCRYPTION_KEY: unusable until added again
      logger.warn({ keyId: r.id }, "AI key can't be decrypted");
    }
  }
  if (env.GEMINI_API_KEY) keys.push({ id: null, provider: "gemini", name: "environment", key: env.GEMINI_API_KEY });
  return keys;
}

async function noteKey(id: string | null, error: string | null) {
  if (!id) return;
  await prisma.aiKey
    .update({
      where: { id },
      data: error ? { lastError: error, lastErrorAt: new Date() } : { lastUsedAt: new Date(), lastError: null, lastErrorAt: null },
    })
    .catch(() => {});
}

const MODEL_ID = /^[a-z0-9][a-z0-9._:/-]{1,100}$/i;
const isGeminiModel = (m: string) => /^gemini-/i.test(m);

// One generation: tries matching provider keys & models.
export async function generateJson(req: AiRequest & { model?: string; keyId?: string }): Promise<unknown> {
  const all = await usableKeys();
  if (!all.length) {
    throw new DomainError("AI_NOT_CONFIGURED", "Add an AI API key in Integrations → AI to use AI suggestions");
  }
  const keys = req.keyId ? all.filter((k) => k.id === req.keyId) : all;
  if (!keys.length) throw new DomainError("BAD_REQUEST", "That AI key was removed; pick another key or Automatic");
  const picked = req.keyId ? keys[0]!.name : null;
  if (req.model && !MODEL_ID.test(req.model)) throw new DomainError("BAD_REQUEST", "Unknown model");

  let last: DomainError | null = null;
  for (const k of keys) {
    const modelsForKey =
      k.provider === "tokenharbor"
        ? [req.model && !isGeminiModel(req.model) ? req.model : TOKENHARBOR_DEFAULT_MODEL]
        : [...new Set([req.model && isGeminiModel(req.model) ? req.model : env.GEMINI_MODEL, env.GEMINI_FALLBACK_MODEL].filter(Boolean))];

    for (const [mi, model] of modelsForKey.entries()) {
      const timeout =
        k.provider === "tokenharbor" ? 60_000 : mi === modelsForKey.length - 1 ? TIMEOUT_MS.last : TIMEOUT_MS.first;
      const result =
        k.provider === "tokenharbor"
          ? await tokenharborGenerate(model, k.key, req, timeout)
          : await geminiGenerate(model, k.key, req, timeout);
      if (result.ok) {
        await noteKey(k.id, null);
        return result.value;
      }
      last = result.error;
      if (result.kind === "fatal") throw result.error;
      if (result.kind === "quota" || result.kind === "key") {
        await noteKey(k.id, result.kind === "quota" ? "Out of quota or rate limited" : `Refused by ${k.provider}`);
        break; // move to next key
      }
    }
  }
  if (picked && last?.code === "RATE_LIMITED") {
    throw new DomainError("RATE_LIMITED", `The key "${picked}" is out of quota right now; pick another key or Automatic`);
  }
  throw last ?? new DomainError("AI_FAILED", "The AI service had a problem; try again");
}

// Text models for the product page's model picker (from the first working key, cached for
// 10 minutes). Image, audio, embedding and experimental models aren't offered.
let modelCache: { at: number; models: GeminiModel[] } | null = null;
// stable text models only: gemini-<version>-flash / -flash-lite / -pro, version 3 and up (2.x is
// closed to new keys). Previews, "latest" aliases, code names and audio/image models are left out.
const OFFERED = /^gemini-([3-9]|\d{2,})(\.\d+)?-(flash|flash-lite|pro)$/;

export type KeyOption = { id: string; provider: string; name: string; last4: string; failing: boolean };

// The keys staff can pick in the product/blog editor (names only).
async function keyOptions(): Promise<KeyOption[]> {
  const rows = await prisma.aiKey.findMany({ where: { provider: { in: PROVIDERS } }, orderBy: { createdAt: "asc" } });
  const now = Date.now();
  return rows.map((r) => ({
    id: r.id,
    provider: r.provider,
    name: r.name,
    last4: r.last4,
    failing: !!r.lastErrorAt && now - r.lastErrorAt.getTime() < QUOTA_COOLDOWN_MS,
  }));
}

export async function listModels(): Promise<{ models: GeminiModel[]; defaultModel: string; keys: KeyOption[] }> {
  const options = await keyOptions();
  return { ...(await modelList()), keys: options };
}

async function modelList(): Promise<{ models: GeminiModel[]; defaultModel: string }> {
  if (modelCache && Date.now() - modelCache.at < 10 * 60_000) return { models: modelCache.models, defaultModel: env.GEMINI_MODEL };
  const keys = await usableKeys();
  const collected: GeminiModel[] = [];

  for (const k of keys.filter((x) => x.provider === "tokenharbor")) {
    try {
      const th = await tokenharborModels(k.key);
      for (const m of th) {
        if (!collected.some((c) => c.id === m.id)) collected.push(m);
      }
      break;
    } catch {
      continue;
    }
  }

  let gotGemini = false;
  for (const k of keys.filter((x) => x.provider === "gemini")) {
    try {
      const all = await geminiModels(k.key);
      const models = all
        .filter((m) => OFFERED.test(m.id))
        .sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
      for (const m of models) {
        if (!collected.some((c) => c.id === m.id)) collected.push(m);
      }
      gotGemini = true;
      break;
    } catch {
      continue;
    }
  }

  if (!gotGemini && keys.some((k) => k.provider === "gemini")) {
    collected.push({ id: env.GEMINI_MODEL, name: env.GEMINI_MODEL }, { id: env.GEMINI_FALLBACK_MODEL, name: env.GEMINI_FALLBACK_MODEL });
  }

  if (!collected.length) {
    collected.push(
      { id: env.GEMINI_MODEL, name: env.GEMINI_MODEL },
      { id: env.GEMINI_FALLBACK_MODEL, name: env.GEMINI_FALLBACK_MODEL },
    );
  }

  const defaultModel = keys.some((k) => k.provider === "tokenharbor") && !keys.some((k) => k.provider === "gemini")
    ? TOKENHARBOR_DEFAULT_MODEL
    : env.GEMINI_MODEL;

  modelCache = { at: Date.now(), models: collected };
  return { models: collected, defaultModel };
}
