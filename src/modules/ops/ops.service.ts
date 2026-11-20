import mongoose from "mongoose";
import { allPaymentProviders } from "../../adapters/payment.js";
import { allPayoutProviders } from "../../adapters/payout.js";
import { notificationSender } from "../../adapters/notification.js";
import { parseCloudinaryUrl } from "../../adapters/storage.js";
import { env, isProduction } from "../../config/env.js";
import { settings } from "../../contracts/settings.js";
import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { DEAD_LETTER_QUEUE, getBoss, queueNames, queueReady } from "../../core/queue.js";
import { subscriberQueue, subscribers } from "../../jobs/subscribers.js";
import { prisma } from "../../lib/prisma.js";
import { mongoReady } from "../../mongo/connection.js";
import { WebhookDeliveryModel } from "../../mongo/models.js";
// registers the payment providers (manual) so they can be listed
import "../payments/payments.service.js";
import {
  JOB_STATES,
  decodeJobCursor,
  encodeJobCursor,
  jobActions,
  jobErrorText,
  queueHealth,
  summarizeJobData,
  webhookHealth,
  type HealthStatus,
  type JobState,
} from "./ops.engine.js";

// Operations (plan B-Phase 3): a read-mostly view of the pg-boss queue and of the integrations the
// API depends on. Queue reads go straight to pg-boss's own tables (schema "pgboss", the default);
// the only writes are pg-boss's retry() and cancel(). Nothing here deletes or purges jobs.

const SCHEMA = "pgboss";

type QueueKind = "scheduled" | "task" | "subscriber" | "dead-letter";

const SCHEDULED = new Set<string>([
  queueNames.publishScheduled,
  queueNames.publishPages,
  queueNames.affiliateApprove,
  queueNames.abandonedCarts,
  queueNames.segmentRefresh,
  queueNames.privacyDeletion,
  queueNames.affiliateTiers,
  queueNames.affiliateFraud,
  queueNames.scheduledReports,
  queueNames.expirePendingOrders,
  queueNames.cleanup,
]);

// The app's queues: named jobs, one per event subscriber, and the dead-letter queue.
export function appQueues(): Array<{ name: string; kind: QueueKind }> {
  return [
    ...Object.values(queueNames).map((name) => ({ name, kind: (SCHEDULED.has(name) ? "scheduled" : "task") as QueueKind })),
    ...subscribers.map((s) => ({ name: subscriberQueue(s), kind: "subscriber" as const })),
    { name: DEAD_LETTER_QUEUE, kind: "dead-letter" as const },
  ];
}

async function sql<T>(text: string, values: unknown[] = []): Promise<T[]> {
  const boss = await getBoss();
  return (await boss.getDb().executeSql(text, values)).rows as T[];
}

const emptyCounts = () => Object.fromEntries(JOB_STATES.map((s) => [s, 0])) as Record<JobState, number>;

type StateRow = { name: string; state: JobState; count: number; last_completed_on: Date | null; last24h: number };

async function stateRows(names: string[]) {
  return sql<StateRow>(
    `SELECT name, state::text AS state, count(*)::int AS count,
       max(completed_on) AS last_completed_on,
       (count(*) FILTER (WHERE completed_on > now() - interval '24 hours'))::int AS last24h
     FROM ${SCHEMA}.job
     WHERE name = ANY($1::text[])
     GROUP BY name, state`,
    [names],
  );
}

export async function queueSummary() {
  const queues = appQueues();
  const rows = await stateRows(queues.map((q) => q.name));
  return {
    checkedAt: new Date(),
    queues: queues.map((q) => {
      const mine = rows.filter((r) => r.name === q.name);
      const counts = emptyCounts();
      for (const r of mine) if (r.state in counts) counts[r.state] = r.count;
      const completed = mine.find((r) => r.state === "completed");
      return {
        name: q.name,
        kind: q.kind,
        counts,
        failedLast24h: mine.find((r) => r.state === "failed")?.last24h ?? 0,
        lastCompletedAt: completed?.last_completed_on ?? null,
      };
    }),
  };
}

function assertQueue(name: string) {
  const queue = appQueues().find((q) => q.name === name);
  if (!queue) throw notFound("Queue");
  return queue;
}

type JobRow = {
  id: string;
  state: JobState;
  retry_count: number;
  retry_limit: number;
  created_on: Date;
  started_on: Date | null;
  completed_on: Date | null;
  start_after: Date;
  singleton_key: string | null;
  data: unknown;
  output: unknown;
  source_name: string | null;
  source_id: string | null;
  cursor_on: string;
};

const JOB_COLUMNS = `id, state::text AS state, retry_count, retry_limit, created_on, started_on, completed_on, start_after,
  singleton_key, data, output, source_name, source_id,
  to_char(created_on AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_on`;

function jobView(queue: { name: string; kind: QueueKind }, r: JobRow) {
  return {
    id: r.id,
    queue: queue.name,
    state: r.state,
    retryCount: r.retry_count,
    retryLimit: r.retry_limit,
    createdAt: r.created_on,
    startAfter: r.start_after,
    startedAt: r.started_on,
    completedAt: r.completed_on,
    singletonKey: r.singleton_key,
    // a dead-lettered copy says where it came from
    sourceQueue: r.source_name,
    sourceJobId: r.source_id,
    error: r.state === "failed" || queue.kind === "dead-letter" ? jobErrorText(r.output) : null,
    data: summarizeJobData(r.data),
    actions: jobActions(r.state, queue.kind === "dead-letter"),
  };
}

export async function listJobs(name: string, q: { state?: JobState; cursor?: string; limit: number }) {
  const queue = assertQueue(name);
  const after = q.cursor ? decodeJobCursor(q.cursor) : null;
  if (q.cursor && !after) throw new DomainError("VALIDATION_FAILED", "Invalid cursor");
  const rows = await sql<JobRow>(
    `SELECT ${JOB_COLUMNS}
     FROM ${SCHEMA}.job
     WHERE name = $1
       AND ($2::text IS NULL OR state = $2::text::${SCHEMA}.job_state)
       AND ($3::timestamptz IS NULL OR created_on < $3::timestamptz OR (created_on = $3::timestamptz AND id < $4::uuid))
     ORDER BY created_on DESC, id DESC
     LIMIT $5`,
    [name, q.state ?? null, after?.createdOn ?? null, after?.id ?? null, q.limit + 1],
  );
  const hasMore = rows.length > q.limit;
  const page = hasMore ? rows.slice(0, q.limit) : rows;
  const last = page.at(-1);
  return { items: page.map((r) => jobView(queue, r)), nextCursor: hasMore && last ? encodeJobCursor(last.cursor_on, last.id) : null };
}

async function findJob(name: string, id: string) {
  const queue = assertQueue(name);
  const [row] = await sql<JobRow>(`SELECT ${JOB_COLUMNS} FROM ${SCHEMA}.job WHERE name = $1 AND id = $2::uuid`, [name, id]);
  if (!row) throw notFound("Job");
  return { queue, row };
}

export async function getJob(name: string, id: string) {
  const { queue, row } = await findJob(name, id);
  return jobView(queue, row);
}

const affectedOf = (res: unknown) => (res as { affected?: number }).affected ?? 0;

// pg-boss retry(): a failed job goes back to "retry" with one more attempt allowed.
export async function retryJob(actor: Actor, name: string, id: string) {
  const { queue, row } = await findJob(name, id);
  if (!jobActions(row.state, queue.kind === "dead-letter").retry) {
    throw new DomainError(
      "INVALID_STATE_TRANSITION",
      queue.kind === "dead-letter" ? "Dead-letter copies can't be retried here" : "Only failed jobs can be retried",
    );
  }
  const boss = await getBoss();
  if (!affectedOf(await boss.retry(name, id))) throw new DomainError("CONFLICT", "The job changed in the meantime; refresh and try again");
  await prisma.$transaction((tx) => recordAudit(tx, actor, { action: "ops.job_retried", entityType: "Job", entityId: id, after: { queue: name } }));
  return getJob(name, id);
}

// pg-boss cancel(): a job that hasn't started yet is not run.
export async function cancelJob(actor: Actor, name: string, id: string) {
  const { queue, row } = await findJob(name, id);
  if (!jobActions(row.state, queue.kind === "dead-letter").cancel) {
    throw new DomainError("INVALID_STATE_TRANSITION", "Only jobs that are waiting to run can be cancelled");
  }
  const boss = await getBoss();
  if (!affectedOf(await boss.cancel(name, id))) throw new DomainError("CONFLICT", "The job changed in the meantime; refresh and try again");
  await prisma.$transaction((tx) => recordAudit(tx, actor, { action: "ops.job_cancelled", entityType: "Job", entityId: id, after: { queue: name } }));
  return getJob(name, id);
}

// ── Integration health ──────────────────────────────────────────────────────

type Detail = { label: string; value: string };
export type HealthCheck = {
  key: string;
  name: string;
  status: HealthStatus;
  summary: string;
  action: string | null;
  adapter: string | null;
  details: Detail[];
  checkedAt: Date;
};

const withTimeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms))]);

async function timed<T>(p: Promise<T>, ms = 3000): Promise<{ ok: true; value: T; ms: number } | { ok: false; error: string; ms: number }> {
  const start = Date.now();
  try {
    const value = await withTimeout(p, ms);
    return { ok: true, value, ms: Date.now() - start };
  } catch (err) {
    return { ok: false, error: (err as Error).message, ms: Date.now() - start };
  }
}

const check = (c: Omit<HealthCheck, "checkedAt">): HealthCheck => ({ ...c, checkedAt: new Date() });
const yesNo = (v: boolean) => (v ? "Yes" : "No");

async function postgresCheck(): Promise<HealthCheck> {
  const r = await timed(prisma.$queryRaw`SELECT 1`);
  return check({
    key: "postgres",
    name: "Database (Postgres)",
    status: r.ok ? (r.ms > 1000 ? "degraded" : "up") : "down",
    summary: r.ok ? (r.ms > 1000 ? "The database is answering slowly." : "The database is answering.") : "The API can't reach the database.",
    action: r.ok
      ? r.ms > 1000
        ? "Check the database server's load and the network between it and the API."
        : null
      : "Check DATABASE_URL and that the database server is running.",
    adapter: "postgres",
    details: [{ label: "Response time", value: `${r.ms} ms` }, ...(r.ok ? [] : [{ label: "Error", value: r.error }])],
  });
}

type InstanceRow = { supervise: boolean; live?: boolean; host: string; pid: number; workers?: unknown[]; heartbeatOn?: Date | null };

async function queueCheck(): Promise<HealthCheck> {
  const ready = queueReady();
  let liveWorkers: number | null = null;
  let instances: InstanceRow[] = [];
  let lastCompletedAt: Date | null = null;
  let failedLast24h = 0;
  let error: string | null = null;
  if (ready) {
    const boss = await getBoss();
    const inst = await timed(boss.getInstances({ limit: 100 }) as Promise<unknown> as Promise<InstanceRow[]>);
    if (inst.ok) {
      instances = inst.value;
      liveWorkers = instances.filter((i) => i.supervise && i.live !== false).length;
    }
    const rows = await timed(stateRows(appQueues().map((q) => q.name)));
    if (rows.ok) {
      for (const r of rows.value) {
        if (r.state === "completed" && r.last_completed_on && (!lastCompletedAt || r.last_completed_on > lastCompletedAt))
          lastCompletedAt = r.last_completed_on;
        if (r.state === "failed") failedLast24h += r.last24h;
      }
    } else error = rows.error;
  }
  const health = queueHealth({ ready, liveWorkers, lastCompletedAt, failedLast24h, now: new Date() });
  const workers = instances.filter((i) => i.supervise && i.live !== false);
  return check({
    key: "queue",
    name: "Job queue and worker",
    ...health,
    adapter: "pg-boss",
    details: [
      { label: "Queue started in the API", value: yesNo(ready) },
      { label: "Live worker processes", value: liveWorkers === null ? "Unknown" : String(liveWorkers) },
      ...workers.slice(0, 3).map((w) => ({
        label: "Worker",
        value: `${w.host} (pid ${w.pid})${w.heartbeatOn ? `, last heartbeat ${new Date(w.heartbeatOn).toISOString()}` : ""}`,
      })),
      { label: "Last job completed", value: lastCompletedAt ? lastCompletedAt.toISOString() : "Never" },
      { label: "Failed in the last 24 hours", value: String(failedLast24h) },
      ...(error ? [{ label: "Error", value: error }] : []),
    ],
  });
}

async function mongoCheck(): Promise<HealthCheck> {
  if (!env.MONGODB_URI) {
    return check({
      key: "mongo",
      name: "Log store (MongoDB)",
      status: "disabled",
      summary: "Not configured: the audit log, search logs and webhook delivery logs aren't kept.",
      action: "Set MONGODB_URI on the API and the worker to keep logs.",
      adapter: null,
      details: [],
    });
  }
  const db = mongoose.connection.db;
  const r = mongoReady() && db ? await timed(db.admin().ping()) : null;
  const up = !!r?.ok;
  return check({
    key: "mongo",
    name: "Log store (MongoDB)",
    status: up ? "up" : "down",
    summary: up ? "Logs are being stored." : "The API can't reach MongoDB. Orders keep working; logs are missing until it's back.",
    action: up ? null : "Check MONGODB_URI and that the MongoDB server is running, then restart the API.",
    adapter: "mongodb",
    details: [
      { label: "Connected", value: yesNo(mongoReady()) },
      ...(r ? [{ label: "Response time", value: `${r.ms} ms` }] : []),
      ...(r && !r.ok ? [{ label: "Error", value: r.error }] : []),
    ],
  });
}

async function runAdapterCheck(fn: () => Promise<{ ok: boolean; message?: string }>) {
  const r = await timed(fn(), 5000);
  return r.ok ? r.value : { ok: false, message: r.error };
}

async function paymentsCheck(live: boolean): Promise<HealthCheck> {
  const providers = allPaymentProviders();
  const manualEnabled = await settings.get("payments.manual.enabled");
  const offered = providers.filter((p) => p.key !== "manual" || manualEnabled);
  const results = live ? await Promise.all(providers.map(async (p) => ({ key: p.key, ...(await runAdapterCheck(() => p.healthCheck())) }))) : [];
  const failing = results.filter((r) => !r.ok);
  const status: HealthStatus = !offered.length ? "down" : failing.length ? "degraded" : "up";
  return check({
    key: "payments",
    name: "Payments",
    status,
    summary: !offered.length
      ? "No payment method is offered at checkout."
      : failing.length
        ? `${failing.map((f) => f.key).join(", ")} failed its check.`
        : providers.every((p) => p.key === "manual")
          ? "Manual payments (cash on delivery / bank transfer); staff mark orders as paid."
          : "Payment providers are configured.",
    action: !offered.length ? "Turn on a payment method in Settings → Payments." : failing.length ? "Check the provider's credentials and status page." : null,
    adapter: providers.map((p) => p.key).join(", ") || null,
    details: [
      ...providers.map((p) => ({ label: p.key, value: p.key === "manual" ? (manualEnabled ? "Offered at checkout" : "Turned off") : "Installed" })),
      ...results.map((r) => ({ label: `${r.key} check`, value: r.ok ? (r.message ?? "OK") : `Failed: ${r.message ?? "no answer"}` })),
    ],
  });
}

function smtpHost(url: string) {
  try {
    const u = new URL(url);
    return u.hostname ? `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ""}` : null;
  } catch {
    return null;
  }
}

async function emailCheck(live: boolean): Promise<HealthCheck> {
  const kind = notificationSender.kind;
  const smtp = env.SMTP_URL;
  const host = kind === "smtp" && smtp ? smtpHost(smtp) : null;
  const exampleSender = /@example.com>?$/i.test(env.EMAIL_FROM);
  const sandbox = kind === "brevo" && env.BREVO_SANDBOX === "true";
  const result = live && kind !== "log" ? await runAdapterCheck(() => notificationSender.healthCheck()) : null;
  let status: HealthStatus = "up";
  let summary = kind === "brevo" ? "Emails are sent through Brevo." : "Emails are sent through SMTP.";
  let action: string | null = null;
  if (kind === "log") {
    status = isProduction ? "down" : "degraded";
    summary = "Emails are only written to the log, not sent.";
    action = "Set BREVO_API_KEY (or SMTP_URL) and EMAIL_FROM on the API and the worker to send emails.";
  } else if (kind === "smtp" && !host) {
    status = "down";
    summary = "SMTP_URL isn't a valid URL.";
    action = "Fix SMTP_URL, e.g. smtps://user:password@smtp.example.net:465.";
  } else if (result && !result.ok) {
    status = "down";
    summary = kind === "brevo" ? "Brevo refused the API key." : "The mail server refused the connection.";
    action =
      kind === "brevo"
        ? "Create a new API key in Brevo (SMTP & API → API keys) and set BREVO_API_KEY."
        : "Check the SMTP credentials and that the mail server accepts connections from this server.";
  } else if (sandbox) {
    status = "degraded";
    summary = "Brevo sandbox mode: emails are validated but not delivered.";
    action = "Set BREVO_SANDBOX=false to deliver emails.";
  } else if (exampleSender) {
    status = "degraded";
    summary = "Emails are sent from the example sender address.";
    action = kind === "brevo" ? "Set EMAIL_FROM to a sender verified in Brevo (Senders, Domains & Dedicated IPs)." : "Set EMAIL_FROM to your store's address.";
  }
  return check({
    key: "email",
    name: "Email notifications",
    status,
    summary,
    action,
    adapter: kind,
    details: [
      { label: "Provider", value: kind === "brevo" ? "Brevo API" : kind === "smtp" ? (host ?? "SMTP") : "None (log only)" },
      { label: "Sender", value: env.EMAIL_FROM },
      { label: "Live check", value: result ? (result.ok ? (result.message ?? "Connected") : `Failed: ${result.message ?? "no answer"}`) : "Not run" },
    ],
  });
}

function smsCheck(): HealthCheck {
  return check({
    key: "sms",
    name: "SMS notifications",
    status: "disabled",
    summary: "No SMS provider is installed; customers are notified by email only.",
    action: null,
    adapter: null,
    details: [],
  });
}

function storageCheck(): HealthCheck {
  if (env.CLOUDINARY_URL) {
    const { cloudName } = parseCloudinaryUrl(env.CLOUDINARY_URL);
    return check({
      key: "storage",
      name: "File storage",
      status: "up",
      summary: "Media uploads go to Cloudinary.",
      action: null,
      adapter: "cloudinary",
      details: [
        { label: "Cloud name", value: cloudName },
        { label: "Folder", value: env.CLOUDINARY_FOLDER },
      ],
    });
  }
  const bucket = env.S3_BUCKET;
  const creds = !!(env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY);
  const partialCreds = !creds && !!(env.S3_ACCESS_KEY_ID || env.S3_SECRET_ACCESS_KEY);
  const status: HealthStatus = !bucket ? "down" : partialCreds ? "degraded" : "up";
  return check({
    key: "storage",
    name: "File storage",
    status,
    summary: !bucket
      ? "No storage bucket is configured: media uploads fail."
      : partialCreds
        ? "Only one of the storage access key and secret is set."
        : "Media uploads go to S3-compatible storage.",
    action: !bucket
      ? "Set CLOUDINARY_URL (or S3_BUCKET, S3_ENDPOINT and the access keys) on the API."
      : partialCreds
        ? "Set both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY (or neither, to use the server's role)."
        : null,
    adapter: bucket ? "s3" : null,
    details: bucket
      ? [
          { label: "Bucket", value: bucket },
          { label: "Endpoint", value: env.S3_ENDPOINT ?? "AWS S3" },
          { label: "Region", value: env.S3_REGION },
          { label: "Access keys", value: creds ? "Set" : "Not set (server role)" },
          { label: "Public URL", value: env.S3_PUBLIC_URL ?? "Derived from the endpoint" },
        ]
      : [],
  });
}

async function payoutsCheck(live: boolean): Promise<HealthCheck> {
  const providers = allPayoutProviders();
  const results = live ? await Promise.all(providers.map(async (p) => ({ key: p.key, ...(await runAdapterCheck(() => p.healthCheck())) }))) : [];
  const failing = results.filter((r) => !r.ok);
  const manualOnly = providers.every((p) => p.key === "manual");
  return check({
    key: "payouts",
    name: "Affiliate payouts",
    status: failing.length ? "degraded" : "up",
    summary: failing.length
      ? `${failing.map((f) => f.key).join(", ")} failed its check.`
      : manualOnly
        ? "Payouts are sent by hand (bank, bKash, Nagad, Rocket) and recorded with a reference."
        : "Payout providers are configured.",
    action: failing.length ? "Check the payout provider's credentials." : null,
    adapter: providers.map((p) => p.key).join(", "),
    details: results.map((r) => ({ label: `${r.key} check`, value: r.ok ? (r.message ?? "OK") : `Failed: ${r.message ?? "no answer"}` })),
  });
}

async function webhooksCheck(): Promise<HealthCheck> {
  const [active, disabled] = await Promise.all([
    prisma.webhookSubscription.count({ where: { isActive: true } }),
    prisma.webhookSubscription.count({ where: { isActive: false, disabledAt: { not: null } } }),
  ]);
  const since = new Date(Date.now() - 86400_000);
  let deliveries: number | null = null;
  let failed: number | null = null;
  if (mongoReady()) {
    const r = await timed(
      Promise.all([
        WebhookDeliveryModel.countDocuments({ occurredAt: { $gte: since } }),
        WebhookDeliveryModel.countDocuments({ occurredAt: { $gte: since }, ok: false }),
      ]),
    );
    if (r.ok) [deliveries, failed] = r.value;
  }
  const health = webhookHealth({ active, disabled, deliveries, failed });
  return check({
    key: "webhooks",
    name: "Outgoing webhooks",
    ...health,
    adapter: null,
    details: [
      { label: "Active endpoints", value: String(active) },
      { label: "Turned off after failures", value: String(disabled) },
      {
        label: "Deliveries in the last 24 hours",
        value: deliveries === null ? "Unknown (delivery logs need MongoDB)" : `${deliveries} (${failed ?? 0} failed)`,
      },
    ],
  });
}

async function revalidationCheck(): Promise<HealthCheck> {
  const url = env.STOREFRONT_REVALIDATE_URL;
  const secret = !!env.REVALIDATE_SECRET;
  const sub = subscribers.find((s) => s.name === "revalidate-storefront");
  const rows = sub && queueReady() ? await timed(stateRows([subscriberQueue(sub)])) : null;
  const failed = rows?.ok ? (rows.value.find((r) => r.state === "failed")?.last24h ?? 0) : 0;
  let target: string | null;
  try {
    // origin and path only: a query string could carry a token
    target = url ? new URL(url).origin + new URL(url).pathname : null;
  } catch {
    target = url ?? null;
  }
  const status: HealthStatus = !url ? "disabled" : !secret ? "down" : failed ? "degraded" : "up";
  return check({
    key: "revalidation",
    name: "Storefront refresh",
    status,
    summary: !url
      ? "Not configured: storefront pages update when their cache expires, not right after an edit."
      : !secret
        ? "REVALIDATE_SECRET is missing, so refresh requests are skipped."
        : failed
          ? `${failed} refresh request${failed === 1 ? "" : "s"} failed in the last 24 hours.`
          : "Edits refresh storefront pages right away.",
    action: !url
      ? "Set STOREFRONT_REVALIDATE_URL and REVALIDATE_SECRET on the worker (the same secret as the storefront's)."
      : !secret
        ? "Set REVALIDATE_SECRET on the worker to the storefront's secret."
        : failed
          ? "Check that the storefront is reachable from the worker and the secrets match; see the storefront refresh queue in the job monitor."
          : null,
    adapter: url ? "http" : null,
    details: [
      { label: "Target", value: target ?? "None" },
      { label: "Secret set", value: yesNo(secret) },
      { label: "Failed in the last 24 hours", value: String(failed) },
    ],
  });
}

const RANK: Record<HealthStatus, number> = { down: 3, degraded: 2, up: 1, disabled: 0 };

// `live` runs the adapters' own health checks (an SMTP handshake, provider pings); otherwise only
// the configuration is inspected, so polling never touches external services.
export async function integrationHealth(live: boolean) {
  const checks = await Promise.all([
    postgresCheck(),
    queueCheck(),
    mongoCheck(),
    paymentsCheck(live),
    emailCheck(live),
    Promise.resolve(smsCheck()),
    Promise.resolve(storageCheck()),
    payoutsCheck(live),
    webhooksCheck(),
    revalidationCheck(),
  ]);
  const worst = checks.reduce<HealthStatus>((w, c) => (RANK[c.status] > RANK[w] ? c.status : w), "up");
  return { status: worst, live, checkedAt: new Date(), checks };
}
