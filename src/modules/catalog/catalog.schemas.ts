import { z } from "zod";
import { handle, isoDate, jsonObject, seoInput, versioned } from "../../contracts/common.js";
import { priceInput } from "../pricing/pricing.schemas.js";
import type { ListingQuery } from "./catalog-store.service.js";

export const productOption = z.object({ name: z.string().min(1).max(50), values: z.array(z.string().min(1).max(100)).min(1).max(100) });

export const variantInput = z.object({
  sku: z.string().min(1).max(100),
  title: z.string().max(200).optional(),
  optionValues: z.record(z.string(), z.string()).default({}),
  barcode: z.string().max(100).nullish(),
  costMinor: z.number().int().min(0).nullish(),
  weightGrams: z.number().int().min(0).nullish(),
  position: z.number().int().optional(),
  customFields: jsonObject.optional(),
  prices: z.array(priceInput).optional(),
  initialStock: z.number().int().min(0).optional(),
});

const productFields = {
  title: z.string().min(1).max(250),
  description: z.unknown().optional(),
  vendor: z.string().max(100).nullish(),
  tags: z.array(z.string().max(50)).max(50).optional(),
  productTypeId: z.string().nullish(),
  taxClassId: z.string().nullish(),
  options: z.array(productOption).max(3).optional(),
  attributes: jsonObject.optional(),
  customFields: jsonObject.optional(),
  seo: seoInput.optional(),
  oversellPolicy: z.enum(["DENY", "BACKORDER", "PREORDER"]).optional(),
  lowStockThreshold: z.number().int().min(0).nullish(),
  publishAt: isoDate.nullish(),
  channelIds: z.array(z.string()).optional(),
  categoryIds: z.array(z.string()).optional(),
};

export const createProductInput = z.object({ handle: handle.optional(), ...productFields, variants: z.array(variantInput).max(250).optional() });

export const updateProductInput = versioned.extend({ handle: handle.optional(), ...productFields, title: productFields.title.optional() });

const price = z.object({ priceListId: z.string(), currency: z.string(), amountMinor: z.number(), compareAtMinor: z.number().nullable(), minQty: z.number() });

export const adminProduct = z.object({
  id: z.string(),
  handle: z.string(),
  status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]),
  title: z.string(),
  description: z.unknown(),
  vendor: z.string().nullable(),
  tags: z.array(z.string()),
  productTypeId: z.string().nullable(),
  taxClassId: z.string().nullable(),
  options: z.unknown(),
  attributes: z.unknown(),
  customFields: z.unknown(),
  seo: z.unknown(),
  oversellPolicy: z.enum(["DENY", "BACKORDER", "PREORDER"]),
  lowStockThreshold: z.number().nullable(),
  publishAt: z.date().nullable(),
  publishedAt: z.date().nullable(),
  version: z.number(),
  createdAt: z.date(),
  updatedAt: z.date(),
  variants: z.array(
    z.object({
      id: z.string(),
      sku: z.string(),
      title: z.string(),
      optionValues: z.unknown(),
      barcode: z.string().nullable(),
      costMinor: z.number().nullable(),
      weightGrams: z.number().nullable(),
      position: z.number(),
      customFields: z.unknown(),
      version: z.number(),
      prices: z.array(price),
      inventory: z.array(z.object({ locationId: z.string(), onHand: z.number(), reserved: z.number(), available: z.number() })),
    }),
  ),
  media: z.array(
    z.object({
      position: z.number(),
      variantIds: z.array(z.string()),
      media: z.object({
        id: z.string(),
        url: z.string(),
        alt: z.string().nullable(),
        width: z.number().nullable(),
        height: z.number().nullable(),
        mimeType: z.string(),
      }),
    }),
  ),
  categories: z.array(z.object({ categoryId: z.string(), position: z.number() })),
  channels: z.array(z.object({ channelId: z.string() })),
});

export const category = z.object({
  id: z.string(),
  handle: z.string(),
  name: z.string(),
  description: z.unknown(),
  parentId: z.string().nullable(),
  position: z.number(),
  seo: z.unknown(),
  customFields: z.unknown(),
  version: z.number(),
  updatedAt: z.date(),
});

export const collection = z.object({
  id: z.string(),
  handle: z.string(),
  title: z.string(),
  description: z.unknown(),
  type: z.enum(["MANUAL", "RULE"]),
  rules: z.unknown(),
  seo: z.unknown(),
  customFields: z.unknown(),
  isPublished: z.boolean(),
  version: z.number(),
  updatedAt: z.date(),
});

// ── Storefront ───────────────────────────────────────────────────────────────

const money = z.object({ currency: z.string(), amountMinor: z.number(), compareAtMinor: z.number().nullable() });
const image = z.object({ url: z.string(), alt: z.string().nullable(), width: z.number().nullable(), height: z.number().nullable() });

export const productCard = z.object({
  id: z.string(),
  handle: z.string(),
  title: z.string(),
  vendor: z.string().nullable(),
  tags: z.array(z.string()),
  images: z.array(image),
  price: z.object({ currency: z.string(), minMinor: z.number(), maxMinor: z.number(), compareAtMinor: z.number().nullable() }).nullable(),
  swatches: z.array(z.string()),
  availableForSale: z.boolean(),
  variantCount: z.number(),
});

const facetValue = z.object({ value: z.string(), count: z.number() });

export const listingResponse = z.object({
  items: z.array(productCard),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
  pageCount: z.number(),
  facets: z
    .object({
      price: z.object({ min: z.number().nullable(), max: z.number().nullable() }),
      vendors: z.array(facetValue),
      options: z.array(z.object({ name: z.string(), values: z.array(facetValue) })),
      attributes: z.array(
        z.object({
          handle: z.string(),
          label: z.string(),
          displayType: z.string().nullable(),
          values: z.array(facetValue.extend({ label: z.string(), swatch: z.string().nullable() })),
        }),
      ),
    })
    .nullable(),
});

const stockFields = { availableForSale: z.boolean(), stock: z.enum(["in_stock", "low_stock", "out_of_stock", "backorder", "preorder", "unavailable"]) };

export const storeProduct = z.object({
  id: z.string(),
  handle: z.string(),
  title: z.string(),
  rating: z.object({ average: z.number().nullable(), count: z.number() }),
  description: z.unknown(),
  vendor: z.string().nullable(),
  tags: z.array(z.string()),
  productType: z.object({ handle: z.string(), name: z.string() }).nullable(),
  options: z.array(productOption),
  attributes: z.record(z.string(), z.unknown()),
  customFields: z.record(z.string(), z.object({ label: z.string(), value: z.unknown() })),
  seo: z.unknown(),
  categories: z.array(z.object({ id: z.string(), handle: z.string(), name: z.string(), parentId: z.string().nullable() })),
  media: z.array(image.extend({ id: z.string(), mimeType: z.string(), variantIds: z.array(z.string()) })),
  variants: z.array(
    z.object({
      id: z.string(),
      sku: z.string(),
      title: z.string(),
      optionValues: z.record(z.string(), z.string()),
      weightGrams: z.number().nullable(),
      price: money.extend({ tiers: z.array(z.object({ minQty: z.number(), amountMinor: z.number() })) }).nullable(),
      ...stockFields,
    }),
  ),
  updatedAt: z.date(),
});

export const variantAvailability = z.array(z.object({ variantId: z.string(), ...stockFields }));

// Listing query string: known params plus `option.<Name>=a,b` and `attr.<handle>=a,b`.
const csvList = z.union([z.string(), z.array(z.string())]).transform((v) =>
  (Array.isArray(v) ? v : [v])
    .flatMap((s) => s.split(","))
    .map((s) => s.trim())
    .filter(Boolean),
);

export const listingQuery = z
  .object({
    q: z.string().trim().min(1).max(200).optional(),
    category: z.string().optional(),
    collection: z.string().optional(),
    productType: z.string().max(200).optional(),
    minPrice: z.coerce.number().int().min(0).optional(),
    maxPrice: z.coerce.number().int().min(0).optional(),
    vendor: csvList.optional(),
    inStock: z.stringbool().optional(),
    sort: z.enum(["featured", "newest", "price_asc", "price_desc", "title_asc", "relevance"]).default("featured"),
    page: z.coerce.number().int().min(1).max(1000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(24),
    facets: z.stringbool().default(true),
  })
  .catchall(csvList)
  .transform(({ q, category, collection, productType, minPrice, maxPrice, vendor, inStock, sort, page, pageSize, facets, ...rest }) => {
    const pick = (prefix: string) =>
      Object.fromEntries(
        Object.entries(rest)
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, v]) => [k.slice(prefix.length), v as string[]]),
      );
    return {
      q,
      category,
      collection,
      productType,
      minPrice,
      maxPrice,
      vendors: vendor,
      inStock,
      sort,
      page,
      pageSize,
      withFacets: facets,
      options: pick("option."),
      attributes: pick("attr."),
    } satisfies ListingQuery;
  });
