import { PgBoss } from "pg-boss";
import { env } from "../config/env.js";
import { logger } from "./logger.js";

// pg-boss (D12): Postgres-backed queue. The API only sends; the worker also supervises,
// schedules and processes. Jobs are retried with backoff, then moved to a dead-letter queue.
export const DEAD_LETTER_QUEUE = "dead-letter";

export const queueNames = {
  searchLog: "search-log",
  sendEmail: "notification.send-email",
  revalidate: "storefront.revalidate",
  publishScheduled: "catalog.publish-scheduled",
  expirePendingOrders: "orders.expire-pending",
  cleanup: "maintenance.cleanup",
  affiliateClick: "affiliate.click",
  affiliateApprove: "affiliate.approve-earnings",
  publishPages: "content.publish-scheduled",
  abandonedCarts: "cart.detect-abandoned",
  segmentRefresh: "customers.refresh-segments",
  reviewRequest: "reviews.request",
  privacyDeletion: "customers.process-deletions",
  dataJob: "data.run-job",
  analyticsEvents: "analytics.events",
  webhookDelivery: "webhooks.deliver",
  affiliateTiers: "affiliate.evaluate-tiers",
  affiliateFraud: "affiliate.detect-fraud",
  scheduledReports: "reports.send-scheduled",
  domainChecks: "domains.check",
} as const;

let boss: PgBoss | undefined;
let starting: Promise<PgBoss> | undefined;

export async function getBoss(role: "api" | "worker" = "api"): Promise<PgBoss> {
  if (boss) return boss;
  starting ??= (async () => {
    const instance = new PgBoss({
      connectionString: env.DATABASE_URL,
      supervise: role === "worker",
      schedule: role === "worker",
    });
    instance.on("error", (err) => logger.error({ err }, "pg-boss error"));
    await instance.start();
    await ensureQueue(instance, DEAD_LETTER_QUEUE, { retryLimit: 0 });
    for (const name of Object.values(queueNames)) await ensureQueue(instance, name);
    boss = instance;
    return instance;
  })();
  return starting;
}

export async function ensureQueue(instance: PgBoss, name: string, options: { retryLimit?: number } = {}) {
  await instance.createQueue(name, {
    retryLimit: options.retryLimit ?? 5,
    retryDelay: 5,
    retryBackoff: true,
    retryDelayMax: 600,
    ...(name === DEAD_LETTER_QUEUE ? {} : { deadLetter: DEAD_LETTER_QUEUE }),
  });
}

export const queueReady = () => boss !== undefined;

export async function enqueue(name: string, data: object, options: { singletonKey?: string; startAfter?: Date } = {}) {
  const instance = await getBoss();
  return instance.send(name, data, options);
}

export async function stopBoss() {
  if (boss) await boss.stop({ graceful: true });
  boss = undefined;
  starting = undefined;
}
