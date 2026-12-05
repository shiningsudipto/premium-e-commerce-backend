// Permission catalog + default role bundles (spec §4). Code checks permissions,
// never role names. Roles are seeded from `defaultRoles` and editable by the Owner.

export const staffPermissions = [
  "dashboard.read",
  "analytics.read",
  "analytics.catalog.read",
  "analytics.content.read",
  "products.read",
  "products.write",
  "products.publish",
  "categories.write",
  "collections.write",
  "media.write",
  "inventory.read",
  "inventory.write",
  "price_lists.write",
  "orders.read",
  "orders.write",
  "orders.fulfill",
  "orders.refund",
  "orders.cancel",
  "customers.read",
  "customers.write",
  "affiliates.read",
  "affiliates.manage",
  "affiliates.commission.write",
  "affiliates.eligibility.write",
  "affiliates.assets.write",
  "affiliates.earnings.adjust",
  "affiliates.payouts.prepare",
  "affiliates.payouts.approve",
  "promotions.write",
  "content.pages.write",
  // custom HTML blocks run in the storefront: Owner/Admin only (spec §9.1)
  "content.html.write",
  "content.menus.write",
  "theme.write",
  "theme.css.write",
  "reviews.moderate",
  "search.write",
  "workflows.write",
  "seo.write",
  "seo.products.write",
  "redirects.write",
  "notifications.templates.write",
  "notifications.copy.write",
  "settings.read",
  "settings.write",
  "settings.secrets.write",
  "shipping.write",
  "tax.write",
  "payments.settings.write",
  "flags.write",
  "api_keys.manage",
  "webhooks.manage",
  "staff.read",
  "staff.invite",
  "staff.manage",
  "roles.manage",
  "audit.read",
  "audit.read_own",
  "store.delete",
  "data.export",
  // platform SaaS (super admin)
  "platform.manage",
] as const;

export const storefrontPermissions = [
  "self.profile.read",
  "self.profile.write",
  "self.addresses.write",
  "self.orders.read",
  "self.returns.create",
  "self.reviews.write",
  "self.wishlists.write",
  "self.loyalty.read",
  "self.subscriptions.write",
  "self.privacy.export",
  "self.privacy.delete",
  "self.affiliate.apply",
  "affiliate.links.create",
  "affiliate.stats.read",
  "affiliate.earnings.read",
  "affiliate.payouts.read",
  "affiliate.payouts.request",
  "affiliate.payout_methods.write",
  "affiliate.assets.read",
  // platform SaaS (super admin)
  "platform.manage",
] as const;

export type StaffPermission = (typeof staffPermissions)[number];
export type StorefrontPermission = (typeof storefrontPermissions)[number];
export type Permission = StaffPermission | StorefrontPermission;

// Owner holds every staff permission through the wildcard.
export const ALL = "*";

const adminPermissions = staffPermissions.filter(
  (p) =>
    ![
      "store.delete",
      "data.export",
      "api_keys.manage",
      "webhooks.manage",
      "roles.manage",
      "staff.manage",
      "settings.secrets.write",
      "affiliates.payouts.approve",
      "audit.read_own",
      "analytics.catalog.read",
      "analytics.content.read",
      "notifications.copy.write",
      "seo.products.write",
    ].includes(p),
);

const customerPermissions: StorefrontPermission[] = [
  "self.profile.read",
  "self.profile.write",
  "self.addresses.write",
  "self.orders.read",
  "self.returns.create",
  "self.reviews.write",
  "self.wishlists.write",
  "self.loyalty.read",
  "self.subscriptions.write",
  "self.privacy.export",
  "self.privacy.delete",
  "self.affiliate.apply",
];

export type DefaultRole = {
  name: string;
  audience: "STAFF" | "STOREFRONT";
  description: string;
  permissions: string[];
  mfaRequired?: boolean;
  sessionTtlMinutes?: number;
};

export const SYSTEM_ROLE = {
  superAdmin: "Super Admin",
  owner: "Owner",
  admin: "Admin",
  catalogManager: "Catalog Manager",
  contentEditor: "Content Editor",
  customer: "Customer",
  affiliate: "Affiliate",
} as const;

export const defaultRoles: DefaultRole[] = [
  {
    name: SYSTEM_ROLE.superAdmin,
    audience: "STAFF",
    description: "Platform-wide Super Admin: manage subscription plans, merchant stores, quotas, and credentials.",
    permissions: [ALL, "platform.manage"],
    mfaRequired: false,
    sessionTtlMinutes: 8 * 60,
  },
  {
    name: SYSTEM_ROLE.owner,
    audience: "STAFF",
    description: "Full control, including billing, roles, secrets, data export and payout approval.",
    permissions: [ALL],
    mfaRequired: false,
    sessionTtlMinutes: 8 * 60,
  },
  {
    name: SYSTEM_ROLE.admin,
    audience: "STAFF",
    description: "Runs the store day to day. Cannot manage Owners, billing or delete the store.",
    permissions: adminPermissions,
    mfaRequired: false,
    sessionTtlMinutes: 8 * 60,
  },
  {
    name: SYSTEM_ROLE.catalogManager,
    audience: "STAFF",
    description: "Products, categories, collections, media, inventory, affiliate eligibility, imports.",
    permissions: [
      "dashboard.read",
      "analytics.catalog.read",
      "products.read",
      "products.write",
      "products.publish",
      "search.write",
      "categories.write",
      "collections.write",
      "media.write",
      "inventory.read",
      "inventory.write",
      "affiliates.eligibility.write",
      "seo.products.write",
      "audit.read_own",
    ],
  },
  {
    name: SYSTEM_ROLE.contentEditor,
    audience: "STAFF",
    description: "Pages, menus, blog, banners, SEO, redirects, notification copy, affiliate assets.",
    permissions: [
      "dashboard.read",
      "analytics.content.read",
      "products.read",
      "media.write",
      "content.pages.write",
      "content.menus.write",
      "seo.write",
      "redirects.write",
      "notifications.copy.write",
      "affiliates.assets.write",
      "audit.read_own",
    ],
  },
  {
    name: SYSTEM_ROLE.customer,
    audience: "STOREFRONT",
    description: "Assigned at sign-up.",
    permissions: customerPermissions,
  },
  {
    name: SYSTEM_ROLE.affiliate,
    audience: "STOREFRONT",
    description: "Added after an affiliate application is approved.",
    permissions: [
      "affiliate.links.create",
      "affiliate.stats.read",
      "affiliate.earnings.read",
      "affiliate.payouts.read",
      "affiliate.payouts.request",
      "affiliate.payout_methods.write",
      "affiliate.assets.read",
    ],
  },
];

export function hasPermission(granted: readonly string[], required: string): boolean {
  if (required === "platform.manage") return granted.includes("platform.manage");
  return granted.includes(ALL) || granted.includes(required);
}
