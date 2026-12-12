import type { ApiRouter } from "./core/http.js";
import { adminAffiliateProgramRouter, affiliateGrowthRouter, payoutWebhooksRouter } from "./modules/affiliates/affiliates-growth.routes.js";
import { approvalsRouter } from "./modules/approvals/approvals.routes.js";
import { dashboardRouter } from "./modules/dashboard/dashboard.routes.js";
import { adminExperimentsRouter, storeExperimentsRouter } from "./modules/experiments/experiments.routes.js";
import { adminRecommendationsRouter, storeRecommendationsRouter } from "./modules/recommendations/recommendations.routes.js";
import { opsRouter } from "./modules/ops/ops.routes.js";
import { reportBuilderRouter } from "./modules/reports/builder.routes.js";
import { searchAdminRouter } from "./modules/search/search-admin.routes.js";
import { webhooksRouter } from "./modules/webhooks/webhooks.routes.js";
import { adminNewsletterRouter, storeNewsletterRouter } from "./modules/newsletter/newsletter.routes.js";
import { workflowsRouter } from "./modules/workflows/workflows.routes.js";
import { aiRouter } from "./modules/ai/ai.routes.js";
import { adminDomainsRouter, storeDomainsRouter } from "./modules/domains/domains.routes.js";
import { platformRouter } from "./modules/platform/platform.routes.js";
import { adminAffiliatesRouter, adminAttributionRouter, affiliateDashboardRouter, storeAffiliateRouter } from "./modules/affiliates/affiliates.routes.js";
import { adminPagesRouter, storePagesRouter } from "./modules/content/pages.routes.js";
import { adminBlogRouter, storeBlogRouter } from "./modules/blog/blog.routes.js";
import { accountPrivacyRouter, adminPrivacyRouter } from "./modules/customers/privacy.routes.js";
import { dataJobsRouter } from "./modules/data-jobs/data-jobs.routes.js";
import { promotionsRouter } from "./modules/promotions/promotions.routes.js";
import { reportsRouter } from "./modules/reports/reports.routes.js";
import { accountReturnsRouter, adminReturnsRouter, storeReturnsRouter } from "./modules/returns/returns.routes.js";
import { adminReviewsRouter, storeReviewsRouter } from "./modules/reviews/reviews.routes.js";
import { segmentsRouter } from "./modules/segments/segments.routes.js";
import { adminThemesRouter, storeThemeRouter } from "./modules/themes/themes.routes.js";
import { auditRouter } from "./modules/audit/audit.routes.js";
import { adminAuthRouter, storeAuthRouter } from "./modules/auth/auth.routes.js";
import { adminSessionRouter, storeSessionRouter } from "./modules/auth/session.routes.js";
import { cartRouter } from "./modules/cart/cart.routes.js";
import { adminCatalogRouter, storeCatalogRouter } from "./modules/catalog/catalog.routes.js";
import { checkoutRouter } from "./modules/checkout/checkout.routes.js";
import { adminContentRouter, storeContentRouter } from "./modules/content/content.routes.js";
import { customFieldsRouter } from "./modules/custom-fields/custom-fields.routes.js";
import { accountRouter, adminCustomersRouter } from "./modules/customers/customers.routes.js";
import { inventoryRouter } from "./modules/inventory/inventory.routes.js";
import { adminMarketsRouter, storeMarketsRouter } from "./modules/markets/markets.routes.js";
import { mediaRouter } from "./modules/media/media.routes.js";
import { notificationsRouter } from "./modules/notifications/notifications.routes.js";
import { adminOrdersRouter, storeOrdersRouter } from "./modules/orders/orders.routes.js";
import { paymentWebhooksRouter } from "./modules/payments/payments.routes.js";
import { pricingRouter } from "./modules/pricing/pricing.routes.js";
import { searchRouter } from "./modules/search/search.routes.js";
import { adminSettingsRouter, storeConfigRouter } from "./modules/settings/settings.routes.js";
import { shippingRouter } from "./modules/shipping/shipping.routes.js";
import { staffRouter } from "./modules/staff/staff.routes.js";
import { taxRouter } from "./modules/tax/tax.routes.js";
import { storeWishlistsRouter } from "./modules/wishlists/wishlists.routes.js";
import { adminFeedbackRouter, platformFeedbackRouter, storeFeedbackRouter } from "./modules/feedback/feedback.routes.js";
import { adminTranslationsRouter } from "./modules/translations/translations.routes.js";

// Every API router, grouped by surface (spec §3.3): /v1/store, /v1/admin, /v1/webhooks.
export const routers: ApiRouter[] = [
  // storefront
  storeNewsletterRouter,
  adminNewsletterRouter,
  aiRouter,
  adminDomainsRouter,
  storeAuthRouter,
  storeSessionRouter,
  storeConfigRouter,
  storeDomainsRouter,
  storeFeedbackRouter,
  platformRouter,
  platformFeedbackRouter,
  storeMarketsRouter,
  storeCatalogRouter,
  searchRouter,
  cartRouter,
  checkoutRouter,
  accountRouter,
  storeOrdersRouter,
  storeContentRouter,
  storePagesRouter,
  storeBlogRouter,
  storeThemeRouter,
  storeReviewsRouter,
  storeReturnsRouter,
  accountReturnsRouter,
  storeWishlistsRouter,
  accountPrivacyRouter,
  storeAffiliateRouter,
  storeRecommendationsRouter,
  storeExperimentsRouter,
  // affiliate dashboard (spec §3.3)
  affiliateDashboardRouter,
  affiliateGrowthRouter,
  // admin
  adminAuthRouter,
  adminSessionRouter,
  staffRouter,
  adminSettingsRouter,
  auditRouter,
  adminMarketsRouter,
  mediaRouter,
  customFieldsRouter,
  adminCatalogRouter,
  pricingRouter,
  inventoryRouter,
  shippingRouter,
  taxRouter,
  adminOrdersRouter,
  adminCustomersRouter,
  notificationsRouter,
  adminContentRouter,
  adminPagesRouter,
  adminBlogRouter,
  adminThemesRouter,
  promotionsRouter,
  adminAffiliatesRouter,
  adminAttributionRouter,
  adminReturnsRouter,
  adminReviewsRouter,
  segmentsRouter,
  adminPrivacyRouter,
  dataJobsRouter,
  reportsRouter,
  // Phase 3–4
  dashboardRouter,
  searchAdminRouter,
  adminRecommendationsRouter,
  adminExperimentsRouter,
  workflowsRouter,
  approvalsRouter,
  webhooksRouter,
  adminAffiliateProgramRouter,
  reportBuilderRouter,
  opsRouter,
  adminTranslationsRouter,
  adminFeedbackRouter,
  // inbound provider callbacks
  paymentWebhooksRouter,
  payoutWebhooksRouter,
];
