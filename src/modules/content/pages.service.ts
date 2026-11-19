import type { Actor, ActorRef } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { hasPermission } from "../../core/permissions.js";
import { signToken, verifyToken } from "../../core/tokens.js";
import { Prisma, type Page, type PageKind } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import type { RequestContext } from "../../core/request-context.js";
import { validateBlocks, type Block } from "./blocks.schemas.js";
import { resolveRefs } from "./page-refs.js";
import { translatePage, type PageTranslation } from "../translations/translations.engine.js";
import { translationFor, wantsTranslation } from "../translations/translations.service.js";
import { redirectOnHandleChange } from "./content.service.js";

type Tx = Prisma.TransactionClient;
type Who = Actor | ActorRef;

// Page builder (spec §9.1): the Page row holds the working draft; publishing snapshots it as
// a numbered PageVersion and points the page at it. The storefront only ever reads the
// published version, so editing a live page is safe. Draft → preview → schedule → publish,
// and rollback republishes an old version.

export type PageInput = {
  handle: string;
  title: string;
  kind?: PageKind;
  blocks: Block[];
  seo?: Record<string, unknown>;
  publishAt?: Date | null;
  version?: number;
};

function checkBlocks(actor: Actor, blocks: Block[]) {
  const { blocks: normalized, errors, permissions } = validateBlocks(blocks);
  if (Object.keys(errors).length) throw new DomainError("VALIDATION_FAILED", "Some blocks are invalid", errors);
  const perms = "permissions" in actor ? actor.permissions : [];
  const missing = [...permissions].filter((p) => !hasPermission(perms, p));
  if (missing.length) throw new DomainError("FORBIDDEN", "This page contains blocks you're not allowed to edit", { missing });
  return normalized;
}

const taken = (err: unknown): never => {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new DomainError("ALREADY_EXISTS", "Page handle already exists");
  throw err;
};

const adminView = async (page: Page) => ({
  ...page,
  published: page.publishedVersionId
    ? await prisma.pageVersion.findUnique({ where: { id: page.publishedVersionId }, select: { id: true, number: true, createdAt: true } })
    : null,
  hasUnpublishedChanges: await hasDraftChanges(page),
});

async function hasDraftChanges(page: Page) {
  if (!page.publishedVersionId) return true;
  const v = await prisma.pageVersion.findUnique({ where: { id: page.publishedVersionId } });
  return !v || v.title !== page.title || JSON.stringify(v.blocks) !== JSON.stringify(page.blocks) || JSON.stringify(v.seo) !== JSON.stringify(page.seo);
}

export async function getPage(id: string) {
  const page = await prisma.page.findUnique({ where: { id } });
  if (!page) throw notFound("Page");
  return adminView(page);
}

export async function savePage(actor: Actor, id: string | null, input: PageInput) {
  const blocks = checkBlocks(actor, input.blocks);
  const page = await prisma.$transaction(async (tx) => {
    const before = id ? await tx.page.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Page");
    if (before && input.version !== undefined && before.version !== input.version) throw new DomainError("VERSION_CONFLICT", "Page was changed; reload");
    // editing a page that contains custom HTML also needs the permission
    if (before) checkBlocks(actor, before.blocks as Block[]);
    const data = {
      handle: input.handle,
      title: input.title,
      kind: input.kind,
      blocks: blocks as unknown as Prisma.InputJsonValue,
      seo: (input.seo ?? {}) as Prisma.InputJsonValue,
      publishAt: input.publishAt,
    };
    const saved = await (before ? tx.page.update({ where: { id: before.id }, data: { ...data, version: { increment: 1 } } }) : tx.page.create({ data })).catch(
      taken,
    );
    if (before && before.kind === "PAGE") await redirectOnHandleChange(tx, actor, "/pages", before.handle, saved.handle);
    await recordAudit(tx, actor, { action: before ? "page.draft_saved" : "page.created", entityType: "Page", entityId: saved.id, before, after: saved });
    return saved;
  });
  return adminView(page);
}

async function publishTx(tx: Tx, who: Who, page: Page, note?: string) {
  const last = await tx.pageVersion.findFirst({ where: { pageId: page.id }, orderBy: { number: "desc" }, select: { number: true } });
  const version = await tx.pageVersion.create({
    data: {
      pageId: page.id,
      number: (last?.number ?? 0) + 1,
      title: page.title,
      blocks: page.blocks as Prisma.InputJsonValue,
      seo: page.seo as Prisma.InputJsonValue,
      note,
      createdById: who.id ?? null,
    },
  });
  await tx.page.update({
    where: { id: page.id },
    data: { status: "ACTIVE", publishedVersionId: version.id, publishedAt: new Date(), publishAt: null, version: { increment: 1 } },
  });
  await writeEvent(tx, "page.published", { pageId: page.id, handle: page.handle, kind: page.kind, version: version.number }, who);
  return version;
}

export async function publish(actor: Actor, id: string, note?: string) {
  await prisma.$transaction(async (tx) => {
    const page = await tx.page.findUnique({ where: { id } });
    if (!page) throw notFound("Page");
    checkBlocks(actor, page.blocks as Block[]);
    const version = await publishTx(tx, actor, page, note);
    await recordAudit(tx, actor, { action: "page.published", entityType: "Page", entityId: id, after: { version: version.number, note } });
  });
  return getPage(id);
}

export async function unpublish(actor: Actor, id: string, status: "DRAFT" | "ARCHIVED") {
  await prisma.$transaction(async (tx) => {
    const page = await tx.page.findUnique({ where: { id } });
    if (!page) throw notFound("Page");
    await tx.page.update({ where: { id }, data: { status, publishAt: null, version: { increment: 1 } } });
    await recordAudit(tx, actor, {
      action: `page.${status.toLowerCase()}`,
      entityType: "Page",
      entityId: id,
      before: { status: page.status },
      after: { status },
    });
    // the storefront clears its cache on the same event
    await writeEvent(tx, "page.published", { pageId: id, handle: page.handle, kind: page.kind, status }, actor);
  });
  return getPage(id);
}

export async function versions(id: string) {
  return prisma.pageVersion.findMany({
    where: { pageId: id },
    orderBy: { number: "desc" },
    select: { id: true, number: true, title: true, note: true, createdById: true, createdAt: true },
  });
}

// Rollback: the chosen version becomes the draft and is published as a new version.
export async function rollback(actor: Actor, id: string, versionId: string) {
  await prisma.$transaction(async (tx) => {
    const v = await tx.pageVersion.findFirst({ where: { id: versionId, pageId: id } });
    if (!v) throw notFound("Page version");
    const page = await tx.page.update({
      where: { id },
      data: { title: v.title, blocks: v.blocks as Prisma.InputJsonValue, seo: v.seo as Prisma.InputJsonValue, version: { increment: 1 } },
    });
    await publishTx(tx, actor, page, `Rollback to version ${v.number}`);
    await recordAudit(tx, actor, { action: "page.rolled_back", entityType: "Page", entityId: id, after: { toVersion: v.number } });
  });
  return getPage(id);
}

// Shareable, expiring preview link for the draft (spec §9.1).
export async function previewToken(id: string, hours: number) {
  const page = await prisma.page.findUnique({ where: { id }, select: { id: true, handle: true } });
  if (!page) throw notFound("Page");
  const ttl = hours * 3600;
  return {
    token: await signToken({ sub: `page:${page.id}`, aud: "preview" }, ttl),
    handle: page.handle,
    expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
  };
}

// Storefront read: the published version, or the draft with a valid preview token.
export async function storePage(handle: string, preview: string | undefined, ctx: RequestContext, actor: Actor | undefined) {
  const source = await loadStorePage(handle, preview);
  // Bangla (or another market language): the translated title, SEO and block tree, if there is one
  const page = wantsTranslation(ctx) ? translatePage(source, await translationFor<PageTranslation>("PAGE", source.id, ctx.locale)) : source;
  return { ...page, ...(await resolveRefs(page.blocks, ctx, actor)) };
}

async function loadStorePage(handle: string, preview?: string) {
  const page = await prisma.page.findUnique({ where: { handle } });
  if (preview) {
    const claims = await verifyToken(preview, ["preview"]).catch(() => null);
    if (!page || claims?.sub !== `page:${page.id}`) throw notFound("Page");
    return {
      id: page.id,
      handle: page.handle,
      kind: page.kind,
      title: page.title,
      blocks: page.blocks,
      seo: page.seo,
      publishedAt: page.publishedAt,
      updatedAt: page.updatedAt,
      preview: true,
    };
  }
  if (!page || page.status !== "ACTIVE" || !page.publishedVersionId) throw notFound("Page");
  const v = await prisma.pageVersion.findUniqueOrThrow({ where: { id: page.publishedVersionId } });
  return {
    id: page.id,
    handle: page.handle,
    kind: page.kind,
    title: v.title,
    blocks: v.blocks,
    seo: v.seo,
    publishedAt: page.publishedAt,
    updatedAt: v.createdAt,
    preview: false,
  };
}

// Worker job: publish drafts whose publishAt has arrived (spec P8 schedule).
export async function publishDuePages() {
  const due = await prisma.page.findMany({ where: { publishAt: { lte: new Date() } }, take: 100 });
  for (const page of due) {
    await prisma.$transaction(async (tx) => {
      const fresh = await tx.page.findUnique({ where: { id: page.id } });
      if (fresh?.publishAt && fresh.publishAt <= new Date()) await publishTx(tx, { type: "system", id: "scheduler" }, fresh, "Scheduled publish");
    });
  }
  return due.length;
}
