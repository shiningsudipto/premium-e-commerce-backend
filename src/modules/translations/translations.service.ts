import type { Actor } from "../../core/actor.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { pageArgs, toPage, type CursorQuery } from "../../core/pagination.js";
import { hasPermission } from "../../core/permissions.js";
import type { RequestContext } from "../../core/request-context.js";
import type { Prisma, TranslatableEntity } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { validateBlocks, type Block } from "../content/blocks.schemas.js";
import { cleanFields, menuLabels, SOURCE_LOCALE, translationFields, type TranslatableType } from "./translations.engine.js";

// ── Store side: translations for what a request shows ──

// True when the request's language isn't the source language, so translations are worth loading.
export const wantsTranslation = (ctx: Pick<RequestContext, "locale">) => !!ctx.locale && ctx.locale !== SOURCE_LOCALE;

// Translated fields for many entities at once (one query), keyed by entity ID.
export async function translationsFor<T = Record<string, unknown>>(entityType: TranslatableType, ids: string[], locale: string): Promise<Map<string, T>> {
  if (!ids.length || locale === SOURCE_LOCALE) return new Map();
  const rows = await prisma.contentTranslation.findMany({
    where: { entityType, locale, entityId: { in: [...new Set(ids)] } },
    select: { entityId: true, fields: true },
  });
  return new Map(rows.map((r) => [r.entityId, r.fields as T]));
}

export async function translationFor<T = Record<string, unknown>>(entityType: TranslatableType, id: string, locale: string) {
  return (await translationsFor<T>(entityType, [id], locale)).get(id);
}

// ── Admin: the translations editor ──

const PERMISSION: Record<TranslatableType, string> = {
  PRODUCT: "products.write",
  CATEGORY: "categories.write",
  COLLECTION: "collections.write",
  PAGE: "content.pages.write",
  MENU: "content.menus.write",
};

export function canTranslate(actor: Actor, type: TranslatableType) {
  return "permissions" in actor && hasPermission(actor.permissions, PERMISSION[type]);
}

function assertCan(actor: Actor, type: TranslatableType) {
  if (!canTranslate(actor, type)) throw new DomainError("FORBIDDEN", `Missing permission ${PERMISSION[type]}`);
}

// The languages content can be translated into: every locale the markets offer, except the source.
export async function targetLocales() {
  const markets = await prisma.market.findMany({ where: { isActive: true }, select: { locales: true } });
  return [...new Set(markets.flatMap((m) => m.locales))].filter((l) => l !== SOURCE_LOCALE).sort();
}

type Source = { id: string; handle: string; label: string; updatedAt: Date; fields: Record<string, unknown> };

const seoText = (seo: unknown) => {
  const s = (seo && typeof seo === "object" ? seo : {}) as { title?: unknown; description?: unknown };
  return {
    ...(typeof s.title === "string" ? { title: s.title } : {}),
    ...(typeof s.description === "string" ? { description: s.description } : {}),
  };
};

// What the editor shows next to each translation: the source text of every translatable field.
async function sources(type: TranslatableType, where: { ids?: string[]; notIds?: string[]; q?: string }, q?: CursorQuery) {
  const idFilter = {
    ...(where.ids ? { id: { in: where.ids } } : {}),
    ...(where.notIds?.length ? { NOT: { id: { in: where.notIds } } } : {}),
  };
  const paging = q ? pageArgs(q) : {};
  const search = (field: string) =>
    where.q ? { OR: [{ [field]: { contains: where.q, mode: "insensitive" } }, { handle: { contains: where.q, mode: "insensitive" } }] } : {};
  switch (type) {
    case "PRODUCT": {
      const rows = await prisma.product.findMany({
        ...paging,
        where: { archivedAt: null, ...idFilter, ...search("title") } as Prisma.ProductWhereInput,
        select: { id: true, handle: true, title: true, description: true, seo: true, options: true, updatedAt: true },
      });
      return rows.map((r): Source => ({
        id: r.id,
        handle: r.handle,
        label: r.title,
        updatedAt: r.updatedAt,
        fields: { title: r.title, description: r.description, seo: seoText(r.seo), options: r.options },
      }));
    }
    case "CATEGORY": {
      const rows = await prisma.category.findMany({
        ...paging,
        where: { archivedAt: null, ...idFilter, ...search("name") } as Prisma.CategoryWhereInput,
        select: { id: true, handle: true, name: true, description: true, seo: true, updatedAt: true },
      });
      return rows.map((r): Source => ({
        id: r.id,
        handle: r.handle,
        label: r.name,
        updatedAt: r.updatedAt,
        fields: { name: r.name, description: r.description, seo: seoText(r.seo) },
      }));
    }
    case "COLLECTION": {
      const rows = await prisma.collection.findMany({
        ...paging,
        where: { archivedAt: null, ...idFilter, ...search("title") } as Prisma.CollectionWhereInput,
        select: { id: true, handle: true, title: true, description: true, seo: true, updatedAt: true },
      });
      return rows.map((r): Source => ({
        id: r.id,
        handle: r.handle,
        label: r.title,
        updatedAt: r.updatedAt,
        fields: { title: r.title, description: r.description, seo: seoText(r.seo) },
      }));
    }
    case "PAGE": {
      const rows = await prisma.page.findMany({
        ...paging,
        where: { status: { not: "ARCHIVED" }, ...idFilter, ...search("title") } as Prisma.PageWhereInput,
        select: { id: true, handle: true, kind: true, publishedVersionId: true, title: true, blocks: true, seo: true, updatedAt: true },
      });
      // the published version is what shoppers read; fall back to the draft for unpublished pages
      const versions = await prisma.pageVersion.findMany({
        where: { id: { in: rows.map((r) => r.publishedVersionId).filter((v): v is string => !!v) } },
        select: { id: true, title: true, blocks: true, seo: true, createdAt: true },
      });
      const byId = new Map(versions.map((v) => [v.id, v]));
      return rows.map((r): Source => {
        const live = r.publishedVersionId ? byId.get(r.publishedVersionId) : undefined;
        return {
          id: r.id,
          handle: r.handle,
          label: `${live?.title ?? r.title}${r.kind === "SECTION" ? " (section)" : ""}`,
          // shoppers read the published version: a draft save doesn't make the translation outdated
          updatedAt: live?.createdAt ?? r.updatedAt,
          fields: { title: live?.title ?? r.title, seo: seoText(live?.seo ?? r.seo), blocks: live?.blocks ?? r.blocks },
        };
      });
    }
    case "MENU": {
      const rows = await prisma.menu.findMany({
        ...paging,
        where: { ...idFilter, ...search("name") } as Prisma.MenuWhereInput,
        select: { id: true, handle: true, name: true, items: true, updatedAt: true },
      });
      return rows.map((r): Source => ({ id: r.id, handle: r.handle, label: r.name, updatedAt: r.updatedAt, fields: { labels: menuLabels(r.items) } }));
    }
  }
}

export type TranslationStatus = "all" | "missing" | "translated";

export async function listTranslations(
  actor: Actor,
  q: CursorQuery & { entityType: TranslatableType; locale: string; status?: TranslationStatus; q?: string },
) {
  assertCan(actor, q.entityType);
  const existing = await prisma.contentTranslation.findMany({
    where: { entityType: q.entityType as TranslatableEntity, locale: q.locale },
    select: { entityId: true, fields: true, updatedAt: true },
  });
  const byEntity = new Map(existing.map((t) => [t.entityId, t]));
  const ids = [...byEntity.keys()];
  const filter = q.status === "translated" ? { ids, q: q.q } : q.status === "missing" ? { notIds: ids, q: q.q } : { q: q.q };
  const rows = await sources(q.entityType, filter, q);
  const page = toPage(rows, q.limit);
  return {
    items: page.items.map((s) => view(s, byEntity.get(s.id))),
    nextCursor: page.nextCursor,
  };
}

function view(s: Source, t: { fields: unknown; updatedAt: Date } | undefined) {
  return {
    entityId: s.id,
    handle: s.handle,
    label: s.label,
    source: s.fields,
    sourceUpdatedAt: s.updatedAt,
    translation: (t?.fields as Record<string, unknown> | undefined) ?? null,
    translationUpdatedAt: t?.updatedAt ?? null,
    // the source changed after the translation was last saved
    outdated: !!t && s.updatedAt > t.updatedAt,
  };
}

export async function getTranslation(actor: Actor, type: TranslatableType, entityId: string, locale: string) {
  assertCan(actor, type);
  const [source] = await sources(type, { ids: [entityId] });
  if (!source) throw notFound("Content");
  const t = await prisma.contentTranslation.findUnique({
    where: { entityType_entityId_locale: { entityType: type, entityId, locale } },
    select: { fields: true, updatedAt: true },
  });
  return view(source, t ?? undefined);
}

export async function saveTranslation(actor: Actor, type: TranslatableType, entityId: string, locale: string, input: Record<string, unknown>) {
  assertCan(actor, type);
  if (locale === SOURCE_LOCALE) throw new DomainError("BAD_REQUEST", "English is the source language; edit the content itself");
  if (!(await targetLocales()).includes(locale)) throw new DomainError("BAD_REQUEST", `No market offers the language "${locale}"`);
  const parsed = translationFields[type].safeParse(input);
  if (!parsed.success) throw new DomainError("VALIDATION_FAILED", "Check the translated fields", parsed.error.flatten());
  const fields = cleanFields(type, parsed.data as Record<string, unknown>);

  // a translated page's blocks follow the same rules as the source's
  if (type === "PAGE" && Array.isArray(fields.blocks)) {
    const { blocks, errors } = validateBlocks(fields.blocks as Block[]);
    if (Object.keys(errors).length) throw new DomainError("VALIDATION_FAILED", "Some translated blocks aren't valid", { fieldErrors: errors });
    fields.blocks = blocks;
  }

  const [source] = await sources(type, { ids: [entityId] });
  if (!source) throw notFound("Content");

  return prisma.$transaction(async (tx) => {
    const key = { entityType_entityId_locale: { entityType: type, entityId, locale } };
    if (!Object.keys(fields).length) {
      // nothing left to translate: back to the source text everywhere
      await tx.contentTranslation.deleteMany({ where: { entityType: type, entityId, locale } });
    } else {
      await tx.contentTranslation.upsert({
        where: key,
        create: { entityType: type, entityId, locale, fields: fields as Prisma.InputJsonValue, updatedById: actor.id ?? null },
        update: { fields: fields as Prisma.InputJsonValue, updatedById: actor.id ?? null },
      });
    }
    await writeEvent(tx, "translation.updated", await eventData(tx, type, source, locale), actor);
    const t = await tx.contentTranslation.findUnique({ where: key, select: { fields: true, updatedAt: true } });
    return view(source, t ?? undefined);
  });
}

export async function deleteTranslation(actor: Actor, type: TranslatableType, entityId: string, locale: string) {
  assertCan(actor, type);
  const [source] = await sources(type, { ids: [entityId] });
  if (!source) throw notFound("Content");
  await prisma.$transaction(async (tx) => {
    await tx.contentTranslation.deleteMany({ where: { entityType: type, entityId, locale } });
    await writeEvent(tx, "translation.updated", await eventData(tx, type, source, locale), actor);
  });
  return { ok: true as const };
}

// What the worker needs to refresh the storefront's cached pages for this content.
async function eventData(tx: Prisma.TransactionClient, type: TranslatableType, source: Source, locale: string) {
  const kind = type === "PAGE" ? (await tx.page.findUnique({ where: { id: source.id }, select: { kind: true } }))?.kind : undefined;
  return { entityType: type, entityId: source.id, handle: source.handle, locale, ...(kind ? { kind } : {}) };
}
