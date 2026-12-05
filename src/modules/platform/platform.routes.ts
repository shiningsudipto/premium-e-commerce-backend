import { z } from "zod";
import { ApiRouter } from "../../core/http.js";
import * as platform from "./platform.service.js";

const subdomainCheckResponse = z.object({
  available: z.boolean(),
  slug: z.string(),
  subdomain: z.string(),
  reason: z.string().optional(),
  suggestions: z.array(z.string()),
});

const planView = z.object({
  id: z.string(),
  name: z.string(),
  tagline: z.string(),
  priceBdt: z.number(),
  priceUsd: z.number(),
  period: z.string(),
  popular: z.boolean(),
  maxProducts: z.number(),
  maxBlogs: z.number(),
  features: z.array(z.string()),
});

const provisionResponse = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  plan: z.string(),
  subdomain: z.string(),
  storeUrl: z.string(),
  adminUrl: z.string(),
  ownerEmail: z.string(),
  temporaryPassword: z.string().optional(),
  createdAt: z.date(),
});

const tenantView = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  ownerEmail: z.string(),
  plan: z.string(),
  subdomain: z.string(),
  customDomain: z.string().nullable(),
  status: z.enum(["PROVISIONING", "ACTIVE", "SUSPENDED"]),
  maxProducts: z.number().nullable(),
  maxBlogs: z.number().nullable(),
  effectiveMaxProducts: z.number(),
  effectiveMaxBlogs: z.number(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const platformRouter = new ApiRouter("/v1/platform", "Platform SaaS")
  .route({
    method: "get",
    path: "/check-subdomain",
    summary: "Check if a requested store subdomain handle is valid and available",
    auth: "public",
    query: z.object({ slug: z.string().max(100) }),
    response: subdomainCheckResponse,
    handler: ({ query }) => platform.checkSubdomainAvailability(query.slug),
  })
  .route({
    method: "get",
    path: "/plans",
    summary: "List available platform hosting subscription plans",
    auth: "public",
    response: z.array(planView),
    handler: () => platform.getPlatformPlans(),
  })
  .route({
    method: "put",
    path: "/plans/:id",
    summary: "Update a platform subscription plan (Super Admin)",
    auth: "admin",
    permission: "platform.manage",
    params: z.object({ id: z.string().min(1).max(60) }),
    body: z.object({
      name: z.string().min(1).max(80).optional(),
      tagline: z.string().min(1).max(200).optional(),
      priceBdt: z.number().int().min(0).optional(),
      priceUsd: z.number().int().min(0).optional(),
      popular: z.boolean().optional(),
      maxProducts: z.number().int().min(-1).optional(),
      maxBlogs: z.number().int().min(-1).optional(),
      features: z.array(z.string().min(1).max(200)).max(20).optional(),
    }),
    response: planView,
    handler: ({ params, body }) => platform.updatePlatformPlan(params.id, body),
  })
  .route({
    method: "get",
    path: "/overview",
    summary: "Platform-wide subscriber, catalog, blog, and commerce counts (Super Admin)",
    auth: "admin",
    permission: "platform.manage",
    response: z.object({
      subscribers: z.object({
        total: z.number(),
        active: z.number(),
        suspended: z.number(),
        provisioning: z.number(),
        byPlan: z.record(z.string(), z.number()),
      }),
      catalog: z.object({
        totalProducts: z.number(),
        activeProducts: z.number(),
        draftProducts: z.number(),
        totalCategories: z.number(),
        totalCollections: z.number(),
      }),
      content: z.object({
        totalBlogPosts: z.number(),
        publishedBlogPosts: z.number(),
        totalPages: z.number(),
      }),
      commerce: z.object({
        totalOrders: z.number(),
        totalCustomers: z.number(),
      }),
    }),
    handler: () => platform.getPlatformOverview(),
  })
  .route({
    method: "post",
    path: "/provision",
    summary: "Sign up and provision a new turnkey store instance",
    auth: "public",
    status: 201,
    body: z.object({
      slug: z.string().min(3).max(63),
      name: z.string().min(1).max(100).optional(),
      ownerEmail: z.string().email(),
      ownerPassword: z.string().min(8).max(128).optional(),
      plan: z.string().optional(),
    }),
    response: provisionResponse,
    handler: ({ body }) => platform.provisionStoreTenant(body),
  })
  .route({
    method: "get",
    path: "/stores",
    summary: "List all provisioned store tenants (subscribers) on this platform",
    auth: "admin",
    permission: "platform.manage",
    response: z.array(tenantView),
    handler: () => platform.listTenants(),
  })
  .route({
    method: "patch",
    path: "/stores/:id",
    summary: "Update a subscriber store's plan, status, name, or custom domain (Super Admin)",
    auth: "admin",
    permission: "platform.manage",
    params: z.object({ id: z.string().min(1) }),
    body: z.object({
      name: z.string().min(1).max(100).optional(),
      plan: z.string().min(1).max(60).optional(),
      status: z.enum(["PROVISIONING", "ACTIVE", "SUSPENDED"]).optional(),
      customDomain: z.string().max(253).nullable().optional(),
      maxProducts: z.number().int().min(-1).nullable().optional(),
      maxBlogs: z.number().int().min(-1).nullable().optional(),
      ownerEmail: z.string().email().optional(),
      ownerPassword: z.string().min(8).max(128).optional(),
    }),
    response: tenantView,
    handler: ({ params, body }) => platform.updateTenant(params.id, body),
  })
  .route({
    method: "delete",
    path: "/stores/:id",
    summary: "Delete a subscriber store record (Super Admin)",
    auth: "admin",
    permission: "platform.manage",
    params: z.object({ id: z.string().min(1) }),
    response: z.object({ deleted: z.boolean(), id: z.string() }),
    handler: ({ params }) => platform.deleteTenant(params.id),
  });
