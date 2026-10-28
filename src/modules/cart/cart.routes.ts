import { z } from "zod";
import { addressInput, idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cartView } from "./cart.schemas.js";
import * as cart from "./cart.service.js";

const cartLineParams = z.object({ id: z.string(), lineId: z.string() });

// Cart ID lives in an httpOnly cookie on the storefront (spec §5.6); every call is checked
// against the guest or customer token that owns the cart.
export const cartRouter = new ApiRouter("/v1/store/carts", "Store cart")
  .route({
    method: "post",
    path: "/",
    summary: "Get or create the shopper's active cart for the current market",
    auth: "shopper",
    status: 200,
    response: cartView,
    handler: ({ actor, ctx }) => cart.openCart(actor!, ctx.market, ctx.channel.id, ctx.locale),
  })
  .route({
    method: "get",
    path: "/:id",
    summary: "Get the cart, repriced and stock-checked",
    auth: "shopper",
    params: idParam,
    response: cartView,
    handler: ({ actor, params, res }) => {
      res.setHeader("cache-control", "no-store");
      return cart.viewCart(params.id, actor);
    },
  })
  .route({
    method: "post",
    path: "/:id/lines",
    summary: "Add an item (merges with an identical line)",
    auth: "shopper",
    params: idParam,
    status: 200,
    body: z.object({
      variantId: z.string(),
      quantity: z.number().int().min(1).max(999),
      customizations: z.record(z.string(), z.unknown()).optional(),
    }),
    response: cartView,
    handler: ({ actor, params, body }) => cart.addLine(params.id, actor!, body),
  })
  .route({
    method: "patch",
    path: "/:id/lines/:lineId",
    summary: "Change a line's quantity (0 removes it)",
    auth: "shopper",
    params: cartLineParams,
    body: z.object({ quantity: z.number().int().min(0).max(999) }),
    response: cartView,
    handler: ({ actor, params, body }) => cart.updateLine(params.id, actor!, params.lineId, body.quantity),
  })
  .route({
    method: "delete",
    path: "/:id/lines/:lineId",
    summary: "Remove a line",
    auth: "shopper",
    params: cartLineParams,
    status: 200,
    response: cartView,
    handler: ({ actor, params }) => cart.removeLine(params.id, actor!, params.lineId),
  })
  .route({
    method: "patch",
    path: "/:id",
    summary: "Set email, addresses or notes (changing the address clears the shipping method)",
    auth: "shopper",
    params: idParam,
    body: z.object({
      email: z.email().nullish(),
      shippingAddress: addressInput.nullish(),
      billingAddress: addressInput.nullish(),
      notes: z.string().max(1000).nullish(),
    }),
    response: cartView,
    handler: ({ actor, params, body }) => cart.setDetails(params.id, actor!, body),
  })
  .route({
    method: "put",
    path: "/:id/shipping-rate",
    summary: "Choose a shipping method from the cart's shippingRates",
    auth: "shopper",
    params: idParam,
    body: z.object({ rateId: z.string() }),
    response: cartView,
    handler: ({ actor, params, body }) => cart.selectShippingRate(params.id, actor!, body.rateId),
  })
  .route({
    method: "post",
    path: "/merge",
    summary: "After sign-in, merge the guest cart into the customer's (strategy: setting cart.merge_strategy)",
    auth: "customer",
    status: 200,
    body: z.object({ guestToken: z.string(), guestCartId: z.string() }),
    response: cartView,
    handler: ({ actor, body }) => cart.mergeGuestCart(actor!, body.guestToken, body.guestCartId),
  });
