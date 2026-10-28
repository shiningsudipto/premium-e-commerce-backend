import { z } from "zod";
import { addressInput } from "../../contracts/common.js";

const address = addressInput.extend({
  company: z.string().nullish(),
  line2: z.string().nullish(),
  region: z.string().nullish(),
  postalCode: z.string().nullish(),
  phone: z.string().nullish(),
});

export const cartView = z.object({
  id: z.string(),
  status: z.enum(["ACTIVE", "CONVERTED", "MERGED", "ABANDONED"]),
  currency: z.string(),
  marketHandle: z.string(),
  taxInclusive: z.boolean(),
  email: z.string().nullable(),
  shippingAddress: address.nullable(),
  billingAddress: address.nullable(),
  notes: z.string().nullable(),
  lines: z.array(
    z.object({
      id: z.string(),
      variantId: z.string(),
      productId: z.string(),
      productHandle: z.string(),
      title: z.string(),
      variantTitle: z.string(),
      sku: z.string(),
      optionValues: z.record(z.string(), z.string()),
      image: z.object({ url: z.string(), alt: z.string().nullable() }).nullable(),
      quantity: z.number(),
      unitPriceMinor: z.number(),
      compareAtMinor: z.number().nullable(),
      totalMinor: z.number(),
      discountMinor: z.number(),
      taxMinor: z.number(),
      customizations: z.record(z.string(), z.unknown()),
      issues: z.array(z.object({ code: z.enum(["UNAVAILABLE", "INSUFFICIENT_STOCK"]), message: z.string(), available: z.number().optional() })),
    }),
  ),
  itemCount: z.number(),
  shippingRates: z.array(
    z.object({ id: z.string(), name: z.string(), amountMinor: z.number(), minDeliveryDays: z.number().nullable(), maxDeliveryDays: z.number().nullable() }),
  ),
  selectedShippingRateId: z.string().nullable(),
  freeShipping: z.object({ thresholdMinor: z.number().nullable(), remainingMinor: z.number().nullable() }),
  promotions: z.object({
    codes: z.array(z.object({ code: z.string(), status: z.enum(["applied", "rejected"]), reason: z.string().optional(), detail: z.string().optional() })),
    applied: z.array(
      z.object({
        promotionId: z.string(),
        name: z.string(),
        code: z.string().nullable(),
        itemsMinor: z.number(),
        shippingMinor: z.number(),
        amountMinor: z.number(),
      }),
    ),
    rejected: z.array(z.object({ promotionId: z.string(), name: z.string(), code: z.string().nullable(), reason: z.string(), detail: z.string().optional() })),
  }),
  discountMinor: z.number(),
  shippingDiscountMinor: z.number(),
  subtotalMinor: z.number(),
  shippingMinor: z.number(),
  taxMinor: z.number(),
  totalMinor: z.number(),
  weightGrams: z.number(),
  issues: z.array(z.object({ code: z.string(), message: z.string() })),
  readyForCheckout: z.boolean(),
  version: z.number(),
  updatedAt: z.date(),
});
