import { settings } from "../../contracts/settings.js";
import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { logger } from "../../core/logger.js";
import { pageArgs, toPage, type CursorQuery } from "../../core/pagination.js";
import { signToken, verifyToken } from "../../core/tokens.js";
import type { NewsletterStatus, Prisma } from "../../generated/prisma/client.js";
import { currentTenantId, prisma } from "../../lib/prisma.js";
import { sendTemplatedEmail, storefrontUrl } from "../notifications/notifications.service.js";

// Newsletter sign-ups (double opt-in). A sign-up is PENDING until the confirmation link in the
// email is clicked, then SUBSCRIBED; the unsubscribe link (or staff) makes it UNSUBSCRIBED.
// Confirming or unsubscribing also sets the matching customer's "accepts marketing" flag, which
// marketing emails such as abandoned-cart reminders check.

const CONFIRM_TTL = 7 * 86400;
const UNSUBSCRIBE_TTL = 5 * 365 * 86400;
// no second confirmation email to the same address within this time
const RESEND_AFTER_MS = 10 * 60_000;

export type SubscribeInput = { email: string; locale?: string | null; source?: string | null; consentText?: string | null };
export type SubscribeResult = { status: "pending" | "subscribed" };

const setMarketing = (tx: Prisma.TransactionClient, email: string, accepts: boolean) =>
  tx.customer.updateMany({ where: { email }, data: { acceptsMarketing: accepts } });

export async function unsubscribeUrl(id: string, locale?: string | null) {
  const token = await signToken({ sub: id, aud: "newsletter-unsubscribe" }, UNSUBSCRIBE_TTL);
  return storefrontUrl(`/newsletter/unsubscribe?token=${encodeURIComponent(token)}`, { locale });
}

export async function subscribe(input: SubscribeInput, marketId?: string): Promise<SubscribeResult> {
  const email = input.email.trim().toLowerCase();
  const tenantId = currentTenantId();
  const existing = await prisma.newsletterSubscriber.findUnique({ where: { tenantId_email: { tenantId, email } } });
  if (existing?.status === "SUBSCRIBED") return { status: "subscribed" };

  const customer = await prisma.customer.findUnique({ where: { tenantId_email: { tenantId, email } }, select: { id: true } });
  const details = {
    locale: input.locale ?? existing?.locale ?? null,
    source: input.source ?? existing?.source ?? null,
    consentText: input.consentText ?? existing?.consentText ?? null,
    customerId: customer?.id ?? existing?.customerId ?? null,
  };

  if (!(await settings.get("newsletter.double_opt_in"))) {
    await prisma.$transaction(async (tx) => {
      await tx.newsletterSubscriber.upsert({
        where: { tenantId_email: { tenantId, email } },
        create: { email, ...details, status: "SUBSCRIBED", confirmedAt: new Date() },
        update: { ...details, status: "SUBSCRIBED", confirmedAt: new Date(), unsubscribedAt: null },
      });
      await setMarketing(tx, email, true);
    });
    return { status: "subscribed" };
  }

  const row = await prisma.newsletterSubscriber.upsert({
    where: { tenantId_email: { tenantId, email } },
    create: { email, ...details, status: "PENDING" },
    update: { ...details, status: "PENDING", unsubscribedAt: null },
  });
  const recentlySent = row.confirmSentAt && Date.now() - row.confirmSentAt.getTime() < RESEND_AFTER_MS;
  if (!recentlySent) {
    try {
      const token = await signToken({ sub: row.id, aud: "newsletter-confirm" }, CONFIRM_TTL);
      const result = await sendTemplatedEmail({
        templateKey: "newsletter.confirm",
        to: email,
        locale: row.locale,
        data: {
          confirmUrl: await storefrontUrl(`/newsletter/confirm?token=${encodeURIComponent(token)}`, {
            locale: row.locale,
            marketId,
          }),
          unsubscribeUrl: await unsubscribeUrl(row.id, row.locale),
        },
      });
      if ("sent" in result) await prisma.newsletterSubscriber.update({ where: { id: row.id }, data: { confirmSentAt: new Date() } });
      else logger.warn({ result }, "newsletter confirmation not sent");
    } catch (err) {
      // the sign-up is kept; signing up again resends the email
      logger.error({ err }, "newsletter confirmation email failed");
    }
  }
  return { status: "pending" };
}

const invalidLink = () => new DomainError("BAD_REQUEST", "This link has expired or isn't valid");

export async function confirm(token: string) {
  const claims = await verifyToken(token, ["newsletter-confirm"]).catch(() => {
    throw invalidLink();
  });
  return prisma.$transaction(async (tx) => {
    const row = await tx.newsletterSubscriber.findUnique({ where: { id: claims.sub } });
    if (!row) throw invalidLink();
    if (row.status !== "SUBSCRIBED") {
      await tx.newsletterSubscriber.update({
        where: { id: row.id },
        data: { status: "SUBSCRIBED", confirmedAt: row.confirmedAt ?? new Date(), unsubscribedAt: null },
      });
      await setMarketing(tx, row.email, true);
    }
    return { status: "subscribed" as const };
  });
}

export async function unsubscribe(token: string) {
  const claims = await verifyToken(token, ["newsletter-unsubscribe"]).catch(() => {
    throw invalidLink();
  });
  const row = await prisma.newsletterSubscriber.findUnique({ where: { id: claims.sub }, select: { id: true } });
  if (!row) throw invalidLink();
  await unsubscribeById(row.id);
  return { status: "unsubscribed" as const };
}

async function unsubscribeById(id: string, actor?: Actor) {
  await prisma.$transaction(async (tx) => {
    const row = await tx.newsletterSubscriber.findUnique({ where: { id } });
    if (!row) throw notFound("Subscriber");
    if (row.status !== "UNSUBSCRIBED") {
      await tx.newsletterSubscriber.update({ where: { id }, data: { status: "UNSUBSCRIBED", unsubscribedAt: new Date() } });
      await setMarketing(tx, row.email, false);
    }
    if (actor) {
      await recordAudit(tx, actor, {
        action: "newsletter.unsubscribed",
        entityType: "NewsletterSubscriber",
        entityId: id,
        before: { status: row.status },
      });
    }
  });
}

// ── Admin ────────────────────────────────────────────────────────────────────

export type SubscriberFilter = { q?: string; status?: NewsletterStatus };

const whereFor = (f: SubscriberFilter): Prisma.NewsletterSubscriberWhereInput => ({
  ...(f.status ? { status: f.status } : {}),
  ...(f.q?.trim() ? { email: { contains: f.q.trim().toLowerCase() } } : {}),
});

export async function listSubscribers(q: CursorQuery & SubscriberFilter) {
  return toPage(await prisma.newsletterSubscriber.findMany({ ...pageArgs(q), where: whereFor(q) }), q.limit);
}

export async function subscriberCounts() {
  const rows = await prisma.newsletterSubscriber.groupBy({ by: ["status"], _count: { _all: true } });
  const count = (s: NewsletterStatus) => rows.find((r) => r.status === s)?._count._all ?? 0;
  return { subscribed: count("SUBSCRIBED"), pending: count("PENDING"), unsubscribed: count("UNSUBSCRIBED") };
}

export function exportSubscribers(f: SubscriberFilter) {
  return prisma.newsletterSubscriber.findMany({ where: whereFor(f), orderBy: { createdAt: "desc" }, take: 50_000 });
}

export const adminUnsubscribe = (actor: Actor, id: string) => unsubscribeById(id, actor);

// Erases the record (e.g. a deletion request); the customer's marketing flag goes off too.
export async function deleteSubscriber(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const row = await tx.newsletterSubscriber.findUnique({ where: { id } });
    if (!row) throw notFound("Subscriber");
    await tx.newsletterSubscriber.delete({ where: { id } });
    await setMarketing(tx, row.email, false);
    await recordAudit(tx, actor, {
      action: "newsletter.deleted",
      entityType: "NewsletterSubscriber",
      entityId: id,
      before: { email: row.email, status: row.status },
    });
  });
}
