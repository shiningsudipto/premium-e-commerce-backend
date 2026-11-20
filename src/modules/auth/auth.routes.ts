import type { Request } from "express";
import { z } from "zod";
import { ApiRouter } from "../../core/http.js";
import { okResponse } from "../../contracts/common.js";
import * as auth from "./auth.service.js";

const client = (req: Request) => ({ userAgent: req.header("user-agent")?.slice(0, 300), ip: req.ip });

const password = z.string().min(8).max(200);

const session = z.object({
  accessToken: z.string(),
  accessTokenExpiresAt: z.string(),
  refreshToken: z.string(),
  refreshTokenExpiresAt: z.string(),
});

// ── Storefront: /v1/store/auth ───────────────────────────────────────────────
// Tokens are returned in the body, for API clients. Browser apps use /v1/store/session instead,
// where the API keeps them in httpOnly cookies (ADR 0012).

export const storeAuthRouter = new ApiRouter("/v1/store/auth", "Store auth")
  .route({
    method: "post",
    path: "/guest",
    summary: "Issue an anonymous guest token (cart and guest checkout)",
    auth: "public",
    rateLimit: "auth",
    response: z.object({ guestToken: z.string(), guestId: z.string(), expiresAt: z.string() }),
    handler: () => auth.issueGuestToken(),
  })
  .route({
    method: "post",
    path: "/register",
    summary: "Create a customer account",
    auth: "public",
    rateLimit: "auth",
    body: z.object({
      email: z.email(),
      password,
      firstName: z.string().max(100).optional(),
      lastName: z.string().max(100).optional(),
      acceptsMarketing: z.boolean().optional(),
    }),
    response: z.object({ customerId: z.string(), session }),
    handler: ({ body, req }) => auth.registerCustomer(body, client(req), req.ctx.locale),
  })
  .route({
    method: "post",
    path: "/login",
    summary: "Sign in with email and password",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    body: z.object({ email: z.email(), password: z.string().min(1) }),
    response: z.object({ customerId: z.string(), session }),
    handler: ({ body, req }) => auth.loginCustomer(body.email, body.password, client(req)),
  })
  .route({
    method: "post",
    path: "/refresh",
    summary: "Rotate the refresh token and get a new access token",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    body: z.object({ refreshToken: z.string().min(1) }),
    response: session,
    handler: ({ body, req }) => auth.refreshCustomer(body.refreshToken, client(req)),
  })
  .route({
    method: "post",
    path: "/logout",
    summary: "Revoke the session's refresh token family",
    auth: "public",
    status: 200,
    body: z.object({ refreshToken: z.string().min(1) }),
    response: okResponse,
    handler: async ({ body }) => {
      await auth.revokeRefreshToken(body.refreshToken);
      return { ok: true as const };
    },
  })
  .route({
    method: "post",
    path: "/password-reset",
    summary: "Email a password reset link (always succeeds)",
    auth: "public",
    rateLimit: "auth",
    status: 202,
    body: z.object({ email: z.email() }),
    response: okResponse,
    handler: async ({ body, req }) => {
      await auth.requestPasswordReset(body.email, { locale: req.ctx.locale, marketId: req.ctx.market?.id });
      return { ok: true as const };
    },
  })
  .route({
    method: "post",
    path: "/password-reset/confirm",
    summary: "Set a new password using a reset token",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    body: z.object({ token: z.string().min(1), password }),
    response: okResponse,
    handler: async ({ body }) => {
      await auth.resetPassword(body.token, body.password);
      return { ok: true as const };
    },
  })
  .route({
    method: "post",
    path: "/password",
    summary: "Change password (signed in)",
    auth: "customer",
    rateLimit: "auth",
    status: 200,
    body: z.object({ currentPassword: z.string().min(1), newPassword: password }),
    response: okResponse,
    handler: async ({ body, actor }) => {
      await auth.changeCustomerPassword(actor!.id!, body.currentPassword, body.newPassword);
      return { ok: true as const };
    },
  })
  .route({
    method: "get",
    path: "/me",
    summary: "Current shopper identity, roles and permissions",
    auth: "shopper",
    response: z.object({
      type: z.enum(["guest", "customer"]),
      id: z.string(),
      roles: z.array(z.string()),
      permissions: z.array(z.string()),
    }),
    handler: ({ actor }) =>
      actor!.type === "customer"
        ? { type: "customer" as const, id: actor!.id, roles: actor!.roles, permissions: actor!.permissions }
        : { type: "guest" as const, id: actor!.id!, roles: [], permissions: [] },
  });

// ── Admin: /v1/admin/auth ────────────────────────────────────────────────────

const mfaChallenge = z.object({ status: z.enum(["mfa_required", "mfa_enrollment_required"]), mfaToken: z.string() });

export const adminAuthRouter = new ApiRouter("/v1/admin/auth", "Admin auth")
  .route({
    method: "post",
    path: "/login",
    summary: "Staff sign-in; returns a session or an MFA challenge",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    body: z.object({ email: z.email(), password: z.string().min(1) }),
    response: z.union([z.object({ status: z.literal("authenticated"), session }), mfaChallenge]),
    handler: ({ body, req }) => auth.loginAdmin(body.email, body.password, client(req)),
  })
  .route({
    method: "post",
    path: "/mfa/verify",
    summary: "Complete sign-in with a TOTP code",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    body: z.object({ mfaToken: z.string().min(1), code: z.string().regex(/^\d{6}$/) }),
    response: session,
    handler: ({ body, req }) => auth.verifyAdminMfa(body.mfaToken, body.code, client(req)),
  })
  .route({
    method: "post",
    path: "/mfa/enroll",
    summary: "Start TOTP enrollment (challenge token from login, or signed in)",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    body: z.object({ mfaToken: z.string().optional() }),
    response: z.object({ secret: z.string(), otpauthUrl: z.string() }),
    handler: ({ body, actor }) => auth.startMfaEnrollment(body.mfaToken, actor),
  })
  .route({
    method: "post",
    path: "/mfa/enroll/confirm",
    summary: "Confirm TOTP enrollment with a code; returns a session",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    body: z.object({ mfaToken: z.string().optional(), code: z.string().regex(/^\d{6}$/) }),
    response: session,
    handler: ({ body, actor, req }) => auth.confirmMfaEnrollment(body.mfaToken, actor, body.code, client(req)),
  })
  .route({
    method: "post",
    path: "/refresh",
    summary: "Rotate the refresh token (session end time is preserved)",
    auth: "public",
    rateLimit: "auth",
    status: 200,
    body: z.object({ refreshToken: z.string().min(1) }),
    response: session,
    handler: ({ body, req }) => auth.refreshAdmin(body.refreshToken, client(req)),
  })
  .route({
    method: "post",
    path: "/logout",
    summary: "Revoke the session",
    auth: "public",
    status: 200,
    body: z.object({ refreshToken: z.string().min(1) }),
    response: okResponse,
    handler: async ({ body }) => {
      await auth.revokeRefreshToken(body.refreshToken);
      return { ok: true as const };
    },
  })
  .route({
    method: "get",
    path: "/me",
    summary: "Signed-in staff user with roles and permissions (for UI gating)",
    auth: "admin",
    response: z.object({
      id: z.string(),
      email: z.string(),
      name: z.string().nullable(),
      mfaEnabled: z.boolean(),
      roles: z.array(z.string()),
      permissions: z.array(z.string()),
    }),
    handler: ({ actor }) => auth.adminProfile(actor!.id!),
  });
