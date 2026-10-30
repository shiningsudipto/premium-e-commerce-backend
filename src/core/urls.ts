import { isProduction } from "../config/env.js";
import { DomainError } from "./errors.js";

// Staff-entered callback URLs (webhooks, workflow calls) must be public HTTPS endpoints, so the
// server can't be pointed at internal services. Plain http to localhost is allowed in development.
export function assertCallbackUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new DomainError("VALIDATION_FAILED", "Not a valid URL");
  }
  const host = url.hostname.toLowerCase();
  const local = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (!isProduction && local && (url.protocol === "http:" || url.protocol === "https:")) return url;
  if (url.protocol !== "https:") throw new DomainError("VALIDATION_FAILED", "Callback URLs must use https");
  const privateHost =
    local ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^(fc|fd)[0-9a-f]{2}:/.test(host);
  if (privateHost) throw new DomainError("VALIDATION_FAILED", "Callback URLs can't point at private or local addresses");
  return url;
}
