import type { CookieOptions, Request, Response } from "express";
import { env, isProduction } from "../config/env.js";
import { DomainError } from "./errors.js";

// Session cookies for browser apps (ADR 0012). The API sets them on its /session endpoints and
// reads them in authenticate(), so tokens never reach browser JavaScript. Non-browser clients
// keep using the /auth endpoints and an Authorization header.

export const SESSION_COOKIES = {
  admin: { access: "pa_at", refresh: "pa_rt", mfa: "pa_mfa" },
  store: { access: "pe_at", refresh: "pe_rt", guest: "pe_guest" },
} as const;

export type SessionAudience = keyof typeof SESSION_COOKIES;

export type SessionTokens = {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
};

// The access cookie expires a little before the token, so a request never carries a token that
// dies on the way; the client refreshes up front instead.
const EARLY_EXPIRY_MS = 30_000;
const MFA_STEP_MS = 10 * 60_000;

const base = (): CookieOptions => ({
  httpOnly: true,
  secure: isProduction,
  // Lax: sent on same-site requests (web app → API on a sibling subdomain) and top-level
  // navigations, never on cross-site subrequests. Writes are also origin-checked (csrf.ts).
  sameSite: "lax",
  path: "/",
  ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
});

const until = (iso: string, early = 0) => new Date(new Date(iso).getTime() - early);

export function setSessionCookies(res: Response, audience: SessionAudience, tokens: SessionTokens) {
  const names = SESSION_COOKIES[audience];
  res.cookie(names.access, tokens.accessToken, { ...base(), expires: until(tokens.accessTokenExpiresAt, EARLY_EXPIRY_MS) });
  res.cookie(names.refresh, tokens.refreshToken, { ...base(), expires: until(tokens.refreshTokenExpiresAt) });
  if (audience === "admin") res.clearCookie(SESSION_COOKIES.admin.mfa, base());
}

// `keep` names cookies that outlive the session, e.g. the shopper's guest cart on sign-out.
export function clearSessionCookies(res: Response, audience: SessionAudience, keep: string[] = []) {
  for (const name of Object.values(SESSION_COOKIES[audience])) {
    if (!keep.includes(name)) res.clearCookie(name, base());
  }
}

export function setMfaCookie(res: Response, mfaToken: string) {
  res.cookie(SESSION_COOKIES.admin.mfa, mfaToken, { ...base(), maxAge: MFA_STEP_MS });
}

export function setGuestCookie(res: Response, guestToken: string, expiresAt: string) {
  res.cookie(SESSION_COOKIES.store.guest, guestToken, { ...base(), expires: until(expiresAt) });
}

export function readCookie(req: Request, name: string): string | undefined {
  const value = (req.cookies as Record<string, unknown> | undefined)?.[name];
  return typeof value === "string" && value ? value : undefined;
}

// Which session a request's cookies belong to, by the API area it calls. Admin APIs only accept
// the staff session; storefront and affiliate APIs the shopper's (customer, else guest).
// A customer whose access cookie has expired still holds the refresh cookie (and usually the guest
// one, kept across sign-in): falling back to the guest token would quietly act on the guest cart,
// so that case is reported as expired and the browser refreshes the session first.
export function sessionTokenFromCookies(req: Request): string | undefined {
  const path = req.path;
  if (path.startsWith("/v1/admin/") || path.startsWith("/v1/platform/")) {
    return readCookie(req, SESSION_COOKIES.admin.access);
  }
  if (path.startsWith("/v1/store/") || path.startsWith("/v1/affiliate/")) {
    const access = readCookie(req, SESSION_COOKIES.store.access);
    if (access) return access;
    if (readCookie(req, SESSION_COOKIES.store.refresh)) {
      throw new DomainError("TOKEN_EXPIRED", "Access token expired");
    }
    return readCookie(req, SESSION_COOKIES.store.guest);
  }
  return undefined;
}
