import { z } from "zod";
import { handle, handleParam, idParam, seoInput } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery, pageArgs, pageOf, toPage } from "../../core/pagination.js";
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

// Response shapes for the admin editor (blocks and SEO are stored JSON, read back as-is).
const pageKind = z.enum(["PAGE", "SECTION"]);
const pageStatus = z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]);
const pageSummary = z.object({
  id: z.string(),
  handle: z.string(),
  title: z.string(),
  kind: pageKind,
  status: pageStatus,
  publishAt: z.date().nullable(),
  publishedAt: z.date().nullable(),
  updatedAt: z.date(),
  createdAt: z.date(),
});
const adminPage = pageSummary.extend({
  blocks: z.unknown(),
  seo: z.unknown(),
  version: z.number(),
  publishedVersionId: z.string().nullable(),
  published: z.object({ id: z.string(), number: z.number(), createdAt: z.date() }).nullable(),
  hasUnpublishedChanges: z.boolean(),
});
const blockDefinition = z.object({
  type: z.string(),
  label: z.string(),
  group: z.enum(["layout", "content", "commerce", "marketing", "advanced"]),
  container: z.boolean(),
  permission: z.string().nullable(),
  defaults: z.record(z.string(), z.unknown()),
  // the block's props as JSON Schema (z.toJSONSchema), for the editor's generated forms
  schema: z.record(z.string(), z.unknown()),
});
const pageVersion = z.object({
  id: z.string(),
  number: z.number(),
  title: z.string(),
  note: z.string().nullable(),
  createdById: z.string().nullable(),
  createdAt: z.date(),
});

export const adminPagesRouter = new ApiRouter("/v1/admin", "Page builder")
  .route({
    method: "get",
    path: "/blocks",
    summary: "Block library: each block's JSON Schema, defaults and editor metadata",
    auth: "admin",
    permission: "content.pages.write",
    response: z.array(blockDefinition),
    handler: () => blockCatalog(),
  })
  .route({
    method: "get",
    path: "/pages",
    summary: "List pages and global sections",
    auth: "admin",
    permission: "content.pages.write",
    query: cursorQuery.extend({
      kind: pageKind.optional(),
      status: pageStatus.optional(),
      q: z.string().trim().max(200).optional(),
    }),
    response: pageOf(pageSummary.extend({ publishedVersionNumber: z.number().nullable(), hasUnpublishedChanges: z.boolean() })),
    handler: async ({ query }) => {
      const page = toPage(
        await prisma.page.findMany({
          ...pageArgs(query),
          where: {
            kind: query.kind,
            status: query.status,
            ...(query.q
              ? { OR: [{ title: { contains: query.q, mode: "insensitive" as const } }, { handle: { contains: query.q, mode: "insensitive" as const } }] }
              : {}),
          },
          select: {
            id: true,
            handle: true,
            title: true,
            kind: true,
            status: true,
            publishAt: true,
            publishedAt: true,
            updatedAt: true,
            createdAt: true,
            blocks: true,
            seo: true,
            publishedVersionId: true,
          },
        }),
        query.limit,
      );
      // "draft has unpublished changes", compared the same way as the single-page view
      const published = await prisma.pageVersion.findMany({
        where: { id: { in: page.items.flatMap((p) => (p.publishedVersionId ? [p.publishedVersionId] : [])) } },
        select: { id: true, number: true, title: true, blocks: true, seo: true },
      });
      const byId = new Map(published.map((v) => [v.id, v]));
      return {
        ...page,
        items: page.items.map(({ blocks, seo, publishedVersionId, ...p }) => {
          const v = publishedVersionId ? byId.get(publishedVersionId) : undefined;
          const changed = !v || v.title !== p.title || JSON.stringify(v.blocks) !== JSON.stringify(blocks) || JSON.stringify(v.seo) !== JSON.stringify(seo);
          return { ...p, publishedVersionNumber: v?.number ?? null, hasUnpublishedChanges: changed };
        }),
      };
    },
  })
  .route({
    method: "get",
    path: "/pages/:id",
    summary: "A page's draft, its published version and whether the draft has unpublished changes",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    response: adminPage,
    handler: ({ params }) => pages.getPage(params.id),
  })
  .route({
    method: "post",
    path: "/pages",
    summary: "Create a page or global section (draft)",
    auth: "admin",
    permission: "content.pages.write",
    body: pageInput,
    response: adminPage,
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
    response: adminPage,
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
    response: adminPage,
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
    response: adminPage,
    handler: ({ actor, params, body }) => pages.unpublish(actor!, params.id, body.status),
  })
  .route({
    method: "get",
    path: "/pages/:id/usage",
    summary: "Menus and pages that still link to or include this page (deleting is refused while there are any)",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    response: z.object({
      menus: z.array(z.object({ handle: z.string(), name: z.string() })),
      pages: z.array(z.object({ id: z.string(), title: z.string() })),
    }),
    handler: ({ params }) => pages.pageUsage(params.id),
  })
  .route({
    method: "delete",
    path: "/pages/:id",
    summary: "Delete a page or global section permanently, with its versions and translations",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    handler: ({ actor, params }) => pages.deletePage(actor!, params.id),
  })
  .route({
    method: "get",
    path: "/pages/:id/versions",
    summary: "Published versions, newest first",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    response: z.array(pageVersion),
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
    response: adminPage,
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
