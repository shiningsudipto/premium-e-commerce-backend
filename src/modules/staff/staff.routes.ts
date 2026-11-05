import { z } from "zod";
import { idParam, isoDate, okResponse, versioned } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { staffPermissions, storefrontPermissions } from "../../core/permissions.js";
import { cursorQuery, pageOf } from "../../core/pagination.js";
import * as staff from "./staff.service.js";

const roleRef = z.object({ id: z.string(), name: z.string() });

const staffUser = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string().nullable(),
  status: z.enum(["ACTIVE", "DISABLED"]),
  mfaEnabled: z.boolean(),
  lastLoginAt: z.date().nullable(),
  createdAt: z.date(),
  version: z.number(),
  roles: z.array(roleRef),
});

const role = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  audience: z.enum(["STAFF", "STOREFRONT"]),
  permissions: z.array(z.string()),
  isSystem: z.boolean(),
  mfaRequired: z.boolean(),
  sessionTtlMinutes: z.number().nullable(),
  version: z.number(),
});

const apiKey = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string(),
  scopes: z.array(z.string()),
  expiresAt: z.date().nullable(),
  lastUsedAt: z.date().nullable(),
  revokedAt: z.date().nullable(),
  createdAt: z.date(),
});

export const staffRouter = new ApiRouter("/v1/admin", "Staff & roles")
  .route({
    method: "get",
    path: "/staff",
    summary: "List staff users",
    auth: "admin",
    permission: "staff.read",
    query: cursorQuery,
    response: pageOf(staffUser),
    handler: ({ query }) => staff.listStaff(query),
  })
  .route({
    method: "get",
    path: "/staff/:id",
    summary: "Get a staff user",
    auth: "admin",
    permission: "staff.read",
    params: idParam,
    response: staffUser,
    handler: ({ params }) => staff.getStaff(params.id),
  })
  .route({
    method: "post",
    path: "/staff",
    summary: "Invite a staff user (Admins cannot grant Owner)",
    auth: "admin",
    permission: "staff.invite",
    body: z.object({
      email: z.email(),
      name: z.string().max(200).optional(),
      roleIds: z.array(z.string()).min(1),
      password: z.string().min(12).optional(),
    }),
    response: z.object({ user: staffUser, temporaryPassword: z.string().nullable() }),
    handler: ({ actor, body }) => staff.inviteStaff(actor!, body),
  })
  .route({
    method: "patch",
    path: "/staff/:id",
    summary: "Update a staff user's name, roles or status",
    auth: "admin",
    permission: "staff.manage",
    params: idParam,
    body: versioned.extend({
      name: z.string().max(200).nullish(),
      roleIds: z.array(z.string()).min(1).optional(),
      status: z.enum(["ACTIVE", "DISABLED"]).optional(),
    }),
    response: staffUser,
    handler: ({ actor, params, body }) => staff.updateStaff(actor!, params.id, body),
  })
  .route({
    method: "post",
    path: "/staff/:id/reset-mfa",
    summary: "Clear a staff user's MFA so they re-enroll at next sign-in",
    auth: "admin",
    permission: "staff.manage",
    params: idParam,
    status: 200,
    response: okResponse,
    handler: async ({ actor, params }) => {
      await staff.resetStaffMfa(actor!, params.id);
      return { ok: true as const };
    },
  })
  .route({
    method: "get",
    path: "/permissions",
    summary: "Permission catalog per role audience, for role editors",
    auth: "admin",
    permission: "staff.read",
    response: z.object({ staff: z.array(z.string()), storefront: z.array(z.string()) }),
    handler: () => ({ staff: [...staffPermissions], storefront: [...storefrontPermissions] }),
  })
  .route({
    method: "get",
    path: "/roles",
    summary: "List roles of both audiences",
    auth: "admin",
    permission: "staff.read",
    response: z.array(role),
    handler: () => staff.listRoles(),
  })
  .route({
    method: "post",
    path: "/roles",
    summary: "Create a custom role",
    auth: "admin",
    permission: "roles.manage",
    body: z.object({
      name: z.string().min(1).max(100),
      description: z.string().max(500).optional(),
      audience: z.enum(["STAFF", "STOREFRONT"]),
      permissions: z.array(z.string()),
      mfaRequired: z.boolean().optional(),
      sessionTtlMinutes: z.number().int().min(5).nullish(),
    }),
    response: role,
    handler: ({ actor, body }) => staff.createRole(actor!, body),
  })
  .route({
    method: "patch",
    path: "/roles/:id",
    summary: "Update a role's permissions or security settings",
    auth: "admin",
    permission: "roles.manage",
    params: idParam,
    body: versioned.extend({
      name: z.string().min(1).max(100).optional(),
      description: z.string().max(500).nullish(),
      permissions: z.array(z.string()).optional(),
      mfaRequired: z.boolean().optional(),
      sessionTtlMinutes: z.number().int().min(5).nullish(),
    }),
    response: role,
    handler: ({ actor, params, body }) => staff.updateRole(actor!, params.id, body),
  })
  .route({
    method: "delete",
    path: "/roles/:id",
    summary: "Delete an unassigned custom role",
    auth: "admin",
    permission: "roles.manage",
    params: idParam,
    handler: ({ actor, params }) => staff.deleteRole(actor!, params.id),
  })
  .route({
    method: "get",
    path: "/api-keys",
    summary: "List API keys",
    auth: "admin",
    permission: "api_keys.manage",
    response: z.array(apiKey),
    handler: () => staff.listApiKeys(),
  })
  .route({
    method: "post",
    path: "/api-keys",
    summary: "Create an API key; the secret is returned once",
    auth: "admin",
    permission: "api_keys.manage",
    body: z.object({ name: z.string().min(1).max(100), scopes: z.array(z.string()).min(1), expiresAt: isoDate.nullish() }),
    response: z.object({ key: apiKey, secret: z.string() }),
    handler: ({ actor, body }) => staff.createApiKey(actor!, body),
  })
  .route({
    method: "post",
    path: "/api-keys/:id/revoke",
    summary: "Revoke an API key",
    auth: "admin",
    permission: "api_keys.manage",
    params: idParam,
    status: 200,
    response: okResponse,
    handler: async ({ actor, params }) => {
      await staff.revokeApiKey(actor!, params.id);
      return { ok: true as const };
    },
  });
