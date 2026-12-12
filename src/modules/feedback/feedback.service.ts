import type { Actor } from "../../core/actor.js";
import { notFound } from "../../core/errors.js";
import { basePrisma, currentTenantId, prisma } from "../../lib/prisma.js";

export type FeaturePriority = "LOW" | "MEDIUM" | "HIGH";
export type FeatureRequestStatus = "OPEN" | "UNDER_REVIEW" | "PLANNED" | "IN_PROGRESS" | "SHIPPED" | "DECLINED";
export type IssueReportStatus = "OPEN" | "INVESTIGATING" | "RESOLVED" | "CLOSED";

export async function listMerchantFeatureRequests() {
  return prisma.featureRequest.findMany({
    orderBy: { createdAt: "desc" },
    take: 100,
  });
}

export async function createMerchantFeatureRequest(
  actor: Actor,
  input: { title: string; category: string; priority: FeaturePriority; description: string },
) {
  const tenantId = currentTenantId();
  const [tenant, staff] = await Promise.all([
    basePrisma.storeTenant.findUnique({ where: { id: tenantId }, select: { name: true, ownerEmail: true } }),
    actor.id
      ? basePrisma.adminUser.findUnique({ where: { id: actor.id }, select: { email: true, name: true } })
      : Promise.resolve(null),
  ]);

  return prisma.featureRequest.create({
    data: {
      storeName: tenant?.name ?? tenantId,
      authorEmail: staff?.email ?? tenant?.ownerEmail ?? "merchant@voryntis.com",
      authorName: staff?.name ?? null,
      title: input.title,
      category: input.category,
      priority: input.priority,
      description: input.description,
    },
  });
}

export async function listAllFeatureRequests(status?: FeatureRequestStatus) {
  return basePrisma.featureRequest.findMany({
    where: status ? { status } : undefined,
    orderBy: { createdAt: "desc" },
    take: 200,
  });
}

export async function updatePlatformFeatureRequest(
  id: string,
  input: { status?: FeatureRequestStatus; adminNote?: string | null },
) {
  const existing = await basePrisma.featureRequest.findUnique({ where: { id }, select: { id: true } });
  if (!existing) throw notFound("FeatureRequest");
  return basePrisma.featureRequest.update({
    where: { id },
    data: {
      ...(input.status ? { status: input.status } : {}),
      ...(input.adminNote !== undefined ? { adminNote: input.adminNote } : {}),
    },
  });
}

export async function submitCustomerIssueReport(input: {
  reporterName?: string | null;
  reporterEmail: string;
  orderNumber?: string | null;
  category: string;
  title: string;
  description: string;
  pageUrl?: string | null;
}) {
  return prisma.issueReport.create({
    data: {
      reporterName: input.reporterName?.trim() || null,
      reporterEmail: input.reporterEmail.trim(),
      orderNumber: input.orderNumber?.trim() || null,
      category: input.category,
      title: input.title,
      description: input.description,
      pageUrl: input.pageUrl?.trim() || null,
    },
  });
}

export async function listStoreIssueReports(status?: IssueReportStatus) {
  return prisma.issueReport.findMany({
    where: status ? { status } : undefined,
    orderBy: { createdAt: "desc" },
    take: 200,
  });
}

export async function updateStoreIssueReport(
  id: string,
  input: { status?: IssueReportStatus; resolutionNote?: string | null },
) {
  const existing = await prisma.issueReport.findUnique({ where: { id }, select: { id: true } });
  if (!existing) throw notFound("IssueReport");
  return prisma.issueReport.update({
    where: { id },
    data: {
      ...(input.status ? { status: input.status } : {}),
      ...(input.resolutionNote !== undefined ? { resolutionNote: input.resolutionNote } : {}),
    },
  });
}
