import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { currentTenantId, prisma } from "../lib/prisma.js";
import type { Actor } from "./actor.js";
import { TtlCache } from "./cache.js";
import { requestStore } from "./logger.js";
import type { ResolvedTenant } from "./tenant-context.js";

export type MarketInfo = {
  id: string;
  handle: string;
  currency: string;
  defaultLocale: string;
  locales: string[];
  countries: string[];
  taxInclusive: boolean;
  priceListId: string | null;
};

export type RequestContext = {
  correlationId: string;
  tenant?: ResolvedTenant;
  market: MarketInfo;
  channel: { id: string; handle: string };
  locale: string;
  ip: string | undefined;
};

declare module "express-serve-static-core" {
  interface Request {
    actor?: Actor;
    ctx: RequestContext;
  }
}

export const correlationId: RequestHandler = (req, res, next) => {
  const incoming = req.header("x-request-id");
  const id = incoming && /^[\w-]{8,128}$/.test(incoming) ? incoming : randomUUID();
  res.setHeader("x-request-id", id);
  req.ctx = { correlationId: id } as RequestContext;
  requestStore.run({ correlationId: id }, next);
};

type Topology = { markets: MarketInfo[]; channels: { id: string; handle: string; isDefault: boolean }[] };

// Markets and channels change rarely; cached briefly and cleared on market/channel events.
export const topologyCache = new TtlCache<Topology>(60_000);

export async function loadTopology(): Promise<Topology> {
  return topologyCache.get(currentTenantId(), async () => {
    const [markets, channels] = await Promise.all([
      prisma.market.findMany({ where: { isActive: true }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] }),
      prisma.channel.findMany({ orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] }),
    ]);
    return {
      markets: markets.map((m) => ({
        id: m.id,
        handle: m.handle,
        currency: m.currency,
        defaultLocale: m.defaultLocale,
        locales: m.locales,
        countries: m.countries,
        taxInclusive: m.taxInclusive,
        priceListId: m.priceListId,
      })),
      channels,
    };
  });
}

// Spec §3.3 step 6: the storefront's proxy.ts sends x-market / x-locale / x-channel.
export const resolveMarket: RequestHandler = async (req, _res, next) => {
  const { markets, channels } = await loadTopology();
  const marketHandle = req.header("x-market");
  const market = markets.find((m) => m.handle === marketHandle) ?? markets[0];
  const channelHandle = req.header("x-channel");
  const channel = channels.find((c) => c.handle === channelHandle) ?? channels[0];
  const requestedLocale = req.header("x-locale");

  req.ctx = {
    ...req.ctx,
    // Before the seed has run there are no markets; routes that need one fail on use.
    market: market as MarketInfo,
    channel: channel ? { id: channel.id, handle: channel.handle } : (undefined as never),
    locale: requestedLocale && market?.locales.includes(requestedLocale) ? requestedLocale : (market?.defaultLocale ?? "en"),
    ip: req.ip,
  };
  next();
};
