import { z } from "zod";
import { countryCode, idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { currencyCode } from "../../core/money.js";
import * as shipping from "./shipping.service.js";

const optionalInt = z.number().int().min(0).nullish();

const rateInput = z.object({
  name: z.string().min(1).max(100),
  type: z.enum(["FLAT", "PRICE", "WEIGHT"]),
  currency: currencyCode,
  amountMinor: z.number().int().min(0),
  minSubtotalMinor: optionalInt,
  maxSubtotalMinor: optionalInt,
  minWeightGrams: optionalInt,
  maxWeightGrams: optionalInt,
  freeAboveMinor: optionalInt,
  minDeliveryDays: optionalInt,
  maxDeliveryDays: optionalInt,
  position: z.number().int().optional(),
  isActive: z.boolean().optional(),
});

const zoneInput = z.object({
  name: z.string().min(1).max(100),
  // ISO country codes, or "*" for rest of world
  countries: z.array(z.union([z.literal("*"), countryCode])).min(1),
  isActive: z.boolean().optional(),
});

export const shippingRouter = new ApiRouter("/v1/admin/shipping", "Shipping")
  .route({
    method: "get",
    path: "/zones",
    summary: "List shipping zones with rates",
    auth: "admin",
    permission: "settings.read",
    handler: () => shipping.listZones(),
  })
  .route({
    method: "post",
    path: "/zones",
    summary: "Create a zone",
    auth: "admin",
    permission: "shipping.write",
    body: zoneInput,
    handler: ({ actor, body }) => shipping.saveZone(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/zones/:id",
    summary: "Update a zone",
    auth: "admin",
    permission: "shipping.write",
    params: idParam,
    body: zoneInput,
    handler: ({ actor, params, body }) => shipping.saveZone(actor!, params.id, body),
  })
  .route({
    method: "delete",
    path: "/zones/:id",
    summary: "Delete a zone and its rates",
    auth: "admin",
    permission: "shipping.write",
    params: idParam,
    handler: ({ actor, params }) => shipping.deleteZone(actor!, params.id),
  })
  .route({
    method: "post",
    path: "/zones/:id/rates",
    summary: "Add a rate to a zone",
    auth: "admin",
    permission: "shipping.write",
    params: idParam,
    body: rateInput,
    handler: ({ actor, params, body }) => shipping.saveRate(actor!, params.id, null, body),
  })
  .route({
    method: "put",
    path: "/zones/:zoneId/rates/:id",
    summary: "Update a rate",
    auth: "admin",
    permission: "shipping.write",
    params: z.object({ zoneId: z.string(), id: z.string() }),
    body: rateInput,
    handler: ({ actor, params, body }) => shipping.saveRate(actor!, params.zoneId, params.id, body),
  })
  .route({
    method: "delete",
    path: "/rates/:id",
    summary: "Delete a rate",
    auth: "admin",
    permission: "shipping.write",
    params: idParam,
    handler: ({ actor, params }) => shipping.deleteRate(actor!, params.id),
  });
