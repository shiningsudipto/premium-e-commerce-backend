# 0012 — Browser apps call the API directly, with session cookies set by the API

Supersedes the BFF part of [0002](0002-auth-transport-bff.md). The token model (lifetimes, rotation, reuse detection, MFA) is unchanged.

**Context.** The web app (`premium-ec`, storefront and `/admin`) proxied every browser call through Next.js route handlers, which held the tokens in httpOnly cookies. The product owner wants no API layer in the frontend: the admin uses RTK Query hooks generated from `openapi.json` and calls the API directly.

**Decision.** The API owns browser sessions, which is the shared-parent-domain option of D11.

- `POST /v1/admin/session/{login, mfa/verify, mfa/enroll, mfa/enroll/confirm, refresh, logout}` and `POST /v1/store/session/{guest, register, login, refresh, logout}` apply the same rules as `/auth`. Tokens go into httpOnly cookies instead of the response body. The admin uses `pa_at`, `pa_rt`, and `pa_mfa` between password and code; shoppers use `pe_at`, `pe_rt` and `pe_guest`.
- The refresh and MFA step tokens are read back from those cookies. A refused refresh clears them.
- Cookie settings:
  - `SameSite=Lax` and `Path=/`.
  - `Secure` in production.
  - `Domain` from `COOKIE_DOMAIN`, so `api.example.com` and `www.example.com` share them. Leave it unset when the API and web app share a host; locally, `localhost` cookies span ports.
- `authenticate()` takes the token from `Authorization` first. Without that header, it takes the session cookie of the API area being called: `/v1/admin/*` reads `pa_at`; `/v1/store/*` and `/v1/affiliate/*` read `pe_at`, then `pe_guest`. Session endpoints that start or replace a session ignore a stale access cookie.
- **CSRF.** A write authenticated by a cookie, and any call to a `/session` endpoint, is refused when the request carries an `Origin` header that isn't listed in `CORS_ORIGINS`. Browsers always send `Origin` on such requests. Server-to-server callers (the web app's proxy) send none. CORS allows credentials only for `CORS_ORIGINS`.
- The web app keeps two server-side jobs:
  - `proxy.ts` refreshes an expired session before rendering. It calls `/session/refresh` with the browser's cookies and passes the API's `Set-Cookie` headers on.
  - Server Actions start a guest session the same way.
- `/api/revalidate` stays: it is how the worker clears Next.js's cache, not an API for browsers.

**Consequences.**

- Deployments put the API and web app on the same site (sibling subdomains) and set `COOKIE_DOMAIN` and `CORS_ORIGINS`.
- API clients (integrations, mobile, tests) keep using `/auth` and `Authorization: Bearer`.
- Concurrent refreshes from one browser are deduplicated in RTK Query's base query and in `proxy.ts`. Reuse detection still applies if two tabs refresh at the same moment, which signs that browser out.
