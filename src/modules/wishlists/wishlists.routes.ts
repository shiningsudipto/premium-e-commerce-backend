import { z } from "zod";
import { idParam, okResponse } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { productCard } from "../catalog/catalog.schemas.js";
import * as wishlists from "./wishlists.service.js";

const summary = z.object({
  id: z.string(),
  name: z.string(),
  isDefault: z.boolean(),
  // present while the list is shared; the storefront builds the share link from it
  shareToken: z.string().nullable(),
  itemCount: z.number().int(),
  createdAt: z.string(),
});

const item = z.object({
  id: z.string(),
  productId: z.string(),
  variantId: z.string().nullable(),
  createdAt: z.string(),
  // null when the product is no longer on sale
  product: productCard.nullable(),
});

const detail = summary.extend({ items: z.array(item) });
const saved = z.object({ productIds: z.array(z.string()) });
const name = z.string().trim().min(1).max(60);
const productParam = z.object({ productId: z.string() });

// Customer wishlists. Paths without an id come first so they aren't read as a list id.
export const storeWishlistsRouter = new ApiRouter("/v1/store/wishlists", "Store wishlists")
  .route({
    method: "get",
    path: "/saved",
    summary: "Product IDs saved in any of the customer's wishlists (for heart buttons)",
    auth: "customer",
    permission: "self.wishlists.write",
    response: saved,
    handler: ({ actor }) => wishlists.savedProductIds(actor!.id!),
  })
  .route({
    method: "put",
    path: "/saved/:productId",
    summary: "Save a product to the default wishlist (created on first save)",
    auth: "customer",
    permission: "self.wishlists.write",
    params: productParam,
    body: z.object({ variantId: z.string().optional() }),
    response: saved,
    handler: ({ actor, params, body }) => wishlists.saveProduct(actor!.id!, params.productId, body.variantId),
  })
  .route({
    method: "delete",
    path: "/saved/:productId",
    summary: "Remove a product from all of the customer's wishlists",
    auth: "customer",
    permission: "self.wishlists.write",
    params: productParam,
    response: saved,
    handler: ({ actor, params }) => wishlists.unsaveProduct(actor!.id!, params.productId),
  })
  .route({
    method: "get",
    path: "/shared/:token",
    summary: "A shared wishlist, read-only, without the owner's details",
    auth: "public",
    params: z.object({ token: z.string().min(10).max(64) }),
    response: z.object({ name: z.string(), items: z.array(item.omit({ id: true, createdAt: true })) }),
    handler: ({ params, ctx, actor }) => wishlists.sharedWishlist(params.token, ctx, actor),
  })
  .route({
    method: "get",
    path: "/",
    summary: "The customer's wishlists",
    auth: "customer",
    permission: "self.wishlists.write",
    response: z.array(summary),
    handler: ({ actor }) => wishlists.listWishlists(actor!.id!),
  })
  .route({
    method: "post",
    path: "/",
    summary: "Create a wishlist (the first one becomes the default)",
    auth: "customer",
    permission: "self.wishlists.write",
    body: z.object({ name }),
    response: summary,
    handler: ({ actor, body }) => wishlists.createWishlist(actor!.id!, body.name),
  })
  .route({
    method: "get",
    path: "/:id",
    summary: "A wishlist with its items and current product cards",
    auth: "customer",
    permission: "self.wishlists.write",
    params: idParam,
    response: detail,
    handler: ({ actor, params, ctx }) => wishlists.getWishlist(actor!.id!, params.id, ctx, actor),
  })
  .route({
    method: "patch",
    path: "/:id",
    summary: "Rename a wishlist, or turn its share link on or off",
    auth: "customer",
    permission: "self.wishlists.write",
    params: idParam,
    body: z.object({ name: name.optional(), shared: z.boolean().optional() }),
    response: summary,
    handler: ({ actor, params, body }) => wishlists.updateWishlist(actor!.id!, params.id, body),
  })
  .route({
    method: "delete",
    path: "/:id",
    summary: "Delete a wishlist",
    auth: "customer",
    permission: "self.wishlists.write",
    params: idParam,
    response: okResponse,
    handler: ({ actor, params }) => wishlists.deleteWishlist(actor!.id!, params.id),
  })
  .route({
    method: "post",
    path: "/:id/items",
    summary: "Add a product to a wishlist",
    auth: "customer",
    permission: "self.wishlists.write",
    params: idParam,
    body: z.object({ productId: z.string(), variantId: z.string().optional() }),
    response: detail,
    handler: ({ actor, params, body, ctx }) => wishlists.addToWishlist(actor!.id!, params.id, body, ctx, actor),
  })
  .route({
    method: "delete",
    path: "/:id/items/:itemId",
    summary: "Remove an item from a wishlist",
    auth: "customer",
    permission: "self.wishlists.write",
    params: z.object({ id: z.string(), itemId: z.string() }),
    response: detail,
    handler: ({ actor, params, ctx }) => wishlists.removeFromWishlist(actor!.id!, params.id, params.itemId, ctx, actor),
  });
