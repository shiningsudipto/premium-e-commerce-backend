import type { Request, RequestHandler } from "express";
import { env } from "../config/env.js";
import { basePrisma, DEFAULT_TENANT_ID, tenantStorage } from "../lib/prisma.js";
import { TtlCache } from "./cache.js";

export type ResolvedTenant = {
  id: string;
  slug: string;
  name: string;
};

type CachedTenant = ResolvedTenant & { status: "PROVISIONING" | "ACTIVE" | "SUSPENDED" };

const tenantCache = new TtlCache<CachedTenant | null>(30_000);

export function clearTenantCache(host?: string) {
  if (host) tenantCache.delete(host.toLowerCase());
  else tenantCache.clear();
}

function parseHostname(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    if (trimmed.includes("://")) {
      return new URL(trimmed).hostname.toLowerCase();
    }
  } catch {
    // fall through
  }
  return trimmed.split(",")[0]!.trim().replace(/:\d+$/, "").toLowerCase() || null;
}

export function extractTenantHost(req: Request): string | null {
  return (
    parseHostname(req.header("x-tenant-host")) ??
    parseHostname(req.header("x-forwarded-host")) ??
    parseHostname(req.header("origin")) ??
    parseHostname(req.header("referer")) ??
    parseHostname(req.header("host"))
  );
}

function isRootPlatformHost(host: string | null): boolean {
  if (!host) return true;
  const base = (env.PLATFORM_DOMAIN || "premiumecom.shop").toLowerCase();
  return (
    host === base ||
    host === `www.${base}` ||
    host === `demo.${base}` ||
    host === "localhost" ||
    host === "127.0.0.1"
  );
}

async function lookupTenantByHost(host: string): Promise<CachedTenant | null> {
  return tenantCache.get(host, async () => {
    const row = await basePrisma.storeTenant.findFirst({
      where: { OR: [{ subdomain: host }, { customDomain: host }] },
      select: { id: true, slug: true, name: true, status: true },
    });
    return row ?? null;
  });
}

export const resolveTenant: RequestHandler = async (req, res, next) => {
  // Control-plane & health routes manage tenants/platform globally.
  if (req.path.startsWith("/health") || req.path.startsWith("/v1/platform")) {
    req.ctx.tenant = { id: DEFAULT_TENANT_ID, slug: DEFAULT_TENANT_ID, name: "Default" };
    return tenantStorage.run({ tenantId: DEFAULT_TENANT_ID }, () => next());
  }

  const host = extractTenantHost(req);
  if (isRootPlatformHost(host)) {
    req.ctx.tenant = { id: DEFAULT_TENANT_ID, slug: DEFAULT_TENANT_ID, name: "Default" };
    return tenantStorage.run({ tenantId: DEFAULT_TENANT_ID }, () => next());
  }

  const tenant = await lookupTenantByHost(host!);
  if (!tenant) {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "Store not found" } });
    return;
  }
  if (tenant.status === "SUSPENDED") {
    res.status(403).json({ error: { code: "FORBIDDEN", message: "This store is currently suspended" } });
    return;
  }

  req.ctx.tenant = { id: tenant.id, slug: tenant.slug, name: tenant.name };
  return tenantStorage.run({ tenantId: tenant.id }, () => next());
};
