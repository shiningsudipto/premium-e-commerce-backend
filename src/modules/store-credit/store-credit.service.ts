import type { Actor, ActorRef } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { pageArgs, toPage, type CursorQuery } from "../../core/pagination.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";

type Tx = Prisma.TransactionClient;

// Store credit ledger (spec §5.10): append-only; the balance is the sum of unexpired entries.
// Phase 2 issues credit (returns, affiliate rewards, adjustments); spending it at checkout
// arrives with gift cards in Phase 3.
export async function addEntry(
  tx: Tx,
  who: Actor | ActorRef,
  input: {
    customerId: string;
    amountMinor: number;
    currency: string;
    reason: string;
    note?: string;
    sourceType?: string;
    sourceId?: string;
    expiresAt?: Date | null;
  },
) {
  if (input.amountMinor === 0) throw new DomainError("BAD_REQUEST", "Store credit amount can't be zero");
  const entry = await tx.storeCreditEntry.create({ data: { ...input, createdById: who.id ?? null } });
  await writeEvent(
    tx,
    "store_credit.changed",
    { customerId: input.customerId, entryId: entry.id, amountMinor: input.amountMinor, currency: input.currency, reason: input.reason },
    who,
  );
  return entry;
}

export async function balances(customerId: string, db: Tx | typeof prisma = prisma) {
  const now = new Date();
  const rows = await db.storeCreditEntry.groupBy({
    by: ["currency"],
    where: { customerId, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
    _sum: { amountMinor: true },
  });
  return rows.map((r) => ({ currency: r.currency, balanceMinor: r._sum.amountMinor ?? 0 }));
}

export async function ledger(customerId: string, q: CursorQuery) {
  const rows = await prisma.storeCreditEntry.findMany({ ...pageArgs(q), where: { customerId } });
  return toPage(rows, q.limit);
}

export async function adjustByAdmin(actor: Actor, customerId: string, input: { amountMinor: number; currency: string; note: string; expiresAt?: Date | null }) {
  return prisma.$transaction(async (tx) => {
    if (!(await tx.customer.findUnique({ where: { id: customerId }, select: { id: true } }))) throw notFound("Customer");
    const entry = await addEntry(tx, actor, {
      customerId,
      amountMinor: input.amountMinor,
      currency: input.currency,
      reason: "adjustment",
      note: input.note,
      expiresAt: input.expiresAt,
    });
    await recordAudit(tx, actor, { action: "store_credit.adjusted", entityType: "Customer", entityId: customerId, after: entry, reason: input.note });
    return entry;
  });
}
