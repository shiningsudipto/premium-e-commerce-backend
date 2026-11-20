import type { Request } from "express";
import { z } from "zod";
import { okResponse } from "../../contracts/common.js";
import { DomainError } from "../../core/errors.js";
import { ApiRouter } from "../../core/http.js";
import { clearSessionCookies, readCookie, SESSION_COOKIES, setGuestCookie, setMfaCookie, setSessionCookies } from "../../core/session-cookies.js";
import * as auth from "./auth.service.js";

// Cookie sessions for browser apps (ADR 0012). Same sign-in rules as /auth, but tokens go into
// httpOnly cookies set by the API instead of the response body, and the refresh and MFA step
// tokens are read back from those cookies. Writes from browsers are origin-checked (csrf.ts).

const client = (req: Request) => ({ userAgent: req.header("user-agent")?.slice(0, 300), ip: req.ip });

const signedIn = z.object({ status: z.literal("authenticated"), accessTokenExpiresAt: z.string() });
const code = z.string().regex(/^\d{6}$/);
const password = z.string().min(8).max(200);

function requireCookie(req: Request, name: string, message: string) {
  const value = readCookie(req, name);
  if (!value) throw new DomainError("UNAUTHENTICATED", message);
  return value;
}

// A refused refresh (expired, revoked or reused) also clears the cookies, so the browser stops
// presenting a dead session.
async function rotate<T>(res: Parameters<typeof clearSessionCookies>[0], audience: "admin" | "store", run: () => Promise<T>) {
  try {
    return await run();
  } catch (err) {
    if (err instanceof DomainError && ["UNAUTHENTICATED", "TOKEN_EXPIRED", "ACCOUNT_DISABLED"].includes(err.code)) {
      clearSessionCookies(res, audience, [SESSION_COOKIES.store.guest]);
    }
    throw err;
  }
}

// ── Staff: /v1/admin/session ─────────────────────────────────────────────────

export const adminSessionRouter = new ApiRouter("/v1/admin/session", "Admin session")
  .route({
    method: "post",
    path: "/login",
    summary: "Staff sign-in for browser apps: sets the session cookies, or the MFA step cookie",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    body: z.object({ email: z.email(), password: z.string().min(1) }),
    response: z.union([signedIn, z.object({ status: z.enum(["mfa_required", "mfa_enrollment_required"]) })]),
    handler: async ({ body, req, res }) => {
      const result = await auth.loginAdmin(body.email, body.password, client(req));
      if ("session" in result) {
        setSessionCookies(res, "admin", result.session);
        return { status: "authenticated" as const, accessTokenExpiresAt: result.session.accessTokenExpiresAt };
      }
      setMfaCookie(res, result.mfaToken);
      return { status: result.status };
    },
  })
  .route({
    method: "post",
    path: "/mfa/verify",
    summary: "Complete sign-in with a TOTP code (MFA step cookie from login)",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    body: z.object({ code }),
    response: signedIn,
    handler: async ({ body, req, res }) => {
      const mfaToken = requireCookie(req, SESSION_COOKIES.admin.mfa, "Sign in again to continue");
      const session = await auth.verifyAdminMfa(mfaToken, body.code, client(req));
      setSessionCookies(res, "admin", session);
      return { status: "authenticated" as const, accessTokenExpiresAt: session.accessTokenExpiresAt };
    },
  })
  .route({
    method: "post",
    path: "/mfa/enroll",
    summary: "Start TOTP enrollment (MFA step cookie from login, or the signed-in session)",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    body: z.object({}),
    response: z.object({ secret: z.string(), otpauthUrl: z.string() }),
    handler: async ({ req, actor }) => {
      const mfaToken = readCookie(req, SESSION_COOKIES.admin.mfa);
      if (!mfaToken && actor?.type !== "admin") throw new DomainError("UNAUTHENTICATED", "Sign in again to continue");
      return auth.startMfaEnrollment(mfaToken, actor);
    },
  })
  .route({
    method: "post",
    path: "/mfa/enroll/confirm",
    summary: "Confirm TOTP enrollment with a code; sets the session cookies",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    body: z.object({ code }),
    response: signedIn,
    handler: async ({ body, req, res, actor }) => {
      const mfaToken = readCookie(req, SESSION_COOKIES.admin.mfa);
      if (!mfaToken && actor?.type !== "admin") throw new DomainError("UNAUTHENTICATED", "Sign in again to continue");
      const session = await auth.confirmMfaEnrollment(mfaToken, actor, body.code, client(req));
      setSessionCookies(res, "admin", session);
      return { status: "authenticated" as const, accessTokenExpiresAt: session.accessTokenExpiresAt };
    },
  })
  .route({
    method: "post",
    path: "/refresh",
    summary: "Rotate the staff session from its refresh cookie (session end time is preserved)",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    response: signedIn,
    handler: ({ req, res }) =>
      rotate(res, "admin", async () => {
        const refreshToken = requireCookie(req, SESSION_COOKIES.admin.refresh, "No session");
        const session = await auth.refreshAdmin(refreshToken, client(req));
        setSessionCookies(res, "admin", session);
        return { status: "authenticated" as const, accessTokenExpiresAt: session.accessTokenExpiresAt };
      }),
  })
  .route({
    method: "post",
    path: "/logout",
    summary: "Revoke the staff session and clear its cookies",
    auth: "public",
    status: 200,
    response: okResponse,
    handler: async ({ req, res }) => {
      const refreshToken = readCookie(req, SESSION_COOKIES.admin.refresh);
      if (refreshToken) await auth.revokeRefreshToken(refreshToken);
      clearSessionCookies(res, "admin");
      return { ok: true as const };
    },
  });

// ── Shoppers: /v1/store/session ──────────────────────────────────────────────

const customerSignedIn = signedIn.extend({ customerId: z.string() });

export const storeSessionRouter = new ApiRouter("/v1/store/session", "Store session")
  .route({
    method: "post",
    path: "/guest",
    summary: "Start a guest session (cookie) for cart and guest checkout",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    response: z.object({ guestId: z.string(), expiresAt: z.string() }),
    handler: async ({ res }) => {
      const guest = await auth.issueGuestToken();
      setGuestCookie(res, guest.guestToken, guest.expiresAt);
      return { guestId: guest.guestId, expiresAt: guest.expiresAt };
    },
  })
  .route({
    method: "post",
    path: "/register",
    summary: "Create a customer account and sign in (cookies)",
    auth: "public",
    rateLimit: "auth",
    body: z.object({
      email: z.email(),
      password,
      firstName: z.string().max(100).optional(),
      lastName: z.string().max(100).optional(),
      acceptsMarketing: z.boolean().optional(),
    }),
    response: customerSignedIn,
    handler: async ({ body, req, res }) => {
      const result = await auth.registerCustomer(body, client(req), req.ctx.locale);
      setSessionCookies(res, "store", result.session);
      return { status: "authenticated" as const, customerId: result.customerId, accessTokenExpiresAt: result.session.accessTokenExpiresAt };
    },
  })
  .route({
    method: "post",
    path: "/login",
    summary: "Customer sign-in (cookies)",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    body: z.object({ email: z.email(), password: z.string().min(1) }),
    response: customerSignedIn,
    handler: async ({ body, req, res }) => {
      const result = await auth.loginCustomer(body.email, body.password, client(req));
      setSessionCookies(res, "store", result.session);
      return { status: "authenticated" as const, customerId: result.customerId, accessTokenExpiresAt: result.session.accessTokenExpiresAt };
    },
  })
  .route({
    method: "post",
    path: "/refresh",
    summary: "Rotate the customer session from its refresh cookie",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    response: signedIn,
    handler: ({ req, res }) =>
      rotate(res, "store", async () => {
        const refreshToken = requireCookie(req, SESSION_COOKIES.store.refresh, "No session");
        const session = await auth.refreshCustomer(refreshToken, client(req));
        setSessionCookies(res, "store", session);
        return { status: "authenticated" as const, accessTokenExpiresAt: session.accessTokenExpiresAt };
      }),
  })
  .route({
    method: "post",
    path: "/logout",
    summary: "Revoke the customer session and clear its cookies (the guest cart cookie stays)",
    auth: "public",
    status: 200,
    response: okResponse,
    handler: async ({ req, res }) => {
      const refreshToken = readCookie(req, SESSION_COOKIES.store.refresh);
      if (refreshToken) await auth.revokeRefreshToken(refreshToken);
      clearSessionCookies(res, "store", [SESSION_COOKIES.store.guest]);
      return { ok: true as const };
    },
  });
