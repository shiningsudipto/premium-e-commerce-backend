import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { forgetPrincipal, roleCache } from "../../core/authenticate.js";
import { hashPassword, randomToken, sha256 } from "../../core/crypto.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { ALL, hasPermission, staffPermissions, storefrontPermissions } from "../../core/permissions.js";
import { pageArgs, toPage, type CursorQuery } from "../../core/pagination.js";
import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";

type Tx = Prisma.TransactionClient;

const staffSelect = {
  id: true,
  email: true,
  name: true,
  status: true,
  mfaEnabled: true,
  lastLoginAt: true,
  createdAt: true,
  version: true,
  roles: { select: { role: { select: { id: true, name: true } } } },
} satisfies Prisma.AdminUserSelect;

const view = <T extends { roles: { role: { id: string; name: string } }[] }>(u: T) => ({
  ...u,
  roles: u.roles.map((r) => r.role),
});

const isActorOwner = (actor: Actor) => "permissions" in actor && actor.permissions.includes(ALL);

// Only an Owner can hand out the Owner role (or any wildcard role).
async function assertAssignableStaffRoles(tx: Tx, actor: Actor, roleIds: string[]) {
  const roles = await tx.role.findMany({ where: { id: { in: roleIds } } });
  if (roles.length !== new Set(roleIds).size) throw new DomainError("BAD_REQUEST", "Unknown role");
  for (const role of roles) {
    if (role.audience !== "STAFF") throw new DomainError("ROLE_AUDIENCE_MISMATCH", `${role.name} is not a staff role`);
    if (role.permissions.includes(ALL) && !isActorOwner(actor)) {
      throw new DomainError("FORBIDDEN", "Only an Owner can assign the Owner role");
    }
  }
}

async function activeOwnerCount(tx: Tx) {
  return tx.adminUser.count({ where: { status: "ACTIVE", roles: { some: { role: { permissions: { has: ALL } } } } } });
}

export async function listStaff(q: CursorQuery) {
  const rows = await prisma.adminUser.findMany({ ...pageArgs(q), select: staffSelect });
  return toPage(rows.map(view), q.limit);
}

export async function getStaff(id: string) {
  const user = await prisma.adminUser.findUnique({ where: { id }, select: staffSelect });
  if (!user) throw notFound("Staff user");
  return view(user);
}

export async function inviteStaff(actor: Actor, input: { email: string; name?: string; roleIds: string[]; password?: string }) {
  // without a password the invitee must use a reset flow; Phase 0 returns a one-time temporary password
  const temporaryPassword = input.password ? undefined : randomToken(12);
  const passwordHash = await hashPassword(input.password ?? temporaryPassword!);
  const user = await prisma.$transaction(async (tx) => {
    await assertAssignableStaffRoles(tx, actor, input.roleIds);
    const created = await tx.adminUser
      .create({
        data: {
          email: input.email.toLowerCase(),
          name: input.name,
          passwordHash,
          roles: { create: input.roleIds.map((roleId) => ({ roleId })) },
        },
        select: staffSelect,
      })
      .catch((err) => {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new DomainError("ALREADY_EXISTS", "A staff user with this email exists");
        }
        throw err;
      });
    await recordAudit(tx, actor, { action: "staff.invited", entityType: "AdminUser", entityId: created.id, after: view(created) });
    return created;
  });
  return { user: view(user), temporaryPassword: temporaryPassword ?? null };
}

export async function updateStaff(
  actor: Actor,
  id: string,
  input: { version: number; name?: string | null; roleIds?: string[]; status?: "ACTIVE" | "DISABLED" },
) {
  const updated = await prisma.$transaction(async (tx) => {
    const before = await tx.adminUser.findUnique({ where: { id }, select: staffSelect });
    if (!before) throw notFound("Staff user");
    const beforeIsOwner = (await tx.adminUserRole.count({ where: { userId: id, role: { permissions: { has: ALL } } } })) > 0;
    if (beforeIsOwner && !isActorOwner(actor)) throw new DomainError("FORBIDDEN", "Only an Owner can change an Owner");
    if (input.roleIds) await assertAssignableStaffRoles(tx, actor, input.roleIds);

    const res = await tx.adminUser.updateMany({
      where: { id, version: input.version },
      data: { name: input.name, status: input.status, version: { increment: 1 } },
    });
    if (res.count === 0) throw new DomainError("VERSION_CONFLICT", "Staff user was changed by someone else; reload");
    if (input.roleIds) {
      await tx.adminUserRole.deleteMany({ where: { userId: id } });
      await tx.adminUserRole.createMany({ data: input.roleIds.map((roleId) => ({ userId: id, roleId })) });
    }
    // at least one Owner must always exist (spec §4.3); checked after the change, inside the tx
    if ((await activeOwnerCount(tx)) === 0) throw new DomainError("LAST_OWNER", "At least one active Owner must remain");

    const after = await tx.adminUser.findUniqueOrThrow({ where: { id }, select: staffSelect });
    await recordAudit(tx, actor, { action: "staff.updated", entityType: "AdminUser", entityId: id, before: view(before), after: view(after) });
    return after;
  });
  forgetPrincipal("admin", id);
  if (input.status === "DISABLED") {
    await prisma.refreshToken.updateMany({ where: { audience: "ADMIN", subjectId: id, revokedAt: null }, data: { revokedAt: new Date() } });
  }
  return view(updated);
}

export async function resetStaffMfa(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const user = await tx.adminUser.findUnique({ where: { id } });
    if (!user) throw notFound("Staff user");
    await tx.adminUser.update({ where: { id }, data: { mfaEnabled: false, mfaSecret: null, version: { increment: 1 } } });
    await recordAudit(tx, actor, { action: "staff.mfa_reset", entityType: "AdminUser", entityId: id });
  });
}

// ── Roles ────────────────────────────────────────────────────────────────────

export async function listRoles() {
  return prisma.role.findMany({ orderBy: [{ audience: "asc" }, { isSystem: "desc" }, { name: "asc" }] });
}

function validatePermissions(audience: "STAFF" | "STOREFRONT", permissions: string[]) {
  const allowed: readonly string[] = audience === "STAFF" ? staffPermissions : storefrontPermissions;
  const unknown = permissions.filter((p) => !allowed.includes(p));
  if (unknown.length) throw new DomainError("VALIDATION_FAILED", `Unknown ${audience.toLowerCase()} permissions`, { unknown });
}

async function afterRoleChange(tx: Tx, actor: Actor, roleId: string) {
  await writeEvent(tx, "role.updated", { roleId }, actor);
}

export async function createRole(
  actor: Actor,
  input: {
    name: string;
    description?: string;
    audience: "STAFF" | "STOREFRONT";
    permissions: string[];
    mfaRequired?: boolean;
    sessionTtlMinutes?: number | null;
  },
) {
  validatePermissions(input.audience, input.permissions);
  const role = await prisma.$transaction(async (tx) => {
    const created = await tx.role.create({ data: { ...input, isSystem: false } }).catch((err) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new DomainError("ALREADY_EXISTS", "Role name taken");
      throw err;
    });
    await recordAudit(tx, actor, { action: "role.created", entityType: "Role", entityId: created.id, after: created });
    await afterRoleChange(tx, actor, created.id);
    return created;
  });
  roleCache.clear();
  return role;
}

export async function updateRole(
  actor: Actor,
  id: string,
  input: { version: number; name?: string; description?: string | null; permissions?: string[]; mfaRequired?: boolean; sessionTtlMinutes?: number | null },
) {
  const role = await prisma.$transaction(async (tx) => {
    const before = await tx.role.findUnique({ where: { id } });
    if (!before) throw notFound("Role");
    if (before.permissions.includes(ALL) && input.permissions) {
      throw new DomainError("FORBIDDEN", "The Owner role's permissions cannot be changed");
    }
    if (before.isSystem && input.name && input.name !== before.name) throw new DomainError("FORBIDDEN", "System roles cannot be renamed");
    if (input.permissions) validatePermissions(before.audience, input.permissions);
    const res = await tx.role.updateMany({
      where: { id, version: input.version },
      data: { ...input, version: { increment: 1 } },
    });
    if (res.count === 0) throw new DomainError("VERSION_CONFLICT", "Role was changed by someone else; reload");
    const after = await tx.role.findUniqueOrThrow({ where: { id } });
    await recordAudit(tx, actor, { action: "role.updated", entityType: "Role", entityId: id, before, after });
    await afterRoleChange(tx, actor, id);
    return after;
  });
  roleCache.clear();
  return role;
}

export async function deleteRole(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const role = await tx.role.findUnique({ where: { id }, include: { _count: { select: { adminUsers: true, customers: true } } } });
    if (!role) throw notFound("Role");
    if (role.isSystem) throw new DomainError("FORBIDDEN", "System roles cannot be deleted");
    if (role._count.adminUsers + role._count.customers > 0) throw new DomainError("CONFLICT", "Role is still assigned");
    await tx.role.delete({ where: { id } });
    await recordAudit(tx, actor, { action: "role.deleted", entityType: "Role", entityId: id, before: role });
    await afterRoleChange(tx, actor, id);
  });
  roleCache.clear();
}

// ── API keys ─────────────────────────────────────────────────────────────────

const apiKeySelect = {
  id: true,
  name: true,
  prefix: true,
  scopes: true,
  expiresAt: true,
  lastUsedAt: true,
  revokedAt: true,
  createdAt: true,
} satisfies Prisma.ApiKeySelect;

export const listApiKeys = () => prisma.apiKey.findMany({ select: apiKeySelect, orderBy: { createdAt: "desc" } });

export async function createApiKey(actor: Actor, input: { name: string; scopes: string[]; expiresAt?: Date | null }) {
  validatePermissions("STAFF", input.scopes);
  if ("permissions" in actor) {
    const missing = input.scopes.filter((s) => !hasPermission(actor.permissions, s));
    if (missing.length) throw new DomainError("FORBIDDEN", "A key can't have scopes you don't hold", { missing });
  }
  const raw = `sk_${randomToken(32)}`;
  const key = await prisma.$transaction(async (tx) => {
    const created = await tx.apiKey.create({
      data: { name: input.name, prefix: raw.slice(0, 10), keyHash: sha256(raw), scopes: input.scopes, expiresAt: input.expiresAt, createdById: actor.id },
      select: apiKeySelect,
    });
    await recordAudit(tx, actor, { action: "api_key.created", entityType: "ApiKey", entityId: created.id, after: created });
    return created;
  });
  // the raw key is shown once
  return { key, secret: raw };
}

export async function revokeApiKey(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const res = await tx.apiKey.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } });
    if (res.count === 0) throw notFound("Active API key");
    await recordAudit(tx, actor, { action: "api_key.revoked", entityType: "ApiKey", entityId: id });
  });
}
