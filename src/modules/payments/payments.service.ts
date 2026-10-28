import { manualPaymentProvider } from "../../adapters/payment-manual.js";
import { allPaymentProviders, paymentProvider, registerPaymentProvider, type PaymentContext } from "../../adapters/payment.js";
import type { Actor, ActorRef } from "../../core/actor.js";
import { DomainError } from "../../core/errors.js";
import { logger } from "../../core/logger.js";
import { writeEvent } from "../../core/outbox.js";
import { Prisma, type Payment, type PaymentStatus, type TransactionKind } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { paymentStates } from "../orders/order.states.js";

type Tx = Prisma.TransactionClient;
type Who = Actor | ActorRef;

registerPaymentProvider(manualPaymentProvider);

export { paymentProvider };

// Payment methods offered at checkout, filtered by market/currency/total (spec §5.7).
export async function availableMethods(ctx: PaymentContext) {
  const out: { key: string; label: string; payLater: boolean }[] = [];
  for (const p of allPaymentProviders()) {
    if (await p.isAvailable(ctx)) out.push({ key: p.key, label: await p.label(ctx), payLater: p.payLater });
  }
  return out;
}

export async function recordTransaction(
  tx: Tx,
  payment: Payment,
  kind: TransactionKind,
  status: "SUCCESS" | "FAILED" | "PENDING",
  amountMinor: number,
  providerRef?: string | null,
  raw: Record<string, unknown> = {},
) {
  await tx.transaction.create({
    data: { paymentId: payment.id, kind, status, amountMinor, providerRef: providerRef ?? null, raw: raw as Prisma.InputJsonValue },
  });
}

// Moves a payment through its state machine (spec §14.2) with optimistic locking.
export async function movePayment(tx: Tx, payment: Payment, to: PaymentStatus, data: Prisma.PaymentUpdateManyMutationInput = {}) {
  paymentStates.assert(payment.status, to);
  const res = await tx.payment.updateMany({ where: { id: payment.id, version: payment.version }, data: { ...data, status: to, version: { increment: 1 } } });
  if (res.count === 0) throw new DomainError("VERSION_CONFLICT", "Payment changed concurrently; retry");
  return tx.payment.findUniqueOrThrow({ where: { id: payment.id } });
}

// Called after the order transaction commits: provider calls never run inside a DB transaction.
export async function startSession(paymentId: string, input: { orderNumber: string; email: string; marketId: string }, who: Who) {
  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
  const provider = paymentProvider(payment.provider);
  try {
    const result = await provider.createSession({
      paymentId: payment.id,
      orderId: payment.orderId,
      orderNumber: input.orderNumber,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      email: input.email,
      marketId: input.marketId,
    });
    return prisma.payment.update({
      where: { id: payment.id },
      data: { session: result.session as Prisma.InputJsonValue, providerRef: result.providerRef ?? payment.providerRef },
    });
  } catch (err) {
    logger.error({ err, paymentId }, "payment session failed");
    await prisma.$transaction(async (tx) => {
      const failed = await movePayment(tx, payment, "FAILED");
      await recordTransaction(tx, failed, "AUTHORIZE", "FAILED", payment.amountMinor, null, { error: (err as Error).message });
      await writeEvent(tx, "payment.failed", { paymentId, orderId: payment.orderId, reason: (err as Error).message }, who);
    });
    throw new DomainError("PAYMENT_FAILED", "The payment could not be started");
  }
}
