import { z } from "zod";
import { handle, handleParam, idParam, seoInput } from "../../contracts/common.js";
import { recordAudit } from "../../core/audit.js";
import { notFound } from "../../core/errors.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery, pageArgs, pageOf, toPage } from "../../core/pagination.js";
import { prisma } from "../../lib/prisma.js";
import * as content from "./content.service.js";

const redirect = z.object({
  id: z.string(),
  fromPath: z.string(),
  toPath: z.string(),
  statusCode: z.number(),
  isActive: z.boolean(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const menu = z.object({ id: z.string(), handle: z.string(), name: z.string(), items: z.unknown(), version: z.number(), updatedAt: z.date() });

const page = z.object({
  id: z.string(),
  handle: z.string(),
  title: z.string(),
  status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]),
  blocks: z.unknown(),
  seo: z.unknown(),
  publishedAt: z.date().nullable(),
  version: z.number(),
  updatedAt: z.date(),
});

const pageInput = z.object({ handle, title: z.string().min(1), blocks: z.array(content.phase1Block).max(100), seo: seoInput });

export const adminContentRouter = new ApiRouter("/v1/admin", "Content")
  .route({
    method: "get",
    path: "/redirects",
    summary: "List redirects",
    auth: "admin",
    permission: "redirects.write",
    query: cursorQuery.extend({ q: z.string().optional() }),
    response: pageOf(redirect),
    handler: async ({ query }) => {
      const rows = await prisma.redirect.findMany({
        ...pageArgs(query),
        where: query.q ? { OR: [{ fromPath: { contains: query.q } }, { toPath: { contains: query.q } }] } : undefined,
      });
      return toPage(rows, query.limit);
    },
  })
  .route({
    method: "post",
    path: "/redirects",
    summary: "Create or replace a redirect (chains are collapsed)",
    auth: "admin",
    permission: "redirects.write",
    body: z.object({
      fromPath: content.pathSchema,
      toPath: z.string().min(1),
      statusCode: z.union([z.literal(301), z.literal(302)]).default(301),
      isActive: z.boolean().default(true),
    }),
    response: redirect,
    handler: ({ actor, body }) =>
      prisma.$transaction(async (tx) => {
        const row = await content.upsertRedirect(tx, actor!, body);
        await recordAudit(tx, actor!, { action: "redirect.saved", entityType: "Redirect", entityId: row.id, after: row });
        return row;
      }),
  })
  .route({
    method: "delete",
    path: "/redirects/:id",
    summary: "Delete a redirect",
    auth: "admin",
    permission: "redirects.write",
    params: idParam,
    handler: ({ actor, params }) => content.deleteRedirect(actor!, params.id),
  })
  .route({
    method: "get",
    path: "/menus",
    summary: "List menus",
    auth: "admin",
    permission: "content.menus.write",
    response: z.array(menu),
    handler: () => prisma.menu.findMany({ orderBy: { handle: "asc" } }),
  })
  .route({
    method: "put",
    path: "/menus/:handle",
    summary: "Create or replace a menu tree",
    auth: "admin",
    permission: "content.menus.write",
    params: handleParam,
    body: z.object({ name: z.string().min(1), items: z.array(content.menuItem).max(200), version: z.number().int().optional() }),
    response: menu,
    handler: ({ actor, params, body }) => content.upsertMenu(actor!, params.handle, body),
  })
  .route({
    method: "get",
    path: "/pages",
    summary: "List pages",
    auth: "admin",
    permission: "content.pages.write",
    query: cursorQuery,
    response: pageOf(page),
    handler: async ({ query }) => toPage(await prisma.page.findMany(pageArgs(query)), query.limit),
  })
  .route({
    method: "get",
    path: "/pages/:id",
    summary: "Get a page",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    response: page,
    handler: async ({ params }) => (await prisma.page.findUnique({ where: { id: params.id } })) ?? Promise.reject(notFound("Page")),
  })
  .route({
    method: "post",
    path: "/pages",
    summary: "Create a page (draft)",
    auth: "admin",
    permission: "content.pages.write",
    body: pageInput,
    response: page,
    handler: ({ actor, body }) => content.savePage(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/pages/:id",
    summary: "Update a page",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    body: pageInput.extend({ version: z.number().int() }),
    response: page,
    handler: ({ actor, params, body }) => content.savePage(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/pages/:id/status",
    summary: "Publish, unpublish or archive a page",
    auth: "admin",
    permission: "content.pages.write",
    params: idParam,
    status: 200,
    body: z.object({ status: z.enum(["ACTIVE", "DRAFT", "ARCHIVED"]) }),
    response: page,
    handler: ({ actor, params, body }) => content.setPageStatus(actor!, params.id, body.status),
  });

export const storeContentRouter = new ApiRouter("/v1/store", "Store content")
  .route({
    method: "get",
    path: "/redirects",
    summary: "Active redirect map (cached by the storefront proxy, refreshed on redirect.* events)",
    auth: "public",
    response: z.array(z.object({ fromPath: z.string(), toPath: z.string(), statusCode: z.number() })),
    handler: () => content.activeRedirects(),
  })
  .route({
    method: "get",
    path: "/menus/:handle",
    summary: "A menu tree by handle",
    auth: "public",
    params: handleParam,
    response: z.object({ handle: z.string(), name: z.string(), items: z.unknown() }),
    handler: async ({ params }) => (await prisma.menu.findUnique({ where: { handle: params.handle } })) ?? Promise.reject(notFound("Menu")),
  })
  .route({
    method: "get",
    path: "/pages/:handle",
    summary: "A published page with its block tree and SEO fields",
    auth: "public",
    params: handleParam,
    response: z.object({ handle: z.string(), title: z.string(), blocks: z.unknown(), seo: z.unknown(), publishedAt: z.date().nullable(), updatedAt: z.date() }),
    handler: async ({ params }) => (await prisma.page.findFirst({ where: { handle: params.handle, status: "ACTIVE" } })) ?? Promise.reject(notFound("Page")),
  })
  .route({
    method: "get",
    path: "/sitemap/:kind",
    summary: "Handles + last-modified dates for sitemap generation",
    auth: "public",
    params: z.object({ kind: z.enum(["products", "categories", "collections", "pages"]) }),
    query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(5000).default(1000) }),
    response: z.object({ items: z.array(z.object({ handle: z.string(), updatedAt: z.date() })), nextCursor: z.string().nullable() }),
    handler: ({ params, query }) => content.sitemapEntries(params.kind, query.cursor, query.limit),
  });
