import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { productCard } from "../catalog/catalog.schemas.js";
import * as recs from "./recommendations.service.js";

const csv = z
  .string()
  .transform((s) =>
    s
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.string()).max(50));

export const storeRecommendationsRouter = new ApiRouter("/v1/store", "Store catalog").route({
  method: "get",
  path: "/recommendations",
  summary: "Product recommendations for a placement (PDP related/complete-the-look/upsell, cart, trending, recently viewed)",
  auth: "public",
  query: z.object({
    placement: z.enum(["related", "complete_the_look", "upsell", "frequently_bought_together", "trending", "cart", "recently_viewed"]),
    productId: z.string().optional(),
    productIds: csv.optional(),
    limit: z.coerce.number().int().min(1).max(24).default(8),
  }),
  response: z.object({ placement: z.string(), items: z.array(productCard) }),
  handler: ({ query, ctx, actor }) => recs.recommend(query.placement, query, ctx, actor),
});

export const adminRecommendationsRouter = new ApiRouter("/v1/admin/products", "Catalog").route({
  method: "put",
  path: "/:id/relations",
  summary: "Set manual related, complete-the-look or upsell products (in order)",
  auth: "admin",
  permission: "products.write",
  params: idParam,
  body: z.object({ kind: z.enum(["RELATED", "COMPLETE_THE_LOOK", "UPSELL"]), relatedIds: z.array(z.string()).max(24) }),
  handler: ({ actor, params, body }) => recs.setRelations(actor!, params.id, body.kind, body.relatedIds),
});
