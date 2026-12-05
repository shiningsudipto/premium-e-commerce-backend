import type { RequestHandler } from "express";
import { env, isProduction } from "../config/env.js";
import { DomainError } from "./errors.js";
import { isDomainOrigin } from "../modules/domains/domains.service.js";

// Cookie sessions ride along on every request the browser makes, so a write authenticated by a
// cookie (or any call to a /session endpoint) must come from one of our own web origins. Browsers
// always send Origin on cross-origin and on non-GET requests; server-to-server callers (the web
// app's proxy refreshing a session) send none and aren't browsers, so they pass.

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const SESSION_PATH = /^\/v1\/(admin|store)\/session\//;

function matchesOriginPattern(origin: string, pattern: string): boolean {
  if (pattern === origin) return true;
  // Support wildcard subdomain entries like "https://*.premiumecom.shop"
  const wildcard = /^(https?:\/\/)\*\.([a-z0-9.-]+(?::\d+)?)$/i.exec(pattern);
  if (!wildcard) return false;
  const [, proto, baseHost] = wildcard;
  if (!origin.startsWith(proto!)) return false;
  const host = origin.slice(proto!.length);
  const suffix = `.${baseHost!.toLowerCase()}`;
  const lower = host.toLowerCase();
  if (!lower.endsWith(suffix)) return false;
  const label = lower.slice(0, lower.length - suffix.length);
  return /^[a-z0-9-]+$/.test(label);
}

export function isAllowedOrigin(origin: string): boolean {
  // the store's own addresses (platform subdomain, connected domains) are always its origins
  if (isDomainOrigin(origin)) return true;
  if (env.PLATFORM_DOMAIN) {
    const base = env.PLATFORM_DOMAIN.toLowerCase();
    if (origin.toLowerCase() === `https://${base}` || matchesOriginPattern(origin, `https://*.${base}`)) {
      return true;
    }
    if (!isProduction && (origin.toLowerCase() === `http://${base}` || matchesOriginPattern(origin, `http://*.${base}`))) {
      return true;
    }
  }
  if (env.CORS_ORIGINS.length) return env.CORS_ORIGINS.some((p) => matchesOriginPattern(origin, p));
  // no list configured: any origin in development, none in production
  return !isProduction;
}

export const requireAllowedOrigin: RequestHandler = (req, _res, next) => {
  if (SAFE_METHODS.has(req.method)) return next();
  const usesCookies = req.authViaCookie === true || SESSION_PATH.test(req.path);
  const origin = req.header("origin");
  if (usesCookies && origin && !isAllowedOrigin(origin)) {
    return next(new DomainError("FORBIDDEN", "Cross-site request blocked"));
  }
  next();
};
