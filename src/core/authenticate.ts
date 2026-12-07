import type { RequestHandler } from "express";
import { basePrisma, currentTenantId, DEFAULT_TENANT_ID, PLATFORM_TENANT_ID, prisma } from "../lib/prisma.js";
import type { Actor } from "./actor.js";
import { TtlCache } from "./cache.js";
import { sha256 } from "./crypto.js";
import { DomainError } from "./errors.js";
import { verifyToken } from "./tokens.js";
import { sessionTokenFromCookies } from "./session-cookies.js";

type RoleRow = { id: string; name: string; audience: "STAFF" | "STOREFRONT"; permissions: string[] };

// Role → permissions lookups happen on every authenticated request; roles are cached
// and cleared on `role.updated` so an Owner's edit applies without a deploy (spec §4.1).
export const roleCache = new TtlCache<Map<string, RoleRow>>(60_000);

export async function rolesByName(): Promise<Map<string, RoleRow>> {
  const tenantId = currentTenantId();
  return roleCache.get(tenantId, async () => {
    const roles = await prisma.role.findMany({ select: { id: true, name: true, audience: true, permissions: true } });
    const map = new Map(roles.map((r) => [r.name, r]));
    if (tenantId === DEFAULT_TENANT_ID) {
      const platformRoles = await basePrisma.role.findMany({
        where: { tenantId: PLATFORM_TENANT_ID },
        select: { id: true, name: true, audience: true, permissions: true },
      });
      for (const r of platformRoles) map.set(r.name, r);
    }
    return map;
  });
}

export async function permissionsFor(roleNames: string[], audience: RoleRow["audience"]): Promise<string[]> {
  const roles = await rolesByName();
  const perms = new Set<string>();
  for (const name of roleNames) {
    const role = roles.get(name);
    // a role of the other audience never grants anything (spec §4.2)
    if (role && role.audience === audience) role.permissions.forEach((p) => perms.add(p));
  }
  return [...perms];
}

// Short-lived principal cache: status changes (disable, archive) apply within 30s,
// and the access token itself expires within minutes.
const principalCache = new TtlCache<{ found?: boolean; allowed?: boolean; active: boolean; roles: string[]; groupId: string | null }>(30_000);

export function forgetPrincipal(type: "customer" | "admin", id: string) {
  principalCache.delete(`${currentTenantId()}:${type}:${id}`);
  principalCache.delete(`${DEFAULT_TENANT_ID}:${type}:${id}`);
}

async function loadCustomer(id: string) {
  const tenantId = currentTenantId();
  return principalCache.get(`${tenantId}:customer:${id}`, async () => {
    const c = await prisma.customer.findUnique({
      where: { id },
      select: { archivedAt: true, groupId: true, roles: { select: { role: { select: { name: true } } } } },
    });
    return { active: !!c && !c.archivedAt, roles: c?.roles.map((r) => r.role.name) ?? [], groupId: c?.groupId ?? null };
  });
}

async function loadAdmin(id: string) {
  const tenantId = currentTenantId();
  return principalCache.get(`${tenantId}:admin:${id}`, async () => {
    const u = await basePrisma.adminUser.findUnique({
      where: { id },
      select: { tenantId: true, status: true, roles: { select: { role: { select: { name: true } } } } },
    });
    if (!u) return { found: false, allowed: false, active: false, roles: [] as string[], groupId: null };
    const allowed = u.tenantId === tenantId || (tenantId === DEFAULT_TENANT_ID && u.tenantId === PLATFORM_TENANT_ID);
    return {
      found: true,
      allowed,
      active: u.status === "ACTIVE",
      roles: allowed ? u.roles.map((r) => r.role.name) : [],
      groupId: null,
    };
  });
}

async function actorFromApiKey(raw: string): Promise<Actor> {
  const key = await prisma.apiKey.findUnique({ where: { keyHash: sha256(raw) } });
  if (!key || key.revokedAt || (key.expiresAt && key.expiresAt < new Date())) {
    throw new DomainError("UNAUTHENTICATED", "Invalid API key");
  }
  // best effort; not worth failing the request over
  void prisma.apiKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } }).catch(() => {});
  return { type: "apiKey", id: key.id, permissions: key.scopes };
}

export async function actorFromToken(token: string): Promise<Actor> {
  if (token.startsWith("sk_")) return actorFromApiKey(token);

  const claims = await verifyToken(token, ["store", "guest", "admin"]);
  if (claims.aud === "guest") return { type: "guest", id: claims.sub };

  if (claims.aud === "store") {
    const c = await loadCustomer(claims.sub);
    if (!c.active) throw new DomainError("UNAUTHENTICATED", "Account no longer active");
    return {
      type: "customer",
      id: claims.sub,
      roles: c.roles,
      permissions: await permissionsFor(c.roles, "STOREFRONT"),
      groupId: c.groupId,
    };
  }

  const a = await loadAdmin(claims.sub);
  if (a.found === false || a.allowed === false) throw new DomainError("UNAUTHENTICATED", "Sign in to this store");
  if (!a.active) throw new DomainError("ACCOUNT_DISABLED", "Staff account disabled");
  return {
    type: "admin",
    id: claims.sub,
    roles: a.roles,
    permissions: await permissionsFor(a.roles, "STAFF"),
    ...(claims.imp ? { impersonating: claims.imp } : {}),
  };
}

// Session endpoints that work without (or replace) the current session: an expired access
// cookie must not stop someone from signing in, refreshing or signing out.
const SESSIONLESS = /^\/v1\/(admin|store)\/session\/(login|register|refresh|logout|guest|mfa\/verify)$/;

declare module "express-serve-static-core" {
  interface Request {
    // the actor came from a session cookie rather than an Authorization header (csrf.ts)
    authViaCookie?: boolean;
  }
}

// Spec §3.3 step 5. The token comes from the Authorization header, or for browser apps from the
// session cookie of the API area being called (ADR 0012). Missing token → anonymous; an invalid
// or expired token is an error, so the client knows to refresh rather than silently browsing as
// anonymous.
export const authenticate: RequestHandler = async (req, _res, next) => {
  const header = req.header("authorization");
  if (header?.startsWith("Bearer ")) {
    req.actor = await actorFromToken(header.slice(7).trim());
    return next();
  }
  if (SESSIONLESS.test(req.path)) return next();
  const cookie = sessionTokenFromCookies(req);
  if (cookie) {
    req.actor = await actorFromToken(cookie);
    req.authViaCookie = true;
  }
  next();
};
