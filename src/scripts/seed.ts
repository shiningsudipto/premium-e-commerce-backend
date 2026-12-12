// Seeds a demo store (spec §3.11): system roles, an Owner, market/channel/location,
// settings flags, email templates, shipping, tax and a small catalog. Safe to re-run:
// existing rows are left alone (an Owner's edits to roles are not overwritten).
import { randomBytes } from "node:crypto";
import type { Actor } from "../core/actor.js";
import { hashPassword } from "../core/crypto.js";
import { launchFlags } from "../core/flags.js";
import { defaultRoles, SYSTEM_ROLE } from "../core/permissions.js";
import { basePrisma, DEFAULT_TENANT_ID, PLATFORM_TENANT_ID, prisma } from "../lib/prisma.js";
import { seedDefaultLegalPages } from "../modules/content/legal-presets.js";
import { ensureEmailTemplates } from "./email-templates.js";
import { createProduct, setProductStatus } from "../modules/catalog/product.service.js";

const system: Actor = { type: "system", id: "seed" };

async function roles() {
  for (const role of defaultRoles) {
    const tenantId = role.name === SYSTEM_ROLE.superAdmin ? PLATFORM_TENANT_ID : DEFAULT_TENANT_ID;
    await basePrisma.role.upsert({
      where: { tenantId_name: { tenantId, name: role.name } },
      create: { ...role, tenantId, isSystem: true },
      update: role.name === SYSTEM_ROLE.superAdmin ? { permissions: role.permissions } : {},
    });
  }
}

async function owner() {
  const email = (process.env.SEED_OWNER_EMAIL ?? "owner@example.com").toLowerCase();
  if (await basePrisma.adminUser.findUnique({ where: { tenantId_email: { tenantId: DEFAULT_TENANT_ID, email } } })) return null;
  const password = process.env.SEED_OWNER_PASSWORD ?? randomBytes(12).toString("base64url");
  const ownerRole = await basePrisma.role.findUniqueOrThrow({ where: { tenantId_name: { tenantId: DEFAULT_TENANT_ID, name: SYSTEM_ROLE.owner } } });
  await basePrisma.adminUser.create({
    data: { tenantId: DEFAULT_TENANT_ID, email, name: "Store Owner", passwordHash: await hashPassword(password), roles: { create: { roleId: ownerRole.id } } },
  });
  return { email, password: process.env.SEED_OWNER_PASSWORD ? "(from SEED_OWNER_PASSWORD)" : password };
}

async function superAdmin() {
  const email = process.env.SEED_SUPERADMIN_EMAIL?.trim().toLowerCase();
  if (!email) return null;
  const password = process.env.SEED_SUPERADMIN_PASSWORD?.trim() || randomBytes(12).toString("base64url");
  const role = await basePrisma.role.findUniqueOrThrow({ where: { tenantId_name: { tenantId: PLATFORM_TENANT_ID, name: SYSTEM_ROLE.superAdmin } } });
  const existing = await basePrisma.adminUser.findUnique({
    where: { tenantId_email: { tenantId: PLATFORM_TENANT_ID, email } },
    include: { roles: true },
  });
  if (existing) {
    if (process.env.SEED_SUPERADMIN_PASSWORD?.trim()) {
      await basePrisma.adminUser.update({
        where: { id: existing.id },
        data: { passwordHash: await hashPassword(password), status: "ACTIVE" },
      });
    }
    if (!existing.roles.some((r) => r.roleId === role.id)) {
      await basePrisma.adminUserRole.create({ data: { userId: existing.id, roleId: role.id } });
    }
    return { email, password: "(from SEED_SUPERADMIN_PASSWORD)", updated: true };
  }
  await basePrisma.adminUser.create({
    data: { tenantId: PLATFORM_TENANT_ID, email, name: "Super Admin", passwordHash: await hashPassword(password), roles: { create: { roleId: role.id } } },
  });
  return { email, password: process.env.SEED_SUPERADMIN_PASSWORD ? "(from SEED_SUPERADMIN_PASSWORD)" : password, updated: false };
}

async function topology() {
  const priceList = await prisma.priceList.upsert({
    where: { tenantId_handle: { tenantId: DEFAULT_TENANT_ID, handle: "bdt-base" } },
    create: { handle: "bdt-base", name: "BDT base prices", currency: "BDT" },
    update: {},
  });
  await prisma.market.upsert({
    where: { tenantId_handle: { tenantId: DEFAULT_TENANT_ID, handle: "bd" } },
    create: {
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
    update: {},
  });
  await prisma.channel.upsert({
    where: { tenantId_handle: { tenantId: DEFAULT_TENANT_ID, handle: "web" } },
    create: { handle: "web", name: "Web store", isDefault: true },
    update: {},
  });
  await prisma.location.upsert({
    where: { tenantId_handle: { tenantId: DEFAULT_TENANT_ID, handle: "main-warehouse" } },
    create: { handle: "main-warehouse", name: "Main warehouse", isDefault: true, address: { city: "Dhaka", country: "BD" } },
    update: {},
  });
  return priceList;
}

async function flags() {
  for (const key of launchFlags) {
    await prisma.featureFlag.upsert({
      where: { tenantId_key: { tenantId: DEFAULT_TENANT_ID, key } },
      create: { key, description: `Launch flag: ${key}`, enabled: false },
      update: {},
    });
  }
}

async function notificationTemplates() {
  await ensureEmailTemplates();
}

async function shippingAndTax() {
  if (!(await prisma.shippingZone.count())) {
    await prisma.shippingZone.create({
      data: {
        name: "Bangladesh",
        countries: ["BD"],
        rates: {
          create: [
            {
              name: "Standard delivery",
              type: "FLAT",
              currency: "BDT",
              amountMinor: 12000,
              freeAboveMinor: 500000,
              minDeliveryDays: 2,
              maxDeliveryDays: 5,
              position: 0,
            },
            { name: "Express delivery", type: "FLAT", currency: "BDT", amountMinor: 25000, minDeliveryDays: 1, maxDeliveryDays: 2, position: 1 },
          ],
        },
      },
    });
  }
  // demo rate only: confirm real VAT treatment for your products before going live
  if (!(await prisma.taxRate.count())) {
    await prisma.taxRate.create({ data: { name: "VAT (demo)", country: "BD", rateBps: 1500, shipping: true } });
  }
}

async function catalog(priceListId: string) {
  if (await prisma.product.count()) return;
  await prisma.attributeDefinition.create({
    data: {
      handle: "material",
      label: "Material",
      type: "SELECT",
      filterable: true,
      displayType: "checkbox",
      values: [
        { value: "leather", label: "Leather" },
        { value: "canvas", label: "Canvas" },
      ],
    },
  });
  const bags = await prisma.category.create({ data: { handle: "bags", name: "Bags", position: 0 } });
  const travel = await prisma.category.create({ data: { handle: "travel-bags", name: "Travel bags", parentId: bags.id, position: 0 } });
  const accessories = await prisma.category.create({ data: { handle: "accessories", name: "Accessories", position: 1 } });

  const price = (amountMinor: number, compareAtMinor?: number) => [{ priceListId, amountMinor, compareAtMinor, minQty: 1 }];

  const weekender = await createProduct(system, {
    title: "Leather Weekender Bag",
    vendor: "Premium Atelier",
    tags: ["leather", "travel", "bestseller"],
    options: [{ name: "Color", values: ["Tan", "Black"] }],
    attributes: { material: "leather" },
    categoryIds: [travel.id],
    seo: { title: "Leather Weekender Bag", description: "Full-grain leather weekender for short trips." },
    variants: [
      { sku: "WKD-TAN", optionValues: { Color: "Tan" }, costMinor: 900000, weightGrams: 1800, prices: price(1850000, 2200000), initialStock: 8 },
      { sku: "WKD-BLK", optionValues: { Color: "Black" }, costMinor: 900000, weightGrams: 1800, prices: price(1850000), initialStock: 3 },
    ],
  });
  const tote = await createProduct(system, {
    title: "Canvas Tote",
    vendor: "Premium Atelier",
    tags: ["canvas", "everyday"],
    options: [{ name: "Color", values: ["Natural", "Navy"] }],
    attributes: { material: "canvas" },
    categoryIds: [bags.id],
    variants: [
      { sku: "TOTE-NAT", optionValues: { Color: "Natural" }, costMinor: 60000, weightGrams: 400, prices: price(180000), initialStock: 40 },
      { sku: "TOTE-NVY", optionValues: { Color: "Navy" }, costMinor: 60000, weightGrams: 400, prices: price(180000), initialStock: 25 },
    ],
  });
  const wallet = await createProduct(system, {
    title: "Leather Card Wallet",
    vendor: "Premium Atelier",
    tags: ["leather", "gift"],
    attributes: { material: "leather" },
    categoryIds: [accessories.id],
    variants: [{ sku: "WALLET-1", optionValues: {}, costMinor: 50000, weightGrams: 80, prices: price(250000), initialStock: 60 }],
  });
  for (const p of [weekender, tote, wallet]) await setProductStatus(system, p.id, "ACTIVE");

  await prisma.collection.create({
    data: {
      handle: "leather-goods",
      title: "Leather goods",
      type: "RULE",
      isPublished: true,
      rules: { match: "all", conditions: [{ field: "tag", op: "eq", value: "leather" }] },
    },
  });
  await prisma.menu.create({
    data: {
      handle: "main",
      name: "Main menu",
      items: [
        { label: "Bags", type: "category", ref: "bags", children: [{ label: "Travel bags", type: "category", ref: "travel-bags" }] },
        { label: "Accessories", type: "category", ref: "accessories" },
        { label: "Leather goods", type: "collection", ref: "leather-goods" },
      ],
    },
  });
  await prisma.page.create({
    data: {
      handle: "home",
      title: "Home",
      status: "ACTIVE",
      publishedAt: new Date(),
      blocks: [
        {
          type: "hero",
          props: { heading: "Made to last", subheading: "Leather and canvas goods for every day", ctaLabel: "Shop bags", ctaHref: "/categories/bags" },
        },
        { type: "product_grid", props: { title: "Leather goods", source: "collection", ref: "leather-goods", limit: 8 } },
      ],
    },
  });
}

// Phase 2: affiliate tiers + default commission, application fields, a theme, a promotion.
async function growth() {
  // D20: casual referrers join instantly and earn store credit; partners are approved by hand and paid in cash
  if (!(await prisma.affiliateTier.count())) {
    await prisma.affiliateTier.createMany({
      data: [
        { handle: "partner", name: "Partner", rewardType: "CASH", autoApprove: false, isDefault: true, position: 0 },
        { handle: "friend", name: "Friend referral", rewardType: "STORE_CREDIT", autoApprove: true, position: 1 },
      ],
    });
  }
  if (!(await prisma.affiliateCommissionRule.count())) {
    await prisma.affiliateCommissionRule.create({ data: { scope: "program", scopeId: "", rule: { type: "percent", percent: 10, appliesTo: "all" } } });
  }
  for (const [i, f] of [
    { key: "website", label: "Website or social profile", type: "url", required: true },
    { key: "audience_size", label: "Audience size", type: "number", required: false },
    { key: "promotion_methods", label: "How will you promote us?", type: "text", required: false },
  ].entries()) {
    await prisma.customFieldDefinition.upsert({
      where: { tenantId_entityType_key: { tenantId: DEFAULT_TENANT_ID, entityType: "AFFILIATE", key: f.key } },
      create: { entityType: "AFFILIATE", ...f, position: i },
      update: {},
    });
  }

  if (!(await prisma.theme.count())) {
    const theme = await prisma.theme.create({
      data: {
        handle: "default",
        name: "Default",
        tokens: {
          // Premium Touch: bone paper, soft charcoal, oxblood actions, cream surfaces, deep teal links
          colors: {
            background: "#fbf6ef",
            foreground: "#2a2522",
            primary: "#4a002a",
            primaryForeground: "#fbf6ef",
            secondary: "#f6e1ce",
            secondaryForeground: "#2a2522",
            muted: "#ecd5bf",
            mutedForeground: "#62564e",
            accent: "#006e65",
            accentForeground: "#fbf6ef",
            border: "#e2d2c1",
            destructive: "#9f1d1d",
          },
          typography: {
            fontBody: "Figtree, Segoe UI, system-ui, sans-serif",
            fontHeading: "Fraunces, Iowan Old Style, Georgia, serif",
            baseSizePx: 16,
            scale: 1.25,
          },
          radius: { sm: 2, md: 4, lg: 10 },
          spacing: { unitPx: 4 },
          shadows: { card: "0 2px 6px rgb(59 40 28 / 0.06)" },
          buttons: { radius: "md", uppercase: false },
        },
      },
    });
    await prisma.channel.updateMany({ where: { handle: "web", activeThemeId: null }, data: { activeThemeId: theme.id } });
  }

  if (!(await prisma.promotion.count())) {
    await prisma.promotion.create({
      data: {
        name: "Welcome 10% off first order",
        type: "CODE",
        status: "ACTIVE",
        conditions: { type: "customer", firstOrder: true },
        actions: [{ type: "percent_off", percent: 10, target: "order", filter: {} }],
        perCustomerLimit: 1,
        codes: { create: { code: "WELCOME10" } },
      },
    });
  }
}

async function main() {
  await roles();
  const created = await owner();
  const createdSuperAdmin = await superAdmin();
  const priceList = await topology();
  await flags();
  await notificationTemplates();
  await shippingAndTax();
  await catalog(priceList.id);
  await growth();
  const tenants = await basePrisma.storeTenant.findMany({ select: { id: true } });
  const tenantIds = tenants.length ? tenants.map((t) => t.id) : [DEFAULT_TENANT_ID];
  for (const tenantId of tenantIds) {
    await seedDefaultLegalPages(prisma, tenantId);
  }
  console.log("Seed complete.");
  if (created) console.log(`Owner account: ${created.email} / ${created.password}  (MFA enrollment is required at first sign-in)`);
  if (createdSuperAdmin) {
    console.log(
      `Super Admin account ${createdSuperAdmin.updated ? "updated" : "created"}: ${createdSuperAdmin.email} / ${createdSuperAdmin.password}`,
    );
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
