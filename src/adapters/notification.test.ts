import { describe, expect, it, vi } from "vitest";
import { BrevoSender, EmailSendError, isReservedAddress, parseSender } from "./notification.js";

// Brevo adapter: request shape and error handling, against a stubbed fetch (nothing is sent).

function stubFetch(status: number, body: unknown) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
}

describe("parseSender", () => {
  it("splits a name and an address", () => {
    expect(parseSender("Premium EC <hello@shop.com.bd>")).toEqual({ name: "Premium EC", email: "hello@shop.com.bd" });
    expect(parseSender('"Premium EC" <hello@shop.com.bd>')).toEqual({ name: "Premium EC", email: "hello@shop.com.bd" });
  });
  it("takes a bare address", () => {
    expect(parseSender(" hello@shop.com.bd ")).toEqual({ email: "hello@shop.com.bd" });
  });
});

describe("BrevoSender", () => {
  const email = { to: "ayesha@example.com", subject: "Hi", html: "<p>Hi</p>", text: "Hi", fromName: "My Shop", tags: ["account.welcome"] };

  it("posts a transactional email and returns Brevo's message id", async () => {
    const fetch = stubFetch(201, { messageId: "<abc@smtp-relay>" });
    const result = await new BrevoSender("key-123", { fetch }).sendEmail({
      ...email,
      attachments: [{ filename: "report.csv", content: "a,b\n1,2", contentType: "text/csv" }],
    });
    expect(result).toEqual({ id: "<abc@smtp-relay>" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.brevo.com/v3/smtp/email");
    expect((init!.headers as Record<string, string>)["api-key"]).toBe("key-123");
    expect((init!.headers as Record<string, string>)["X-Sib-Sandbox"]).toBeUndefined();
    const body = JSON.parse(String(init!.body));
    expect(body.to).toEqual([{ email: "ayesha@example.com" }]);
    expect(body.sender.name).toBe("My Shop");
    expect(body.tags).toEqual(["account.welcome"]);
    expect(body).toMatchObject({ subject: "Hi", htmlContent: "<p>Hi</p>", textContent: "Hi" });
    expect(body.attachment).toEqual([{ name: "report.csv", content: Buffer.from("a,b\n1,2").toString("base64") }]);
    expect(body.replyTo).toBeUndefined();
  });

  it("sets Reply-To when given", async () => {
    const fetch = stubFetch(201, { messageId: "x" });
    await new BrevoSender("k", { fetch }).sendEmail({ ...email, replyTo: "support@shop.com.bd" });
    expect(JSON.parse(String(fetch.mock.calls[0]![1]!.body)).replyTo).toEqual({ email: "support@shop.com.bd" });
  });

  it("asks Brevo not to deliver in sandbox mode", async () => {
    const fetch = stubFetch(201, { messageId: "x" });
    await new BrevoSender("k", { fetch, sandbox: true }).sendEmail(email);
    expect((fetch.mock.calls[0]![1]!.headers as Record<string, string>)["X-Sib-Sandbox"]).toBe("drop");
  });

  it("does not retry a refused email (bad sender or key)", async () => {
    const fetch = stubFetch(400, { code: "invalid_parameter", message: "sender is not valid" });
    const error = await new BrevoSender("k", { fetch }).sendEmail(email).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmailSendError);
    expect(error).toMatchObject({ status: 400, retryable: false });
    expect((error as Error).message).toContain("sender is not valid");
  });

  it("retries rate limits and server errors", async () => {
    for (const status of [429, 503]) {
      const error = await new BrevoSender("k", { fetch: stubFetch(status, {}) }).sendEmail(email).catch((e: unknown) => e);
      expect(error).toMatchObject({ status, retryable: true });
    }
  });

  it("health check: only an unknown key fails; a send-only key is fine", async () => {
    expect(await new BrevoSender("k", { fetch: stubFetch(200, {}) }).healthCheck()).toMatchObject({ ok: true });
    expect(await new BrevoSender("k", { fetch: stubFetch(403, { code: "permission_denied" }) }).healthCheck()).toMatchObject({ ok: true });
    expect(await new BrevoSender("k", { fetch: stubFetch(401, { code: "unauthorized" }) }).healthCheck()).toMatchObject({ ok: false });
  });
});

describe("isReservedAddress", () => {
  it("catches test and documentation domains", () => {
    for (const a of ["e2e+x@example.com", "a@mail.example.org", "a@example.net", "a@shop.test", "a@x.invalid", "a@localhost"]) {
      expect(isReservedAddress(a), a).toBe(true);
    }
  });
  it("lets real addresses through", () => {
    for (const a of ["ayesha@gmail.com", "hello@shop.com.bd", "a@notexample.com", "a@example.com.bd"]) {
      expect(isReservedAddress(a), a).toBe(false);
    }
  });
});
