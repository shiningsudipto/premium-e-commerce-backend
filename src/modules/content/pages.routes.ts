import { z } from "zod";
import { handle, handleParam, idParam, seoInput } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery, pageArgs, toPage } from "../../core/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { blockCatalog, blockTree } from "./blocks.schemas.js";
import { productCard } from "../catalog/catalog.schemas.js";
import * as pages from "./pages.service.js";

const pageInput = z.object({
  handle,
  title: z.string().min(1).max(200),
  kind: z.enum(["PAGE", "SECTION"]).optional(),
  blocks: blockTree,
  seo: seoInput,
  publishAt: z.coerce.date().nullish(),
});

export const adminPagesRouter = new ApiRouter("/v1/admin", "Page builder")
  .route({
    method: "get",
    path: "/blocks",
    summary: "Block library: each block's JSON Schema, defaults and editor metadata",
    auth: "admin",
    permission: "content.pages.write",
    handler: () => blockCatalog(),
  })
  .route({
    method: "get",
    path: "/pages",
    summary: "List pages and global sections",
    auth: "admin",
    permission: "content.pages.write",
    query: cursorQuery.extend({ kind: z.enum(["PAGE", "SECTION"]).optional() }),
    handler: async ({ query }) =>
      toPage(
        await prisma.page.findMany({
          ...pageArgs(query),
          where: { kind: query.kind },
          select: { id: true, handle: true, title: true, kind: true, status: true, publishAt: true, publishedAt: true, updatedAt: true, createdAt: true },
        }),
        query.limit,
      ),
  })
  .route({
    method: "get",
    path: "/pages/:id",
    summary: "A page's draft, its published version and whether the draft has unpublished changes",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    handler: ({ params }) => pages.getPage(params.id),
  })
  .route({
    method: "post",
    path: "/pages",
    summary: "Create a page or global section (draft)",
    auth: "admin",
    permission: "content.pages.write",
    body: pageInput,
    handler: ({ actor, body }) => pages.savePage(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/pages/:id",
    summary: "Save the draft (the live version is untouched until publish); set publishAt to schedule",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    body: pageInput.extend({ version: z.number().int() }),
    handler: ({ actor, params, body }) => pages.savePage(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/pages/:id/publish",
    summary: "Publish the draft as a new version",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    status: 200,
    body: z.object({ note: z.string().max(200).optional() }),
    handler: ({ actor, params, body }) => pages.publish(actor!, params.id, body.note),
  })
  .route({
    method: "post",
    path: "/pages/:id/unpublish",
    summary: "Take a page offline (DRAFT) or archive it",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    status: 200,
    body: z.object({ status: z.enum(["DRAFT", "ARCHIVED"]).default("DRAFT") }),
    handler: ({ actor, params, body }) => pages.unpublish(actor!, params.id, body.status),
  })
  .route({
    method: "get",
    path: "/pages/:id/versions",
    summary: "Published versions, newest first",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    handler: ({ params }) => pages.versions(params.id),
  })
  .route({
    method: "post",
    path: "/pages/:id/rollback",
    summary: "Republish an earlier version",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    status: 200,
    body: z.object({ versionId: z.string() }),
    handler: ({ actor, params, body }) => pages.rollback(actor!, params.id, body.versionId),
  })
  .route({
    method: "post",
    path: "/pages/:id/preview-link",
    summary: "Shareable, expiring preview token for the draft",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    status: 200,
    body: z.object({ hours: z.number().int().min(1).max(168).default(24) }),
    response: z.object({ token: z.string(), handle: z.string(), expiresAt: z.string() }),
    handler: ({ params, body }) => pages.previewToken(params.id, body.hours),
  });

export const storePagesRouter = new ApiRouter("/v1/store", "Store content").route({
  method: "get",
  path: "/pages/:handle",
  summary: "The published page (or the draft, with ?preview=<token>) with its block tree and SEO fields",
  auth: "public",
  params: handleParam,
  query: z.object({ preview: z.string().optional() }),
  response: z.object({
    handle: z.string(),
    kind: z.enum(["PAGE", "SECTION"]),
    title: z.string(),
    blocks: z.unknown(),
    seo: z.unknown(),
    publishedAt: z.date().nullable(),
    updatedAt: z.date(),
    preview: z.boolean(),
    // what the blocks reference, resolved: image URLs by media ID, global sections' blocks by
    // handle, and product cards (priced for the market) for hand-picked product grids
    media: z.record(z.string(), z.object({ url: z.string(), alt: z.string().nullable(), width: z.number().nullable(), height: z.number().nullable() })),
    sections: z.record(z.string(), z.unknown()),
    products: z.record(z.string(), productCard),
  }),
  handler: ({ params, query, res, ctx, actor }) => {
    if (query.preview) res.setHeader("cache-control", "no-store");
    return pages.storePage(params.handle, query.preview, ctx, actor);
  },
});
