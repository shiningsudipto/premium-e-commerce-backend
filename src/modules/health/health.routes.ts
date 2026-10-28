import { Router } from "express";
import { env } from "../../config/env.js";
import { getBoss, queueReady } from "../../core/queue.js";
import { prisma } from "../../lib/prisma.js";
import { mongoReady } from "../../mongo/connection.js";

// Spec §12.5. Plain Express (not ApiRouter): probes skip auth, rate limits and market lookup.
export const healthRouter = Router();

healthRouter.get("/live", (_req, res) => {
  res.json({ status: "ok" });
});

const withTimeout = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))]);

healthRouter.get("/ready", async (_req, res) => {
  const postgres = await withTimeout(prisma.$queryRaw`SELECT 1`, 3000).then(
    () => "up" as const,
    () => "down" as const,
  );
  // the queue is started at boot (server.ts); a failed start is retried on the next probe
  if (!queueReady()) void getBoss().catch(() => {});
  const queue = queueReady() ? "up" : "down";
  const mongo = !env.MONGODB_URI ? "disabled" : mongoReady() ? "up" : "down";
  // Postgres and the queue are required; Mongo only holds logs, so it degrades instead of failing
  const ready = postgres === "up" && queue === "up";
  res.status(ready ? 200 : 503).json({ status: ready ? (mongo === "down" ? "degraded" : "ok") : "unavailable", postgres, queue, mongo });
});
