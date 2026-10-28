import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { topologyCache } from "../../core/request-context.js";
import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";

type Tx = Prisma.TransactionClient;

export type MarketInput = {
  handle: string;
  name: string;
  currency: string;
  defaultLocale: string;
  locales: string[];
  countries: string[];
  taxInclusive?: boolean;
  priceListId?: string | null;
  isDefault?: boolean;
  isActive?: boolean;
};

function uniqueViolation(err: unknown, what: string): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new DomainError("ALREADY_EXISTS", `${what} handle taken`);
  throw err;
}

async function changed(tx: Tx, actor: Actor, type: string, entityType: string, id: string, before: unknown, after: unknown) {
  await recordAudit(tx, actor, { action: type, entityType, entityId: id, before, after });
  // API instances clear their market/channel cache on this event
  await writeEvent(tx, "market.updated", { entityType, id }, actor);
}

export const listMarkets = () => prisma.market.findMany({ orderBy: [{ isDefault: "desc" }, { name: "asc" }] });

export async function upsertMarket(actor: Actor, id: string | null, input: MarketInput & { version?: number }) {
  if (!input.locales.includes(input.defaultLocale)) throw new DomainError("BAD_REQUEST", "defaultLocale must be one of locales");
  const market = await prisma.$transaction(async (tx) => {
    if (input.priceListId) {
      const list = await tx.priceList.findUnique({ where: { id: input.priceListId } });
      if (!list || list.currency !== input.currency) throw new DomainError("BAD_REQUEST", "Default price list must exist and use the market currency");
    }
    if (input.isDefault) await tx.market.updateMany({ where: { isDefault: true, id: id ? { not: id } : undefined }, data: { isDefault: false } });
    const { version, ...data } = input;
    let saved;
    let before = null;
    if (id) {
      before = await tx.market.findUnique({ where: { id } });
      if (!before) throw notFound("Market");
      const res = await tx.market
        .updateMany({ where: { id, version: version ?? before.version }, data: { ...data, version: { increment: 1 } } })
        .catch((e) => uniqueViolation(e, "Market"));
      if (res.count === 0) throw new DomainError("VERSION_CONFLICT", "Market was changed by someone else; reload");
      saved = await tx.market.findUniqueOrThrow({ where: { id } });
    } else {
      saved = await tx.market.create({ data }).catch((e) => uniqueViolation(e, "Market"));
    }
    await changed(tx, actor, id ? "market.updated" : "market.created", "Market", saved.id, before, saved);
    return saved;
  });
  topologyCache.clear();
  return market;
}

export const listChannels = () => prisma.channel.findMany({ orderBy: [{ isDefault: "desc" }, { name: "asc" }] });

export async function upsertChannel(actor: Actor, id: string | null, input: { handle: string; name: string; isDefault?: boolean }) {
  const channel = await prisma.$transaction(async (tx) => {
    if (input.isDefault) await tx.channel.updateMany({ where: { isDefault: true, id: id ? { not: id } : undefined }, data: { isDefault: false } });
    const before = id ? await tx.channel.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Channel");
    const saved = id
      ? await tx.channel.update({ where: { id }, data: input }).catch((e) => uniqueViolation(e, "Channel"))
      : await tx.channel.create({ data: input }).catch((e) => uniqueViolation(e, "Channel"));
    await changed(tx, actor, id ? "channel.updated" : "channel.created", "Channel", saved.id, before, saved);
    return saved;
  });
  topologyCache.clear();
  return channel;
}

export const listLocations = () => prisma.location.findMany({ orderBy: [{ isDefault: "desc" }, { name: "asc" }] });

export async function upsertLocation(
  actor: Actor,
  id: string | null,
  input: { handle: string; name: string; address?: Record<string, unknown>; isDefault?: boolean; isActive?: boolean },
) {
  return prisma.$transaction(async (tx) => {
    if (input.isDefault) await tx.location.updateMany({ where: { isDefault: true, id: id ? { not: id } : undefined }, data: { isDefault: false } });
    const before = id ? await tx.location.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Location");
    const data = { ...input, address: input.address as Prisma.InputJsonValue | undefined };
    const saved = id
      ? await tx.location.update({ where: { id }, data }).catch((e) => uniqueViolation(e, "Location"))
      : await tx.location.create({ data }).catch((e) => uniqueViolation(e, "Location"));
    await recordAudit(tx, actor, { action: id ? "location.updated" : "location.created", entityType: "Location", entityId: saved.id, before, after: saved });
    return saved;
  });
}

// Phase 1 is single-location inventory (plan A-Phase 1): everything uses the default location.
export async function defaultLocationId(tx: Tx | typeof prisma = prisma): Promise<string> {
  const loc = await tx.location.findFirst({ where: { isActive: true }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], select: { id: true } });
  if (!loc) throw new DomainError("CONFLICT", "No active stock location configured");
  return loc.id;
}
