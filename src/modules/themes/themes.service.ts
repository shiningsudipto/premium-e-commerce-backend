import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { hasPermission } from "../../core/permissions.js";
import { topologyCache } from "../../core/request-context.js";
import { signToken, verifyToken } from "../../core/tokens.js";
import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { contrastWarnings, cssVariables, themeTokens, type ThemeTokens } from "./themes.engine.js";

export type ThemeInput = {
  handle: string;
  name: string;
  tokens: ThemeTokens;
  customCss?: string | null;
  logoMediaId?: string | null;
  faviconMediaId?: string | null;
  socialImageMediaId?: string | null;
  version?: number;
};

const withWarnings = <T extends { tokens: unknown }>(t: T) => {
  const parsed = themeTokens.safeParse(t.tokens);
  return { ...t, contrastWarnings: parsed.success ? contrastWarnings(parsed.data) : [] };
};

export const listThemes = async () =>
  (await prisma.theme.findMany({ orderBy: { name: "asc" }, include: { channels: { select: { id: true, handle: true } } } })).map(withWarnings);

export async function getTheme(id: string) {
  const t = await prisma.theme.findUnique({ where: { id }, include: { channels: { select: { id: true, handle: true } } } });
  if (!t) throw notFound("Theme");
  return withWarnings(t);
}

export async function saveTheme(actor: Actor, id: string | null, input: ThemeInput) {
  const perms = "permissions" in actor ? actor.permissions : [];
  if (input.customCss !== undefined && !hasPermission(perms, "theme.css.write"))
    throw new DomainError("FORBIDDEN", "Custom CSS needs the theme.css.write permission");
  // the CSS is inlined in a <style> tag; it must not be able to close it
  if (input.customCss && /<\/?style|<script/i.test(input.customCss))
    throw new DomainError("VALIDATION_FAILED", "Custom CSS can't contain style or script tags");
  const saved = await prisma.$transaction(async (tx) => {
    const before = id ? await tx.theme.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Theme");
    if (before && input.version !== undefined && before.version !== input.version) throw new DomainError("VERSION_CONFLICT", "Theme was changed; reload");
    const { version: _v, ...rest } = input;
    const data = { ...rest, tokens: input.tokens as Prisma.InputJsonValue };
    const row = await (id ? tx.theme.update({ where: { id }, data: { ...data, version: { increment: 1 } } }) : tx.theme.create({ data })).catch((err) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new DomainError("ALREADY_EXISTS", "Handle taken");
      throw err;
    });
    await recordAudit(tx, actor, { action: id ? "theme.updated" : "theme.created", entityType: "Theme", entityId: row.id, before, after: row });
    // editing the live theme refreshes the storefront like an activation does
    if (id && (await tx.channel.count({ where: { activeThemeId: id } }))) await writeEvent(tx, "theme.activated", { themeId: id }, actor);
    return row;
  });
  return getTheme(saved.id);
}

// One active theme per channel (spec §9.2).
export async function activate(actor: Actor, themeId: string, channelId: string) {
  await prisma.$transaction(async (tx) => {
    if (!(await tx.theme.findUnique({ where: { id: themeId } }))) throw notFound("Theme");
    const before = await tx.channel.findUnique({ where: { id: channelId } });
    if (!before) throw notFound("Channel");
    await tx.channel.update({ where: { id: channelId }, data: { activeThemeId: themeId } });
    await recordAudit(tx, actor, {
      action: "theme.activated",
      entityType: "Channel",
      entityId: channelId,
      before: { activeThemeId: before.activeThemeId },
      after: { activeThemeId: themeId },
    });
    await writeEvent(tx, "theme.activated", { themeId, channelId }, actor);
  });
  topologyCache.clear();
  return getTheme(themeId);
}

export async function previewToken(themeId: string, hours: number) {
  if (!(await prisma.theme.findUnique({ where: { id: themeId }, select: { id: true } }))) throw notFound("Theme");
  const ttl = hours * 3600;
  return { token: await signToken({ sub: `theme:${themeId}`, aud: "preview" }, ttl), expiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
}

async function mediaUrls(ids: Array<string | null>) {
  const rows = await prisma.media.findMany({ where: { id: { in: ids.filter((i): i is string => !!i) } }, select: { id: true, url: true } });
  return (id: string | null) => rows.find((r) => r.id === id)?.url ?? null;
}

// Storefront: the channel's active theme (or a previewed one) as tokens + ready-made CSS.
export async function storeTheme(channelId: string, preview?: string) {
  let themeId: string | null;
  if (preview) {
    const claims = await verifyToken(preview, ["preview"]).catch(() => null);
    if (!claims?.sub.startsWith("theme:")) throw notFound("Theme");
    themeId = claims.sub.slice("theme:".length);
  } else {
    themeId = (await prisma.channel.findUnique({ where: { id: channelId }, select: { activeThemeId: true } }))?.activeThemeId ?? null;
  }
  if (!themeId) throw notFound("Theme");
  const theme = await prisma.theme.findUnique({ where: { id: themeId } });
  if (!theme) throw notFound("Theme");
  const tokens = themeTokens.parse(theme.tokens);
  const url = await mediaUrls([theme.logoMediaId, theme.faviconMediaId, theme.socialImageMediaId]);
  return {
    handle: theme.handle,
    tokens,
    css: cssVariables(tokens),
    customCss: theme.customCss,
    logoUrl: url(theme.logoMediaId),
    faviconUrl: url(theme.faviconMediaId),
    socialImageUrl: url(theme.socialImageMediaId),
    updatedAt: theme.updatedAt,
    preview: !!preview,
  };
}
