import { env } from "./config/env.js";
import { ensureQueue, getBoss, queueNames, stopBoss } from "./core/queue.js";
import { logger } from "./core/logger.js";
import { DEFAULT_TENANT_ID, prisma, runWithTenant } from "./lib/prisma.js";
import { connectMongo, disconnectMongo, mongoReady } from "./mongo/connection.js";
import { SearchLogModel } from "./mongo/models.js";
import { startDispatcher } from "./jobs/dispatcher.js";
import { sendReviewRequest, subscriberQueue, subscribers } from "./jobs/subscribers.js";
import { approveDueEarnings, processClick } from "./modules/affiliates/affiliates.service.js";
import { detectAbandonedCarts } from "./modules/cart/cart.service.js";
import { publishDuePages } from "./modules/content/pages.service.js";
import { processDueDeletions } from "./modules/customers/privacy.service.js";
import { runJob } from "./modules/data-jobs/data-jobs.service.js";
import { refreshAllSegments } from "./modules/segments/segments.service.js";
import { AnalyticsEventModel } from "./mongo/models.js";
import { detectFraud, evaluateTiers } from "./modules/affiliates/affiliates-growth.service.js";
import { sendDueReports } from "./modules/reports/builder.service.js";
import { deliver, type DeliveryJob } from "./modules/webhooks/webhooks.service.js";
import { publishDueProducts } from "./modules/catalog/product.service.js";
import { sendTemplatedEmail } from "./modules/notifications/notifications.service.js";
import { expirePendingOrders } from "./modules/orders/orders.service.js";
import { checkDueDomains } from "./modules/domains/domains.service.js";

// Worker process (spec §3.8): outbox dispatch, event subscribers, queued jobs, schedules.
async function main() {
  await connectMongo().catch((err) => logger.error({ err }, "MongoDB connection failed; Mongo writes will retry"));
  const boss = await getBoss("worker");

  for (const sub of subscribers) {
    const queue = subscriberQueue(sub);
    await ensureQueue(boss, queue);
    await boss.work<{ id: string; type: string }>(queue, async (jobs) => {
      for (const job of jobs) {
        const event = job.data as Parameters<typeof sub.handle>[0] & { tenantId?: string };
        // dedupe: a subscriber handles each event once even if it's queued twice
        const done = await prisma.eventReceipt.findUnique({ where: { subscriber_eventId: { subscriber: sub.name, eventId: event.id } } });
        if (done) continue;
        await runWithTenant(event.tenantId ?? DEFAULT_TENANT_ID, () => sub.handle(event));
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

  // Phase 2 jobs
  await boss.work<Parameters<typeof processClick>[0]>(queueNames.affiliateClick, async (jobs) => {
    for (const job of jobs) await processClick(job.data);
  });
  const scheduled: Array<[string, () => Promise<number>, string]> = [
    [queueNames.affiliateApprove, approveDueEarnings, "affiliate earnings approved"],
    [queueNames.publishPages, publishDuePages, "scheduled pages published"],
    [queueNames.abandonedCarts, detectAbandonedCarts, "abandoned carts found"],
    [queueNames.segmentRefresh, refreshAllSegments, "segments refreshed"],
    [queueNames.privacyDeletion, processDueDeletions, "accounts anonymized"],
    [queueNames.affiliateTiers, evaluateTiers, "affiliate tiers changed"],
    [queueNames.affiliateFraud, detectFraud, "affiliate fraud flags raised"],
    [queueNames.scheduledReports, sendDueReports, "scheduled reports sent"],
    [queueNames.domainChecks, checkDueDomains, "domains connected"],
  ];
  for (const [queue, run, label] of scheduled) {
    await boss.work(queue, async () => {
      const n = await run();
      if (n) logger.info({ n }, label);
    });
  }
  await boss.work<{ orderId: string }>(queueNames.reviewRequest, async (jobs) => {
    for (const job of jobs) await sendReviewRequest(job.data.orderId);
  });
  await boss.work<{ events: Array<Record<string, unknown>> }>(queueNames.analyticsEvents, async (jobs) => {
    if (!env.MONGODB_URI) return;
    if (!mongoReady()) throw new Error("MongoDB not connected; will retry");
    await AnalyticsEventModel.insertMany(jobs.flatMap((j) => j.data.events.map((e) => ({ ...e, occurredAt: new Date(String(e.occurredAt)) }))));
  });
  await boss.work<DeliveryJob>(queueNames.webhookDelivery, async (jobs) => {
    for (const job of jobs) await deliver(job.data, job.retryCount + 1);
  });
  await boss.work<{ jobId: string }>(queueNames.dataJob, async (jobs) => {
    for (const job of jobs) await runJob(job.data.jobId);
  });

  await boss.schedule(queueNames.publishScheduled, "* * * * *");
  await boss.schedule(queueNames.publishPages, "* * * * *");
  await boss.schedule(queueNames.affiliateApprove, "7 * * * *");
  await boss.schedule(queueNames.abandonedCarts, "*/15 * * * *");
  await boss.schedule(queueNames.segmentRefresh, "37 * * * *");
  await boss.schedule(queueNames.privacyDeletion, "23 3 * * *");
  await boss.schedule(queueNames.affiliateTiers, "41 2 * * *");
  await boss.schedule(queueNames.affiliateFraud, "53 * * * *");
  await boss.schedule(queueNames.scheduledReports, "5 * * * *");
  await boss.schedule(queueNames.expirePendingOrders, "*/5 * * * *");
  await boss.schedule(queueNames.cleanup, "17 * * * *");
  // newly added domains go live within minutes of their DNS records appearing
  await boss.schedule(queueNames.domainChecks, "*/5 * * * *");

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
