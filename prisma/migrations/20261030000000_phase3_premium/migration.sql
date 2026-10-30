-- CreateEnum
CREATE TYPE "RelationKind" AS ENUM ('RELATED', 'COMPLETE_THE_LOOK', 'UPSELL');

-- CreateEnum
CREATE TYPE "ExperimentStatus" AS ENUM ('DRAFT', 'RUNNING', 'STOPPED');

-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "FraudFlagKind" AS ENUM ('SELF_REFERRAL', 'HIGH_REFUND_RATE', 'CLICK_SPIKE', 'MARGIN_CAP', 'COUPON_LEAK', 'OTHER');

-- CreateEnum
CREATE TYPE "FraudFlagStatus" AS ENUM ('OPEN', 'DISMISSED', 'CONFIRMED');

-- AlterTable
ALTER TABLE "AffiliatePayout" ADD COLUMN     "batchId" TEXT,
ADD COLUMN     "failureReason" TEXT,
ADD COLUMN     "payoutMethodId" TEXT,
ADD COLUMN     "provider" TEXT NOT NULL DEFAULT 'manual';

-- AlterTable
ALTER TABLE "AffiliateTier" ADD COLUMN     "minSalesMinor" INTEGER;

-- AlterTable
ALTER TABLE "Cart" ADD COLUMN     "experiments" JSONB;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "experiments" JSONB;

-- AlterTable
ALTER TABLE "PromotionCode" ADD COLUMN     "affiliateId" TEXT;

-- CreateTable
CREATE TABLE "SearchSynonym" (
    "id" TEXT NOT NULL,
    "terms" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SearchSynonym_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SearchRedirect" (
    "id" TEXT NOT NULL,
    "query" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SearchRedirect_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SearchRule" (
    "id" TEXT NOT NULL,
    "query" TEXT NOT NULL,
    "pinnedIds" TEXT[],
    "boostedIds" TEXT[],
    "hiddenIds" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SearchRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductRelation" (
    "productId" TEXT NOT NULL,
    "relatedId" TEXT NOT NULL,
    "kind" "RelationKind" NOT NULL DEFAULT 'RELATED',
    "position" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ProductRelation_pkey" PRIMARY KEY ("productId","relatedId","kind")
);

-- CreateTable
CREATE TABLE "Experiment" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "ExperimentStatus" NOT NULL DEFAULT 'DRAFT',
    "variants" JSONB NOT NULL,
    "trafficPercent" INTEGER NOT NULL DEFAULT 100,
    "startedAt" TIMESTAMP(3),
    "stoppedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Experiment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkflowRule" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "conditions" JSONB NOT NULL DEFAULT '{}',
    "actions" JSONB NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkflowRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkflowRun" (
    "id" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "matched" BOOLEAN NOT NULL,
    "result" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkflowRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApprovalRequest" (
    "id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "reason" TEXT,
    "status" "ApprovalStatus" NOT NULL DEFAULT 'PENDING',
    "requestedBy" TEXT NOT NULL,
    "decidedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "result" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApprovalRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebhookSubscription" (
    "id" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "description" TEXT,
    "events" TEXT[],
    "secret" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "disabledAt" TIMESTAMP(3),
    "disabledReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WebhookSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AffiliatePayoutBatch" (
    "id" TEXT NOT NULL,
    "status" "PayoutStatus" NOT NULL DEFAULT 'DRAFT',
    "currency" CHAR(3) NOT NULL,
    "totalMinor" INTEGER NOT NULL,
    "preparedBy" TEXT,
    "approvedBy" TEXT,
    "approvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AffiliatePayoutBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AffiliatePayoutMethod" (
    "id" TEXT NOT NULL,
    "affiliateId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "details" TEXT NOT NULL,
    "masked" TEXT NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AffiliatePayoutMethod_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AffiliateFraudFlag" (
    "id" TEXT NOT NULL,
    "affiliateId" TEXT NOT NULL,
    "kind" "FraudFlagKind" NOT NULL,
    "status" "FraudFlagStatus" NOT NULL DEFAULT 'OPEN',
    "orderId" TEXT,
    "details" JSONB NOT NULL DEFAULT '{}',
    "resolvedBy" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AffiliateFraudFlag_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AffiliateAsset" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "mediaId" TEXT,
    "body" TEXT,
    "productId" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AffiliateAsset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AffiliateAssetDaily" (
    "assetId" TEXT NOT NULL,
    "affiliateId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "downloads" INTEGER NOT NULL DEFAULT 0,
    "clicks" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "AffiliateAssetDaily_pkey" PRIMARY KEY ("assetId","affiliateId","day")
);

-- CreateTable
CREATE TABLE "SavedReport" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "definition" JSONB NOT NULL,
    "schedule" TEXT,
    "recipients" TEXT[],
    "ownerId" TEXT NOT NULL,
    "lastRunAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SavedReport_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SearchRedirect_query_key" ON "SearchRedirect"("query");

-- CreateIndex
CREATE UNIQUE INDEX "SearchRule_query_key" ON "SearchRule"("query");

-- CreateIndex
CREATE INDEX "ProductRelation_productId_kind_idx" ON "ProductRelation"("productId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "Experiment_key_key" ON "Experiment"("key");

-- CreateIndex
CREATE INDEX "WorkflowRule_trigger_isActive_idx" ON "WorkflowRule"("trigger", "isActive");

-- CreateIndex
CREATE INDEX "WorkflowRun_ruleId_createdAt_idx" ON "WorkflowRun"("ruleId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowRun_ruleId_eventId_key" ON "WorkflowRun"("ruleId", "eventId");

-- CreateIndex
CREATE INDEX "ApprovalRequest_status_createdAt_idx" ON "ApprovalRequest"("status", "createdAt");

-- CreateIndex
CREATE INDEX "AffiliatePayoutMethod_affiliateId_idx" ON "AffiliatePayoutMethod"("affiliateId");

-- CreateIndex
CREATE INDEX "AffiliateFraudFlag_status_createdAt_idx" ON "AffiliateFraudFlag"("status", "createdAt");

-- CreateIndex
CREATE INDEX "AffiliateFraudFlag_affiliateId_kind_status_idx" ON "AffiliateFraudFlag"("affiliateId", "kind", "status");

-- AddForeignKey
ALTER TABLE "AffiliatePayout" ADD CONSTRAINT "AffiliatePayout_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "AffiliatePayoutBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkflowRun" ADD CONSTRAINT "WorkflowRun_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "WorkflowRule"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliatePayoutMethod" ADD CONSTRAINT "AffiliatePayoutMethod_affiliateId_fkey" FOREIGN KEY ("affiliateId") REFERENCES "AffiliateProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateFraudFlag" ADD CONSTRAINT "AffiliateFraudFlag_affiliateId_fkey" FOREIGN KEY ("affiliateId") REFERENCES "AffiliateProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PromotionCode" ADD CONSTRAINT "PromotionCode_affiliateId_fkey" FOREIGN KEY ("affiliateId") REFERENCES "AffiliateProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Data: new staff permissions for seeded roles (roles are never overwritten by the seed)
UPDATE "Role"
SET "permissions" = ARRAY(SELECT DISTINCT unnest("permissions" || ARRAY['search.write', 'workflows.write']))
WHERE "name" = 'Admin' AND "isSystem" = true;

UPDATE "Role"
SET "permissions" = ARRAY(SELECT DISTINCT unnest("permissions" || ARRAY['search.write']))
WHERE "name" = 'Catalog Manager' AND "isSystem" = true;
