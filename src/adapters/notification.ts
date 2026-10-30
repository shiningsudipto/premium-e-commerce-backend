import nodemailer, { type Transporter } from "nodemailer";
import { env } from "../config/env.js";
import { logger } from "../core/logger.js";

// NotificationSender adapter (spec §11.4). Email only in Phase 1.
export type OutgoingEmail = {
  to: string;
  subject: string;
  html: string;
  text: string;
  fromName?: string;
  attachments?: Array<{ filename: string; content: string; contentType?: string }>;
};

export interface NotificationSender {
  sendEmail(message: OutgoingEmail): Promise<{ id?: string }>;
  healthCheck(): Promise<{ ok: boolean; message?: string }>;
}

function fromHeader(name?: string) {
  if (!name) return env.EMAIL_FROM;
  const address = env.EMAIL_FROM.match(/<(.+)>/)?.[1] ?? env.EMAIL_FROM;
  return `${name} <${address}>`;
}

class SmtpSender implements NotificationSender {
  private transport: Transporter;

  constructor(url: string) {
    this.transport = nodemailer.createTransport(url);
  }

  async sendEmail(m: OutgoingEmail) {
    const info = await this.transport.sendMail({
      from: fromHeader(m.fromName),
      to: m.to,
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
  async sendEmail(m: OutgoingEmail) {
    logger.info({ to: m.to, subject: m.subject, text: m.text }, "email (not sent: SMTP_URL unset)");
    return {};
  }

  async healthCheck() {
    return { ok: true, message: "logging only" };
  }
}

export const notificationSender: NotificationSender = env.SMTP_URL ? new SmtpSender(env.SMTP_URL) : new LogSender();
