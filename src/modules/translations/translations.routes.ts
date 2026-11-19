import { z } from "zod";
import { okResponse } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery } from "../../core/pagination.js";
import { TRANSLATABLE, type TranslatableType } from "./translations.engine.js";
import * as translations from "./translations.service.js";

const entityType = z.enum(TRANSLATABLE);
const locale = z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/);
const params = z.object({ entityType, entityId: z.string(), locale });

const translationView = z.object({
  entityId: z.string(),
  handle: z.string(),
  label: z.string(),
  // the source (English) text of every translatable field
  source: z.record(z.string(), z.unknown()),
  sourceUpdatedAt: z.date(),
  translation: z.record(z.string(), z.unknown()).nullable(),
  translationUpdatedAt: z.date().nullable(),
  // the source changed after the translation was last saved
  outdated: z.boolean(),
});

// Content translations (spec §9.6). Each kind of content needs its own permission (products.write,
// categories.write, collections.write, content.pages.write, content.menus.write), checked per call.
export const adminTranslationsRouter = new ApiRouter("/v1/admin/translations", "Translations")
  .route({
    method: "get",
    path: "/locales",
    summary: "Languages content can be translated into (every market locale except the English source), and the kinds this staff member may translate",
    auth: "admin",
    response: z.object({ source: z.string(), locales: z.array(z.string()), entityTypes: z.array(entityType) }),
    handler: async ({ actor }) => ({
      source: "en",
      locales: await translations.targetLocales(),
      entityTypes: TRANSLATABLE.filter((t: TranslatableType) => translations.canTranslate(actor!, t)),
    }),
  })
  .route({
    method: "get",
    path: "/",
    summary: "Content of one kind with its translation into a language (filter: missing / translated; search by name or handle)",
    auth: "admin",
    query: cursorQuery.extend({
      entityType,
      locale,
      status: z.enum(["all", "missing", "translated"]).default("all"),
      q: z.string().trim().max(100).optional(),
    }),
    response: z.object({ items: z.array(translationView), nextCursor: z.string().nullable() }),
    handler: ({ actor, query }) => translations.listTranslations(actor!, query),
  })
  .route({
    method: "get",
    path: "/:entityType/:entityId/:locale",
    summary: "One item's source text and translation",
    auth: "admin",
    params,
    response: translationView,
    handler: ({ actor, params: p }) => translations.getTranslation(actor!, p.entityType, p.entityId, p.locale),
  })
  .route({
    method: "put",
    path: "/:entityType/:entityId/:locale",
    summary: "Save a translation (blank fields fall back to the source; saving nothing removes it)",
    auth: "admin",
    params,
    body: z.object({ fields: z.record(z.string(), z.unknown()) }),
    response: translationView,
    handler: ({ actor, params: p, body }) => translations.saveTranslation(actor!, p.entityType, p.entityId, p.locale, body.fields),
  })
  .route({
    method: "delete",
    path: "/:entityType/:entityId/:locale",
    summary: "Remove a translation (the source text shows again)",
    auth: "admin",
    params,
    response: okResponse,
    handler: ({ actor, params: p }) => translations.deleteTranslation(actor!, p.entityType, p.entityId, p.locale),
  });
