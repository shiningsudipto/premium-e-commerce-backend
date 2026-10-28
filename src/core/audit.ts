import type { Prisma } from "../generated/prisma/client.js";
import type { Actor, ActorRef } from "./actor.js";
import { writeEvent } from "./outbox.js";

export type AuditEntry = {
  action: string;
  entityType: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
  ip?: string;
  reason?: string;
};

// Every admin mutation records an audit entry (spec P7, §6.13). It travels through the
// outbox, so it commits with the change, and the worker writes it to Mongo `audit_logs`.
export async function recordAudit(tx: Prisma.TransactionClient, actor: Actor | ActorRef, entry: AuditEntry) {
  await writeEvent(tx, "audit.recorded", strip(entry) as Record<string, unknown>, actor);
}

const SENSITIVE = /hash|secret|password|token/i;

// Before/after snapshots never carry credentials.
function strip(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(strip);
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([k]) => !SENSITIVE.test(k))
        .map(([k, v]) => [k, strip(v)]),
    );
  }
  return value;
}

// Field-level diff for the audit view; computed in the worker.
export function diff(before: unknown, after: unknown): Record<string, { from: unknown; to: unknown }> {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  const b = (before ?? {}) as Record<string, unknown>;
  const a = (after ?? {}) as Record<string, unknown>;
  for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (JSON.stringify(b[key]) !== JSON.stringify(a[key])) out[key] = { from: b[key], to: a[key] };
  }
  return out;
}
