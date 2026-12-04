import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import * as blog from "./blog.service.js";
import * as blogCopy from "./blog-copy.service.js";

const coverImageSchema = z
  .object({
    id: z.string(),
    url: z.string(),
    alt: z.string().nullable(),
    width: z.number().nullable(),
    height: z.number().nullable(),
  })
  .nullable();

const blogPostSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  excerpt: z.string(),
  content: z.unknown(),
  coverImageMediaId: z.string().nullable(),
  coverImage: coverImageSchema,
  authorName: z.string(),
  category: z.string(),
  tags: z.array(z.string()),
  status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]),
  publishedAt: z.date().nullable(),
  readingTimeMinutes: z.number(),
  seo: z.unknown(),
  version: z.number(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const storeBlogRouter = new ApiRouter("/v1/store/blog", "Blog")
  .route({
    method: "get",
    path: "/posts",
    summary: "List published blog posts",
    auth: "public",
    query: z.object({
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(50).default(12),
      category: z.string().optional(),
      tag: z.string().optional(),
      q: z.string().optional(),
    }),
    response: z.object({
      items: z.array(blogPostSchema),
      total: z.number(),
      page: z.number(),
      pageSize: z.number(),
      hasNext: z.boolean(),
      hasPrev: z.boolean(),
      categories: z.array(z.string()),
    }),
    handler: ({ query }) => blog.listStorePosts(query),
  })
  .route({
    method: "get",
    path: "/posts/:slug",
    summary: "Get a published blog post by slug",
    auth: "public",
    params: z.object({ slug: z.string().min(1) }),
    response: z.object({
      post: blogPostSchema,
      related: z.array(blogPostSchema),
    }),
    handler: ({ params }) => blog.getStorePostBySlug(params.slug),
  });

export const adminBlogRouter = new ApiRouter("/v1/admin/blog", "Blog")
  .route({
    method: "get",
    path: "/posts",
    summary: "List all blog posts",
    auth: "admin",
    permission: "content.pages.read",
    query: z.object({
      status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).optional(),
      q: z.string().optional(),
    }),
    response: z.array(blogPostSchema),
    handler: ({ query }) => blog.listAdminPosts(query),
  })
  .route({
    method: "get",
    path: "/posts/:id",
    summary: "Get a blog post for editing",
    auth: "admin",
    permission: "content.pages.read",
    params: idParam,
    response: blogPostSchema,
    handler: ({ params }) => blog.getAdminPost(params.id),
  })
  .route({
    method: "post",
    path: "/posts",
    summary: "Create a blog post",
    auth: "admin",
    permission: "content.pages.write",
    body: z.object({
      title: z.string().min(1).max(200),
      slug: z.string().max(120).optional(),
      excerpt: z.string().max(500).optional(),
      content: z.unknown().optional(),
      coverImageMediaId: z.string().nullable().optional(),
      authorName: z.string().max(100).optional(),
      category: z.string().max(80).optional(),
      tags: z.array(z.string().max(40)).max(20).optional(),
      seo: z.record(z.string(), z.unknown()).optional(),
    }),
    response: blogPostSchema,
    handler: ({ body }) => blog.createAdminPost(body),
  })
  .route({
    method: "put",
    path: "/posts/:id",
    summary: "Update a blog post",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    body: z.object({
      title: z.string().min(1).max(200),
      slug: z.string().max(120).optional(),
      excerpt: z.string().max(500).optional(),
      content: z.unknown().optional(),
      coverImageMediaId: z.string().nullable().optional(),
      authorName: z.string().max(100).optional(),
      category: z.string().max(80).optional(),
      tags: z.array(z.string().max(40)).max(20).optional(),
      seo: z.record(z.string(), z.unknown()).optional(),
      version: z.number().int().min(0),
    }),
    response: blogPostSchema,
    handler: ({ params, body }) => blog.updateAdminPost(params.id, body),
  })
  .route({
    method: "post",
    path: "/posts/:id/publish",
    summary: "Publish a blog post",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    response: blogPostSchema,
    handler: ({ params }) => blog.publishAdminPost(params.id),
  })
  .route({
    method: "post",
    path: "/posts/:id/unpublish",
    summary: "Unpublish a blog post (set back to draft)",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    response: blogPostSchema,
    handler: ({ params }) => blog.unpublishAdminPost(params.id),
  })
  .route({
    method: "post",
    path: "/ai/suggest",
    summary: "Write or refine a blog post with Gemini AI",
    auth: "admin",
    permission: "content.pages.write",
    body: z.object({
      title: z.string().trim().min(2).max(200),
      category: z.string().max(80).optional(),
      tags: z.array(z.string().max(40)).max(20).optional(),
      excerpt: z.string().max(500).optional(),
      currentContent: z.unknown().optional(),
      coverImageMediaId: z.string().nullable().optional(),
      mode: z.enum(["write", "refine"]).optional(),
      tone: z.enum(["editorial", "storytelling", "casual", "guide"]).optional(),
      notes: z.string().max(2000).optional(),
      model: z.string().max(80).optional(),
      keyId: z.string().max(60).optional(),
    }),
    response: z.object({
      title: z.string(),
      excerpt: z.string(),
      content: z.unknown(),
      tags: z.array(z.string()),
      seoTitle: z.string(),
      seoDescription: z.string(),
      imagesUsed: z.number(),
    }),
    handler: ({ body }) => blogCopy.suggestBlogCopy(body),
  })
  .route({
    method: "delete",
    path: "/posts/:id",
    summary: "Delete a blog post",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    response: z.object({ deleted: z.boolean() }),
    handler: ({ params }) => blog.deleteAdminPost(params.id),
  });
