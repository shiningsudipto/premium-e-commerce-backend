import { settings } from "../../contracts/settings.js";
import type { Actor, ActorRef } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { forgetPrincipal } from "../../core/authenticate.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { hasUnpaidApprovedEarnings } from "../affiliates/affiliates.service.js";
import { balances } from "../store-credit/store-credit.service.js";

// Privacy center (spec §5.8, §12.4): export, deletion request with a grace period (D9),
// and anonymization that keeps orders for accounting but removes personal data.

export async function exportCustomerData(customerId: string) {
  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    include: {
      addresses: true,
      orders: { include: { lines: { select: { titleSnapshot: true, variantTitle: true, skuSnapshot: true, quantity: true, totalMinor: true } } } },
      reviews: { select: { productId: true, rating: true, title: true, body: true, createdAt: true } },
      storeCredit: true,
      affiliate: { select: { status: true, termsVersion: true, termsAcceptedAt: true, application: true, createdAt: true } },
    },
  });
  if (!customer) throw notFound("Customer");
  const { passwordHash: _hash, ...profile } = customer;
  return {
    exportedAt: new Date().toISOString(),
    profile: { ...profile, addresses: undefined, orders: undefined, reviews: undefined, storeCredit: undefined, affiliate: undefined },
    addresses: customer.addresses,
    orders: customer.orders.map((o) => ({
      id: o.id,
      number: o.number,
      status: o.status,
      placedAt: o.placedAt,
      currency: o.currency,
      totalMinor: o.totalMinor,
      shippingAddress: o.shippingAddress,
      billingAddress: o.billingAddress,
      lines: o.lines,
    })),
    reviews: customer.reviews,
    storeCredit: { balances: await balances(customerId), entries: customer.storeCredit },
    affiliate: customer.affiliate,
  };
}

export async function requestDeletion(actor: Actor) {
  if (await hasUnpaidApprovedEarnings(actor.id!)) {
    throw new DomainError("DELETION_BLOCKED", "Your account has approved affiliate earnings that haven't been paid yet. Request a payout first.");
  }
  const graceDays = await settings.get("privacy.deletion_grace_days");
  await prisma.$transaction(async (tx) => {
    await tx.customer.update({ where: { id: actor.id }, data: { deletionRequestedAt: new Date() } });
    await writeEvent(tx, "customer.deletion_requested", { customerId: actor.id, graceDays }, actor);
  });
  const scheduledFor = new Date(Date.now() + graceDays * 86400_000);
  // with no grace period, anonymize right away
  if (graceDays === 0) await anonymize({ type: "system", id: "privacy" }, actor.id!, "Customer request");
  return { scheduledFor: scheduledFor.toISOString() };
}

export async function cancelDeletion(actor: Actor) {
  const res = await prisma.customer.updateMany({ where: { id: actor.id, anonymizedAt: null }, data: { deletionRequestedAt: null } });
  if (!res.count) throw notFound("Customer");
}

export async function anonymize(who: Actor | ActorRef, customerId: string, reason: string) {
  const customer = await prisma.customer.findUnique({ where: { id: customerId } });
  if (!customer) throw notFound("Customer");
  if (customer.anonymizedAt) return;
  const now = new Date();
  const countryOnly = (a: unknown) => ({ country: (a as { country?: string } | null)?.country ?? null }) as Prisma.InputJsonValue;
  await prisma.$transaction(
    async (tx) => {
      const orders = await tx.order.findMany({ where: { customerId }, select: { id: true, shippingAddress: true, billingAddress: true } });
      for (const o of orders) {
        await tx.order.update({
          where: { id: o.id },
          data: {
            email: `deleted+${o.id}@anonymized.invalid`,
            shippingAddress: countryOnly(o.shippingAddress),
            billingAddress: countryOnly(o.billingAddress),
            notes: null,
          },
        });
      }
      await tx.address.deleteMany({ where: { customerId } });
      await tx.segmentMembership.deleteMany({ where: { customerId } });
      await tx.refreshToken.updateMany({ where: { audience: "CUSTOMER", subjectId: customerId, revokedAt: null }, data: { revokedAt: now } });
      await tx.cart.updateMany({
        where: { customerId, status: "ACTIVE" },
        data: { status: "ABANDONED", email: null, shippingAddress: Prisma.DbNull, billingAddress: Prisma.DbNull, referral: Prisma.DbNull },
      });
      await tx.affiliateProfile.updateMany({
        where: { customerId, status: { in: ["PENDING", "ACTIVE", "SUSPENDED"] } },
        data: { status: "CLOSED", application: {}, notes: null },
      });
      await tx.customer.update({
        where: { id: customerId },
        data: {
          email: null,
          phone: null,
          firstName: null,
          lastName: null,
          passwordHash: null,
          customFields: {},
          tags: [],
          acceptsMarketing: false,
          anonymizedAt: now,
          archivedAt: now,
        },
      });
      await recordAudit(tx, who, { action: "customer.anonymized", entityType: "Customer", entityId: customerId, reason });
      await writeEvent(tx, "customer.deleted", { customerId }, who);
    },
    { timeout: 60_000 },
  );
  forgetPrincipal("customer", customerId);
}

// Scheduled: anonymize accounts whose grace period has passed.
export async function processDueDeletions() {
  const graceDays = await settings.get("privacy.deletion_grace_days");
  const due = await prisma.customer.findMany({
    where: { anonymizedAt: null, deletionRequestedAt: { lte: new Date(Date.now() - graceDays * 86400_000) } },
    select: { id: true },
    take: 100,
  });
  for (const c of due) {
    if (await hasUnpaidApprovedEarnings(c.id)) continue;
    await anonymize({ type: "system", id: "privacy" }, c.id, "Deletion requested by customer");
  }
  return due.length;
}
