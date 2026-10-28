import { z } from "zod";
import { countryCode, handle, idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { currencyCode } from "../../core/money.js";
import * as markets from "./markets.service.js";

const market = z.object({
  id: z.string(),
  handle: z.string(),
  name: z.string(),
  currency: z.string(),
  defaultLocale: z.string(),
  locales: z.array(z.string()),
  countries: z.array(z.string()),
  taxInclusive: z.boolean(),
  priceListId: z.string().nullable(),
  isDefault: z.boolean(),
  isActive: z.boolean(),
  version: z.number(),
});

const marketInput = z.object({
  handle,
  name: z.string().min(1),
  currency: currencyCode,
  defaultLocale: z.string().min(2),
  locales: z.array(z.string().min(2)).min(1),
  countries: z.array(countryCode),
  taxInclusive: z.boolean().optional(),
  priceListId: z.string().nullish(),
  isDefault: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

const channel = z.object({ id: z.string(), handle: z.string(), name: z.string(), isDefault: z.boolean() });
const channelInput = z.object({ handle, name: z.string().min(1), isDefault: z.boolean().optional() });

const location = z.object({ id: z.string(), handle: z.string(), name: z.string(), address: z.unknown(), isDefault: z.boolean(), isActive: z.boolean() });
const locationInput = z.object({
  handle,
  name: z.string().min(1),
  address: z.record(z.string(), z.unknown()).optional(),
  isDefault: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

export const adminMarketsRouter = new ApiRouter("/v1/admin", "Markets, channels & locations")
  .route({
    method: "get",
    path: "/markets",
    summary: "List markets",
    auth: "admin",
    permission: "settings.read",
    response: z.array(market),
    handler: () => markets.listMarkets(),
  })
  .route({
    method: "post",
    path: "/markets",
    summary: "Create a market",
    auth: "admin",
    permission: "settings.write",
    body: marketInput,
    response: market,
    handler: ({ actor, body }) => markets.upsertMarket(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/markets/:id",
    summary: "Update a market",
    auth: "admin",
    permission: "settings.write",
    params: idParam,
    body: marketInput.extend({ version: z.number().int() }),
    response: market,
    handler: ({ actor, params, body }) => markets.upsertMarket(actor!, params.id, body),
  })
  .route({
    method: "get",
    path: "/channels",
    summary: "List channels",
    auth: "admin",
    permission: "settings.read",
    response: z.array(channel),
    handler: () => markets.listChannels(),
  })
  .route({
    method: "post",
    path: "/channels",
    summary: "Create a channel",
    auth: "admin",
    permission: "settings.write",
    body: channelInput,
    response: channel,
    handler: ({ actor, body }) => markets.upsertChannel(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/channels/:id",
    summary: "Update a channel",
    auth: "admin",
    permission: "settings.write",
    params: idParam,
    body: channelInput,
    response: channel,
    handler: ({ actor, params, body }) => markets.upsertChannel(actor!, params.id, body),
  })
  .route({
    method: "get",
    path: "/locations",
    summary: "List stock locations",
    auth: "admin",
    permission: "inventory.read",
    response: z.array(location),
    handler: () => markets.listLocations(),
  })
  .route({
    method: "post",
    path: "/locations",
    summary: "Create a stock location",
    auth: "admin",
    permission: "inventory.write",
    body: locationInput,
    response: location,
    handler: ({ actor, body }) => markets.upsertLocation(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/locations/:id",
    summary: "Update a stock location",
    auth: "admin",
    permission: "inventory.write",
    params: idParam,
    body: locationInput,
    response: location,
    handler: ({ actor, params, body }) => markets.upsertLocation(actor!, params.id, body),
  });

export const storeMarketsRouter = new ApiRouter("/v1/store", "Store config").route({
  method: "get",
  path: "/markets",
  summary: "Active markets (for the market/currency switcher)",
  auth: "public",
  response: z.array(market.pick({ handle: true, name: true, currency: true, defaultLocale: true, locales: true, countries: true })),
  handler: async () => (await markets.listMarkets()).filter((m) => m.isActive),
});
