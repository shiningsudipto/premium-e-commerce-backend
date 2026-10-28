import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { TtlCache } from "../../core/cache.js";
import { DomainError, notFound } from "../../core/errors.js";
import type { ShippingRateType } from "../../generated/prisma/enums.js";
import { prisma } from "../../lib/prisma.js";
import { freeShippingThreshold, quoteRates, type QuotedRate, type RateQuery, type ZoneInfo } from "./shipping.engine.js";

const zoneCache = new TtlCache<ZoneInfo[]>(30_000);

async function zones(): Promise<ZoneInfo[]> {
  return zoneCache.get("all", () => prisma.shippingZone.findMany({ include: { rates: true } }));
}

export async function ratesFor(q: RateQuery): Promise<QuotedRate[]> {
  return quoteRates(await zones(), q);
}

export async function freeShippingThresholdFor(country: string, currency: string): Promise<number | null> {
  return freeShippingThreshold(await zones(), country, currency);
}

export async function rateById(id: string, q: RateQuery): Promise<QuotedRate> {
  const rate = (await ratesFor(q)).find((r) => r.id === id);
  if (!rate) throw new DomainError("SHIPPING_UNAVAILABLE", "That shipping method isn't available for this address or cart");
  return rate;
}

// ── Admin ────────────────────────────────────────────────────────────────────

export const listZones = () => prisma.shippingZone.findMany({ include: { rates: { orderBy: { position: "asc" } } }, orderBy: { name: "asc" } });

export async function saveZone(actor: Actor, id: string | null, input: { name: string; countries: string[]; isActive?: boolean }) {
  const zone = await prisma.$transaction(async (tx) => {
    const before = id ? await tx.shippingZone.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Shipping zone");
    const saved = id ? await tx.shippingZone.update({ where: { id }, data: input }) : await tx.shippingZone.create({ data: input });
    await recordAudit(tx, actor, {
      action: id ? "shipping_zone.updated" : "shipping_zone.created",
      entityType: "ShippingZone",
      entityId: saved.id,
      before,
      after: saved,
    });
    return saved;
  });
  zoneCache.clear();
  return zone;
}

export async function deleteZone(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const before = await tx.shippingZone.findUnique({ where: { id }, include: { rates: true } });
    if (!before) throw notFound("Shipping zone");
    await tx.shippingZone.delete({ where: { id } });
    await recordAudit(tx, actor, { action: "shipping_zone.deleted", entityType: "ShippingZone", entityId: id, before });
  });
  zoneCache.clear();
}

export type RateInput = {
  name: string;
  type: ShippingRateType;
  currency: string;
  amountMinor: number;
  minSubtotalMinor?: number | null;
  maxSubtotalMinor?: number | null;
  minWeightGrams?: number | null;
  maxWeightGrams?: number | null;
  freeAboveMinor?: number | null;
  minDeliveryDays?: number | null;
  maxDeliveryDays?: number | null;
  position?: number;
  isActive?: boolean;
};

export async function saveRate(actor: Actor, zoneId: string, id: string | null, input: RateInput) {
  const rate = await prisma.$transaction(async (tx) => {
    if (!(await tx.shippingZone.findUnique({ where: { id: zoneId } }))) throw notFound("Shipping zone");
    const before = id ? await tx.shippingRate.findFirst({ where: { id, zoneId } }) : null;
    if (id && !before) throw notFound("Shipping rate");
    const saved = id ? await tx.shippingRate.update({ where: { id }, data: input }) : await tx.shippingRate.create({ data: { ...input, zoneId } });
    await recordAudit(tx, actor, {
      action: id ? "shipping_rate.updated" : "shipping_rate.created",
      entityType: "ShippingRate",
      entityId: saved.id,
      before,
      after: saved,
    });
    return saved;
  });
  zoneCache.clear();
  return rate;
}

export async function deleteRate(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const before = await tx.shippingRate.findUnique({ where: { id } });
    if (!before) throw notFound("Shipping rate");
    await tx.shippingRate.delete({ where: { id } });
    await recordAudit(tx, actor, { action: "shipping_rate.deleted", entityType: "ShippingRate", entityId: id, before });
  });
  zoneCache.clear();
}
