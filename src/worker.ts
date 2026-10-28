import { env } from "./config/env.js";
import { ensureQueue, getBoss, queueNames, stopBoss } from "./core/queue.js";
import { logger } from "./core/logger.js";
import { prisma } from "./lib/prisma.js";
import { connectMongo, disconnectMongo, mongoReady } from "./mongo/connection.js";
import { SearchLogModel } from "./mongo/models.js";
import { startDispatcher } from "./jobs/dispatcher.js";
import { subscriberQueue, subscribers } from "./jobs/subscribers.js";
import { publishDueProducts } from "./modules/catalog/product.service.js";
import { sendTemplatedEmail } from "./modules/notifications/notifications.service.js";
import { expirePendingOrders } from "./modules/orders/orders.service.js";

// Worker process (spec §3.8): outbox dispatch, event subscribers, queued jobs, schedules.
async function main() {
  await connectMongo().catch((err) => logger.error({ err }, "MongoDB connection failed; Mongo writes will retry"));
  const boss = await getBoss("worker");

  for (const sub of subscribers) {
    const queue = subscriberQueue(sub);
    await ensureQueue(boss, queue);
    await boss.work<{ id: string; type: string }>(queue, async (jobs) => {
      for (const job of jobs) {
        const event = job.data as Parameters<typeof sub.handle>[0];
        // dedupe: a subscriber handles each event once even if it's queued twice
        const done = await prisma.eventReceipt.findUnique({ where: { subscriber_eventId: { subscriber: sub.name, eventId: event.id } } });
        if (done) continue;
        await sub.handle(event);
        await prisma.eventReceipt.create({ data: { subscriber: sub.name, eventId: event.id } }).catch(() => {});
      }
    });
  }

  await boss.work<Record<string, unknown>>(queueNames.searchLog, async (jobs) => {
    if (!env.MONGODB_URI) return;
    if (!mongoReady()) throw new Error("MongoDB not connected; will retry");
    await SearchLogModel.insertMany(jobs.map((j) => ({ ...j.data, occurredAt: new Date(String(j.data.occurredAt)) })));
  });

  await boss.work<{ templateKey: string; to: string; locale: string | null; data: Record<string, unknown> }>(queueNames.sendEmail, async (jobs) => {
    for (const job of jobs) await sendTemplatedEmail(job.data);
  });

  await boss.work(queueNames.publishScheduled, async () => {
    const n = await publishDueProducts();
    if (n) logger.info({ n }, "scheduled products published");
  });
  await boss.work(queueNames.expirePendingOrders, async () => {
    const n = await expirePendingOrders();
    if (n) logger.info({ n }, "unpaid orders cancelled");
  });
  await boss.work(queueNames.cleanup, async () => {
    const now = new Date();
    const days = (n: number) => new Date(now.getTime() - n * 86400_000);
    await prisma.$transaction([
      prisma.idempotencyKey.deleteMany({ where: { expiresAt: { lt: now } } }),
      prisma.rateLimitHit.deleteMany({ where: { resetAt: { lt: days(1) } } }),
      prisma.refreshToken.deleteMany({ where: { expiresAt: { lt: days(7) } } }),
      prisma.passwordResetToken.deleteMany({ where: { expiresAt: { lt: days(1) } } }),
      prisma.outboxEvent.deleteMany({ where: { dispatchedAt: { lt: days(30) } } }),
      prisma.eventReceipt.deleteMany({ where: { processedAt: { lt: days(30) } } }),
    ]);
  });

  await boss.schedule(queueNames.publishScheduled, "* * * * *");
  await boss.schedule(queueNames.expirePendingOrders, "*/5 * * * *");
  await boss.schedule(queueNames.cleanup, "17 * * * *");

  const stopDispatcher = startDispatcher(boss);
  logger.info({ subscribers: subscribers.map((s) => s.name) }, "worker started");

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "worker shutting down");
    await stopDispatcher();
    await Promise.allSettled([stopBoss(), prisma.$disconnect(), disconnectMongo()]);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  logger.fatal({ err }, "worker failed to start");
  process.exit(1);
});
