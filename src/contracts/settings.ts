import { z } from "zod";
import { createSettings, defineSettings } from "../core/settings.js";

// The settings registry. Admin screens are generated from this list (grouped by key prefix).
// Phase 1 product decisions (D1, D3, D4, D6) are settings so they can change without a deploy.
export const settingsRegistry = defineSettings({
  "store.name": {
    schema: z.string().min(1),
    default: "Voryntis",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Store name used in emails and page titles.",
  },
  "store.support_email": {
    schema: z.email(),
    default: "support@example.com",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Reply-to address for customer emails.",
  },
  "checkout.guest_enabled": {
    schema: z.boolean(),
    default: true,
    scopes: ["global", "channel", "market"],
    permission: "settings.write",
    description: "Allow customers to check out without an account.",
  },
  "cart.merge_strategy": {
    // D3
    schema: z.enum(["merge", "replace", "keep_customer"]),
    default: "merge",
    scopes: ["global"],
    permission: "settings.write",
    description: "What happens to a guest cart when the shopper signs in.",
  },
  "inventory.low_stock_threshold": {
    schema: z.number().int().min(0),
    default: 5,
    scopes: ["global"],
    permission: "settings.write",
    description: "Default low-stock threshold when a product or level has none.",
  },
  "orders.number_prefix": {
    // D6: global sequence, displayed with a prefix
    schema: z.string().max(10),
    default: "#",
    scopes: ["global", "channel"],
    permission: "settings.write",
    description: "Prefix shown before order numbers (e.g. #1001).",
  },
  "orders.pending_payment_ttl_minutes": {
    // D4: stock is reserved at order placement and released if payment never arrives
    schema: z.number().int().min(0),
    default: 60,
    scopes: ["global"],
    permission: "settings.write",
    description:
      "Cancel online-payment orders still awaiting payment after this many minutes and release their stock. 0 disables. Pay-later orders (manual/COD) are exempt.",
  },
  "payments.manual.enabled": {
    schema: z.boolean(),
    default: true,
    scopes: ["global", "market"],
    permission: "payments.settings.write",
    description: "Offer the manual payment method (cash on delivery / bank transfer).",
  },
  "payments.manual.label": {
    schema: z.string().min(1),
    default: "Cash on delivery",
    scopes: ["global", "market"],
    permission: "payments.settings.write",
    description: "Name of the manual payment method shown at checkout.",
  },
  "payments.manual.instructions": {
    schema: z.string(),
    default: "Pay the courier in cash when your order arrives.",
    scopes: ["global", "market"],
    permission: "payments.settings.write",
    description: "Instructions shown on the confirmation page and email.",
  },
  "search.min_query_length": {
    schema: z.number().int().min(1).max(10),
    default: 2,
    scopes: ["global"],
    permission: "settings.write",
    description: "Shortest query the search endpoints accept.",
  },
  "search.stop_words": {
    schema: z.array(z.string().min(1).max(30)).max(200),
    default: [],
    scopes: ["global"],
    permission: "search.write",
    description: 'Words ignored in search queries (e.g. "the", "for").',
  },
  "notifications.from_name": {
    schema: z.string().min(1),
    default: "Voryntis",
    scopes: ["global", "market"],
    permission: "notifications.templates.write",
    description: "Sender name on customer emails.",
  },

  // ── Promotions (spec §8) ──
  "promotions.evaluation_order": {
    // D5: fixed layers (automatic before code) or one priority list
    schema: z.enum(["layers", "priority"]),
    default: "layers",
    scopes: ["global"],
    permission: "promotions.write",
    description: "layers: automatic promotions run before code promotions, each by priority. priority: one list ordered by priority only.",
  },
  "promotions.max_codes_per_cart": {
    schema: z.number().int().min(1).max(10),
    default: 1,
    scopes: ["global", "market"],
    permission: "promotions.write",
    description: "How many promotion codes a shopper can enter on one cart.",
  },

  // ── Cart recovery ──
  "cart.abandoned_after_minutes": {
    schema: z.number().int().min(15),
    default: 60,
    scopes: ["global"],
    permission: "settings.write",
    description: "Minutes of inactivity before a cart with an email counts as abandoned.",
  },
  "cart.abandoned_emails_enabled": {
    schema: z.boolean(),
    default: true,
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Send abandoned-cart and abandoned-checkout emails (only to shoppers who accepted marketing).",
  },
  "newsletter.double_opt_in": {
    schema: z.boolean(),
    // off: sign-ups are subscribed at once, no confirmation email
    default: false,
    scopes: ["global"],
    permission: "settings.write",
    description: "Ask new newsletter subscribers to confirm by email before they are added.",
  },
  "analytics.product_activity_enabled": {
    schema: z.boolean(),
    default: false,
    scopes: ["global"],
    permission: "settings.write",
    description: "Record product views and add-to-bag actions from the storefront for the Product activity report.",
  },

  // ── Tracking & verification (storefront only; never on the admin) ──
  // IDs only: the storefront adds each service's official snippet itself. Empty turns it off.
  "tracking.ga4_measurement_id": {
    schema: z
      .string()
      .trim()
      .max(20)
      .regex(/^(G-[A-Z0-9]{4,15})?$/, "Looks like G-XXXXXXXXXX"),
    default: "",
    scopes: ["global"],
    permission: "settings.write",
    description: "Google Analytics 4 measurement ID (G-XXXXXXXXXX). Empty turns Google Analytics off.",
  },
  "tracking.gtm_container_id": {
    schema: z
      .string()
      .trim()
      .max(20)
      .regex(/^(GTM-[A-Z0-9]{4,12})?$/, "Looks like GTM-XXXXXXX"),
    default: "",
    scopes: ["global"],
    permission: "settings.write",
    description: "Google Tag Manager container ID (GTM-XXXXXXX). Empty turns it off.",
  },
  "tracking.clarity_project_id": {
    schema: z
      .string()
      .trim()
      .max(20)
      .regex(/^([a-z0-9]{6,20})?$/, "Letters and numbers only, as shown in Clarity's settings"),
    default: "",
    scopes: ["global"],
    permission: "settings.write",
    description: "Microsoft Clarity project ID. Empty turns Clarity off.",
  },
  "tracking.meta_pixel_id": {
    schema: z
      .string()
      .trim()
      .max(20)
      .regex(/^(\d{8,20})?$/, "Numbers only"),
    default: "",
    scopes: ["global"],
    permission: "settings.write",
    description: "Meta (Facebook) Pixel ID. Empty turns the pixel off.",
  },
  "tracking.google_site_verification": {
    schema: z
      .string()
      .trim()
      .max(100)
      .regex(/^([A-Za-z0-9_-]{10,100})?$/, "Only the content value of Google's meta tag"),
    default: "",
    scopes: ["global"],
    permission: "settings.write",
    description: "Google Search Console verification token (the content value of its meta tag).",
  },
  "tracking.bing_site_verification": {
    schema: z
      .string()
      .trim()
      .max(100)
      .regex(/^([A-Za-z0-9_-]{10,100})?$/, "Only the content value of Bing's meta tag"),
    default: "",
    scopes: ["global"],
    permission: "settings.write",
    description: "Bing Webmaster Tools verification token (the content value of its msvalidate.01 meta tag).",
  },
  // free code runs on every storefront page, checkout included: only staff who manage secrets
  "tracking.custom_head_code": {
    schema: z.string().max(20_000),
    default: "",
    scopes: ["global"],
    permission: "settings.secrets.write",
    description: "HTML added to the <head> of every storefront page (scripts, meta and link tags).",
  },
  "tracking.custom_body_code": {
    schema: z.string().max(20_000),
    default: "",
    scopes: ["global"],
    permission: "settings.secrets.write",
    description: "HTML added at the end of the <body> of every storefront page.",
  },

  // ── Reviews & Q&A ──
  "reviews.auto_approve": {
    // D8
    schema: z.boolean(),
    default: false,
    scopes: ["global"],
    permission: "settings.write",
    description: "Publish reviews without moderation.",
  },
  "reviews.require_purchase": {
    schema: z.boolean(),
    default: false,
    scopes: ["global"],
    permission: "settings.write",
    description: "Only customers who bought the product can review it.",
  },

  // ── Catalog / Storefront display ──
  "catalog.product_card_style": {
    schema: z.enum(["default", "editorial", "framed", "merchandising", "quick_select", "tinted_pill", "overlay"]),
    default: "default" as const,
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Default product card style shown on the storefront /products catalog page.",
  },
  "catalog.card_add_label": {
    schema: z.string().trim().max(40),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Custom button label for Quick add / Add to Bag on product cards. Leave empty for default.",
  },
  "catalog.card_details_label": {
    schema: z.string().trim().max(40),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Custom button label for Details on merchandising product cards. Leave empty for default.",
  },
  "catalog.card_shop_label": {
    schema: z.string().trim().max(40),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Custom button label for Shop Now on tinted pill product cards. Leave empty for default.",
  },
  "catalog.card_quick_view_label": {
    schema: z.string().trim().max(40),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Custom button label for Quick View on overlay product cards. Leave empty for default.",
  },

  // ── Announcement bar (storefront topbar) ──
  "announcement.enabled": {
    schema: z.boolean(),
    default: true,
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Show the topbar announcement strip above the storefront header.",
  },
  "announcement.messages": {
    schema: z.array(z.string().trim().min(1).max(180)).max(8),
    default: [],
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Messages shown in the topbar announcement strip (separated by ·). Leave empty for defaults.",
  },

  // ── Header / Navbar (storefront) ──
  "header.variant": {
    schema: z.enum(["default", "centered-editorial", "saas-split", "dark-search"]),
    default: "default" as const,
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Storefront navbar layout variation.",
  },
  "header.badge_text": {
    schema: z.string().trim().max(30),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Optional small badge next to the brand in the SaaS Split navbar (e.g. v2.4 or New).",
  },
  "header.cta_label": {
    schema: z.string().trim().max(50),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Primary CTA button label in the SaaS Split navbar.",
  },
  "header.cta_url": {
    schema: z.string().trim().max(300),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Primary CTA button URL in the SaaS Split navbar (e.g. /signup or /products).",
  },
  "header.secondary_label": {
    schema: z.string().trim().max(50),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Secondary link label next to the CTA in the SaaS Split navbar (e.g. Store Admin).",
  },
  "header.secondary_url": {
    schema: z.string().trim().max(300),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Secondary link URL in the SaaS Split navbar (e.g. /admin).",
  },
  "header.search_placeholder": {
    schema: z.string().trim().max(100),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Placeholder text for the inline search bar in the Dark Search navbar.",
  },
  "header.bg_color": {
    schema: z.string().trim().max(16).regex(/^(#[0-9a-fA-F]{3,8})?$/, "Use a hex color like #3B281C"),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Optional navbar background hex color. Leave empty for variant default.",
  },
  "header.text_color": {
    schema: z.string().trim().max(16).regex(/^(#[0-9a-fA-F]{3,8})?$/, "Use a hex color like #1F1A17"),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Optional navbar text/link hex color. Leave empty for variant default.",
  },
  "header.accent_color": {
    schema: z.string().trim().max(16).regex(/^(#[0-9a-fA-F]{3,8})?$/, "Use a hex color like #4D0F28"),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Optional navbar CTA/accent button hex color. Leave empty for variant default.",
  },
  "header.accent_text_color": {
    schema: z.string().trim().max(16).regex(/^(#[0-9a-fA-F]{3,8})?$/, "Use a hex color like #FFFFFF"),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Optional text hex color on navbar CTA/accent buttons. Leave empty for variant default.",
  },

  // ── Footer (storefront) ──
  "footer.variant": {
    schema: z.enum(["default", "dark-editorial", "oxblood-signature", "accent-cta"]),
    default: "default" as const,
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Storefront footer layout variation.",
  },
  "footer.newsletter_enabled": {
    schema: z.boolean(),
    default: true,
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Show the newsletter signup form in editorial footer variations.",
  },
  "footer.newsletter_heading": {
    schema: z.string().trim().max(120),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Heading for the footer newsletter section. Leave empty for default.",
  },
  "footer.newsletter_description": {
    schema: z.string().trim().max(300),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Short description above the footer newsletter input. Leave empty for default.",
  },
  "footer.cta_eyebrow": {
    schema: z.string().trim().max(120),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Small uppercase eyebrow text in Oxblood Signature / Accent CTA footers.",
  },
  "footer.cta_heading": {
    schema: z.string().trim().max(200),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Main headline in Oxblood Signature / Accent CTA footers.",
  },
  "footer.cta_primary_label": {
    schema: z.string().trim().max(60),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Primary CTA button label in Oxblood Signature / Accent CTA footers.",
  },
  "footer.cta_primary_url": {
    schema: z.string().trim().max(300),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Primary CTA button URL (e.g. /products or /signup).",
  },
  "footer.cta_secondary_label": {
    schema: z.string().trim().max(60),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Secondary CTA button label in the Accent CTA footer.",
  },
  "footer.cta_secondary_url": {
    schema: z.string().trim().max(300),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Secondary CTA button URL in the Accent CTA footer.",
  },
  "footer.show_watermark": {
    schema: z.boolean(),
    default: true,
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Show the oversized brand watermark in the Oxblood Signature footer.",
  },
  "footer.watermark_text": {
    schema: z.string().trim().max(80),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Custom oversized watermark text. Leave empty to use the store name.",
  },
  "footer.status_text": {
    schema: z.string().trim().max(160),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Bottom status text shown in the Accent CTA footer.",
  },
  "footer.bg_color": {
    schema: z.string().trim().max(16).regex(/^(#[0-9a-fA-F]{3,8})?$/, "Use a hex color like #3B281C"),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Optional footer background hex color. Leave empty for variant default.",
  },
  "footer.text_color": {
    schema: z.string().trim().max(16).regex(/^(#[0-9a-fA-F]{3,8})?$/, "Use a hex color like #F6E1CE"),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Optional footer text/link hex color. Leave empty for variant default.",
  },
  "footer.accent_color": {
    schema: z.string().trim().max(16).regex(/^(#[0-9a-fA-F]{3,8})?$/, "Use a hex color like #006E65"),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Optional footer accent / CTA banner or button hex color. Leave empty for variant default.",
  },
  "footer.accent_text_color": {
    schema: z.string().trim().max(16).regex(/^(#[0-9a-fA-F]{3,8})?$/, "Use a hex color like #FFFFFF"),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Optional text hex color on footer accent / CTA buttons. Leave empty for variant default.",
  },
  "footer.logo_url": {
    schema: z.string().trim().max(500),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Optional footer logo image URL. Leave empty to use the default store mark.",
  },
  "footer.brand_blurb": {
    schema: z.string().trim().max(500),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Short brand description shown in the footer. Leave empty for the default text.",
  },
  "footer.brand_tagline": {
    schema: z.string().trim().max(200),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Short tagline shown next to the copyright line. Leave empty for the default text.",
  },
  "footer.address": {
    schema: z.string().trim().max(400),
    default: "",
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Store address or contact line displayed in the footer.",
  },
  "footer.payment_marks": {
    schema: z.array(z.string().trim().min(1).max(40)).max(12),
    default: [],
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Payment method badges shown in the footer. Leave empty for defaults.",
  },
  "footer.socials": {
    schema: z
      .array(
        z.object({
          label: z.string().trim().min(1).max(40),
          icon: z.enum(["camera", "chat", "play", "globe"]),
          url: z.string().trim().url().max(300),
        }),
      )
      .max(10),
    default: [],
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Social links shown in the footer. Leave empty for defaults.",
  },
  "reviews.request_delay_days": {
    schema: z.number().int().min(0).max(90),
    default: 7,
    scopes: ["global"],
    permission: "settings.write",
    description: "Days after delivery to email a review request (0 disables).",
  },

  // ── Returns (spec §6.5) ──
  "returns.window_days": {
    schema: z.number().int().min(0),
    default: 30,
    scopes: ["global", "market"],
    permission: "settings.write",
    description: "Days after delivery (or fulfillment) a return can be requested.",
  },
  "returns.auto_approve": {
    schema: z.boolean(),
    default: false,
    scopes: ["global"],
    permission: "settings.write",
    description: "Approve eligible return requests automatically.",
  },
  "returns.final_sale_tag": {
    schema: z.string().min(1),
    default: "final-sale",
    scopes: ["global"],
    permission: "settings.write",
    description: "Products with this tag can't be returned.",
  },
  "returns.store_credit_bonus_percent": {
    // D7
    schema: z.number().min(0).max(100),
    default: 0,
    scopes: ["global"],
    permission: "settings.write",
    description: "Extra store credit (percent) when a shopper picks store credit instead of a refund.",
  },

  // ── Privacy ──
  "privacy.deletion_grace_days": {
    // D9
    schema: z.number().int().min(0).max(90),
    default: 14,
    scopes: ["global"],
    permission: "settings.write",
    description: "Days between an account deletion request and anonymization; the customer can cancel meanwhile.",
  },

  // ── Affiliates (spec §7.9; D20–D23) ──
  "affiliate.terms_version": {
    schema: z.string().min(1),
    default: "2026-10",
    scopes: ["global"],
    permission: "affiliates.manage",
    description: "Current affiliate terms version. Changing it makes every affiliate accept the terms again.",
  },
  "affiliate.cookie_days": {
    schema: z.number().int().min(1).max(365),
    default: 30,
    scopes: ["global"],
    permission: "affiliates.commission.write",
    description: "How long after a click an order can still be attributed.",
  },
  "affiliate.attribution_model": {
    // D21
    schema: z.enum(["last_click", "first_click"]),
    default: "last_click",
    scopes: ["global"],
    permission: "affiliates.commission.write",
    description: "Which referral wins when a shopper clicked several affiliates' links.",
  },
  "affiliate.new_customers_only": {
    schema: z.boolean(),
    default: false,
    scopes: ["global"],
    permission: "affiliates.commission.write",
    description: "Only attribute orders from shoppers with no earlier orders.",
  },
  "affiliate.hold_days": {
    schema: z.number().int().min(0).max(365),
    default: 14,
    scopes: ["global"],
    permission: "affiliates.commission.write",
    description: "Days an earning stays pending before it is approved.",
  },
  "affiliate.hold_starts_at": {
    // D22
    schema: z.enum(["paid", "delivered"]),
    default: "delivered",
    scopes: ["global"],
    permission: "affiliates.commission.write",
    description: "When the hold period starts.",
  },
  "affiliate.commission_basis_excludes": {
    // D23
    schema: z.array(z.enum(["tax", "shipping", "discounts"])),
    default: ["tax", "shipping"],
    scopes: ["global"],
    permission: "affiliates.commission.write",
    description: "What is taken out of the line amount before commission is calculated.",
  },
  "affiliate.payout_min_minor": {
    schema: z.number().int().min(0),
    default: 0,
    scopes: ["global"],
    permission: "affiliates.commission.write",
    description: "Smallest approved balance that can be paid out (minor units).",
  },
  "affiliate.suspended_pending_earnings": {
    schema: z.enum(["hold", "forfeit"]),
    default: "hold",
    scopes: ["global"],
    permission: "affiliates.manage",
    description: "What happens to a suspended affiliate's pending earnings.",
  },

  // ── Affiliate growth (spec §7, Phase 3–4) ──
  "affiliate.code_beats_cookie": {
    schema: z.boolean(),
    default: true,
    scopes: ["global"],
    permission: "affiliates.commission.write",
    description: "When an order has an affiliate coupon code and a different affiliate's referral cookie, the code wins.",
  },
  "affiliate.tier_period_days": {
    schema: z.number().int().min(7).max(365),
    default: 90,
    scopes: ["global"],
    permission: "affiliates.commission.write",
    description: "Trailing period of attributed sales used for automatic tier changes and period-based commission tiers.",
  },
  "affiliate.margin_cap_enabled": {
    schema: z.boolean(),
    default: false,
    scopes: ["global"],
    permission: "affiliates.commission.write",
    description: "Stop commission and discounts from pushing a line below cost plus the minimum margin.",
  },
  "affiliate.margin_min_percent": {
    schema: z.number().min(0).max(500),
    default: 10,
    scopes: ["global"],
    permission: "affiliates.commission.write",
    description: "Minimum margin over store cost (percent of cost) the margin cap protects.",
  },
  "affiliate.margin_cap_behavior": {
    schema: z.enum(["reduce", "flag"]),
    default: "reduce",
    scopes: ["global"],
    permission: "affiliates.commission.write",
    description: "reduce: lower the commission to the cap. flag: pay it in full and add the order to the fraud review queue.",
  },
  "affiliate.payout_schedule": {
    schema: z.enum(["weekly", "monthly", "on_request"]),
    default: "monthly",
    scopes: ["global"],
    permission: "affiliates.commission.write",
    description: "on_request lets affiliates ask for a payout; weekly/monthly payouts are batched by staff.",
  },
  "affiliate.fraud_refund_rate": {
    schema: z.number().min(0).max(1),
    default: 0.3,
    scopes: ["global"],
    permission: "affiliates.manage",
    description: "Flag affiliates whose attributed orders in the last 30 days are refunded at this rate or more (min 5 orders).",
  },
  "affiliate.fraud_click_spike": {
    schema: z.number().int().min(10),
    default: 500,
    scopes: ["global"],
    permission: "affiliates.manage",
    description: "Flag an affiliate with at least this many clicks in a day and no conversions.",
  },

  // ── Approvals, webhooks (spec §10.4, §11.3) ──
  "approvals.refund_threshold_minor": {
    schema: z.number().int().min(0).nullable(),
    default: null,
    scopes: ["global"],
    permission: "settings.write",
    description: "Refunds above this amount (minor units) need a second staff member to approve. Empty disables.",
  },
  "webhooks.max_failures": {
    schema: z.number().int().min(1).max(100),
    default: 15,
    scopes: ["global"],
    permission: "webhooks.manage",
    description: "Consecutive failed deliveries before a webhook subscription is disabled.",
  },
});

export const settings = createSettings(settingsRegistry);
export type SettingKey = keyof typeof settingsRegistry;
