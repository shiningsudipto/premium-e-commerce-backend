import { z } from "zod";
import { settings } from "../../contracts/settings.js";
import { evaluateAll, flagContext, flagTargeting } from "../../core/flags.js";
import { ApiRouter } from "../../core/http.js";
import * as service from "./settings.service.js";

const scope = z.enum(["global", "channel", "market"]);

const settingEntry = z.object({
  key: z.string(),
  group: z.string(),
  description: z.string(),
  scopes: z.array(scope),
  permission: z.string(),
  secret: z.boolean(),
  default: z.unknown(),
  schema: z.record(z.string(), z.unknown()),
  values: z.array(z.object({ scope, scopeId: z.string().nullable(), value: z.unknown(), version: z.number(), updatedAt: z.date() })),
});

const flag = z.object({
  key: z.string(),
  description: z.string(),
  owner: z.string().nullable(),
  enabled: z.boolean(),
  killSwitch: z.boolean(),
  targeting: z.unknown(),
  version: z.number(),
  updatedAt: z.date(),
});

export const adminSettingsRouter = new ApiRouter("/v1/admin", "Settings & flags")
  .route({
    method: "get",
    path: "/settings",
    summary: "Settings registry with stored values per scope (secrets masked)",
    auth: "admin",
    permission: "settings.read",
    response: z.array(settingEntry),
    handler: ({ actor }) => service.listSettings(actor!),
  })
  .route({
    method: "put",
    path: "/settings/:key",
    summary: "Set a setting at a scope (checks the setting's own permission)",
    auth: "admin",
    params: z.object({ key: z.string() }),
    body: z.object({ scope, scopeId: z.string().nullish(), value: z.unknown(), version: z.number().int().optional() }),
    handler: ({ actor, params, body }) => service.setSetting(actor!, { key: params.key, ...body }),
  })
  .route({
    method: "delete",
    path: "/settings/:key",
    summary: "Remove a stored value so the next scope up (or the default) applies",
    auth: "admin",
    params: z.object({ key: z.string() }),
    query: z.object({ scope, scopeId: z.string().optional() }),
    handler: ({ actor, params, query }) => service.resetSetting(actor!, { key: params.key, ...query }),
  })
  .route({
    method: "get",
    path: "/settings-export",
    summary: "Export settings as JSON (secrets excluded)",
    auth: "admin",
    permission: "settings.read",
    handler: () => service.exportSettings(),
  })
  .route({
    method: "post",
    path: "/settings-import",
    summary: "Import settings JSON; validates everything before applying anything",
    auth: "admin",
    permission: "settings.write",
    status: 200,
    body: z.object({
      dryRun: z.boolean().default(true),
      settings: z.array(z.object({ key: z.string(), scope, scopeId: z.string().nullish(), value: z.unknown() })),
    }),
    handler: ({ actor, body }) => service.importSettings(actor!, body.settings, body.dryRun),
  })
  .route({
    method: "get",
    path: "/flags",
    summary: "List feature flags",
    auth: "admin",
    permission: "settings.read",
    response: z.array(flag),
    handler: () => service.listFlags(),
  })
  .route({
    method: "put",
    path: "/flags/:key",
    summary: "Create or update a feature flag (targeting, kill switch)",
    auth: "admin",
    permission: "flags.write",
    params: z.object({ key: z.string().regex(/^[a-z0-9_.]+$/) }),
    body: z.object({
      description: z.string().optional(),
      owner: z.string().nullish(),
      enabled: z.boolean().optional(),
      killSwitch: z.boolean().optional(),
      targeting: flagTargeting.optional(),
      version: z.number().int().optional(),
    }),
    response: flag,
    handler: ({ actor, params, body }) => service.upsertFlag(actor!, params.key, body),
  });

// Public storefront configuration: evaluated flags + the non-secret settings the UI needs.
export const storeConfigRouter = new ApiRouter("/v1/store", "Store config")
  .route({
    method: "get",
    path: "/flags",
    summary: "Feature flags evaluated for this shopper, market and channel",
    auth: "public",
    response: z.record(z.string(), z.boolean()),
    handler: ({ ctx, actor }) => evaluateAll(flagContext(ctx, actor)),
  })
  .route({
    method: "get",
    path: "/config",
    summary: "Storefront configuration for the current market",
    auth: "public",
    response: z.object({
      storeName: z.string(),
      supportEmail: z.string(),
      guestCheckout: z.boolean(),
      // the storefront reports product views and bag adds only when this is on
      productActivity: z.boolean(),
      // analytics and verification (IDs; empty = off) and the custom code; all of it ends up in the page
      tracking: z.object({
        ga4: z.string(),
        gtm: z.string(),
        clarity: z.string(),
        metaPixel: z.string(),
        googleVerification: z.string(),
        bingVerification: z.string(),
        customHead: z.string(),
        customBody: z.string(),
      }),
      announcement: z.object({
        enabled: z.boolean(),
        messages: z.array(z.string()),
      }),
      header: z.object({
        variant: z.enum(["default", "centered-editorial", "saas-split", "dark-search"]),
        badgeText: z.string(),
        ctaLabel: z.string(),
        ctaUrl: z.string(),
        secondaryLabel: z.string(),
        secondaryUrl: z.string(),
        searchPlaceholder: z.string(),
        bgColor: z.string(),
        textColor: z.string(),
        accentColor: z.string(),
        accentTextColor: z.string(),
      }),
      productCardStyle: z.enum(["default", "editorial", "framed", "merchandising", "quick_select", "tinted_pill", "overlay"]),
      productCardLabels: z.object({
        add: z.string(),
        details: z.string(),
        shopNow: z.string(),
        quickView: z.string(),
      }),
      footer: z.object({
        variant: z.enum(["default", "dark-editorial", "oxblood-signature", "accent-cta"]),
        newsletterEnabled: z.boolean(),
        newsletterHeading: z.string(),
        newsletterDescription: z.string(),
        ctaEyebrow: z.string(),
        ctaHeading: z.string(),
        ctaPrimaryLabel: z.string(),
        ctaPrimaryUrl: z.string(),
        ctaSecondaryLabel: z.string(),
        ctaSecondaryUrl: z.string(),
        showWatermark: z.boolean(),
        watermarkText: z.string(),
        statusText: z.string(),
        bgColor: z.string(),
        textColor: z.string(),
        accentColor: z.string(),
        accentTextColor: z.string(),
        logoUrl: z.string(),
        brandBlurb: z.string(),
        brandTagline: z.string(),
        address: z.string(),
        paymentMarks: z.array(z.string()),
        socials: z.array(
          z.object({
            label: z.string(),
            icon: z.enum(["camera", "chat", "play", "globe"]),
            url: z.string(),
          }),
        ),
      }),
      market: z.object({ handle: z.string(), currency: z.string(), locales: z.array(z.string()), defaultLocale: z.string(), taxInclusive: z.boolean() }),
      locale: z.string(),
    }),
    handler: async ({ ctx }) => {
      const scope = { marketId: ctx.market.id, channelId: ctx.channel.id };
      return {
        storeName: await settings.get("store.name", scope),
        supportEmail: await settings.get("store.support_email", scope),
        guestCheckout: await settings.get("checkout.guest_enabled", scope),
        productActivity: await settings.get("analytics.product_activity_enabled"),
        tracking: {
          ga4: await settings.get("tracking.ga4_measurement_id"),
          gtm: await settings.get("tracking.gtm_container_id"),
          clarity: await settings.get("tracking.clarity_project_id"),
          metaPixel: await settings.get("tracking.meta_pixel_id"),
          googleVerification: await settings.get("tracking.google_site_verification"),
          bingVerification: await settings.get("tracking.bing_site_verification"),
          customHead: await settings.get("tracking.custom_head_code"),
          customBody: await settings.get("tracking.custom_body_code"),
        },
        announcement: {
          enabled: await settings.get("announcement.enabled", scope),
          messages: await settings.get("announcement.messages", scope),
        },
        header: {
          variant: await settings.get("header.variant", scope),
          badgeText: await settings.get("header.badge_text", scope),
          ctaLabel: await settings.get("header.cta_label", scope),
          ctaUrl: await settings.get("header.cta_url", scope),
          secondaryLabel: await settings.get("header.secondary_label", scope),
          secondaryUrl: await settings.get("header.secondary_url", scope),
          searchPlaceholder: await settings.get("header.search_placeholder", scope),
          bgColor: await settings.get("header.bg_color", scope),
          textColor: await settings.get("header.text_color", scope),
          accentColor: await settings.get("header.accent_color", scope),
          accentTextColor: await settings.get("header.accent_text_color", scope),
        },
        productCardStyle: await settings.get("catalog.product_card_style", scope),
        productCardLabels: {
          add: await settings.get("catalog.card_add_label", scope),
          details: await settings.get("catalog.card_details_label", scope),
          shopNow: await settings.get("catalog.card_shop_label", scope),
          quickView: await settings.get("catalog.card_quick_view_label", scope),
        },
        footer: {
          variant: await settings.get("footer.variant", scope),
          newsletterEnabled: await settings.get("footer.newsletter_enabled", scope),
          newsletterHeading: await settings.get("footer.newsletter_heading", scope),
          newsletterDescription: await settings.get("footer.newsletter_description", scope),
          ctaEyebrow: await settings.get("footer.cta_eyebrow", scope),
          ctaHeading: await settings.get("footer.cta_heading", scope),
          ctaPrimaryLabel: await settings.get("footer.cta_primary_label", scope),
          ctaPrimaryUrl: await settings.get("footer.cta_primary_url", scope),
          ctaSecondaryLabel: await settings.get("footer.cta_secondary_label", scope),
          ctaSecondaryUrl: await settings.get("footer.cta_secondary_url", scope),
          showWatermark: await settings.get("footer.show_watermark", scope),
          watermarkText: await settings.get("footer.watermark_text", scope),
          statusText: await settings.get("footer.status_text", scope),
          bgColor: await settings.get("footer.bg_color", scope),
          textColor: await settings.get("footer.text_color", scope),
          accentColor: await settings.get("footer.accent_color", scope),
          accentTextColor: await settings.get("footer.accent_text_color", scope),
          logoUrl: await settings.get("footer.logo_url", scope),
          brandBlurb: await settings.get("footer.brand_blurb", scope),
          brandTagline: await settings.get("footer.brand_tagline", scope),
          address: await settings.get("footer.address", scope),
          paymentMarks: await settings.get("footer.payment_marks", scope),
          socials: await settings.get("footer.socials", scope),
        },
        market: ctx.market,
        locale: ctx.locale,
      };
    },
  });
