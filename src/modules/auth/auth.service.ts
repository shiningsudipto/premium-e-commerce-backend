import { randomUUID } from "node:crypto";
import { generateSecret, generateURI, verify as verifyTotp } from "otplib";
import { env } from "../../config/env.js";
import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { forgetPrincipal, permissionsFor } from "../../core/authenticate.js";
import { decryptSecret, encryptSecret, hashPassword, randomToken, sha256, verifyPassword } from "../../core/crypto.js";
import { DomainError } from "../../core/errors.js";
import { enqueue, queueNames } from "../../core/queue.js";
import { signToken, verifyToken } from "../../core/tokens.js";
import { writeEvent } from "../../core/outbox.js";
import { SYSTEM_ROLE } from "../../core/permissions.js";
import type { TokenAudience } from "../../generated/prisma/enums.js";
import { basePrisma, currentTenantId, DEFAULT_TENANT_ID, PLATFORM_TENANT_ID, prisma } from "../../lib/prisma.js";
import { storefrontUrl } from "../notifications/notifications.service.js";

export type Session = {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
};

type ClientInfo = { userAgent?: string; ip?: string };

// argon2 verification on a dummy hash keeps response time the same for unknown emails.
const DUMMY_HASH = await hashPassword(randomToken());

async function issueRefreshToken(audience: TokenAudience, subjectId: string, ttlMs: number, client: ClientInfo, familyId: string = randomUUID()) {
  const raw = randomToken(48);
  const expiresAt = new Date(Date.now() + ttlMs);
  const row = await prisma.refreshToken.create({
    data: { tokenHash: sha256(raw), familyId, audience, subjectId, expiresAt, userAgent: client.userAgent, ip: client.ip },
  });
  return { raw, expiresAt, row };
}

async function customerSession(customerId: string, roles: string[], client: ClientInfo, familyId?: string): Promise<Session> {
  const accessToken = await signToken({ sub: customerId, aud: "store", roles }, env.CUSTOMER_ACCESS_TTL_SECONDS);
  const refresh = await issueRefreshToken("CUSTOMER", customerId, env.CUSTOMER_REFRESH_TTL_DAYS * 86400_000, client, familyId);
  return {
    accessToken,
    accessTokenExpiresAt: new Date(Date.now() + env.CUSTOMER_ACCESS_TTL_SECONDS * 1000).toISOString(),
    refreshToken: refresh.raw,
    refreshTokenExpiresAt: refresh.expiresAt.toISOString(),
  };
}

// Admin session lifetime is the shortest of the user's roles (spec §4.6), capped by env.
async function adminSession(userId: string, client: ClientInfo, familyId?: string, sessionEndsAt?: Date): Promise<Session> {
  const user = await prisma.adminUser.findUniqueOrThrow({
    where: { id: userId },
    select: { roles: { select: { role: { select: { name: true, sessionTtlMinutes: true } } } } },
  });
  const roles = user.roles.map((r) => r.role.name);
  const ttlMinutes = Math.min(env.ADMIN_SESSION_TTL_MINUTES, ...user.roles.map((r) => r.role.sessionTtlMinutes ?? Number.POSITIVE_INFINITY));
  // rotation keeps the original session end so refreshing can't extend a session forever
  const endsAt = sessionEndsAt ?? new Date(Date.now() + ttlMinutes * 60_000);
  const accessTtl = Math.max(1, Math.min(env.ADMIN_ACCESS_TTL_SECONDS, Math.floor((endsAt.getTime() - Date.now()) / 1000)));
  const accessToken = await signToken({ sub: userId, aud: "admin", roles }, accessTtl);
  const refresh = await issueRefreshToken("ADMIN", userId, endsAt.getTime() - Date.now(), client, familyId);
  return {
    accessToken,
    accessTokenExpiresAt: new Date(Date.now() + accessTtl * 1000).toISOString(),
    refreshToken: refresh.raw,
    refreshTokenExpiresAt: refresh.expiresAt.toISOString(),
  };
}

// Rotation with reuse detection (spec §3.4): presenting an already-rotated token means it
// leaked, so the whole family is revoked.
async function rotate(raw: string, audience: TokenAudience) {
  const token = await prisma.refreshToken.findUnique({ where: { tokenHash: sha256(raw) } });
  if (!token || token.audience !== audience) throw new DomainError("UNAUTHENTICATED", "Invalid refresh token");
  if (token.revokedAt) {
    if (token.replacedById) {
      await prisma.refreshToken.updateMany({ where: { familyId: token.familyId, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    throw new DomainError("UNAUTHENTICATED", "Refresh token already used");
  }
  if (token.expiresAt < new Date()) throw new DomainError("TOKEN_EXPIRED", "Session expired");
  // claim the token atomically so two concurrent refreshes can't both succeed
  const claimed = await prisma.refreshToken.updateMany({ where: { id: token.id, revokedAt: null }, data: { revokedAt: new Date() } });
  if (claimed.count === 0) throw new DomainError("UNAUTHENTICATED", "Refresh token already used");
  return token;
}

async function linkReplacement(oldId: string, newRaw: string) {
  const replacement = await prisma.refreshToken.findUnique({ where: { tokenHash: sha256(newRaw) }, select: { id: true } });
  await prisma.refreshToken.update({ where: { id: oldId }, data: { replacedById: replacement?.id } });
}

export async function revokeRefreshToken(raw: string) {
  const token = await prisma.refreshToken.findUnique({ where: { tokenHash: sha256(raw) } });
  if (token) {
    await prisma.refreshToken.updateMany({ where: { familyId: token.familyId, revokedAt: null }, data: { revokedAt: new Date() } });
  }
}

// ── Customers ────────────────────────────────────────────────────────────────

export async function issueGuestToken() {
  const guestId = `g_${randomToken(16)}`;
  const ttl = env.GUEST_TTL_DAYS * 86400;
  return {
    guestToken: await signToken({ sub: guestId, aud: "guest" }, ttl),
    guestId,
    expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
  };
}

export async function registerCustomer(
  input: { email: string; password: string; firstName?: string; lastName?: string; acceptsMarketing?: boolean },
  client: ClientInfo,
  // the storefront language at sign-up, so the welcome email is in it
  locale?: string,
) {
  const email = input.email.toLowerCase();
  const passwordHash = await hashPassword(input.password);
  const customerRole = await prisma.role.findUniqueOrThrow({
    where: { tenantId_name: { tenantId: currentTenantId(), name: SYSTEM_ROLE.customer } },
  });

  const customer = await prisma.$transaction(async (tx) => {
    const existing = await tx.customer.findUnique({ where: { tenantId_email: { tenantId: currentTenantId(), email } } });
    if (existing?.passwordHash) throw new DomainError("ALREADY_EXISTS", "An account with this email already exists");
    // a guest who checked out earlier has a password-less record: claim it
    const row = existing
      ? await tx.customer.update({
          where: { id: existing.id },
          data: { passwordHash, firstName: input.firstName ?? existing.firstName, lastName: input.lastName ?? existing.lastName },
        })
      : await tx.customer.create({
          data: {
            email,
            passwordHash,
            firstName: input.firstName,
            lastName: input.lastName,
            acceptsMarketing: input.acceptsMarketing ?? false,
          },
        });
    await tx.customerRole.upsert({
      where: { customerId_roleId: { customerId: row.id, roleId: customerRole.id } },
      create: { customerId: row.id, roleId: customerRole.id },
      update: {},
    });
    await writeEvent(tx, "customer.created", { customerId: row.id, email, locale: locale ?? null }, { type: "customer", id: row.id });
    return row;
  });

  return { customerId: customer.id, session: await customerSession(customer.id, [SYSTEM_ROLE.customer], client) };
}

export async function loginCustomer(email: string, password: string, client: ClientInfo) {
  const customer = await prisma.customer.findUnique({
    where: { tenantId_email: { tenantId: currentTenantId(), email: email.toLowerCase() } },
    select: { id: true, passwordHash: true, archivedAt: true, roles: { select: { role: { select: { name: true } } } } },
  });
  const ok = await verifyPassword(customer?.passwordHash ?? DUMMY_HASH, password);
  if (!customer || !customer.passwordHash || !ok || customer.archivedAt) {
    throw new DomainError("INVALID_CREDENTIALS", "Email or password is incorrect");
  }
  return {
    customerId: customer.id,
    session: await customerSession(
      customer.id,
      customer.roles.map((r) => r.role.name),
      client,
    ),
  };
}

export async function refreshCustomer(raw: string, client: ClientInfo): Promise<Session> {
  const old = await rotate(raw, "CUSTOMER");
  const customer = await prisma.customer.findUnique({
    where: { id: old.subjectId },
    select: { archivedAt: true, roles: { select: { role: { select: { name: true } } } } },
  });
  if (!customer || customer.archivedAt) throw new DomainError("UNAUTHENTICATED", "Account no longer active");
  const session = await customerSession(
    old.subjectId,
    customer.roles.map((r) => r.role.name),
    client,
    old.familyId,
  );
  await linkReplacement(old.id, session.refreshToken);
  return session;
}

export async function requestPasswordReset(email: string, where: { locale?: string; marketId?: string } = {}) {
  const customer = await prisma.customer.findUnique({
    where: { tenantId_email: { tenantId: currentTenantId(), email: email.toLowerCase() } },
  });
  // same response whether or not the account exists
  if (!customer || customer.archivedAt) return;
  const raw = randomToken(32);
  await prisma.passwordResetToken.create({
    data: { customerId: customer.id, tokenHash: sha256(raw), expiresAt: new Date(Date.now() + 60 * 60_000) },
  });
  // Sent through the queue rather than the outbox so the raw token isn't kept in event history.
  await enqueue(queueNames.sendEmail, {
    templateKey: "account.password_reset",
    to: customer.email,
    locale: where.locale ?? null,
    data: {
      resetUrl: await storefrontUrl(`/account/reset-password?token=${raw}`, { locale: where.locale, marketId: where.marketId }),
      firstName: customer.firstName,
    },
  });
}

export async function resetPassword(rawToken: string, newPassword: string) {
  const token = await prisma.passwordResetToken.findUnique({ where: { tokenHash: sha256(rawToken) } });
  if (!token || token.usedAt || token.expiresAt < new Date()) throw new DomainError("BAD_REQUEST", "Reset link is invalid or expired");
  const passwordHash = await hashPassword(newPassword);
  await prisma.$transaction([
    prisma.passwordResetToken.update({ where: { id: token.id }, data: { usedAt: new Date() } }),
    prisma.customer.update({ where: { id: token.customerId }, data: { passwordHash } }),
    // sign out everywhere
    prisma.refreshToken.updateMany({
      where: { audience: "CUSTOMER", subjectId: token.customerId, revokedAt: null },
      data: { revokedAt: new Date() },
    }),
  ]);
}

export async function changeCustomerPassword(customerId: string, current: string, next: string) {
  const customer = await prisma.customer.findUniqueOrThrow({ where: { id: customerId } });
  if (!customer.passwordHash || !(await verifyPassword(customer.passwordHash, current))) {
    throw new DomainError("INVALID_CREDENTIALS", "Current password is incorrect");
  }
  await prisma.customer.update({ where: { id: customerId }, data: { passwordHash: await hashPassword(next) } });
}

// ── Staff ────────────────────────────────────────────────────────────────────

export type AdminLoginResult = { status: "authenticated"; session: Session } | { status: "mfa_required" | "mfa_enrollment_required"; mfaToken: string };

const MFA_TOKEN_TTL = 5 * 60;

export async function loginAdmin(email: string, password: string, client: ClientInfo): Promise<AdminLoginResult> {
  const normalized = email.toLowerCase();
  const tenantId = currentTenantId();
  let user = await basePrisma.adminUser.findUnique({
    where: { tenantId_email: { tenantId, email: normalized } },
    include: { roles: { include: { role: true } } },
  });
  if (!user && tenantId === DEFAULT_TENANT_ID) {
    user = await basePrisma.adminUser.findUnique({
      where: { tenantId_email: { tenantId: PLATFORM_TENANT_ID, email: normalized } },
      include: { roles: { include: { role: true } } },
    });
  }
  const ok = await verifyPassword(user?.passwordHash ?? DUMMY_HASH, password);
  if (!user || !ok) throw new DomainError("INVALID_CREDENTIALS", "Email or password is incorrect");
  if (user.status !== "ACTIVE") throw new DomainError("ACCOUNT_DISABLED", "This staff account is disabled");

  const mfaToken = () => signToken({ sub: user.id, aud: "admin-mfa" }, MFA_TOKEN_TTL);
  if (user.mfaEnabled) return { status: "mfa_required", mfaToken: await mfaToken() };
  if (user.roles.some((r) => r.role.mfaRequired)) return { status: "mfa_enrollment_required", mfaToken: await mfaToken() };

  await prisma.adminUser.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  return { status: "authenticated", session: await adminSession(user.id, client) };
}

// MFA endpoints accept either the short-lived challenge token from login or a normal
// admin access token (enrolling from the profile page).
async function mfaSubject(mfaToken: string | undefined, actor: Actor | undefined): Promise<string> {
  if (mfaToken) return (await verifyToken(mfaToken, ["admin-mfa"])).sub;
  if (actor?.type === "admin") return actor.id;
  throw new DomainError("UNAUTHENTICATED", "MFA challenge token required");
}

async function checkCode(encryptedSecret: string, code: string) {
  const result = await verifyTotp({ secret: decryptSecret(encryptedSecret), token: code, epochTolerance: 30 });
  if (!result.valid) throw new DomainError("MFA_INVALID_CODE", "The code is incorrect or expired");
}

export async function verifyAdminMfa(mfaToken: string, code: string, client: ClientInfo): Promise<Session> {
  const userId = await mfaSubject(mfaToken, undefined);
  const user = await prisma.adminUser.findUniqueOrThrow({ where: { id: userId } });
  if (!user.mfaEnabled || !user.mfaSecret) throw new DomainError("BAD_REQUEST", "MFA is not set up for this account");
  await checkCode(user.mfaSecret, code);
  await prisma.adminUser.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  return adminSession(user.id, client);
}

export async function startMfaEnrollment(mfaToken: string | undefined, actor: Actor | undefined) {
  const userId = await mfaSubject(mfaToken, actor);
  const user = await prisma.adminUser.findUniqueOrThrow({ where: { id: userId } });
  if (user.mfaEnabled) throw new DomainError("CONFLICT", "MFA is already enabled");
  const secret = generateSecret();
  // stored but inactive until a code is confirmed
  await prisma.adminUser.update({ where: { id: userId }, data: { mfaSecret: encryptSecret(secret) } });
  return { secret, otpauthUrl: generateURI({ issuer: env.MFA_ISSUER, label: user.email, secret }) };
}

export async function confirmMfaEnrollment(mfaToken: string | undefined, actor: Actor | undefined, code: string, client: ClientInfo) {
  const userId = await mfaSubject(mfaToken, actor);
  const user = await prisma.adminUser.findUniqueOrThrow({ where: { id: userId } });
  if (!user.mfaSecret) throw new DomainError("BAD_REQUEST", "Start MFA enrollment first");
  await checkCode(user.mfaSecret, code);
  await prisma.$transaction(async (tx) => {
    await tx.adminUser.update({ where: { id: userId }, data: { mfaEnabled: true, lastLoginAt: new Date() } });
    await recordAudit(tx, { type: "admin", id: userId }, { action: "staff.mfa_enabled", entityType: "AdminUser", entityId: userId });
  });
  return adminSession(userId, client);
}

export async function refreshAdmin(raw: string, client: ClientInfo): Promise<Session> {
  const old = await rotate(raw, "ADMIN");
  const user = await prisma.adminUser.findUnique({ where: { id: old.subjectId } });
  if (!user || user.status !== "ACTIVE") throw new DomainError("ACCOUNT_DISABLED", "This staff account is disabled");
  const session = await adminSession(old.subjectId, client, old.familyId, old.expiresAt);
  await linkReplacement(old.id, session.refreshToken);
  return session;
}

export async function revokeAllSessions(audience: TokenAudience, subjectId: string) {
  await prisma.refreshToken.updateMany({ where: { audience, subjectId, revokedAt: null }, data: { revokedAt: new Date() } });
  forgetPrincipal(audience === "ADMIN" ? "admin" : "customer", subjectId);
}

export async function adminProfile(userId: string) {
  const user = await prisma.adminUser.findUniqueOrThrow({
    where: { id: userId },
    include: { roles: { include: { role: true } } },
  });
  const roles = user.roles.map((r) => r.role.name);
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    mfaEnabled: user.mfaEnabled,
    roles,
    permissions: await permissionsFor(roles, "STAFF"),
  };
}
