import { settings } from "../../contracts/settings.js";
import { actorRef, type Actor, type ActorRef } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { Prisma, type AdjustmentReason, type OversellPolicy } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { defaultLocationId } from "../markets/markets.service.js";

type Tx = Prisma.TransactionClient;
type Who = Actor | ActorRef;

export type StockLine = { variantId: string; quantity: number; policy: OversellPolicy };

type LevelRow = { id: string; variantId: string; available: number; lowStockThreshold: number | null };

async function ensureLevel(tx: Tx, variantId: string, locationId: string) {
  await tx.$executeRaw`
    INSERT INTO "InventoryLevel" ("id", "variantId", "locationId", "updatedAt")
    VALUES (gen_random_uuid()::text, ${variantId}, ${locationId}, now())
    ON CONFLICT ("variantId", "locationId") DO NOTHING`;
}

async function log(
  tx: Tx,
  who: Who,
  entry: { variantId: string; locationId: string; reason: AdjustmentReason; onHandDelta?: number; reservedDelta?: number; note?: string; orderId?: string },
) {
  const ref = actorRef(who as Actor);
  await tx.inventoryAdjustment.create({ data: { ...entry, actorType: ref.type, actorId: ref.id ?? null } });
}

// Emits inventory.low_stock / out_of_stock / back_in_stock when a change crosses a threshold.
async function stockEvents(tx: Tx, who: Who, level: LevelRow, availableDelta: number) {
  const after = level.available;
  const before = after - availableDelta;
  const threshold = level.lowStockThreshold ?? (await settings.get("inventory.low_stock_threshold"));
  const data = { variantId: level.variantId, levelId: level.id, available: after };
  if (before > 0 && after <= 0) await writeEvent(tx, "inventory.out_of_stock", data, who);
  else if (before > threshold && after <= threshold) await writeEvent(tx, "inventory.low_stock", { ...data, threshold }, who);
  if (before <= 0 && after > 0) await writeEvent(tx, "inventory.back_in_stock", data, who);
}

// Reserve stock for order placement (spec §3.6). DENY products use a conditional update so
// two concurrent orders for the last unit can't both succeed; BACKORDER/PREORDER may go negative.
export async function reserve(tx: Tx, who: Who, lines: StockLine[], orderId: string, locationId?: string) {
  const loc = locationId ?? (await defaultLocationId(tx));
  for (const line of lines) {
    await ensureLevel(tx, line.variantId, loc);
    const rows =
      line.policy === "DENY"
        ? await tx.$queryRaw<LevelRow[]>`
            UPDATE "InventoryLevel" SET "available" = "available" - ${line.quantity}, "reserved" = "reserved" + ${line.quantity}, "updatedAt" = now()
            WHERE "variantId" = ${line.variantId} AND "locationId" = ${loc} AND "available" >= ${line.quantity}
            RETURNING "id", "variantId", "available", "lowStockThreshold"`
        : await tx.$queryRaw<LevelRow[]>`
            UPDATE "InventoryLevel" SET "available" = "available" - ${line.quantity}, "reserved" = "reserved" + ${line.quantity}, "updatedAt" = now()
            WHERE "variantId" = ${line.variantId} AND "locationId" = ${loc}
            RETURNING "id", "variantId", "available", "lowStockThreshold"`;
    if (rows.length === 0) {
      throw new DomainError("INSUFFICIENT_STOCK", "Not enough stock for one or more items", { variantId: line.variantId, requested: line.quantity });
    }
    await log(tx, who, { variantId: line.variantId, locationId: loc, reason: "ORDER_RESERVED", reservedDelta: line.quantity, orderId });
    await stockEvents(tx, who, rows[0]!, -line.quantity);
  }
}

// Return reserved units to available (cancellation, expired unpaid order).
export async function release(tx: Tx, who: Who, lines: Omit<StockLine, "policy">[], orderId: string, locationId?: string) {
  const loc = locationId ?? (await defaultLocationId(tx));
  for (const line of lines.filter((l) => l.quantity > 0)) {
    const rows = await tx.$queryRaw<LevelRow[]>`
      UPDATE "InventoryLevel" SET "available" = "available" + ${line.quantity}, "reserved" = GREATEST("reserved" - ${line.quantity}, 0), "updatedAt" = now()
      WHERE "variantId" = ${line.variantId} AND "locationId" = ${loc}
      RETURNING "id", "variantId", "available", "lowStockThreshold"`;
    if (!rows[0]) continue;
    await log(tx, who, { variantId: line.variantId, locationId: loc, reason: "ORDER_RELEASED", reservedDelta: -line.quantity, orderId });
    await stockEvents(tx, who, rows[0], line.quantity);
  }
}

// Fulfilled units leave the building: on hand and reserved both drop; available is unchanged.
export async function commitFulfilled(tx: Tx, who: Who, lines: Omit<StockLine, "policy">[], orderId: string, locationId: string) {
  for (const line of lines.filter((l) => l.quantity > 0)) {
    await tx.$executeRaw`
      UPDATE "InventoryLevel" SET "onHand" = "onHand" - ${line.quantity}, "reserved" = GREATEST("reserved" - ${line.quantity}, 0), "updatedAt" = now()
      WHERE "variantId" = ${line.variantId} AND "locationId" = ${locationId}`;
    await log(tx, who, {
      variantId: line.variantId,
      locationId,
      reason: "ORDER_FULFILLED",
      onHandDelta: -line.quantity,
      reservedDelta: -line.quantity,
      orderId,
    });
  }
}

// Manual adjustment or restock: on hand and available move together.
export async function adjust(
  tx: Tx,
  who: Who,
  input: { variantId: string; locationId?: string; delta: number; reason: AdjustmentReason; note?: string; orderId?: string },
) {
  const loc = input.locationId ?? (await defaultLocationId(tx));
  await ensureLevel(tx, input.variantId, loc);
  const rows = await tx.$queryRaw<(LevelRow & { onHand: number })[]>`
    UPDATE "InventoryLevel" SET "onHand" = "onHand" + ${input.delta}, "available" = "available" + ${input.delta}, "updatedAt" = now()
    WHERE "variantId" = ${input.variantId} AND "locationId" = ${loc}
    RETURNING "id", "variantId", "available", "onHand", "lowStockThreshold"`;
  const level = rows[0]!;
  await log(tx, who, { variantId: input.variantId, locationId: loc, reason: input.reason, onHandDelta: input.delta, note: input.note, orderId: input.orderId });
  await writeEvent(
    tx,
    "inventory.adjusted",
    { variantId: input.variantId, locationId: loc, delta: input.delta, reason: input.reason, onHand: level.onHand, available: level.available },
    who,
  );
  await stockEvents(tx, who, level, input.delta);
  return level;
}

// Total sellable units per variant across active locations.
export async function availability(variantIds: string[]): Promise<Map<string, number>> {
  if (!variantIds.length) return new Map();
  const rows = await prisma.inventoryLevel.groupBy({
    by: ["variantId"],
    where: { variantId: { in: variantIds }, location: { isActive: true } },
    _sum: { available: true },
  });
  return new Map(rows.map((r) => [r.variantId, r._sum.available ?? 0]));
}

// ── Admin ────────────────────────────────────────────────────────────────────

export async function levelsForVariant(variantId: string) {
  return prisma.inventoryLevel.findMany({ where: { variantId }, include: { location: { select: { id: true, name: true, handle: true } } } });
}

export async function adjustByAdmin(
  actor: Actor,
  input: { variantId: string; locationId?: string; delta?: number; setOnHand?: number; reason: AdjustmentReason; note?: string },
) {
  return prisma.$transaction(async (tx) => {
    const variant = await tx.variant.findUnique({ where: { id: input.variantId }, select: { id: true } });
    if (!variant) throw notFound("Variant");
    const loc = input.locationId ?? (await defaultLocationId(tx));
    let delta = input.delta ?? 0;
    if (input.setOnHand !== undefined) {
      // a count sets the absolute number; convert to a delta for the ledger
      await ensureLevel(tx, input.variantId, loc);
      const current = await tx.inventoryLevel.findUniqueOrThrow({ where: { variantId_locationId: { variantId: input.variantId, locationId: loc } } });
      delta = input.setOnHand - current.onHand;
    }
    if (delta === 0) throw new DomainError("BAD_REQUEST", "Adjustment changes nothing");
    const level = await adjust(tx, actor, { ...input, locationId: loc, delta });
    await recordAudit(tx, actor, {
      action: "inventory.adjusted",
      entityType: "InventoryLevel",
      entityId: level.id,
      after: { delta, reason: input.reason, note: input.note },
    });
    return tx.inventoryLevel.findUniqueOrThrow({ where: { id: level.id } });
  });
}

export async function setThreshold(actor: Actor, levelId: string, lowStockThreshold: number | null) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.inventoryLevel.findUnique({ where: { id: levelId } });
    if (!before) throw notFound("Inventory level");
    const after = await tx.inventoryLevel.update({ where: { id: levelId }, data: { lowStockThreshold } });
    await recordAudit(tx, actor, { action: "inventory.threshold_set", entityType: "InventoryLevel", entityId: levelId, before, after });
    return after;
  });
}

export async function adjustmentHistory(variantId: string, limit: number) {
  return prisma.inventoryAdjustment.findMany({ where: { variantId }, orderBy: { createdAt: "desc" }, take: limit });
}
