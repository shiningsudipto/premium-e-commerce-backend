import { randomBytes } from "node:crypto";
import { env } from "../../config/env.js";
import { hashPassword } from "../../core/crypto.js";
import { DomainError } from "../../core/errors.js";
import { logger } from "../../core/logger.js";
import { defaultRoles, SYSTEM_ROLE } from "../../core/permissions.js";
import { seedDefaultLegalPages } from "../content/legal-presets.js";
import { clearTenantCache } from "../../core/tenant-context.js";
import { basePrisma, DEFAULT_TENANT_ID, PLATFORM_TENANT_ID, prisma, runWithTenant } from "../../lib/prisma.js";
import { ensureEmailTemplates } from "../../scripts/email-templates.js";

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
    maxBlogs: 10,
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
    maxBlogs: 50,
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
    maxBlogs: -1,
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
  const availablePlans = await getPlatformPlans();
  const plan = input.plan && availablePlans.some((p) => p.id === input.plan) ? input.plan : "growth";
  const baseDomain = platformDomain();
  const subdomain = `${slug}.${baseDomain}`;
  const scheme = env.DOMAIN_SCHEME ?? "https";
  const storeUrl = `${scheme}://${subdomain}`;
  const adminUrl = `${storeUrl}/admin`;

  const databaseName = `pe_${slug.replace(/-/g, "_")}`;
  const password = input.ownerPassword || randomBytes(8).toString("base64url");
  const passwordHash = await hashPassword(password);

  logger.info({ slug, storeName, email, plan }, "provisioning new SaaS store tenant");

  // Record tenant in database registry and seed isolated tenant defaults + Owner AdminUser
  const tenant = await basePrisma.$transaction(async (tx) => {
    const created = await tx.storeTenant.create({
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

    const tenantId = created.id;
    let ownerRoleId = "";
    for (const def of defaultRoles) {
      if (def.name === SYSTEM_ROLE.superAdmin) continue;
      const role = await tx.role.upsert({
        where: { tenantId_name: { tenantId, name: def.name } },
        create: { ...def, tenantId, isSystem: true },
        update: {},
      });
      if (def.name === SYSTEM_ROLE.owner) ownerRoleId = role.id;
    }

    const priceList = await tx.priceList.create({
      data: { tenantId, handle: "bdt-base", name: "BDT base prices", currency: "BDT" },
    });
    await tx.market.create({
      data: {
        tenantId,
        handle: "bd",
        name: "Bangladesh",
        currency: "BDT",
        defaultLocale: "en",
        locales: ["en", "bn"],
        countries: ["BD"],
        taxInclusive: true,
        priceListId: priceList.id,
        isDefault: true,
      },
    });
    await tx.channel.create({
      data: { tenantId, handle: "web", name: "Web store", isDefault: true },
    });
    await tx.location.create({
      data: { tenantId, handle: "main-warehouse", name: "Main warehouse", isDefault: true, address: { city: "Dhaka", country: "BD" } },
    });
    await tx.setting.createMany({
      data: [
        { tenantId, key: "store.name", scope: "GLOBAL", scopeId: "", value: storeName },
        { tenantId, key: "store.support_email", scope: "GLOBAL", scopeId: "", value: email },
      ],
    });
    await seedDefaultLegalPages(tx, tenantId);

    await tx.adminUser.create({
      data: {
        tenantId,
        email,
        name: storeName,
        passwordHash,
        status: "ACTIVE",
        roles: { create: { roleId: ownerRoleId } },
      },
    });

    return created;
  });

  await runWithTenant(tenant.id, () => ensureEmailTemplates()).catch((err) =>
    logger.warn({ err: (err as Error)?.message, tenantId: tenant.id }, "failed to seed email templates for tenant"),
  );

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

export type PlatformPlan = (typeof PLATFORM_PLANS)[number];

const PLANS_SETTING_KEY = "platform.plans";

export async function getPlatformPlans(): Promise<PlatformPlan[]> {
  try {
    const row = await basePrisma.setting.findUnique({
      where: {
        tenantId_key_scope_scopeId: { tenantId: PLATFORM_TENANT_ID, key: PLANS_SETTING_KEY, scope: "GLOBAL", scopeId: "" },
      },
    });
    if (row && Array.isArray(row.value) && row.value.length > 0) {
      return (row.value as Array<Partial<PlatformPlan> & { id: string }>).map((saved) => {
        const fallback = PLATFORM_PLANS.find((d) => d.id === saved.id) ?? PLATFORM_PLANS[0]!;
        return {
          ...fallback,
          ...saved,
          maxBlogs: typeof saved.maxBlogs === "number" ? saved.maxBlogs : fallback.maxBlogs,
          features: Array.isArray(saved.features) ? saved.features : [...fallback.features],
        };
      });
    }
  } catch (err: any) {
    logger.warn({ err: err?.message }, "failed to load platform plans from settings; using defaults");
  }
  return PLATFORM_PLANS.map((p) => ({ ...p, features: [...p.features] }));
}

export type UpdatePlanInput = {
  name?: string;
  tagline?: string;
  priceBdt?: number;
  priceUsd?: number;
  popular?: boolean;
  maxProducts?: number;
  maxBlogs?: number;
  features?: string[];
};

export async function updatePlatformPlan(id: string, patch: UpdatePlanInput): Promise<PlatformPlan> {
  const plans = await getPlatformPlans();
  const idx = plans.findIndex((p) => p.id === id);
  if (idx === -1) throw new DomainError("NOT_FOUND", `Plan '${id}' not found`);
  const current = plans[idx]!;
  const updated: PlatformPlan = {
    ...current,
    ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
    ...(patch.tagline !== undefined ? { tagline: patch.tagline.trim() } : {}),
    ...(patch.priceBdt !== undefined ? { priceBdt: patch.priceBdt } : {}),
    ...(patch.priceUsd !== undefined ? { priceUsd: patch.priceUsd } : {}),
    ...(patch.popular !== undefined ? { popular: patch.popular } : {}),
    ...(patch.maxProducts !== undefined ? { maxProducts: patch.maxProducts } : {}),
    ...(patch.maxBlogs !== undefined ? { maxBlogs: patch.maxBlogs } : {}),
    ...(patch.features !== undefined ? { features: patch.features.map((f) => f.trim()).filter(Boolean) } : {}),
  };
  const next = plans.map((p, i) => (i === idx ? updated : patch.popular ? { ...p, popular: false } : p));
  await basePrisma.setting.upsert({
    where: {
      tenantId_key_scope_scopeId: { tenantId: PLATFORM_TENANT_ID, key: PLANS_SETTING_KEY, scope: "GLOBAL", scopeId: "" },
    },
    create: { tenantId: PLATFORM_TENANT_ID, key: PLANS_SETTING_KEY, scope: "GLOBAL", scopeId: "", value: next },
    update: { value: next, version: { increment: 1 } },
  });
  return updated;
}

export async function getPlatformOverview() {
  const [
    tenants,
    totalProducts,
    activeProducts,
    draftProducts,
    totalCategories,
    totalCollections,
    totalBlogPosts,
    publishedBlogPosts,
    totalPages,
    totalOrders,
    totalCustomers,
  ] = await Promise.all([
    prisma.storeTenant.findMany({ select: { status: true, plan: true } }),
    prisma.product.count({ where: { archivedAt: null } }),
    prisma.product.count({ where: { archivedAt: null, status: "ACTIVE" } }),
    prisma.product.count({ where: { archivedAt: null, status: "DRAFT" } }),
    prisma.category.count(),
    prisma.collection.count(),
    prisma.blogPost.count(),
    prisma.blogPost.count({ where: { status: "ACTIVE" } }),
    prisma.page.count(),
    prisma.order.count(),
    prisma.customer.count({ where: { archivedAt: null } }),
  ]);

  const byPlan: Record<string, number> = {};
  let active = 0;
  let suspended = 0;
  let provisioning = 0;
  for (const t of tenants) {
    byPlan[t.plan] = (byPlan[t.plan] ?? 0) + 1;
    if (t.status === "ACTIVE") active += 1;
    else if (t.status === "SUSPENDED") suspended += 1;
    else if (t.status === "PROVISIONING") provisioning += 1;
  }

  return {
    subscribers: {
      total: tenants.length,
      active,
      suspended,
      provisioning,
      byPlan,
    },
    catalog: {
      totalProducts,
      activeProducts,
      draftProducts,
      totalCategories,
      totalCollections,
    },
    content: {
      totalBlogPosts,
      publishedBlogPosts,
      totalPages,
    },
    commerce: {
      totalOrders,
      totalCustomers,
    },
  };
}

function readLimit(val: unknown): number | null {
  return typeof val === "number" && Number.isInteger(val) && val >= -1 ? val : null;
}

function serializeTenant(
  row: {
    id: string;
    slug: string;
    name: string;
    ownerEmail: string;
    plan: string;
    subdomain: string;
    customDomain: string | null;
    status: "PROVISIONING" | "ACTIVE" | "SUSPENDED";
    metadata: unknown;
    createdAt: Date;
    updatedAt: Date;
  },
  plans: PlatformPlan[],
) {
  const meta = row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
    ? (row.metadata as Record<string, unknown>)
    : {};
  const planObj = plans.find((p) => p.id === row.plan) ?? plans[0]!;
  const maxProducts = readLimit(meta.maxProducts);
  const maxBlogs = readLimit(meta.maxBlogs);
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    ownerEmail: row.ownerEmail,
    plan: row.plan,
    subdomain: row.subdomain,
    customDomain: row.customDomain,
    status: row.status,
    maxProducts,
    maxBlogs,
    effectiveMaxProducts: maxProducts ?? planObj.maxProducts,
    effectiveMaxBlogs: maxBlogs ?? planObj.maxBlogs,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function listTenants() {
  const [rows, plans] = await Promise.all([
    prisma.storeTenant.findMany({
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        slug: true,
        name: true,
        ownerEmail: true,
        plan: true,
        subdomain: true,
        customDomain: true,
        status: true,
        metadata: true,
        createdAt: true,
        updatedAt: true,
      },
    }),
    getPlatformPlans(),
  ]);
  return rows.map((r) => serializeTenant(r, plans));
}

export async function updateTenant(
  id: string,
  patch: {
    name?: string;
    plan?: string;
    status?: "PROVISIONING" | "ACTIVE" | "SUSPENDED";
    customDomain?: string | null;
    maxProducts?: number | null;
    maxBlogs?: number | null;
    ownerEmail?: string;
    ownerPassword?: string;
  },
) {
  const existing = await prisma.storeTenant.findUnique({ where: { id } });
  if (!existing) throw new DomainError("NOT_FOUND", "Merchant store not found");
  const plans = await getPlatformPlans();
  if (patch.plan !== undefined && !plans.some((p) => p.id === patch.plan)) {
    throw new DomainError("BAD_REQUEST", `Unknown plan '${patch.plan}'`);
  }
  const nextEmail = patch.ownerEmail !== undefined ? patch.ownerEmail.trim().toLowerCase() : undefined;
  if (nextEmail !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) {
    throw new DomainError("BAD_REQUEST", "A valid email address is required");
  }
  const passwordHash =
    patch.ownerPassword && patch.ownerPassword.trim() ? await hashPassword(patch.ownerPassword.trim()) : undefined;

  const prevMeta =
    existing.metadata && typeof existing.metadata === "object" && !Array.isArray(existing.metadata)
      ? (existing.metadata as Record<string, unknown>)
      : {};
  const nextMeta: Record<string, unknown> = { ...prevMeta };
  if (patch.maxProducts !== undefined) {
    if (patch.maxProducts === null) delete nextMeta.maxProducts;
    else nextMeta.maxProducts = patch.maxProducts;
  }
  if (patch.maxBlogs !== undefined) {
    if (patch.maxBlogs === null) delete nextMeta.maxBlogs;
    else nextMeta.maxBlogs = patch.maxBlogs;
  }

  const updated = await basePrisma.$transaction(async (tx) => {
    if (nextEmail && nextEmail !== existing.ownerEmail.toLowerCase()) {
      const taken = await tx.adminUser.findUnique({
        where: { tenantId_email: { tenantId: id, email: nextEmail } },
      });
      if (taken) {
        throw new DomainError("CONFLICT", `Email '${nextEmail}' is already used by another admin account`);
      }
    }

    const row = await tx.storeTenant.update({
      where: { id },
      data: {
        ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
        ...(patch.plan !== undefined ? { plan: patch.plan } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.customDomain !== undefined ? { customDomain: patch.customDomain?.trim() || null } : {}),
        ...(nextEmail !== undefined ? { ownerEmail: nextEmail } : {}),
        ...(patch.maxProducts !== undefined || patch.maxBlogs !== undefined ? { metadata: nextMeta as any } : {}),
      },
      select: {
        id: true,
        slug: true,
        name: true,
        ownerEmail: true,
        plan: true,
        subdomain: true,
        customDomain: true,
        status: true,
        metadata: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (nextEmail !== undefined || passwordHash !== undefined) {
      const currentAdmin = await tx.adminUser.findUnique({
        where: { tenantId_email: { tenantId: id, email: existing.ownerEmail.toLowerCase() } },
      });
      if (currentAdmin) {
        await tx.adminUser.update({
          where: { id: currentAdmin.id },
          data: {
            ...(nextEmail !== undefined ? { email: nextEmail } : {}),
            ...(passwordHash !== undefined ? { passwordHash, status: "ACTIVE" } : {}),
          },
        });
      } else if (passwordHash) {
        const ownerDef = defaultRoles.find((r) => r.name === SYSTEM_ROLE.owner) ?? {
          name: SYSTEM_ROLE.owner,
          audience: "STAFF" as const,
          description: "Full access to store settings, staff, and billing",
          permissions: ["*"],
          mfaRequired: false,
        };
        const ownerRole = await tx.role.upsert({
          where: { tenantId_name: { tenantId: id, name: SYSTEM_ROLE.owner } },
          create: { ...ownerDef, tenantId: id, isSystem: true },
          update: {},
        });
        await tx.adminUser.create({
          data: {
            tenantId: id,
            email: nextEmail ?? existing.ownerEmail.toLowerCase(),
            name: row.name,
            passwordHash,
            status: "ACTIVE",
            roles: { create: { roleId: ownerRole.id } },
          },
        });
      }
    }

    return row;
  });

  clearTenantCache();
  return serializeTenant(updated, plans);
}

async function currentTenantQuota() {
  if (!env.STORE_SLUG) return null;
  const tenant = await prisma.storeTenant.findUnique({ where: { slug: env.STORE_SLUG } });
  if (!tenant) return null;
  if (tenant.status === "SUSPENDED") {
    throw new DomainError("FORBIDDEN", "This store is currently suspended by the platform administrator.");
  }
  const plans = await getPlatformPlans();
  return serializeTenant(tenant, plans);
}

export async function assertProductQuota() {
  const quota = await currentTenantQuota();
  if (!quota || quota.effectiveMaxProducts < 0) return;
  const count = await prisma.product.count({ where: { archivedAt: null } });
  if (count >= quota.effectiveMaxProducts) {
    throw new DomainError(
      "FORBIDDEN",
      `Product limit reached (${quota.effectiveMaxProducts} products allowed). Upgrade your plan or contact Super Admin.`,
    );
  }
}

export async function assertBlogQuota() {
  const quota = await currentTenantQuota();
  if (!quota || quota.effectiveMaxBlogs < 0) return;
  const count = await prisma.blogPost.count();
  if (count >= quota.effectiveMaxBlogs) {
    throw new DomainError(
      "FORBIDDEN",
      `Blog post limit reached (${quota.effectiveMaxBlogs} posts allowed). Upgrade your plan or contact Super Admin.`,
    );
  }
}

export async function deleteTenant(id: string) {
  const existing = await basePrisma.storeTenant.findUnique({ where: { id } });
  if (!existing) throw new DomainError("NOT_FOUND", "Subscriber store not found");
  await basePrisma.storeTenant.delete({ where: { id } });
  clearTenantCache();
  return { deleted: true, id };
}
