import { z } from "zod";
import { handle, idParam, isoDate } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { currencyCode } from "../../core/money.js";
import { priceInput } from "./pricing.schemas.js";
import * as pricing from "./pricing.service.js";

const priceList = z.object({
  id: z.string(),
  handle: z.string(),
  name: z.string(),
  currency: z.string(),
  status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]),
  priority: z.number(),
  channelId: z.string().nullable(),
  customerGroupId: z.string().nullable(),
  startsAt: z.date().nullable(),
  endsAt: z.date().nullable(),
  version: z.number(),
});

const priceListInput = z.object({
  handle,
  name: z.string().min(1),
  currency: currencyCode,
  status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).optional(),
  priority: z.number().int().optional(),
  channelId: z.string().nullish(),
  customerGroupId: z.string().nullish(),
  startsAt: isoDate.nullish(),
  endsAt: isoDate.nullish(),
});

const price = z.object({
  id: z.string(),
  priceListId: z.string(),
  currency: z.string(),
  amountMinor: z.number(),
  compareAtMinor: z.number().nullable(),
  minQty: z.number(),
});

export const pricingRouter = new ApiRouter("/v1/admin", "Pricing")
  .route({
    method: "get",
    path: "/price-lists",
    summary: "List price lists",
    auth: "admin",
    permission: "products.read",
    response: z.array(priceList),
    handler: () => pricing.listPriceLists(),
  })
  .route({
    method: "post",
    path: "/price-lists",
    summary: "Create a price list",
    auth: "admin",
    permission: "price_lists.write",
    body: priceListInput,
    response: priceList,
    handler: ({ actor, body }) => pricing.upsertPriceList(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/price-lists/:id",
    summary: "Update a price list",
    auth: "admin",
    permission: "price_lists.write",
    params: idParam,
    body: priceListInput.extend({ version: z.number().int() }),
    response: priceList,
    handler: ({ actor, params, body }) => pricing.upsertPriceList(actor!, params.id, body),
  })
  .route({
    method: "put",
    path: "/variants/:id/prices",
    summary: "Replace a variant's prices in the given price lists (tiers via minQty)",
    auth: "admin",
    permission: "products.write",
    params: idParam,
    body: z.object({ prices: z.array(priceInput) }),
    response: z.array(price),
    handler: ({ actor, params, body }) => pricing.setVariantPrices(actor!, params.id, body.prices),
  });
