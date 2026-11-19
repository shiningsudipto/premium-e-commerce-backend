import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "../src/config/env.js";
import { getBoss, queueNames } from "../src/core/queue.js";
import { api, bearer, run, setup, staffSession, teardown } from "./helpers.js";

// Operations screens (plan B-Phase 3): the job monitor and integration health. Read-only apart
// from cancelling one job this file queues far in the future; nothing is deleted or purged.

let admin: Awaited<ReturnType<typeof staffSession>>;
let editor: Awaited<ReturnType<typeof staffSession>>;
let queuedJobId: string | null = null;

const STATES = ["created", "retry", "active", "completed", "failed", "cancelled"];

beforeAll(async () => {
  await setup();
  admin = await staffSession("Admin");
  editor = await staffSession("Content Editor", { mfa: false });
});

afterAll(async () => {
  // if a test failed before cancelling, stop the job from ever running (cancel, not delete)
  if (queuedJobId) {
    const boss = await getBoss();
    await boss.cancel(queueNames.dataJob, queuedJobId).catch(() => {});
  }
  await teardown();
});

describe("job monitor", () => {
  it("needs a staff session with settings.read", async () => {
    await api().get("/v1/admin/ops/queues").expect(401);
    await api().get("/v1/admin/ops/queues").set(bearer(editor.token)).expect(403);
    await api().get(`/v1/admin/ops/queues/${queueNames.sendEmail}/jobs`).set(bearer(editor.token)).expect(403);
  });

  it("counts jobs per state for each of the app's queues", async () => {
    const res = await api().get("/v1/admin/ops/queues").set(bearer(admin.token)).expect(200);
    expect(new Date(res.body.checkedAt).getTime()).not.toBeNaN();
    const names = res.body.queues.map((q: { name: string }) => q.name);
    expect(names).toEqual(expect.arrayContaining([queueNames.sendEmail, queueNames.webhookDelivery, "dead-letter"]));
    expect(names.some((n: string) => n.startsWith("sub."))).toBe(true);
    for (const q of res.body.queues) {
      expect(Object.keys(q.counts).sort()).toEqual([...STATES].sort());
      expect(["scheduled", "task", "subscriber", "dead-letter"]).toContain(q.kind);
      expect(typeof q.failedLast24h).toBe("number");
    }
  });

  it("lists a queue's jobs newest first, filtered by state, without payload PII", async () => {
    const boss = await getBoss();
    // far in the future so no worker picks it up before it's cancelled below
    queuedJobId = await boss.send(
      queueNames.dataJob,
      { jobId: `${run}-ops`, email: "someone@test.local" },
      { startAfter: new Date(Date.now() + 365 * 86400_000) },
    );
    expect(queuedJobId).toBeTruthy();

    const res = await api().get(`/v1/admin/ops/queues/${queueNames.dataJob}/jobs?state=created&limit=100`).set(bearer(admin.token)).expect(200);
    expect(res.body).toHaveProperty("nextCursor");
    const mine = res.body.items.find((j: { id: string }) => j.id === queuedJobId);
    expect(mine).toMatchObject({ queue: queueNames.dataJob, state: "created", retryCount: 0, error: null, actions: { retry: false, cancel: true } });
    expect(mine.data.fields).toEqual({ jobId: `${run}-ops` });
    expect([...mine.data.keys].sort()).toEqual(["email", "jobId"]);
    expect(JSON.stringify(res.body)).not.toContain("someone@test.local");
    for (const j of res.body.items) expect(j.state).toBe("created");

    const one = await api().get(`/v1/admin/ops/queues/${queueNames.dataJob}/jobs/${queuedJobId}`).set(bearer(admin.token)).expect(200);
    expect(one.body.id).toBe(queuedJobId);

    // paging: a page of one hands back a cursor that continues after it
    const first = await api().get(`/v1/admin/ops/queues/${queueNames.dataJob}/jobs?limit=1`).set(bearer(admin.token)).expect(200);
    expect(first.body.items).toHaveLength(1);
    if (first.body.nextCursor) {
      const second = await api()
        .get(`/v1/admin/ops/queues/${queueNames.dataJob}/jobs?limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`)
        .set(bearer(admin.token))
        .expect(200);
      expect(second.body.items[0]?.id).not.toBe(first.body.items[0].id);
    }
  });

  it("rejects unknown queues, states and cursors", async () => {
    await api().get("/v1/admin/ops/queues/not-a-queue/jobs").set(bearer(admin.token)).expect(404);
    await api().get(`/v1/admin/ops/queues/${queueNames.dataJob}/jobs?state=exploded`).set(bearer(admin.token)).expect(400);
    await api().get(`/v1/admin/ops/queues/${queueNames.dataJob}/jobs?cursor=junk`).set(bearer(admin.token)).expect(400);
    await api().get(`/v1/admin/ops/queues/${queueNames.dataJob}/jobs/not-a-uuid`).set(bearer(admin.token)).expect(400);
  });

  it("cancels a waiting job and only retries failed ones (settings.write)", async () => {
    expect(queuedJobId).toBeTruthy();
    const path = `/v1/admin/ops/queues/${queueNames.dataJob}/jobs/${queuedJobId}`;
    await api().post(`${path}/cancel`).set(bearer(editor.token)).expect(403);
    await api().post(`${path}/retry`).set(bearer(admin.token)).expect(409);

    const cancelled = await api().post(`${path}/cancel`).set(bearer(admin.token)).expect(200);
    expect(cancelled.body).toMatchObject({ state: "cancelled", actions: { retry: false, cancel: false } });
    queuedJobId = null;
    await api().post(`${path}/cancel`).set(bearer(admin.token)).expect(409);
  });
});

describe("integration health", () => {
  it("needs a staff session with settings.read", async () => {
    await api().get("/v1/admin/ops/integrations").expect(401);
    await api().get("/v1/admin/ops/integrations").set(bearer(editor.token)).expect(403);
  });

  it("reports each integration with a status, a summary and what to do", async () => {
    const res = await api().get("/v1/admin/ops/integrations").set(bearer(admin.token)).expect(200);
    expect(res.body.live).toBe(false);
    expect(["up", "degraded", "down", "disabled"]).toContain(res.body.status);
    const keys = res.body.checks.map((c: { key: string }) => c.key);
    expect(keys).toEqual(["postgres", "queue", "mongo", "payments", "email", "sms", "storage", "payouts", "webhooks", "revalidation"]);
    for (const c of res.body.checks) {
      expect(["up", "degraded", "down", "disabled"]).toContain(c.status);
      expect(c.summary).toBeTruthy();
      expect(Array.isArray(c.details)).toBe(true);
      expect(new Date(c.checkedAt).getTime()).not.toBeNaN();
      if (c.status === "down" || c.status === "degraded") expect(c.action).toBeTruthy();
    }
    expect(res.body.checks.find((c: { key: string }) => c.key === "postgres").status).not.toBe("down");

    // configuration is described, never echoed with credentials
    const body = JSON.stringify(res.body);
    for (const secret of [env.S3_SECRET_ACCESS_KEY, env.REVALIDATE_SECRET, env.SMTP_URL && new URL(env.SMTP_URL).password]) {
      if (secret && secret.length >= 8) expect(body).not.toContain(secret);
    }
  });
});
