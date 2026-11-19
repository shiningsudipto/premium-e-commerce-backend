import { describe, expect, it } from "vitest";
import { decodeJobCursor, encodeJobCursor, jobActions, jobErrorText, queueHealth, summarizeJobData, webhookHealth } from "./ops.engine.js";

describe("summarizeJobData", () => {
  it("keeps IDs and routing fields, drops emails and free text", () => {
    const s = summarizeJobData({ templateKey: "order.confirmation", to: "a@b.com", locale: "en", data: { orderId: "o1", name: "Ann" } });
    expect(s.fields).toEqual({ templateKey: "order.confirmation", locale: "en", "data.orderId": "o1" });
    expect(s.keys).toEqual(["templateKey", "to", "locale", "data"]);
  });

  it("lifts IDs out of a domain event", () => {
    const s = summarizeJobData({ subscriptionId: "s1", event: { id: "e1", type: "order.placed", data: { orderId: "o9", email: "x@y.z" } } });
    expect(s.fields).toEqual({ subscriptionId: "s1", "event.id": "e1", "event.type": "order.placed", "event.data.orderId": "o9" });
  });

  it("handles empty and non-object payloads", () => {
    expect(summarizeJobData(null)).toEqual({ keys: [], fields: {} });
    expect(summarizeJobData([1, 2])).toEqual({ keys: [], fields: {} });
  });
});

describe("jobErrorText", () => {
  it("reads pg-boss's serialized error and scrubs addresses and credentials", () => {
    const text = jobErrorText({
      name: "Error",
      message: "SMTP smtp://u:p@mail.test refused ann@example.com",
      stack: "Error\n    at a (x.ts:1)\n    at b\n    at c",
    });
    expect(text).toBe("SMTP smtp://•••@mail.test refused •••@•••\nat a (x.ts:1)\nat b");
  });

  it("trims long output and ignores empty output", () => {
    expect(jobErrorText({ message: "x".repeat(700) })).toHaveLength(601);
    expect(jobErrorText({})).toBeNull();
    expect(jobErrorText(null)).toBeNull();
  });
});

describe("jobActions", () => {
  it("retries failed jobs and cancels waiting ones; dead letters are read-only", () => {
    expect(jobActions("failed", false)).toEqual({ retry: true, cancel: false });
    expect(jobActions("created", false)).toEqual({ retry: false, cancel: true });
    expect(jobActions("retry", false)).toEqual({ retry: false, cancel: true });
    expect(jobActions("active", false)).toEqual({ retry: false, cancel: false });
    expect(jobActions("completed", false)).toEqual({ retry: false, cancel: false });
    expect(jobActions("failed", true)).toEqual({ retry: false, cancel: false });
  });
});

describe("queueHealth", () => {
  const now = new Date("2026-01-01T12:00:00Z");
  const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);

  it("is down when the queue or the worker is missing", () => {
    expect(queueHealth({ ready: false, liveWorkers: 1, lastCompletedAt: now, failedLast24h: 0, now }).status).toBe("down");
    expect(queueHealth({ ready: true, liveWorkers: 0, lastCompletedAt: now, failedLast24h: 0, now }).status).toBe("down");
    expect(queueHealth({ ready: true, liveWorkers: null, lastCompletedAt: minutesAgo(60), failedLast24h: 0, now }).status).toBe("down");
  });

  it("is degraded when nothing completes or jobs fail", () => {
    expect(queueHealth({ ready: true, liveWorkers: 1, lastCompletedAt: minutesAgo(30), failedLast24h: 0, now }).status).toBe("degraded");
    expect(queueHealth({ ready: true, liveWorkers: 1, lastCompletedAt: minutesAgo(1), failedLast24h: 2, now }).summary).toBe(
      "2 jobs failed in the last 24 hours.",
    );
  });

  it("is up otherwise", () => {
    expect(queueHealth({ ready: true, liveWorkers: 1, lastCompletedAt: minutesAgo(1), failedLast24h: 0, now }).status).toBe("up");
    expect(queueHealth({ ready: true, liveWorkers: null, lastCompletedAt: minutesAgo(1), failedLast24h: 0, now }).status).toBe("up");
  });
});

describe("webhookHealth", () => {
  it("flags disabled endpoints and high failure rates", () => {
    expect(webhookHealth({ active: 0, disabled: 0, deliveries: null, failed: null }).status).toBe("disabled");
    expect(webhookHealth({ active: 0, disabled: 1, deliveries: 0, failed: 0 }).status).toBe("down");
    expect(webhookHealth({ active: 2, disabled: 1, deliveries: 0, failed: 0 }).status).toBe("degraded");
    expect(webhookHealth({ active: 2, disabled: 0, deliveries: 10, failed: 3 }).status).toBe("degraded");
    expect(webhookHealth({ active: 2, disabled: 0, deliveries: 10, failed: 1 }).status).toBe("up");
    expect(webhookHealth({ active: 2, disabled: 0, deliveries: null, failed: null }).status).toBe("up");
  });
});

describe("job cursor", () => {
  it("round-trips and rejects junk", () => {
    const c = encodeJobCursor("2026-01-01T10:00:00.123456Z", "0b5a3b0e-5d0e-4d3b-9a77-1c1f7f0a0a0a");
    expect(decodeJobCursor(c)).toEqual({ createdOn: "2026-01-01T10:00:00.123456Z", id: "0b5a3b0e-5d0e-4d3b-9a77-1c1f7f0a0a0a" });
    expect(decodeJobCursor("nonsense")).toBeNull();
    expect(decodeJobCursor(Buffer.from("x|y").toString("base64url"))).toBeNull();
  });
});
