import { z } from "zod";

export const idParam = z.object({ id: z.string().min(1) });
export const handleParam = z.object({ handle: z.string().min(1) });

export const handle = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "lowercase letters, numbers and dashes");

export const countryCode = z
  .string()
  .length(2)
  .transform((s) => s.toUpperCase());

export const addressInput = z.object({
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1).max(100),
  company: z.string().max(200).nullish(),
  line1: z.string().min(1).max(200),
  line2: z.string().max(200).nullish(),
  city: z.string().min(1).max(100),
  region: z.string().max(100).nullish(),
  postalCode: z.string().max(20).nullish(),
  country: countryCode,
  phone: z.string().max(40).nullish(),
});
export type AddressInput = z.infer<typeof addressInput>;

export const seoInput = z
  .object({
    title: z.string().max(200).optional(),
    description: z.string().max(500).optional(),
    canonical: z.string().optional(),
    noindex: z.boolean().optional(),
    ogImage: z.string().optional(),
  })
  .default({});

// Optimistic concurrency (spec §3.6): mutating admin requests carry the version they read.
export const versioned = z.object({ version: z.number().int().min(0) });

export const jsonObject = z.record(z.string(), z.unknown());

export const isoDate = z.coerce.date();

export const okResponse = z.object({ ok: z.literal(true) });
