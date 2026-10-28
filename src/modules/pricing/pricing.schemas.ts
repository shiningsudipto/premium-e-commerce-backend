import { z } from "zod";

export const priceInput = z.object({
  priceListId: z.string(),
  amountMinor: z.number().int().min(0),
  compareAtMinor: z.number().int().min(0).nullish(),
  minQty: z.number().int().min(1).default(1),
});
