import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { ApiRouter } from "../../core/http.js";
import { Prisma } from "../../generated/prisma/client.js";
import { currentTenantId, prisma } from "../../lib/prisma.js";
import { clearSearchTuning, normalizeQuery } from "./search.service.js";

const query = z
  .string()
  .min(1)
  .max(200)
  .transform((q) => normalizeQuery(q));

const ids = z.array(z.string()).max(48).default([]);

function taken(err: unknown): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")
    throw new DomainError("ALREADY_EXISTS", "A rule for this query already exists");
  throw err;
}

// Search merchandising (spec §5.4): synonyms, query redirects, per-query pin/boost/hide.
export const searchAdminRouter = new ApiRouter("/v1/admin/search", "Search tuning")
  .route({
    method: "get",
    path: "/synonyms",
    summary: "List synonym groups",
    auth: "admin",
    permission: "search.write",
    handler: () => prisma.searchSynonym.findMany(),
  })
  .route({
    method: "post",
    path: "/synonyms",
    summary: "Add a synonym group (all terms are interchangeable)",
    auth: "admin",
    permission: "search.write",
    body: z.object({ terms: z.array(z.string().min(1).max(60)).min(2).max(20) }),
    handler: async ({ actor, body }) => {
      const row = await prisma.$transaction(async (tx) => {
        const created = await tx.searchSynonym.create({ data: { terms: body.terms.map((t) => t.trim().toLowerCase()) } });
        await recordAudit(tx, actor!, { action: "search.synonym_created", entityType: "SearchSynonym", entityId: created.id, after: created });
        return created;
      });
      clearSearchTuning();
      return row;
    },
  })
  .route({
    method: "delete",
    path: "/synonyms/:id",
    summary: "Delete a synonym group",
    auth: "admin",
    permission: "search.write",
    params: idParam,
    handler: async ({ actor, params }) => {
      await prisma.$transaction(async (tx) => {
        const before = await tx.searchSynonym.findUnique({ where: { id: params.id } });
        if (!before) throw notFound("Synonym group");
        await tx.searchSynonym.delete({ where: { id: params.id } });
        await recordAudit(tx, actor!, { action: "search.synonym_deleted", entityType: "SearchSynonym", entityId: params.id, before });
      });
      clearSearchTuning();
    },
  })
  .route({
    method: "get",
    path: "/redirects",
    summary: "List query redirects",
    auth: "admin",
    permission: "search.write",
    handler: () => prisma.searchRedirect.findMany({ orderBy: { query: "asc" } }),
  })
  .route({
    method: "put",
    path: "/redirects",
    summary: 'Send a query straight to a page (e.g. "returns" → /pages/returns)',
    auth: "admin",
    permission: "search.write",
    body: z.object({ query, target: z.string().min(1).max(500) }),
    handler: async ({ actor, body }) => {
      const row = await prisma.$transaction(async (tx) => {
        const saved = await tx.searchRedirect.upsert({
          where: { tenantId_query: { tenantId: currentTenantId(), query: body.query } },
          create: body,
          update: { target: body.target },
        });
        await recordAudit(tx, actor!, { action: "search.redirect_saved", entityType: "SearchRedirect", entityId: saved.id, after: saved });
        return saved;
      });
      clearSearchTuning();
      return row;
    },
  })
  .route({
    method: "delete",
    path: "/redirects/:id",
    summary: "Delete a query redirect",
    auth: "admin",
    permission: "search.write",
    params: idParam,
    handler: async ({ actor, params }) => {
      await prisma.$transaction(async (tx) => {
        const before = await tx.searchRedirect.findUnique({ where: { id: params.id } });
        if (!before) throw notFound("Redirect");
        await tx.searchRedirect.delete({ where: { id: params.id } });
        await recordAudit(tx, actor!, { action: "search.redirect_deleted", entityType: "SearchRedirect", entityId: params.id, before });
      });
      clearSearchTuning();
    },
  })
  .route({
    method: "get",
    path: "/rules",
    summary: "List per-query merchandising rules",
    auth: "admin",
    permission: "search.write",
    handler: () => prisma.searchRule.findMany({ orderBy: { query: "asc" } }),
  })
  .route({
    method: "put",
    path: "/rules",
    summary: "Pin (in order), boost or hide products for a query",
    auth: "admin",
    permission: "search.write",
    body: z.object({ query, pinnedIds: ids, boostedIds: ids, hiddenIds: ids }),
    handler: async ({ actor, body }) => {
      const row = await prisma.$transaction(async (tx) => {
        const saved = await tx.searchRule
          .upsert({ where: { tenantId_query: { tenantId: currentTenantId(), query: body.query } }, create: body, update: body })
          .catch(taken);
        await recordAudit(tx, actor!, { action: "search.rule_saved", entityType: "SearchRule", entityId: saved.id, after: saved });
        return saved;
      });
      clearSearchTuning();
      return row;
    },
  })
  .route({
    method: "delete",
    path: "/rules/:id",
    summary: "Delete a merchandising rule",
    auth: "admin",
    permission: "search.write",
    params: idParam,
    handler: async ({ actor, params }) => {
      await prisma.$transaction(async (tx) => {
        const before = await tx.searchRule.findUnique({ where: { id: params.id } });
        if (!before) throw notFound("Rule");
        await tx.searchRule.delete({ where: { id: params.id } });
        await recordAudit(tx, actor!, { action: "search.rule_deleted", entityType: "SearchRule", entityId: params.id, before });
      });
      clearSearchTuning();
    },
  });
