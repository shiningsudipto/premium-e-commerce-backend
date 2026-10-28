import { z } from "zod";
import { handleParam, idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery } from "../../core/pagination.js";
import * as reviews from "./reviews.service.js";

export const storeReviewsRouter = new ApiRouter("/v1/store", "Store reviews & Q&A")
  .route({
    method: "get",
    path: "/products/:handle/reviews",
    summary: "Approved reviews with a rating summary",
    auth: "public",
    flag: "reviews",
    params: handleParam,
    query: z.object({
      sort: z.enum(["newest", "helpful", "highest", "lowest"]).default("newest"),
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(50).default(10),
    }),
    handler: ({ params, query }) => reviews.productReviews(params.handle, query),
  })
  .route({
    method: "post",
    path: "/products/:handle/reviews",
    summary: "Write a review (one per product; verified-buyer badge when bought)",
    auth: "customer",
    permission: "self.reviews.write",
    flag: "reviews",
    params: handleParam,
    body: z.object({
      rating: z.number().int().min(1).max(5),
      title: z.string().max(150).optional(),
      body: z.string().min(10).max(5000),
      mediaUrls: z.array(z.url()).max(6).optional(),
    }),
    handler: ({ actor, params, body }) => reviews.submitReview(actor!, params.handle, body),
  })
  .route({
    method: "post",
    path: "/reviews/:id/helpful",
    summary: "Mark a review helpful (once per customer)",
    auth: "customer",
    permission: "self.reviews.write",
    flag: "reviews",
    params: idParam,
    status: 200,
    handler: ({ actor, params }) => reviews.voteHelpful(actor!, params.id),
  })
  .route({
    method: "get",
    path: "/products/:handle/questions",
    summary: "Approved questions with answers",
    auth: "public",
    flag: "qna",
    params: handleParam,
    query: cursorQuery,
    handler: ({ params, query }) => reviews.productQuestions(params.handle, query),
  })
  .route({
    method: "post",
    path: "/products/:handle/questions",
    summary: "Ask a question (published once staff answer or approve it)",
    auth: "customer",
    permission: "self.reviews.write",
    flag: "qna",
    params: handleParam,
    body: z.object({ body: z.string().min(5).max(1000) }),
    handler: ({ actor, params, body }) => reviews.askQuestion(actor!, params.handle, body.body),
  });

export const adminReviewsRouter = new ApiRouter("/v1/admin/moderation", "Reviews & Q&A")
  .route({
    method: "get",
    path: "/",
    summary: "Moderation queue for reviews or questions",
    auth: "admin",
    permission: "reviews.moderate",
    query: cursorQuery.extend({
      kind: z.enum(["reviews", "questions"]).default("reviews"),
      status: z.enum(["PENDING", "APPROVED", "REJECTED"]).default("PENDING"),
    }),
    handler: ({ query }) => reviews.moderationQueue(query),
  })
  .route({
    method: "patch",
    path: "/reviews/:id",
    summary: "Approve or reject a review, and/or post the merchant reply",
    auth: "admin",
    permission: "reviews.moderate",
    params: idParam,
    body: z.object({ status: z.enum(["APPROVED", "REJECTED"]).optional(), reply: z.string().max(2000).nullish() }),
    handler: ({ actor, params, body }) => reviews.moderateReview(actor!, params.id, body),
  })
  .route({
    method: "patch",
    path: "/questions/:id",
    summary: "Answer, approve or reject a question",
    auth: "admin",
    permission: "reviews.moderate",
    params: idParam,
    body: z.object({ status: z.enum(["APPROVED", "REJECTED"]).optional(), answer: z.string().min(1).max(2000).optional() }),
    handler: ({ actor, params, body }) => reviews.moderateQuestion(actor!, params.id, body),
  });
