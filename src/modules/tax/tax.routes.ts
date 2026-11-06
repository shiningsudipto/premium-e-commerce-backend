import { z } from "zod";
import { countryCode, handle, idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import * as tax from "./tax.service.js";

const rateInput = z.object({
  taxClassId: z.string().nullish(),
  name: z.string().min(1).max(100),
  country: countryCode,
  region: z.string().max(100).nullish(),
  // basis points: 1500 = 15%
  rateBps: z.number().int().min(0).max(10_000),
  shipping: z.boolean().optional(),
});

const taxClass = z.object({ id: z.string(), handle: z.string(), name: z.string() });

const taxRate = z.object({
  id: z.string(),
  taxClassId: z.string().nullable(),
  name: z.string(),
  country: z.string(),
  region: z.string().nullable(),
  rateBps: z.number(),
  shipping: z.boolean(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const taxRouter = new ApiRouter("/v1/admin/tax", "Tax")
  .route({
    method: "get",
    path: "/classes",
    summary: "List tax classes",
    auth: "admin",
    permission: "settings.read",
    response: z.array(taxClass),
    handler: () => tax.listTaxClasses(),
  })
  .route({
    method: "post",
    path: "/classes",
    summary: "Create a tax class",
    auth: "admin",
    permission: "tax.write",
    body: z.object({ handle, name: z.string().min(1) }),
    response: taxClass,
    handler: ({ actor, body }) => tax.saveTaxClass(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/classes/:id",
    summary: "Update a tax class",
    auth: "admin",
    permission: "tax.write",
    params: idParam,
    body: z.object({ handle, name: z.string().min(1) }),
    response: taxClass,
    handler: ({ actor, params, body }) => tax.saveTaxClass(actor!, params.id, body),
  })
  .route({
    method: "get",
    path: "/rates",
    summary: "List tax rates",
    auth: "admin",
    permission: "settings.read",
    response: z.array(taxRate),
    handler: () => tax.listTaxRates(),
  })
  .route({
    method: "post",
    path: "/rates",
    summary: "Create a tax rate",
    auth: "admin",
    permission: "tax.write",
    body: rateInput,
    response: taxRate,
    handler: ({ actor, body }) => tax.saveTaxRate(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/rates/:id",
    summary: "Update a tax rate",
    auth: "admin",
    permission: "tax.write",
    params: idParam,
    body: rateInput,
    response: taxRate,
    handler: ({ actor, params, body }) => tax.saveTaxRate(actor!, params.id, body),
  })
  .route({
    method: "delete",
    path: "/rates/:id",
    summary: "Delete a tax rate",
    auth: "admin",
    permission: "tax.write",
    params: idParam,
    handler: ({ actor, params }) => tax.deleteTaxRate(actor!, params.id),
  });
