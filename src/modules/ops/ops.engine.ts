// Pure helpers for the operations screens (job monitor, integration health). No I/O here, so
// they're unit-tested on their own (ops.engine.test.ts).

export const JOB_STATES = ["created", "retry", "active", "completed", "failed", "cancelled"] as const;
export type JobState = (typeof JOB_STATES)[number];

export type HealthStatus = "up" | "degraded" | "down" | "disabled";

// A job's payload, reduced to what's safe to show staff: IDs and a few routing fields. Emails,
// addresses, message bodies and anything else free-form are left out (only their key names show).
const SAFE_KEYS = new Set(["id", "type", "kind", "templateKey", "entity", "format", "locale", "version", "attempt", "dryRun", "provider"]);
const isSafeKey = (key: string) => SAFE_KEYS.has(key) || /(^|[a-z])Id$/.test(key) || /(^|[a-z])Ids$/.test(key);
// nested objects whose IDs are worth lifting (domain events, webhook deliveries)
const NESTED = new Set(["event", "data", "actor"]);
const MAX_VALUE = 80;

type Scalar = string | number | boolean;

function safeValue(value: unknown): Scalar | undefined {
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return value.length > MAX_VALUE ? `${value.slice(0, MAX_VALUE)}…` : value;
  if (Array.isArray(value) && value.every((v) => typeof v === "string" || typeof v === "number")) {
    const shown = value.slice(0, 5).join(", ");
    return value.length > 5 ? `${shown} (+${value.length - 5} more)` : shown;
  }
  return undefined;
}

export function summarizeJobData(data: unknown): { keys: string[]; fields: Record<string, Scalar> } {
  if (!data || typeof data !== "object" || Array.isArray(data)) return { keys: [], fields: {} };
  const fields: Record<string, Scalar> = {};
  const walk = (obj: Record<string, unknown>, prefix: string, depth: number) => {
    for (const [key, value] of Object.entries(obj)) {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        if (depth < 2 && NESTED.has(key)) walk(value as Record<string, unknown>, `${prefix}${key}.`, depth + 1);
        continue;
      }
      if (!isSafeKey(key)) continue;
      const v = safeValue(value);
      if (v !== undefined) fields[`${prefix}${key}`] = v;
    }
  };
  walk(data as Record<string, unknown>, "", 0);
  return { keys: Object.keys(data), fields };
}

const EMAIL = /[^\s@<>"'(),;:/•]+@[^\s@<>"'(),;:/]+\.[a-z]{2,}/gi;
// credentials in connection strings (smtp://user:pass@host, postgres://…)
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;

// The error a failed job recorded (pg-boss stores the thrown error as { name, message, stack }),
// trimmed for a table cell and scrubbed of email addresses and URL credentials.
export function jobErrorText(output: unknown, max = 600): string | null {
  if (output == null) return null;
  let text: string;
  if (typeof output === "string") text = output;
  else if (typeof output === "object") {
    const o = output as Record<string, unknown>;
    const message = typeof o.message === "string" ? o.message : null;
    const name = typeof o.name === "string" && o.name !== "Error" ? o.name : null;
    const stack =
      typeof o.stack === "string"
        ? o.stack
            .split("\n")
            .slice(1, 3)
            .map((l) => l.trim())
        : [];
    if (message) text = [name ? `${name}: ${message}` : message, ...stack].join("\n");
    else {
      if (!Object.keys(o).length) return null;
      text = JSON.stringify(o);
    }
  } else text = String(output);
  text = text.replace(URL_CREDENTIALS, "$1•••@").replace(EMAIL, "•••@•••");
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// Which actions staff can take on a job in a given state (pg-boss: retry() only moves failed
// jobs; cancel() only stops jobs that haven't started). The dead-letter queue has no worker, so
// its copies are read-only.
export function jobActions(state: JobState, deadLetter: boolean): { retry: boolean; cancel: boolean } {
  if (deadLetter) return { retry: false, cancel: false };
  return { retry: state === "failed", cancel: state === "created" || state === "retry" };
}

// Queue health from what the API can see: whether pg-boss started here, whether a supervising
// worker instance is heartbeating, and how recently any job completed. Scheduled jobs run every
// minute, so a working worker completes something within a few minutes.
export function queueHealth(input: { ready: boolean; liveWorkers: number | null; lastCompletedAt: Date | null; failedLast24h: number; now: Date }): {
  status: HealthStatus;
  summary: string;
  action: string | null;
} {
  if (!input.ready) {
    return {
      status: "down",
      summary: "The job queue isn't running in the API.",
      action: "Check that Postgres is reachable from the API and restart the API process.",
    };
  }
  const minutesSince = input.lastCompletedAt ? (input.now.getTime() - input.lastCompletedAt.getTime()) / 60_000 : null;
  if (input.liveWorkers === 0 || (input.liveWorkers === null && (minutesSince === null || minutesSince > 15))) {
    return {
      status: "down",
      summary: "No worker is processing jobs: emails, webhooks and scheduled tasks are waiting.",
      action: "Start the worker process (npm run start:worker) and check its logs.",
    };
  }
  if (minutesSince === null || minutesSince > 15) {
    return {
      status: "degraded",
      summary: minutesSince === null ? "No job has completed yet." : `No job has completed in ${Math.round(minutesSince)} minutes.`,
      action: "Check the worker's logs; it may be stuck or unable to reach Postgres.",
    };
  }
  if (input.failedLast24h > 0) {
    return {
      status: "degraded",
      summary: `${input.failedLast24h} job${input.failedLast24h === 1 ? "" : "s"} failed in the last 24 hours.`,
      action: "Open the job monitor, read the errors and retry the jobs once the cause is fixed.",
    };
  }
  return { status: "up", summary: "The worker is processing jobs.", action: null };
}

// Webhook delivery health: auto-disabled endpoints need attention; a high failure rate is a warning.
export function webhookHealth(input: { active: number; disabled: number; deliveries: number | null; failed: number | null }): {
  status: HealthStatus;
  summary: string;
  action: string | null;
} {
  if (!input.active && !input.disabled) return { status: "disabled", summary: "No webhook endpoints are set up.", action: null };
  const rate = input.deliveries ? (input.failed ?? 0) / input.deliveries : 0;
  if (input.disabled) {
    return {
      status: input.active ? "degraded" : "down",
      summary: `${input.disabled} endpoint${input.disabled === 1 ? " was" : "s were"} turned off after repeated failures.`,
      action: "Fix the receiving server, then turn the endpoint back on in Settings → Webhooks and replay missed deliveries.",
    };
  }
  if (input.deliveries && rate >= 0.2) {
    return {
      status: "degraded",
      summary: `${Math.round(rate * 100)}% of deliveries failed in the last 24 hours.`,
      action: "Open the webhook's delivery log to see the receiving server's responses.",
    };
  }
  return { status: "up", summary: input.deliveries ? "Deliveries are succeeding." : "No deliveries in the last 24 hours.", action: null };
}

// Cursor for the job list: the last row's created_on (microsecond text from Postgres) and id.
export function encodeJobCursor(createdOn: string, id: string) {
  return Buffer.from(`${createdOn}|${id}`).toString("base64url");
}

export function decodeJobCursor(cursor: string): { createdOn: string; id: string } | null {
  const raw = Buffer.from(cursor, "base64url").toString();
  const [createdOn, id, extra] = raw.split("|");
  if (extra !== undefined || !createdOn || !id) return null;
  if (!/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(createdOn) || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return { createdOn, id };
}
