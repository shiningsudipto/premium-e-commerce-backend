import type { ApiRouter } from "./core/http.js";
import { auditRouter } from "./modules/audit/audit.routes.js";
import { adminAuthRouter, storeAuthRouter } from "./modules/auth/auth.routes.js";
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

// Every API router, grouped by surface (spec §3.3): /v1/store, /v1/admin, /v1/webhooks.
// /v1/affiliate arrives with the affiliate module in Phase 2.
export const routers: ApiRouter[] = [
  // storefront
  storeAuthRouter,
  storeConfigRouter,
  storeMarketsRouter,
  storeCatalogRouter,
  searchRouter,
  cartRouter,
  checkoutRouter,
  accountRouter,
  storeOrdersRouter,
  storeContentRouter,
  // admin
  adminAuthRouter,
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
  // inbound provider callbacks
  paymentWebhooksRouter,
];
