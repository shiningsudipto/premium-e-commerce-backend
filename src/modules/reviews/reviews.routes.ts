import { z } from "zod";
import { handleParam, idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery } from "../../core/pagination.js";
import * as reviews from "./reviews.service.js";

// What shoppers see: approved reviews with the reviewer's first name and last initial only.
const publicReview = z.object({
  id: z.string(),
  rating: z.number().int(),
  title: z.string().nullable(),
  body: z.string(),
  mediaUrls: z.array(z.string()),
  verifiedBuyer: z.boolean(),
  helpfulCount: z.number().int(),
  reply: z.string().nullable(),
  repliedAt: z.date().nullable(),
  createdAt: z.date(),
  author: z.string(),
});
const publicQuestion = z.object({
  id: z.string(),
  body: z.string(),
  createdAt: z.date(),
  answers: z.array(z.object({ id: z.string(), body: z.string(), createdAt: z.date() })),
});
const moderation = z.enum(["PENDING", "APPROVED", "REJECTED"]);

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
    response: z.object({
      summary: z.object({
        average: z.number().nullable(),
        count: z.number().int(),
        // number of approved reviews for each star rating, "1" to "5"
        distribution: z.record(z.string(), z.number().int()),
      }),
      items: z.array(publicReview),
      total: z.number().int(),
      page: z.number().int(),
      pageSize: z.number().int(),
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
    // status tells the shopper whether the review is live or waiting for moderation
    response: publicReview.extend({ status: moderation }),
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
    response: z.object({ helpfulCount: z.number().int() }),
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
    response: z.object({ items: z.array(publicQuestion), nextCursor: z.string().nullable() }),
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
    response: z.object({ id: z.string(), body: z.string(), status: moderation, createdAt: z.date() }),
    handler: ({ actor, params, body }) => reviews.askQuestion(actor!, params.handle, body.body),
  });

// Staff view of a review row (moderation). The reviewer's email is shown to staff only.
const adminReview = z.object({
  id: z.string(),
  productId: z.string(),
  customerId: z.string(),
  rating: z.number().int(),
  title: z.string().nullable(),
  body: z.string(),
  mediaUrls: z.array(z.string()),
  verifiedBuyer: z.boolean(),
  status: moderation,
  helpfulCount: z.number().int(),
  reply: z.string().nullable(),
  repliedAt: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const adminAnswer = z.object({ id: z.string(), body: z.string(), authorId: z.string(), createdAt: z.date() });
const adminQuestion = z.object({
  id: z.string(),
  productId: z.string(),
  customerId: z.string().nullable(),
  body: z.string(),
  status: moderation,
  createdAt: z.date(),
  answers: z.array(adminAnswer),
});
const queueProduct = z.object({ handle: z.string(), title: z.string() });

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
    // kind echoes the query so clients can tell the two page shapes apart
    response: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("reviews"),
        items: z.array(
          adminReview.extend({
            product: queueProduct,
            customer: z.object({ email: z.string().nullable(), firstName: z.string().nullable(), lastName: z.string().nullable() }),
          }),
        ),
        nextCursor: z.string().nullable(),
      }),
      z.object({
        kind: z.literal("questions"),
        items: z.array(adminQuestion.extend({ product: queueProduct })),
        nextCursor: z.string().nullable(),
      }),
    ]),
    handler: async ({ query }) => ({ kind: query.kind, ...(await reviews.moderationQueue(query)) }),
  })
  .route({
    method: "patch",
    path: "/reviews/:id",
    summary: "Approve or reject a review, and/or post the merchant reply",
    auth: "admin",
    permission: "reviews.moderate",
    params: idParam,
    body: z.object({ status: z.enum(["APPROVED", "REJECTED"]).optional(), reply: z.string().max(2000).nullish() }),
    response: adminReview,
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
    response: adminQuestion,
    handler: ({ actor, params, body }) => reviews.moderateQuestion(actor!, params.id, body),
  });
