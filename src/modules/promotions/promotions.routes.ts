import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { currencyCode } from "../../core/money.js";
import { cursorQuery } from "../../core/pagination.js";
import * as promotions from "./promotions.service.js";

const range = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() });

export const promotionsRouter = new ApiRouter("/v1/admin/promotions", "Promotions")
  .route({
    method: "get",
    path: "/",
    summary: "List promotions with their effective status (SCHEDULED / EXPIRED derived from the window)",
    auth: "admin",
    permission: "promotions.write",
    query: cursorQuery.extend({
      type: z.enum(["AUTOMATIC", "CODE"]).optional(),
      status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).optional(),
      q: z.string().optional(),
    }),
    handler: ({ query }) => promotions.listPromotions(query),
  })
  .route({
    method: "get",
    path: "/:id",
    summary: "Get a promotion",
    auth: "admin",
    permission: "promotions.write",
    params: idParam,
    handler: ({ params }) => promotions.getPromotion(params.id),
  })
  .route({
    method: "post",
    path: "/",
    summary: "Create a promotion (draft). Conditions and actions are validated against the engine's schemas.",
    auth: "admin",
    permission: "promotions.write",
    body: promotions.promotionInput.extend({ codes: z.array(z.string()).max(1000).optional() }),
    handler: ({ actor, body }) => promotions.createPromotion(actor!, body),
  })
  .route({
    method: "patch",
    path: "/:id",
    summary: "Update a promotion",
    auth: "admin",
    permission: "promotions.write",
    params: idParam,
    body: promotions.promotionInput.partial().extend({ version: z.number().int() }),
    handler: ({ actor, params, body }) => promotions.updatePromotion(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/:id/status",
    summary: "Activate (ACTIVE; scheduled if startsAt is in the future), return to draft, or archive",
    auth: "admin",
    permission: "promotions.write",
    params: idParam,
    status: 200,
    body: z.object({ status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]) }),
    handler: ({ actor, params, body }) => promotions.setPromotionStatus(actor!, params.id, body.status),
  })
  .route({
    method: "get",
    path: "/:id/codes",
    summary: "List a promotion's codes",
    auth: "admin",
    permission: "promotions.write",
    params: idParam,
    query: cursorQuery.extend({ q: z.string().optional() }),
    handler: ({ params, query }) => promotions.listCodes(params.id, query),
  })
  .route({
    method: "post",
    path: "/:id/codes",
    summary: "Add codes: a list, and/or generate unique codes with a prefix",
    auth: "admin",
    permission: "promotions.write",
    params: idParam,
    body: z
      .object({
        codes: z.array(z.string()).max(10_000).optional(),
        generate: z
          .object({ count: z.number().int().min(1).max(10_000), prefix: z.string().max(20).optional(), length: z.number().int().min(6).max(16).default(8) })
          .optional(),
        usageLimit: z.number().int().positive().nullish(),
      })
      .refine((b) => b.codes?.length || b.generate, "Give codes or generate"),
    handler: ({ actor, params, body }) => promotions.addCodes(actor!, params.id, body),
  })
  .route({
    method: "patch",
    path: "/codes/:id",
    summary: "Enable or disable a single code",
    auth: "admin",
    permission: "promotions.write",
    params: idParam,
    body: z.object({ isActive: z.boolean() }),
    handler: ({ actor, params, body }) => promotions.setCodeActive(actor!, params.id, body.isActive),
  })
  .route({
    method: "post",
    path: "/simulate",
    summary: "Run promotions against a sample cart; pass promotionIds to test drafts (spec §8.3)",
    auth: "admin",
    permission: "promotions.write",
    status: 200,
    body: z.object({
      currency: currencyCode.optional(),
      lines: z
        .array(
          z.object({
            variantId: z.string(),
            quantity: z.number().int().min(1),
            unitPriceMinor: z.number().int().min(0),
            compareAtMinor: z.number().int().nullish(),
          }),
        )
        .min(1),
      codes: z.array(z.string()).default([]),
      customerId: z.string().nullish(),
      country: z.string().length(2).nullish(),
      shippingRateId: z.string().nullish(),
      shippingMinor: z.number().int().min(0).default(0),
      referral: z.unknown().optional(),
      promotionIds: z.array(z.string()).optional(),
    }),
    handler: ({ body, ctx }) =>
      promotions.simulate({ ...body, currency: body.currency ?? ctx.market.currency, marketId: ctx.market.id, channelId: ctx.channel.id }),
  })
  .route({
    method: "get",
    path: "/:id/performance",
    summary: "Uses, revenue, discount cost and average order value vs the store",
    auth: "admin",
    permission: "analytics.read",
    params: idParam,
    query: range,
    handler: ({ params, query }) => promotions.performance(params.id, query),
  });
