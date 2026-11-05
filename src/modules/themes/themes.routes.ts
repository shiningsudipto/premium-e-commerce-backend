import { z } from "zod";
import { handle, idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { themeTokens } from "./themes.engine.js";
import * as themes from "./themes.service.js";

const themeInput = z.object({
  handle,
  name: z.string().min(1).max(100),
  tokens: themeTokens,
  customCss: z.string().max(100_000).nullish(),
  logoMediaId: z.string().nullish(),
  faviconMediaId: z.string().nullish(),
  socialImageMediaId: z.string().nullish(),
});

export const adminThemesRouter = new ApiRouter("/v1/admin/themes", "Themes")
  .route({
    method: "get",
    path: "/",
    summary: "List themes with contrast warnings",
    auth: "admin",
    permission: "theme.write",
    handler: () => themes.listThemes(),
  })
  .route({
    method: "get",
    path: "/:id",
    summary: "Get a theme",
    auth: "admin",
    permission: "theme.write",
    params: idParam,
    handler: ({ params }) => themes.getTheme(params.id),
  })
  .route({
    method: "post",
    path: "/",
    summary: "Create a theme (custom CSS needs theme.css.write)",
    auth: "admin",
    permission: "theme.write",
    body: themeInput,
    handler: ({ actor, body }) => themes.saveTheme(actor!, null, body),
  })
  .route({
    method: "put",
    path: "/:id",
    summary: "Update a theme; the response lists WCAG AA contrast warnings",
    auth: "admin",
    permission: "theme.write",
    params: idParam,
    body: themeInput.extend({ version: z.number().int() }),
    handler: ({ actor, params, body }) => themes.saveTheme(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/:id/activate",
    summary: "Make the theme active on a channel",
    auth: "admin",
    permission: "theme.write",
    params: idParam,
    status: 200,
    body: z.object({ channelId: z.string() }),
    handler: ({ actor, params, body }) => themes.activate(actor!, params.id, body.channelId),
  })
  .route({
    method: "post",
    path: "/:id/preview-link",
    summary: "Expiring preview token (storefront: /v1/store/theme?preview=)",
    auth: "admin",
    permission: "theme.write",
    params: idParam,
    status: 200,
    body: z.object({ hours: z.number().int().min(1).max(168).default(24) }),
    handler: ({ params, body }) => themes.previewToken(params.id, body.hours),
  });

export const storeThemeRouter = new ApiRouter("/v1/store", "Store content").route({
  method: "get",
  path: "/theme",
  summary: "Active theme for the channel: tokens, CSS variables, custom CSS and logos",
  auth: "public",
  query: z.object({ preview: z.string().optional() }),
  response: z.object({
    handle: z.string(),
    tokens: themeTokens,
    css: z.string(),
    customCss: z.string().nullable(),
    logoUrl: z.string().nullable(),
    faviconUrl: z.string().nullable(),
    socialImageUrl: z.string().nullable(),
    updatedAt: z.date(),
    preview: z.boolean(),
  }),
  handler: ({ ctx, query, res }) => {
    if (query.preview) res.setHeader("cache-control", "no-store");
    return themes.storeTheme(ctx.channel.id, query.preview);
  },
});
