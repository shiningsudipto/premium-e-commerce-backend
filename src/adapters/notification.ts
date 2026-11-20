import nodemailer, { type Transporter } from "nodemailer";
import { env } from "../config/env.js";
import { logger } from "../core/logger.js";

// NotificationSender adapter (spec §11.4). Email only for now: Brevo's transactional API when
// BREVO_API_KEY is set, otherwise SMTP_URL, otherwise the log (development).
export type OutgoingEmail = {
  to: string;
  subject: string;
  html: string;
  text: string;
  fromName?: string;
  // where customer replies go (the store's support inbox)
  replyTo?: string;
  // labels for the provider's statistics (Brevo shows them per tag), e.g. the template key
  tags?: string[];
  attachments?: Array<{ filename: string; content: string; contentType?: string }>;
};

export interface NotificationSender {
  readonly kind: "brevo" | "smtp" | "log";
  sendEmail(message: OutgoingEmail): Promise<{ id?: string }>;
  healthCheck(): Promise<{ ok: boolean; message?: string }>;
}

// "Name <address>" or a bare address → its parts
export function parseSender(from: string): { name?: string; email: string } {
  const match = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (match) return { name: match[1]!.trim() || undefined, email: match[2]!.trim() };
  return { email: from.trim() };
}

function fromHeader(name?: string) {
  if (!name) return env.EMAIL_FROM;
  return `${name} <${parseSender(env.EMAIL_FROM).email}>`;
}

// A failed send. `retryable` is false when sending again can't help (bad sender, bad key,
// invalid address), so callers can stop retrying.
export class EmailSendError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "EmailSendError";
  }
}

const BREVO_API = "https://api.brevo.com/v3";

// Brevo transactional email (https://developers.brevo.com/reference/sendtransacemail).
export class BrevoSender implements NotificationSender {
  readonly kind = "brevo" as const;

  constructor(
    private readonly apiKey: string,
    private readonly options: { sandbox?: boolean; fetch?: typeof fetch } = {},
  ) {}

  private headers(): Record<string, string> {
    return {
      "api-key": this.apiKey,
      accept: "application/json",
      "content-type": "application/json",
      ...(this.options.sandbox ? { "X-Sib-Sandbox": "drop" } : {}),
    };
  }

  async sendEmail(m: OutgoingEmail) {
    const sender = parseSender(env.EMAIL_FROM);
    const body = {
      sender: { email: sender.email, name: m.fromName ?? sender.name },
      to: [{ email: m.to }],
      ...(m.replyTo ? { replyTo: { email: m.replyTo } } : {}),
      subject: m.subject,
      htmlContent: m.html,
      textContent: m.text,
      ...(m.tags?.length ? { tags: m.tags } : {}),
      ...(m.attachments?.length ? { attachment: m.attachments.map((a) => ({ name: a.filename, content: Buffer.from(a.content).toString("base64") })) } : {}),
    };
    const doFetch = this.options.fetch ?? fetch;
    let res: Response;
    try {
      res = await doFetch(`${BREVO_API}/smtp/email`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new EmailSendError(`Brevo unreachable: ${(err as Error).message}`, null, true);
    }
    const json = (await res.json().catch(() => ({}))) as { messageId?: string; code?: string; message?: string };
    if (!res.ok) {
      // 429 and 5xx are worth another try; 400/401/403 (bad sender, key or address) are not
      const retryable = res.status === 429 || res.status >= 500;
      throw new EmailSendError(`Brevo ${res.status} ${json.code ?? ""}: ${json.message ?? "send failed"}`.trim(), res.status, retryable);
    }
    return { id: json.messageId };
  }

  // A key restricted to sending (Brevo's restricted API keys) may not read /account; only an
  // unknown or revoked key (401) is a failure.
  async healthCheck() {
    try {
      const res = await (this.options.fetch ?? fetch)(`${BREVO_API}/account`, { headers: this.headers(), signal: AbortSignal.timeout(10_000) });
      if (res.status === 401) return { ok: false, message: "Brevo rejected the API key" };
      if (res.ok) return { ok: true, message: "Connected to Brevo" };
      if (res.status === 403) return { ok: true, message: "API key accepted (restricted key)" };
      return { ok: false, message: `Brevo answered ${res.status}` };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }
}

class SmtpSender implements NotificationSender {
  readonly kind = "smtp" as const;
  private transport: Transporter;

  constructor(url: string) {
    this.transport = nodemailer.createTransport(url);
  }

  async sendEmail(m: OutgoingEmail) {
    const info = await this.transport.sendMail({
      from: fromHeader(m.fromName),
      to: m.to,
      ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      subject: m.subject,
      html: m.html,
      text: m.text,
      attachments: m.attachments,
    });
    return { id: info.messageId };
  }

  async healthCheck() {
    try {
      await this.transport.verify();
      return { ok: true };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }
}

// Development fallback: logs instead of sending.
class LogSender implements NotificationSender {
  readonly kind = "log" as const;

  async sendEmail(m: OutgoingEmail) {
    logger.info({ to: m.to, subject: m.subject, text: m.text }, "email (not sent: no BREVO_API_KEY or SMTP_URL)");
    return {};
  }

  async healthCheck() {
    return { ok: true, message: "logging only" };
  }
}

// Domains reserved for documentation and testing (RFC 2606/6761). Tests and e2e runs create
// accounts like e2e+…@example.com; mail to them can only bounce and hurts the sender's
// reputation, so it is logged instead of sent, whatever the provider.
export function isReservedAddress(address: string) {
  const domain = address.split("@").pop()?.trim().toLowerCase() ?? "";
  return /(^|\.)example\.(com|org|net)$/.test(domain) || /\.(test|invalid|localhost|example)$/.test(domain) || domain === "localhost";
}

class ReservedDomainGuard implements NotificationSender {
  readonly kind: NotificationSender["kind"];
  private readonly log = new LogSender();

  constructor(private readonly inner: NotificationSender) {
    this.kind = inner.kind;
  }

  sendEmail(m: OutgoingEmail) {
    return isReservedAddress(m.to) ? this.log.sendEmail(m) : this.inner.sendEmail(m);
  }

  healthCheck() {
    return this.inner.healthCheck();
  }
}

function createSender(): NotificationSender {
  if (env.BREVO_API_KEY) return new ReservedDomainGuard(new BrevoSender(env.BREVO_API_KEY, { sandbox: env.BREVO_SANDBOX === "true" }));
  if (env.SMTP_URL) return new ReservedDomainGuard(new SmtpSender(env.SMTP_URL));
  return new LogSender();
}

export const notificationSender: NotificationSender = createSender();
