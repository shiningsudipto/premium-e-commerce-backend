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
    handler: () => platform.PLATFORM_PLANS,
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
    summary: "List all provisioned store tenants on this platform",
    auth: "admin",
    permission: "settings.read",
    response: z.array(
      z.object({
        id: z.string(),
        slug: z.string(),
        name: z.string(),
        plan: z.string(),
        subdomain: z.string(),
        customDomain: z.string().nullable(),
        status: z.enum(["PROVISIONING", "ACTIVE", "SUSPENDED"]),
        createdAt: z.date(),
      }),
    ),
    handler: () => platform.listTenants(),
  });
