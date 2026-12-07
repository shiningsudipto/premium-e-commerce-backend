import pg from "pg";
import type { PgBoss } from "pg-boss";
import { env } from "../config/env.js";
import { logger } from "../core/logger.js";
import { OUTBOX_CHANNEL, type DomainEvent } from "../core/outbox.js";
import { Prisma } from "../generated/prisma/client.js";
import { basePrisma } from "../lib/prisma.js";
import { subscriberQueue, subscribersFor } from "./subscribers.js";

const BATCH = 100;
const POLL_MS = 5_000;

type Row = { id: string; tenantId: string; type: string; version: number; payload: unknown; actor: unknown; correlationId: string | null; occurredAt: Date };

// Outbox dispatcher (spec §11.1): claims undispatched events with SKIP LOCKED (several
// workers can run), queues one job per matching subscriber, then marks them dispatched.
// If marking fails after queueing, the events are queued again; subscriber dedupe absorbs it.
export async function dispatchBatch(boss: PgBoss): Promise<number> {
  return basePrisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<Row[]>`
        SELECT "id", "tenantId", "type", "version", "payload", "actor", "correlationId", "occurredAt" FROM "OutboxEvent"
        WHERE "dispatchedAt" IS NULL
        ORDER BY "occurredAt", "id"
        LIMIT ${BATCH}
        FOR UPDATE SKIP LOCKED`;
      if (!rows.length) return 0;
      for (const row of rows) {
        const event: DomainEvent = {
          id: row.id,
          tenantId: row.tenantId,
          type: row.type,
          version: row.version,
          occurredAt: row.occurredAt.toISOString(),
          actor: row.actor as DomainEvent["actor"],
          correlationId: row.correlationId ?? undefined,
          data: row.payload as Record<string, unknown>,
        };
        for (const sub of subscribersFor(row.type)) await boss.send(subscriberQueue(sub), event);
      }
      await tx.$executeRaw`UPDATE "OutboxEvent" SET "dispatchedAt" = now(), "attempts" = "attempts" + 1 WHERE "id" IN (${Prisma.join(rows.map((r) => r.id))})`;
      return rows.length;
    },
    { timeout: 60_000 },
  );
}

export function startDispatcher(boss: PgBoss) {
  let running = false;
  let again = false;
  let stopped = false;

  const run = async () => {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      // drain: keep going while full batches come back
      let dispatched: number;
      do dispatched = await dispatchBatch(boss);
      while (dispatched === BATCH);
    } catch (err) {
      logger.error({ err }, "outbox dispatch failed");
    } finally {
      running = false;
      if (again) {
        again = false;
        void run();
      }
    }
  };

  const timer = setInterval(() => void run(), POLL_MS);
  const listener = new pg.Client({ connectionString: env.DATABASE_URL });
  listener.on("notification", () => void run());
  listener.on("error", (err) => logger.warn({ err }, "outbox LISTEN connection error; polling continues"));
  listener
    .connect()
    .then(() => listener.query(`LISTEN ${OUTBOX_CHANNEL}`))
    .catch((err) => logger.warn({ err }, "outbox LISTEN unavailable; polling only"));
  void run();

  return async () => {
    stopped = true;
    clearInterval(timer);
    await listener.end().catch(() => {});
  };
}
