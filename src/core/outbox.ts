import type { Prisma } from "../generated/prisma/client.js";
import { currentTenantId } from "../lib/prisma.js";
import { actorRef, type Actor, type ActorRef } from "./actor.js";
import { currentCorrelationId } from "./logger.js";

export const OUTBOX_CHANNEL = "outbox_events";

// Envelope delivered to subscribers (spec §11.2).
export type DomainEvent<T = Record<string, unknown>> = {
  id: string;
  tenantId?: string;
  type: string;
  version: number;
  occurredAt: string;
  actor: ActorRef;
  correlationId?: string;
  data: T;
};

type Tx = Prisma.TransactionClient;

// Writes the event in the caller's transaction (spec §11.1), so the event exists if and
// only if the data change committed. NOTIFY inside a transaction is delivered on commit,
// which wakes the worker (and API cache listeners) without polling delay.
export async function writeEvent(tx: Tx, type: string, data: Record<string, unknown>, actor: Actor | ActorRef, version = 1): Promise<string> {
  const event = await tx.outboxEvent.create({
    data: {
      tenantId: currentTenantId(),
      type,
      version,
      payload: data as Prisma.InputJsonValue,
      actor: actorRef(actor as Actor) as Prisma.InputJsonValue,
      correlationId: currentCorrelationId() ?? null,
    },
    select: { id: true },
  });
  await tx.$executeRaw`SELECT pg_notify(${OUTBOX_CHANNEL}, ${JSON.stringify({ id: event.id, type })})`;
  return event.id;
}
