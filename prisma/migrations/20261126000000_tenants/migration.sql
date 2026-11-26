-- CreateEnum
CREATE TYPE "TenantStatus" AS ENUM ('PROVISIONING', 'ACTIVE', 'SUSPENDED');

-- CreateTable
CREATE TABLE "StoreTenant" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "ownerEmail" TEXT NOT NULL,
    "plan" TEXT NOT NULL DEFAULT 'starter',
    "subdomain" TEXT NOT NULL,
    "customDomain" TEXT,
    "databaseName" TEXT NOT NULL,
    "status" "TenantStatus" NOT NULL DEFAULT 'ACTIVE',
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreTenant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StoreTenant_slug_key" ON "StoreTenant"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "StoreTenant_subdomain_key" ON "StoreTenant"("subdomain");

-- CreateIndex
CREATE UNIQUE INDEX "StoreTenant_customDomain_key" ON "StoreTenant"("customDomain");

-- CreateIndex
CREATE INDEX "StoreTenant_ownerEmail_idx" ON "StoreTenant"("ownerEmail");

-- CreateIndex
CREATE INDEX "StoreTenant_status_idx" ON "StoreTenant"("status");
