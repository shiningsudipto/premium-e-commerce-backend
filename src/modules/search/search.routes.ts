import { z } from "zod";
import { ApiRouter } from "../../core/http.js";
import { DomainError } from "../../core/errors.js";
import { listingQuery, listingResponse, productCard } from "../catalog/catalog.schemas.js";
import * as search from "./search.service.js";

export const searchRouter = new ApiRouter("/v1/store/search", "Store search")
  .route({
    method: "get",
    path: "/",
    summary: "Full-text product search with the same filters and facets as the listing",
    auth: "public",
    rateLimit: "search",
    query: listingQuery,
    response: listingResponse.extend({ query: z.string(), suggestions: z.array(z.string()), redirect: z.string().nullable() }),
    handler: ({ query, ctx, actor }) => {
      if (!query.q) throw new DomainError("VALIDATION_FAILED", "q is required");
      return search.search({ ...query, q: query.q }, ctx, actor);
    },
  })
  .route({
    method: "get",
    path: "/suggest",
    summary: "Typeahead: products, categories, pages and popular queries",
    auth: "public",
    rateLimit: "search",
    query: z.object({ q: z.string().trim().min(1).max(100) }),
    response: z.object({
      products: z.array(
        z.object({ handle: z.string(), title: z.string(), image: productCard.shape.images.element.nullable(), price: productCard.shape.price }),
      ),
      categories: z.array(z.object({ handle: z.string(), name: z.string() })),
      pages: z.array(z.object({ handle: z.string(), title: z.string() })),
      queries: z.array(z.string()),
    }),
    handler: ({ query, ctx, actor }) => search.suggest(query.q, ctx, actor),
  });
