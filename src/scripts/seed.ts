// Seeds a demo store (spec §3.11): system roles, an Owner, market/channel/location,
// settings flags, email templates, shipping, tax and a small catalog. Safe to re-run:
// existing rows are left alone (an Owner's edits to roles are not overwritten).
import { randomBytes } from "node:crypto";
import type { Actor } from "../core/actor.js";
import { hashPassword } from "../core/crypto.js";
import { launchFlags } from "../core/flags.js";
import { defaultRoles, SYSTEM_ROLE } from "../core/permissions.js";
import { prisma } from "../lib/prisma.js";
import { createProduct, setProductStatus } from "../modules/catalog/product.service.js";

const system: Actor = { type: "system", id: "seed" };

async function roles() {
  for (const role of defaultRoles) {
    await prisma.role.upsert({
      where: { name: role.name },
      create: { ...role, isSystem: true },
      update: {},
    });
  }
}

async function owner() {
  const email = (process.env.SEED_OWNER_EMAIL ?? "owner@example.com").toLowerCase();
  if (await prisma.adminUser.findUnique({ where: { email } })) return null;
  const password = process.env.SEED_OWNER_PASSWORD ?? randomBytes(12).toString("base64url");
  const ownerRole = await prisma.role.findUniqueOrThrow({ where: { name: SYSTEM_ROLE.owner } });
  await prisma.adminUser.create({
    data: { email, name: "Store Owner", passwordHash: await hashPassword(password), roles: { create: { roleId: ownerRole.id } } },
  });
  return { email, password: process.env.SEED_OWNER_PASSWORD ? "(from SEED_OWNER_PASSWORD)" : password };
}

async function topology() {
  const priceList = await prisma.priceList.upsert({
    where: { handle: "bdt-base" },
    create: { handle: "bdt-base", name: "BDT base prices", currency: "BDT" },
    update: {},
  });
  await prisma.market.upsert({
    where: { handle: "bd" },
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
  await prisma.channel.upsert({ where: { handle: "web" }, create: { handle: "web", name: "Web store", isDefault: true }, update: {} });
  await prisma.location.upsert({
    where: { handle: "main-warehouse" },
    create: { handle: "main-warehouse", name: "Main warehouse", isDefault: true, address: { city: "Dhaka", country: "BD" } },
    update: {},
  });
  return priceList;
}

async function flags() {
  for (const key of launchFlags) {
    await prisma.featureFlag.upsert({ where: { key }, create: { key, description: `Launch flag: ${key}`, enabled: false }, update: {} });
  }
}

const wrap = (body: string) =>
  `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#111">${body}<p style="color:#666;font-size:12px">{{storeName}}</p></div>`;

const templates: Array<{ key: string; subject: string; html: string; text: string }> = [
  {
    key: "account.welcome",
    subject: "Welcome to {{storeName}}",
    html: wrap("<h1>Welcome{{#if firstName}}, {{firstName}}{{/if}}!</h1><p>Your account is ready.</p>"),
    text: "Welcome{{#if firstName}}, {{firstName}}{{/if}}! Your {{storeName}} account is ready.",
  },
  {
    key: "account.password_reset",
    subject: "Reset your {{storeName}} password",
    html: wrap(
      '<p>Hi {{firstName}},</p><p><a href="{{resetUrl}}">Choose a new password</a>. The link expires in an hour.</p><p>If you didn\'t ask for this, ignore this email.</p>',
    ),
    text: "Choose a new password: {{resetUrl}}\nThe link expires in an hour. If you didn't ask for this, ignore this email.",
  },
  {
    key: "order.confirmation",
    subject: "Order {{orderNumber}} confirmed",
    html: wrap(
      "<h1>Thanks for your order</h1><p>Order <strong>{{orderNumber}}</strong></p><table>{{#each lines}}<tr><td>{{quantity}} × {{title}} {{variantTitle}}</td><td>{{money totalMinor ../currency}}</td></tr>{{/each}}</table><p>Shipping: {{money shippingMinor currency}}<br>Total: <strong>{{money totalMinor currency}}</strong></p>{{#if paymentInstructions}}<p>{{paymentInstructions}}</p>{{/if}}",
    ),
    text: "Thanks for your order {{orderNumber}}.\n{{#each lines}}{{quantity}} x {{title}} {{variantTitle}}\n{{/each}}Total: {{money totalMinor currency}}\n{{paymentInstructions}}",
  },
  {
    key: "order.shipped",
    subject: "Order {{orderNumber}} is on its way",
    html: wrap(
      '<p>Your order {{orderNumber}} has shipped{{#if carrier}} with {{carrier}}{{/if}}.</p>{{#if trackingUrl}}<p><a href="{{trackingUrl}}">Track {{trackingNumber}}</a></p>{{/if}}',
    ),
    text: "Your order {{orderNumber}} has shipped{{#if carrier}} with {{carrier}}{{/if}}. {{#if trackingUrl}}Track: {{trackingUrl}}{{/if}}",
  },
  {
    key: "order.delivered",
    subject: "Order {{orderNumber}} was delivered",
    html: wrap("<p>Your order {{orderNumber}} was delivered. Enjoy!</p>"),
    text: "Your order {{orderNumber}} was delivered. Enjoy!",
  },
  {
    key: "order.cancelled",
    subject: "Order {{orderNumber}} was cancelled",
    html: wrap("<p>Your order {{orderNumber}} was cancelled.{{#if reason}} Reason: {{reason}}{{/if}}</p>"),
    text: "Your order {{orderNumber}} was cancelled.{{#if reason}} Reason: {{reason}}{{/if}}",
  },
  {
    key: "payment.failed",
    subject: "Payment for order {{orderNumber}} didn't go through",
    html: wrap("<p>We couldn't take payment for order {{orderNumber}}. Please try again from your account.</p>"),
    text: "We couldn't take payment for order {{orderNumber}}. Please try again from your account.",
  },
  {
    key: "payment.refunded",
    subject: "Refund for order {{orderNumber}}",
    html: wrap("<p>We've refunded {{money amountMinor currency}} for order {{orderNumber}}.</p>"),
    text: "We've refunded {{money amountMinor currency}} for order {{orderNumber}}.",
  },
  // Phase 2
  {
    key: "cart.abandoned",
    subject: "You left something in your cart",
    html: wrap('<p>You have {{itemCount}} item(s) waiting.</p><p><a href="{{recoverUrl}}">Return to your cart</a></p>'),
    text: "You have {{itemCount}} item(s) waiting: {{recoverUrl}}",
  },
  {
    key: "checkout.abandoned",
    subject: "Finish your order",
    html: wrap('<p>You were almost done. <a href="{{recoverUrl}}">Pick up where you left off</a>.</p>'),
    text: "You were almost done. Pick up where you left off: {{recoverUrl}}",
  },
  {
    key: "affiliate.approved",
    subject: "Welcome to the {{storeName}} affiliate program",
    html: wrap('<p>Hi {{firstName}}, your application was approved. <a href="{{dashboardUrl}}">Open your affiliate dashboard</a> to get your links.</p>'),
    text: "Hi {{firstName}}, your application was approved. Your dashboard: {{dashboardUrl}}",
  },
  {
    key: "affiliate.rejected",
    subject: "Your affiliate application",
    html: wrap("<p>Hi {{firstName}}, we can't accept your application right now.{{#if reason}} {{reason}}{{/if}}</p>"),
    text: "Hi {{firstName}}, we can't accept your application right now.{{#if reason}} {{reason}}{{/if}}",
  },
  {
    key: "review.request",
    subject: "How did we do?",
    html: wrap('<p>Tell other shoppers what you think:</p><ul>{{#each products}}<li><a href="{{reviewUrl}}">{{title}}</a></li>{{/each}}</ul>'),
    text: "Tell other shoppers what you think:\n{{#each products}}{{title}}: {{reviewUrl}}\n{{/each}}",
  },
];

async function notificationTemplates() {
  for (const t of templates) {
    await prisma.notificationTemplate.upsert({
      where: { key_channel_locale: { key: t.key, channel: "EMAIL", locale: "en" } },
      create: { key: t.key, channel: "EMAIL", locale: "en", subject: t.subject, bodyHtml: t.html, bodyText: t.text },
      update: {},
    });
  }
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
      where: { entityType_key: { entityType: "AFFILIATE", key: f.key } },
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
  const priceList = await topology();
  await flags();
  await notificationTemplates();
  await shippingAndTax();
  await catalog(priceList.id);
  await growth();
  console.log("Seed complete.");
  if (created) console.log(`Owner account: ${created.email} / ${created.password}  (MFA enrollment is required at first sign-in)`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
