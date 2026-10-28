import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cartView } from "../cart/cart.schemas.js";
import * as checkout from "./checkout.service.js";

export const checkoutRouter = new ApiRouter("/v1/store/checkout", "Store checkout")
  .route({
    method: "get",
    path: "/:id",
    summary: "Checkout summary: repriced cart, payment methods, guest checkout setting",
    auth: "shopper",
    params: idParam,
    response: z.object({
      cart: cartView,
      paymentMethods: z.array(z.object({ key: z.string(), label: z.string(), payLater: z.boolean() })),
      guestCheckout: z.boolean(),
    }),
    handler: ({ actor, params, res }) => {
      res.setHeader("cache-control", "no-store");
      return checkout.checkoutSummary(params.id, actor!);
    },
  })
  .route({
    method: "post",
    path: "/:id/place-order",
    summary: "Place the order (Idempotency-Key header required)",
    auth: "shopper",
    rateLimit: "checkout",
    idempotency: "required",
    params: idParam,
    body: z.object({ paymentProvider: z.string().min(1), email: z.email().optional(), notes: z.string().max(1000).optional() }),
    response: z.object({
      orderId: z.string(),
      number: z.string(),
      status: z.string(),
      totalMinor: z.number(),
      currency: z.string(),
      payment: z.object({ id: z.string(), provider: z.string(), status: z.string(), session: z.unknown() }),
    }),
    handler: ({ actor, params, body, ctx }) => checkout.placeOrder(params.id, actor!, { ...body, locale: ctx.locale }),
  });
