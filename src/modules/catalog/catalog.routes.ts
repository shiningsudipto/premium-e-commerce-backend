import { z } from "zod";
import { handle, handleParam, idParam, seoInput, versioned } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery, pageOf } from "../../core/pagination.js";
import { priceInput } from "../pricing/pricing.schemas.js";
import * as store from "./catalog-store.service.js";
import {
  adminProduct,
  category,
  collection,
  createProductInput,
  listingQuery,
  listingResponse,
  storeProduct,
  updateProductInput,
  variantAvailability,
  variantInput,
} from "./catalog.schemas.js";
import * as copy from "./product-copy.service.js";
import * as products from "./product.service.js";
import * as taxonomy from "./taxonomy.service.js";

const categoryInput = z.object({
  handle,
  name: z.string().min(1).max(200),
  description: z.unknown().optional(),
  parentId: z.string().nullish(),
  position: z.number().int().optional(),
  seo: seoInput.optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
});

const collectionInput = z.object({
  handle,
  title: z.string().min(1).max(200),
  description: z.unknown().optional(),
  type: z.enum(["MANUAL", "RULE"]),
  rules: taxonomy.collectionRules.optional(),
  seo: seoInput.optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  isPublished: z.boolean().optional(),
});

const attributeInput = z.object({
  handle: z.string().regex(/^[a-z][a-z0-9_]*$/),
  label: z.string().min(1),
  type: z.enum(["TEXT", "RICH_TEXT", "NUMBER", "BOOLEAN", "SELECT", "MULTI_SELECT", "COLOR", "DATE", "FILE", "REFERENCE", "JSON"]),
  values: z.array(z.object({ value: z.string(), label: z.string(), swatch: z.string().optional() })).optional(),
  filterable: z.boolean().optional(),
  displayType: z.string().nullish(),
  position: z.number().int().optional(),
});

const attribute = attributeInput.extend({
  id: z.string(),
  values: z.unknown(),
  displayType: z.string().nullable(),
  filterable: z.boolean(),
  position: z.number(),
});

const productListItem = z.object({
  id: z.string(),
  handle: z.string(),
  title: z.string(),
  status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]),
  vendor: z.string().nullable(),
  publishAt: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  variantCount: z.number(),
  image: z.object({ url: z.string(), alt: z.string().nullable() }).nullable(),
});

// Manual collections carry their products in merchandising order (for the admin's ordering UI).
const adminCollection = collection.extend({
  products: z.array(
    z.object({
      productId: z.string(),
      position: z.number(),
      product: z.object({ title: z.string(), handle: z.string(), status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]) }),
    }),
  ),
});

const productType = z.object({
  id: z.string(),
  handle: z.string(),
  name: z.string(),
  createdAt: z.date(),
  updatedAt: z.date(),
  attributes: z.array(z.object({ attributeId: z.string(), required: z.boolean(), position: z.number(), attribute })),
});

const productIds = z.object({ productIds: z.array(z.string()).max(5000) });

export const adminCatalogRouter = new ApiRouter("/v1/admin", "Catalog")
  .route({
    method: "get",
    path: "/products",
    summary: "List products",
    auth: "adminOrApiKey",
    permission: "products.read",
    query: cursorQuery.extend({
      q: z.string().optional(),
      status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).optional(),
      categoryId: z.string().optional(),
      vendor: z.string().optional(),
    }),
    response: pageOf(productListItem),
    handler: ({ query }) => products.listAdminProducts(query),
  })
  .route({
    method: "post",
    path: "/products/ai-suggest",
    summary: "Suggest a title, description and SEO fields with AI from the details and first two photos (nothing is saved)",
    auth: "admin",
    permission: "products.write",
    rateLimit: "ai",
    body: z.object({
      // the first two of mediaIds (in order) are sent; without them, an existing product's first two photos
      productId: z.string().optional(),
      title: z.string().trim().min(2).max(200),
      vendor: z.string().max(100).nullish(),
      tags: z.array(z.string().max(60)).max(30).optional(),
      categoryIds: z.array(z.string()).max(20).optional(),
      productTypeId: z.string().nullish(),
      options: z
        .array(z.object({ name: z.string().max(40), values: z.array(z.string().max(60)).max(50) }))
        .max(3)
        .optional(),
      notes: z.string().max(1000).optional(),
      currentDescription: z.unknown().optional(),
      mediaIds: z.array(z.string()).max(10).optional(),
      // a Gemini model id from GET /v1/admin/ai/models; the default model when left out
      model: z.string().max(80).optional(),
      // an AI key id from GET /v1/admin/ai/models; every key in turn when left out
      keyId: z.string().max(40).optional(),
    }),
    response: z.object({
      title: z.string(),
      description: z.object({ type: z.literal("doc"), content: z.array(z.unknown()) }),
      seoTitle: z.string(),
      seoDescription: z.string(),
      imagesUsed: z.number(),
    }),
    handler: ({ body }) => copy.suggestProductCopy(body),
  })
  .route({
    method: "get",
    path: "/products/:id",
    summary: "Get a product with variants, prices, stock and media",
    auth: "adminOrApiKey",
    permission: "products.read",
    params: idParam,
    response: adminProduct,
    handler: ({ params }) => products.getAdminProduct(params.id),
  })
  .route({
    method: "post",
    path: "/products",
    summary: "Create a product (draft), optionally with variants, prices and initial stock",
    auth: "adminOrApiKey",
    permission: "products.write",
    body: createProductInput,
    response: adminProduct,
    handler: ({ actor, body }) => products.createProduct(actor!, body),
  })
  .route({
    method: "patch",
    path: "/products/:id",
    summary: "Update a product (handle changes create a 301 redirect)",
    auth: "adminOrApiKey",
    permission: "products.write",
    params: idParam,
    body: updateProductInput,
    response: adminProduct,
    handler: ({ actor, params, body }) => products.updateProduct(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/products/:id/status",
    summary: "Publish (ACTIVE), unpublish (DRAFT) or archive a product",
    auth: "admin",
    permission: "products.publish",
    params: idParam,
    status: 200,
    body: z.object({ status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]) }),
    response: adminProduct,
    handler: ({ actor, params, body }) => products.setProductStatus(actor!, params.id, body.status),
  })
  .route({
    method: "post",
    path: "/products/:id/variants",
    summary: "Add a variant",
    auth: "adminOrApiKey",
    permission: "products.write",
    params: idParam,
    body: variantInput,
    response: adminProduct,
    handler: ({ actor, params, body }) => products.addVariant(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/products/:id/variants/generate",
    summary: "Create variants for every missing option combination",
    auth: "admin",
    permission: "products.write",
    params: idParam,
    body: z.object({ skuPrefix: z.string().min(1).max(40), prices: z.array(priceInput).optional() }),
    response: adminProduct,
    handler: ({ actor, params, body }) => products.generateVariants(actor!, params.id, body),
  })
  .route({
    method: "patch",
    path: "/variants/:id",
    summary: "Update a variant",
    auth: "adminOrApiKey",
    permission: "products.write",
    params: idParam,
    body: versioned.extend(variantInput.omit({ prices: true, initialStock: true }).partial().shape),
    response: adminProduct,
    handler: ({ actor, params, body }) => products.updateVariant(actor!, params.id, body),
  })
  .route({
    method: "delete",
    path: "/variants/:id",
    summary: "Archive a variant",
    auth: "admin",
    permission: "products.write",
    params: idParam,
    status: 200,
    response: adminProduct,
    handler: ({ actor, params }) => products.archiveVariant(actor!, params.id),
  })
  .route({
    method: "put",
    path: "/products/:id/media",
    summary: "Set the product's media in order, optionally mapped to variants",
    auth: "admin",
    permission: "products.write",
    params: idParam,
    body: z.object({ items: z.array(z.object({ mediaId: z.string(), variantIds: z.array(z.string()).optional() })).max(100) }),
    response: adminProduct,
    handler: ({ actor, params, body }) => products.setProductMedia(actor!, params.id, body.items),
  })
  // categories
  .route({
    method: "get",
    path: "/categories",
    summary: "List categories (flat; build the tree from parentId)",
    auth: "admin",
    permission: "products.read",
    response: z.array(category),
    handler: () => taxonomy.listCategories(),
  })
  .route({
    method: "post",
    path: "/categories",
    summary: "Create a category",
    auth: "admin",
    permission: "categories.write",
    body: categoryInput,
    response: category,
    handler: ({ actor, body }) => taxonomy.saveCategory(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/categories/:id",
    summary: "Update or move a category",
    auth: "admin",
    permission: "categories.write",
    params: idParam,
    body: categoryInput.extend({ version: z.number().int() }),
    response: category,
    handler: ({ actor, params, body }) => taxonomy.saveCategory(actor!, params.id, body),
  })
  .route({
    method: "delete",
    path: "/categories/:id",
    summary: "Archive a category",
    auth: "admin",
    permission: "categories.write",
    params: idParam,
    handler: ({ actor, params }) => taxonomy.archiveCategory(actor!, params.id),
  })
  .route({
    method: "put",
    path: "/categories/:id/products",
    summary: "Set a category's products in merchandising order",
    auth: "admin",
    permission: "categories.write",
    params: idParam,
    body: productIds,
    handler: ({ actor, params, body }) => taxonomy.setCategoryProducts(actor!, params.id, body.productIds),
  })
  // collections
  .route({
    method: "get",
    path: "/collections",
    summary: "List collections",
    auth: "admin",
    permission: "products.read",
    response: z.array(adminCollection),
    handler: () => taxonomy.listCollections(),
  })
  .route({
    method: "post",
    path: "/collections",
    summary: "Create a collection",
    auth: "admin",
    permission: "collections.write",
    body: collectionInput,
    response: collection,
    handler: ({ actor, body }) => taxonomy.saveCollection(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/collections/:id",
    summary: "Update a collection",
    auth: "admin",
    permission: "collections.write",
    params: idParam,
    body: collectionInput.extend({ version: z.number().int() }),
    response: collection,
    handler: ({ actor, params, body }) => taxonomy.saveCollection(actor!, params.id, body),
  })
  .route({
    method: "put",
    path: "/collections/:id/products",
    summary: "Set a manual collection's products in order",
    auth: "admin",
    permission: "collections.write",
    params: idParam,
    body: productIds,
    handler: ({ actor, params, body }) => taxonomy.setCollectionProducts(actor!, params.id, body.productIds),
  })
  .route({
    method: "delete",
    path: "/collections/:id",
    summary: "Archive a collection",
    auth: "admin",
    permission: "collections.write",
    params: idParam,
    handler: ({ actor, params }) => taxonomy.archiveCollection(actor!, params.id),
  })
  // attributes & product types
  .route({
    method: "get",
    path: "/attributes",
    summary: "List attribute definitions",
    auth: "admin",
    permission: "products.read",
    response: z.array(attribute),
    handler: () => taxonomy.listAttributes(),
  })
  .route({
    method: "post",
    path: "/attributes",
    summary: "Create an attribute",
    auth: "admin",
    permission: "products.write",
    body: attributeInput,
    response: attribute,
    handler: ({ actor, body }) => taxonomy.saveAttribute(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/attributes/:id",
    summary: "Update an attribute (handle is fixed)",
    auth: "admin",
    permission: "products.write",
    params: idParam,
    body: attributeInput,
    response: attribute,
    handler: ({ actor, params, body }) => taxonomy.saveAttribute(actor!, params.id, body),
  })
  .route({
    method: "delete",
    path: "/attributes/:id",
    summary: "Delete an attribute definition",
    auth: "admin",
    permission: "products.write",
    params: idParam,
    response: z.object({ ok: z.literal(true) }),
    handler: async ({ actor, params }) => {
      await taxonomy.deleteAttribute(actor!, params.id);
      return { ok: true as const };
    },
  })
  .route({
    method: "get",
    path: "/product-types",
    summary: "List product types with their attributes",
    auth: "admin",
    permission: "products.read",
    response: z.array(productType),
    handler: () => taxonomy.listProductTypes(),
  })
  .route({
    method: "post",
    path: "/product-types",
    summary: "Create a product type",
    auth: "admin",
    permission: "products.write",
    body: z.object({
      handle,
      name: z.string().min(1),
      attributes: z.array(z.object({ attributeId: z.string(), required: z.boolean().optional() })).default([]),
    }),
    response: productType,
    handler: ({ actor, body }) => taxonomy.saveProductType(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/product-types/:id",
    summary: "Update a product type",
    auth: "admin",
    permission: "products.write",
    params: idParam,
    body: z.object({
      handle,
      name: z.string().min(1),
      attributes: z.array(z.object({ attributeId: z.string(), required: z.boolean().optional() })).default([]),
    }),
    response: productType,
    handler: ({ actor, params, body }) => taxonomy.saveProductType(actor!, params.id, body),
  });

// SEO fields as stored (all optional; the storefront falls back to titles and descriptions)
const storeSeo = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  canonical: z.string().optional(),
  noindex: z.boolean().optional(),
  ogImage: z.string().optional(),
});

type StoreCategoryNode = { id: string; handle: string; name: string; parentId: string | null; children: StoreCategoryNode[] };
const storeCategoryNode: z.ZodType<StoreCategoryNode> = z.lazy(() =>
  z.object({
    id: z.string(),
    handle: z.string(),
    name: z.string(),
    parentId: z.string().nullable(),
    children: z.array(storeCategoryNode),
  }),
);

export const storeCatalogRouter = new ApiRouter("/v1/store", "Store catalog")
  .route({
    method: "get",
    path: "/products",
    summary: "Product listing with filters, sort, pagination and facets (PLP). Filters: option.<Name>=a,b attr.<handle>=a,b",
    auth: "public",
    query: listingQuery,
    response: listingResponse,
    handler: ({ query, ctx, actor }) => store.listProducts(query, ctx, actor),
  })
  .route({
    method: "get",
    path: "/products/:handle",
    summary: "Product detail with variants, resolved prices and stock state (PDP)",
    auth: "public",
    params: handleParam,
    response: storeProduct,
    handler: ({ params, ctx, actor }) => store.productByHandle(params.handle, ctx, actor),
  })
  .route({
    method: "get",
    path: "/products/:handle/availability",
    summary: "Live stock state per variant (not cached)",
    auth: "public",
    params: handleParam,
    response: variantAvailability,
    handler: ({ params, res }) => {
      res.setHeader("cache-control", "no-store");
      return store.productAvailability(params.handle);
    },
  })
  .route({
    method: "get",
    path: "/categories",
    summary: "Category tree",
    auth: "public",
    response: z.array(storeCategoryNode),
    handler: ({ ctx }) => store.categoryTree(ctx),
  })
  .route({
    method: "get",
    path: "/categories/:handle",
    summary: "Category with breadcrumbs and SEO fields",
    auth: "public",
    params: handleParam,
    response: z.object({
      id: z.string(),
      handle: z.string(),
      name: z.string(),
      // rich-text document (null when empty)
      description: z.unknown(),
      seo: storeSeo,
      breadcrumbs: z.array(z.object({ handle: z.string(), name: z.string() })),
      updatedAt: z.date(),
    }),
    handler: ({ params, ctx }) => store.categoryByHandle(params.handle, ctx),
  })
  .route({
    method: "get",
    path: "/collections",
    summary: "Published collections list",
    auth: "public",
    response: z.array(
      z.object({
        id: z.string(),
        handle: z.string(),
        title: z.string(),
      }),
    ),
    handler: ({ ctx }) => store.collectionsList(ctx),
  })
  .route({
    method: "get",
    path: "/collections/:handle",
    summary: "Collection details and SEO fields (products via /products?collection=)",
    auth: "public",
    params: handleParam,
    response: z.object({
      id: z.string(),
      handle: z.string(),
      title: z.string(),
      // rich-text document (null when empty)
      description: z.unknown(),
      seo: storeSeo,
      updatedAt: z.date(),
    }),
    handler: ({ params, ctx }) => store.collectionByHandle(params.handle, ctx),
  });
