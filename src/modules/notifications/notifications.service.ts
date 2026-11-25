import Handlebars from "handlebars";
import { notificationSender } from "../../adapters/notification.js";
import { env } from "../../config/env.js";
import { settings } from "../../contracts/settings.js";
import { DomainError } from "../../core/errors.js";
import { formatMoney } from "../../core/money.js";
import { prisma } from "../../lib/prisma.js";
import { primaryUrl } from "../domains/domains.service.js";

// Templates live in Postgres and are edited in admin (spec §5.13). Handlebars escapes HTML
// by default, so customer-supplied values (names, addresses) can't inject markup.
const hb = Handlebars.create();
hb.registerHelper("money", (amountMinor: number, currency: string) => formatMoney(Number(amountMinor), String(currency)));
hb.registerHelper("date", (value: string | Date) => new Date(value).toLocaleDateString("en", { dateStyle: "medium" }));

const compiled = new Map<
  string,
  { version: number; subject: HandlebarsTemplateDelegate; html: HandlebarsTemplateDelegate; text: HandlebarsTemplateDelegate }
>();

export async function findTemplate(key: string, locale: string | null) {
  // fallback chain: exact locale → language → "en" (spec §9.6)
  const candidates = [...new Set([locale, locale?.split("-")[0], "en"].filter(Boolean) as string[])];
  const rows = await prisma.notificationTemplate.findMany({ where: { key, channel: "EMAIL", isActive: true, locale: { in: candidates } } });
  return candidates.map((l) => rows.find((r) => r.locale === l)).find(Boolean) ?? null;
}

export async function renderTemplate(key: string, locale: string | null, data: Record<string, unknown>) {
  const template = await findTemplate(key, locale);
  if (!template) return null;
  let entry = compiled.get(template.id);
  if (!entry || entry.version !== template.version) {
    entry = {
      version: template.version,
      subject: hb.compile(template.subject),
      html: hb.compile(template.bodyHtml),
      text: hb.compile(template.bodyText, { noEscape: true }),
    };
    compiled.set(template.id, entry);
  }
  const ctx = { storeName: await settings.get("store.name"), ...data };
  return { subject: entry.subject(ctx), html: entry.html(ctx), text: entry.text(ctx) };
}

export async function sendTemplatedEmail(input: { templateKey: string; to: string; locale: string | null; data: Record<string, unknown> }) {
  const rendered = await renderTemplate(input.templateKey, input.locale, input.data);
  if (!rendered) return { skipped: `no active template ${input.templateKey}` };
  // replies go to the store's support inbox, unless it's still the placeholder
  const support = await settings.get("store.support_email");
  const result = await notificationSender.sendEmail({
    to: input.to,
    ...rendered,
    fromName: await settings.get("notifications.from_name"),
    ...(support && !/@example\.(com|org|net)$/i.test(support) ? { replyTo: support } : {}),
    tags: [input.templateKey],
  });
  return { sent: true, id: result.id };
}

// A storefront link in the shopper's language: /{locale}-{market}/path (e.g. /bn-bd/cart). The
// market is the given one or the default; the locale falls back to the market's default when
// the market doesn't offer it. Without any market, the bare path (the storefront picks one).
export async function storefrontUrl(path: string, opts: { locale?: string | null; marketId?: string | null } = {}) {
  const market = opts.marketId
    ? await prisma.market.findUnique({ where: { id: opts.marketId }, select: { handle: true, defaultLocale: true, locales: true } })
    : await prisma.market.findFirst({ where: { isDefault: true, isActive: true }, select: { handle: true, defaultLocale: true, locales: true } });
  // the store's primary address (a connected domain, the platform subdomain, or STOREFRONT_URL)
  const base = await primaryUrl();
  if (!market) return `${base}${path}`;
  const language = opts.locale?.split("-")[0]?.toLowerCase();
  const locale = language && market.locales.includes(language) ? language : market.defaultLocale;
  return `${base}/${locale}-${market.handle}${path}`;
}

// The language a customer last shopped in (their latest order, else their latest cart), for
// emails that aren't tied to an order. Null when unknown; templates then fall back to English.
export async function customerLocale(customerId: string): Promise<string | null> {
  const order = await prisma.order.findFirst({
    where: { customerId, locale: { not: null } },
    orderBy: { createdAt: "desc" },
    select: { locale: true },
  });
  if (order?.locale) return order.locale;
  const cart = await prisma.cart.findFirst({
    where: { customerId, locale: { not: null } },
    orderBy: { updatedAt: "desc" },
    select: { locale: true },
  });
  return cart?.locale ?? null;
}

export function validateTemplateSyntax(parts: { subject: string; bodyHtml: string; bodyText: string }) {
  for (const [name, source] of Object.entries(parts)) {
    try {
      hb.precompile(source);
    } catch (err) {
      throw new DomainError("VALIDATION_FAILED", `Template ${name} has a syntax error`, { message: (err as Error).message });
    }
  }
}

// Sample data for admin preview and test sends.
export const sampleData: Record<string, Record<string, unknown>> = {
  "account.welcome": { firstName: "Ayesha" },
  "account.password_reset": { firstName: "Ayesha", resetUrl: "https://shop.example.com/account/reset-password?token=sample" },
  "order.confirmation": {
    orderNumber: "#1001",
    currency: "BDT",
    subtotalMinor: 450000,
    shippingMinor: 10000,
    taxMinor: 0,
    totalMinor: 460000,
    paymentInstructions: "Pay the courier in cash when your order arrives.",
    lines: [{ title: "Leather Weekender Bag", variantTitle: "Tan", quantity: 1, totalMinor: 450000 }],
    shippingAddress: { firstName: "Ayesha", lastName: "Rahman", line1: "House 12, Road 4", city: "Dhaka", country: "BD" },
  },
  "order.shipped": { orderNumber: "#1001", carrier: "Pathao", trackingNumber: "PX123456", trackingUrl: "https://example.com/track/PX123456" },
  "order.delivered": { orderNumber: "#1001" },
  "order.cancelled": { orderNumber: "#1001", reason: "Requested by customer" },
  "payment.failed": { orderNumber: "#1001" },
  "payment.refunded": { orderNumber: "#1001", currency: "BDT", amountMinor: 450000 },
  "cart.abandoned": { itemCount: 2, recoverUrl: "https://shop.example.com/en-bd/cart/recover?token=sample" },
  "checkout.abandoned": { itemCount: 2, recoverUrl: "https://shop.example.com/en-bd/cart/recover?token=sample" },
  "affiliate.approved": { firstName: "Ayesha", dashboardUrl: "https://shop.example.com/en-bd/affiliate" },
  "affiliate.rejected": { firstName: "Ayesha", reason: "We're looking for sites focused on fashion and lifestyle." },
  "review.request": {
    products: [{ title: "Leather Weekender Bag", reviewUrl: "https://shop.example.com/en-bd/products/leather-weekender-bag#reviews" }],
  },
};
