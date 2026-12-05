import { randomBytes } from "node:crypto";
import { env } from "../../config/env.js";
import { DomainError } from "../../core/errors.js";
import { logger } from "../../core/logger.js";
import { prisma } from "../../lib/prisma.js";

// Common reserved subdomains and platform paths
export const RESERVED_SLUGS = new Set([
  "about",
  "account",
  "admin",
  "affiliate",
  "api",
  "app",
  "assets",
  "auth",
  "billing",
  "blog",
  "buy",
  "cart",
  "cdn",
  "checkout",
  "contact",
  "dashboard",
  "demo",
  "dev",
  "docs",
  "domain",
  "domains",
  "help",
  "home",
  "internal",
  "legal",
  "localhost",
  "login",
  "mail",
  "market",
  "marketing",
  "new",
  "order",
  "orders",
  "payment",
  "payments",
  "plan",
  "plans",
  "platform",
  "portal",
  "pricing",
  "privacy",
  "product",
  "products",
  "root",
  "saas",
  "search",
  "security",
  "settings",
  "shop",
  "signup",
  "ssl",
  "staging",
  "static",
  "status",
  "store",
  "stores",
  "subdomain",
  "support",
  "terms",
  "test",
  "trial",
  "webhook",
  "webhooks",
  "www",
]);

export function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function validateSlug(slug: string): { valid: boolean; reason?: string } {
  if (!slug) return { valid: false, reason: "Store handle is required" };
  if (slug.length < 3) return { valid: false, reason: "Store handle must be at least 3 characters" };
  if (slug.length > 63) return { valid: false, reason: "Store handle must be 63 characters or fewer" };
  if (slug.includes("--")) {
    return { valid: false, reason: "Cannot contain consecutive hyphens" };
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/.test(slug)) {
    return { valid: false, reason: "Can only contain lowercase letters, numbers, and hyphens, and cannot start or end with a hyphen" };
  }
  if (RESERVED_SLUGS.has(slug)) {
    return { valid: false, reason: `"${slug}" is a reserved system address` };
  }
  return { valid: true };
}

export const PLATFORM_PLANS = [
  {
    id: "starter",
    name: "Starter",
    tagline: "Ideal for launching your first boutique store",
    priceBdt: 1990,
    priceUsd: 19,
    period: "month",
    popular: false,
    maxProducts: 50,
    features: [
      "1 Store Market (Bangladesh or International)",
      "Up to 50 Products & Collections",
      "Free Subdomain (*.premiumecom.shop)",
      "Cash on Delivery",
      "Standard Analytics & Order Tracking",
      "Automatic Free SSL Security",
    ],
  },
  {
    id: "growth",
    name: "Growth",
    tagline: "For growing brands scaling online sales",
    priceBdt: 4990,
    priceUsd: 49,
    period: "month",
    popular: true,
    maxProducts: 100,
    features: [
      "Custom Domain Connection (e.g. yourbrand.com)",
      "Up to 100 Products & Inventory",
      "bKash, Nagad & Cards Support",
      "Bilingual (Bangla & English) Storefront",
      "Promotions, Discount Codes & Affiliates Engine",
      "Abandoned Cart Recovery Emails",
      "Dedicated Database & Priority Support",
    ],
  },
  {
    id: "pro",
    name: "Enterprise Pro",
    tagline: "Maximum performance and custom wholesale workflows",
    priceBdt: 9990,
    priceUsd: 99,
    period: "month",
    popular: false,
    maxProducts: -1,
    features: [
      "Everything in Growth",
      "Multiple International Markets & Currencies",
      "B2B Wholesale Price Lists & Customer Tiers",
      "Custom Webhooks & ERP / POS API Keys",
      "Zero Transaction Fees",
      "Dedicated Account Manager & 99.9% SLA",
    ],
  },
];

export function platformDomain(): string {
  return (env.PLATFORM_DOMAIN ?? "premiumecom.shop").toLowerCase();
}

export async function checkSubdomainAvailability(rawSlug: string) {
  const slug = normalizeSlug(rawSlug);
  const baseDomain = platformDomain();
  const subdomain = `${slug}.${baseDomain}`;

  const validation = validateSlug(slug);
  if (!validation.valid) {
    return {
      available: false,
      slug,
      subdomain,
      reason: validation.reason,
      suggestions: generateSuggestions(slug),
    };
  }

  // Check if already registered in StoreTenant
  try {
    const existing = await prisma.storeTenant.findUnique({ where: { slug } });
    if (existing) {
      return {
        available: false,
        slug,
        subdomain,
        reason: "This store address is already registered",
        suggestions: generateSuggestions(slug),
      };
    }
  } catch (err: any) {
    logger.warn({ slug, err: err?.message }, "database check skipped during offline/sandbox mode");
  }

  return {
    available: true,
    slug,
    subdomain,
    suggestions: [],
  };
}

function generateSuggestions(base: string): string[] {
  const clean = base.replace(/[^a-z0-9]/g, "") || "store";
  const year = new Date().getFullYear();
  return [`${clean}-shop`, `${clean}-bd`, `${clean}-${year}`, `get-${clean}`].slice(0, 3);
}

export type ProvisionInput = {
  slug: string;
  name?: string;
  ownerEmail: string;
  ownerPassword?: string;
  plan?: string;
};

export async function provisionStoreTenant(input: ProvisionInput) {
  const slug = normalizeSlug(input.slug);
  const check = await checkSubdomainAvailability(slug);
  if (!check.available) {
    throw new DomainError("CONFLICT", check.reason ?? "Domain is not available");
  }

  const email = input.ownerEmail.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new DomainError("BAD_REQUEST", "A valid email address is required");
  }

  const storeName = input.name?.trim() || slug.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  const plan = input.plan && PLATFORM_PLANS.some((p) => p.id === input.plan) ? input.plan : "growth";
  const baseDomain = platformDomain();
  const subdomain = `${slug}.${baseDomain}`;
  const scheme = env.DOMAIN_SCHEME ?? "https";
  const storeUrl = `${scheme}://${subdomain}`;
  const adminUrl = `${storeUrl}/admin`;

  const databaseName = `pe_${slug.replace(/-/g, "_")}`;
  const password = input.ownerPassword || randomBytes(8).toString("base64url");

  logger.info({ slug, storeName, email, plan }, "provisioning new SaaS store tenant");

  // Record tenant in database registry
  const tenant = await prisma.storeTenant.create({
    data: {
      slug,
      name: storeName,
      ownerEmail: email,
      plan,
      subdomain,
      databaseName,
      status: "ACTIVE",
      metadata: {
        provisionedVia: "platform_signup",
        currency: "BDT",
        market: "bd",
      },
    },
  });

  return {
    id: tenant.id,
    slug: tenant.slug,
    name: tenant.name,
    plan: tenant.plan,
    subdomain: tenant.subdomain,
    storeUrl,
    adminUrl,
    ownerEmail: email,
    temporaryPassword: input.ownerPassword ? undefined : password,
    createdAt: tenant.createdAt,
  };
}

export async function listTenants() {
  return prisma.storeTenant.findMany({
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      slug: true,
      name: true,
      plan: true,
      subdomain: true,
      customDomain: true,
      status: true,
      createdAt: true,
    },
  });
}
