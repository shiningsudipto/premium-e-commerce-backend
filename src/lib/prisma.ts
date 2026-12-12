import { AsyncLocalStorage } from "node:async_hooks";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";
import { env } from "../config/env.js";

const adapter = new PrismaPg({ connectionString: env.DATABASE_URL });

// Unscoped client for control-plane models (StoreTenant, Super Admin, Platform settings) and migrations.
export const basePrisma = new PrismaClient({
  adapter,
  transactionOptions: { timeout: 20_000, maxWait: 10_000 },
});

export type TenantScope = { tenantId: string };
export const tenantStorage = new AsyncLocalStorage<TenantScope>();

export const DEFAULT_TENANT_ID = "demo";
export const PLATFORM_TENANT_ID = "platform";

export function currentTenantId(): string {
  return tenantStorage.getStore()?.tenantId ?? DEFAULT_TENANT_ID;
}

export function runWithTenant<T>(tenantId: string, fn: () => T): T {
  return tenantStorage.run({ tenantId }, fn);
}

// Root models that carry a `tenantId` column and are automatically scoped per tenant.
const TENANT_SCOPED_MODELS = new Set([
  "Role",
  "AdminUser",
  "CustomerGroup",
  "Customer",
  "ApiKey",
  "Domain",
  "AiKey",
  "FeatureRequest",
  "IssueReport",
  "NewsletterSubscriber",
  "Promotion",
  "PromotionCode",
  "AffiliateTier",
  "AffiliateProfile",
  "AffiliateLink",
  "AffiliateCommissionRule",
  "AffiliateEarning",
  "AffiliatePayout",
  "Setting",
  "FeatureFlag",
  "OutboxEvent",
  "Market",
  "Channel",
  "Location",
  "Media",
  "Translation",
  "Redirect",
  "Menu",
  "Page",
  "NotificationTemplate",
  "BlogPost",
  "ProductType",
  "AttributeDefinition",
  "TaxClass",
  "Product",
  "Variant",
  "Category",
  "Collection",
  "PriceList",
  "CustomFieldDefinition",
  "Cart",
  "Order",
  "ShippingZone",
  "TaxRate",
  "StoreCreditEntry",
  "Review",
  "Question",
  "ReturnRequest",
  "Segment",
  "Theme",
  "DataJob",
  "SearchSynonym",
  "SearchRedirect",
  "SearchRule",
  "Experiment",
  "WorkflowRule",
  "ApprovalRequest",
  "WebhookSubscription",
  "AffiliatePayoutBatch",
  "AffiliateFraudFlag",
  "AffiliateAsset",
  "SavedReport",
]);

function withTenantData(data: unknown, tenantId: string): unknown {
  if (Array.isArray(data)) {
    return data.map((row) =>
      row && typeof row === "object" ? { ...(row as Record<string, unknown>), tenantId: (row as Record<string, unknown>).tenantId ?? tenantId } : row,
    );
  }
  if (data && typeof data === "object") {
    const rec = data as Record<string, unknown>;
    return { ...rec, tenantId: rec.tenantId ?? tenantId };
  }
  return data;
}

// Tenant-scoped Prisma client: automatically injects `tenantId` on reads/writes when `tenantStorage` is active.
export const prisma = basePrisma.$extends({
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        const store = tenantStorage.getStore();
        if (!store || !TENANT_SCOPED_MODELS.has(model)) {
          return query(args);
        }
        const tenantId = store.tenantId;
        const a = (args ?? {}) as Record<string, unknown>;

        switch (operation) {
          case "findMany":
          case "findFirst":
          case "findFirstOrThrow":
          case "count":
          case "aggregate":
          case "groupBy":
          case "updateMany":
          case "deleteMany": {
            a.where = { ...((a.where as Record<string, unknown> | undefined) ?? {}), tenantId };
            return query(a);
          }
          case "create": {
            a.data = withTenantData(a.data, tenantId);
            return query(a);
          }
          case "createMany":
          case "createManyAndReturn": {
            a.data = withTenantData(a.data, tenantId);
            return query(a);
          }
          case "upsert": {
            a.create = withTenantData(a.create, tenantId);
            return query(a);
          }
          case "findUnique":
          case "findUniqueOrThrow": {
            const res = await query(a);
            if (res && typeof res === "object" && "tenantId" in res && (res as { tenantId: string }).tenantId !== tenantId) {
              if (operation === "findUniqueOrThrow") {
                throw new Error(`${model} not found`);
              }
              return null;
            }
            return res;
          }
          default:
            return query(a);
        }
      },
    },
  },
}) as unknown as PrismaClient;
