import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import * as feedback from "./feedback.service.js";

const priorityEnum = z.enum(["LOW", "MEDIUM", "HIGH"]);
const featureStatusEnum = z.enum(["OPEN", "UNDER_REVIEW", "PLANNED", "IN_PROGRESS", "SHIPPED", "DECLINED"]);
const issueStatusEnum = z.enum(["OPEN", "INVESTIGATING", "RESOLVED", "CLOSED"]);

const featureRequestView = z.object({
  id: z.string(),
  tenantId: z.string(),
  storeName: z.string(),
  authorEmail: z.string(),
  authorName: z.string().nullable(),
  title: z.string(),
  category: z.string(),
  priority: priorityEnum,
  description: z.string(),
  status: featureStatusEnum,
  adminNote: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const issueReportView = z.object({
  id: z.string(),
  tenantId: z.string(),
  reporterName: z.string().nullable(),
  reporterEmail: z.string(),
  orderNumber: z.string().nullable(),
  category: z.string(),
  title: z.string(),
  description: z.string(),
  pageUrl: z.string().nullable(),
  status: issueStatusEnum,
  resolutionNote: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const storeFeedbackRouter = new ApiRouter("/v1/store", "Storefront support").route({
  method: "post",
  path: "/issues",
  summary: "Submit a customer issue report for the current store",
  auth: "public",
  status: 201,
  body: z.object({
    reporterName: z.string().trim().max(120).nullish(),
    reporterEmail: z.string().trim().email().max(160),
    orderNumber: z.string().trim().max(60).nullish(),
    category: z.string().trim().min(1).max(60).default("General"),
    title: z.string().trim().min(3).max(160),
    description: z.string().trim().min(10).max(4000),
    pageUrl: z.string().trim().max(500).nullish(),
  }),
  response: issueReportView,
  handler: ({ body }) => feedback.submitCustomerIssueReport(body),
});

export const adminFeedbackRouter = new ApiRouter("/v1/admin", "Merchant feedback & issues")
  .route({
    method: "get",
    path: "/feature-requests",
    summary: "List feature requests submitted by this store",
    auth: "admin",
    permission: "settings.read",
    response: z.array(featureRequestView),
    handler: () => feedback.listMerchantFeatureRequests(),
  })
  .route({
    method: "post",
    path: "/feature-requests",
    summary: "Submit a new platform feature request from this store",
    auth: "admin",
    permission: "settings.read",
    status: 201,
    body: z.object({
      title: z.string().trim().min(3).max(160),
      category: z.string().trim().min(1).max(60).default("General"),
      priority: priorityEnum.default("MEDIUM"),
      description: z.string().trim().min(10).max(4000),
    }),
    response: featureRequestView,
    handler: ({ actor, body }) => feedback.createMerchantFeatureRequest(actor!, body),
  })
  .route({
    method: "get",
    path: "/issues",
    summary: "List customer issue reports for this store",
    auth: "admin",
    permission: "orders.read",
    query: z.object({ status: issueStatusEnum.optional() }),
    response: z.array(issueReportView),
    handler: ({ query }) => feedback.listStoreIssueReports(query.status),
  })
  .route({
    method: "patch",
    path: "/issues/:id",
    summary: "Update a customer issue report status or resolution note",
    auth: "admin",
    permission: "orders.write",
    params: idParam,
    body: z.object({
      status: issueStatusEnum.optional(),
      resolutionNote: z.string().trim().max(2000).nullish(),
    }),
    response: issueReportView,
    handler: ({ params, body }) => feedback.updateStoreIssueReport(params.id, body),
  });

export const platformFeedbackRouter = new ApiRouter("/v1/platform", "Platform feature requests")
  .route({
    method: "get",
    path: "/feature-requests",
    summary: "List feature requests across all merchant stores",
    auth: "admin",
    permission: "platform.manage",
    query: z.object({ status: featureStatusEnum.optional() }),
    response: z.array(featureRequestView),
    handler: ({ query }) => feedback.listAllFeatureRequests(query.status),
  })
  .route({
    method: "patch",
    path: "/feature-requests/:id",
    summary: "Update status or admin response on a merchant feature request",
    auth: "admin",
    permission: "platform.manage",
    params: idParam,
    body: z.object({
      status: featureStatusEnum.optional(),
      adminNote: z.string().trim().max(2000).nullish(),
    }),
    response: featureRequestView,
    handler: ({ params, body }) => feedback.updatePlatformFeatureRequest(params.id, body),
  });
