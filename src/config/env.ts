import "dotenv/config";
import { z } from "zod";

const csv = z
  .string()
  .default("")
  .transform((s) =>
    s
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
  );

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(4000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  // storefront + admin origins; also the only origins allowed to make cookie-authenticated writes
  CORS_ORIGINS: csv,
  // parent domain for session cookies when the API and the web app are on sibling subdomains
  // (api.example.com and www.example.com → ".example.com"); unset = the API's own host
  COOKIE_DOMAIN: z.string().optional(),
  BODY_LIMIT: z.string().default("1mb"),

  DATABASE_URL: z.string().min(1),
  MONGODB_URI: z.string().optional(),

  // auth (spec §3.4): separate secrets per audience
  CUSTOMER_JWT_SECRET: z.string().min(32),
  ADMIN_JWT_SECRET: z.string().min(32),
  CUSTOMER_ACCESS_TTL_SECONDS: z.coerce.number().default(15 * 60),
  CUSTOMER_REFRESH_TTL_DAYS: z.coerce.number().default(30),
  ADMIN_ACCESS_TTL_SECONDS: z.coerce.number().default(10 * 60),
  ADMIN_SESSION_TTL_MINUTES: z.coerce.number().default(12 * 60),
  GUEST_TTL_DAYS: z.coerce.number().default(30),
  // 32-byte key, base64; encrypts MFA secrets and other secrets at rest
  APP_ENCRYPTION_KEY: z.string().refine((v) => Buffer.from(v, "base64").length === 32, "must be 32 bytes, base64-encoded"),
  MFA_ISSUER: z.string().default("Premium EC"),

  // Hosted stores (SaaS). Each store runs as its own instance; these tell it its free address on
  // the platform and where shoppers' own domains must point.
  //   PLATFORM_DOMAIN + STORE_SLUG → the store's subdomain, e.g. rahim-fashion.shopkit.app
  //   CUSTOM_DOMAIN_TARGET → the CNAME target for connected domains (default stores.<PLATFORM_DOMAIN>)
  //   CUSTOM_DOMAIN_IPS → the A-record addresses for root domains (example.com can't use a CNAME)
  // Unset (a single self-hosted store): the Domains page only connects custom domains, and links
  // use STOREFRONT_URL until one is primary.
  PLATFORM_DOMAIN: z.preprocess(
    (v) => (typeof v === "string" && !v.trim() ? undefined : v),
    z.string().regex(/^[a-z0-9.-]+(:\d+)?$/, "PLATFORM_DOMAIN is a bare host like shopkit.app").optional(),
  ),
  STORE_SLUG: z.preprocess(
    (v) => (typeof v === "string" && !v.trim() ? undefined : v),
    z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, "STORE_SLUG is a DNS label like rahim-fashion").optional(),
  ),
  CUSTOM_DOMAIN_TARGET: z.string().optional(),
  CUSTOM_DOMAIN_IPS: csv,
  // "http" only for local testing of the domain flow (lvh.me and friends)
  DOMAIN_SCHEME: z.enum(["https", "http"]).default("https"),

  // storefront cache revalidation (worker → Next.js)
  STOREFRONT_REVALIDATE_URL: z.string().url().optional(),
  REVALIDATE_SECRET: z.string().optional(),
  STOREFRONT_URL: z.string().url().default("http://localhost:3000"),

  // email: Brevo's HTTP API when BREVO_API_KEY is set, else SMTP_URL, else the log only
  BREVO_API_KEY: z.string().optional(),
  // "true" makes Brevo validate each email without delivering it (tests, staging dry runs)
  BREVO_SANDBOX: z.enum(["true", "false"]).default("false"),
  SMTP_URL: z.string().optional(),
  EMAIL_FROM: z.string().default("Premium EC <no-reply@example.com>"),

  // AI product copy in admin (Google Gemini). Without a key the "Suggest with AI" button explains
  // what's missing. GEMINI_MODEL is tried first; when it's overloaded, slow or retired the request
  // goes to GEMINI_FALLBACK_MODEL (a lighter model that's rarely busy).
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default("gemini-3.8-flash"),
  GEMINI_FALLBACK_MODEL: z.string().default("gemini-3.1-flash-lite"),

  // media storage: Cloudinary when CLOUDINARY_URL is set (cloudinary://API_KEY:API_SECRET@CLOUD_NAME),
  // otherwise S3 when S3_BUCKET is set, otherwise uploads are off
  CLOUDINARY_URL: z
    .string()
    .regex(/^cloudinary:\/\/[^:]+:[^@]+@.+$/, "CLOUDINARY_URL looks like cloudinary://API_KEY:API_SECRET@CLOUD_NAME")
    .optional(),
  CLOUDINARY_FOLDER: z.string().default("premium-ec"),

  // S3-compatible storage
  S3_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default("auto"),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_PUBLIC_URL: z.string().optional(),
  S3_FORCE_PATH_STYLE: z.stringbool().default(false),

  AUDIT_RETENTION_DAYS: z.coerce.number().default(365),
  SEARCH_LOG_RETENTION_DAYS: z.coerce.number().default(90),
  AFFILIATE_CLICK_RETENTION_DAYS: z.coerce.number().default(180),
  ANALYTICS_RETENTION_DAYS: z.coerce.number().default(400),
  WEBHOOK_LOG_RETENTION_DAYS: z.coerce.number().default(30),
  // disable the Postgres-backed rate limiter (e.g. in tests)
  RATE_LIMIT_ENABLED: z.stringbool().default(true),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:", z.treeifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
export const isProduction = env.NODE_ENV === "production";
