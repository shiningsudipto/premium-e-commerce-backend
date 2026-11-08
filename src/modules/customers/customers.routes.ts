import { z } from "zod";
import { addressInput, handle, idParam, jsonObject } from "../../contracts/common.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery, pageArgs, pageOf, toPage } from "../../core/pagination.js";
import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { validateCustomFields } from "../custom-fields/custom-fields.service.js";

const profile = z.object({
  id: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  acceptsMarketing: z.boolean(),
  createdAt: z.date(),
});

const address = addressInput.extend({
  id: z.string(),
  label: z.string().nullable(),
  company: z.string().nullable(),
  line2: z.string().nullable(),
  region: z.string().nullable(),
  postalCode: z.string().nullable(),
  phone: z.string().nullable(),
  isDefaultShipping: z.boolean(),
  isDefaultBilling: z.boolean(),
});

const addressBody = addressInput.extend({
  label: z.string().max(50).nullish(),
  isDefaultShipping: z.boolean().optional(),
  isDefaultBilling: z.boolean().optional(),
});

async function clearDefaults(
  tx: Prisma.TransactionClient,
  customerId: string,
  body: { isDefaultShipping?: boolean; isDefaultBilling?: boolean },
  exceptId?: string,
) {
  const where = { customerId, id: exceptId ? { not: exceptId } : undefined };
  if (body.isDefaultShipping) await tx.address.updateMany({ where, data: { isDefaultShipping: false } });
  if (body.isDefaultBilling) await tx.address.updateMany({ where, data: { isDefaultBilling: false } });
}

// Customer account (spec §5.8). Every query is scoped to the caller's own id.
export const accountRouter = new ApiRouter("/v1/store/account", "Store account")
  .route({
    method: "get",
    path: "/",
    summary: "The signed-in customer's profile",
    auth: "customer",
    permission: "self.profile.read",
    response: profile,
    handler: async ({ actor }) => (await prisma.customer.findUnique({ where: { id: actor!.id } })) ?? Promise.reject(notFound("Customer")),
  })
  .route({
    method: "get",
    path: "/segments",
    // IDs only: segment names can describe the customer in ways they shouldn't see ("likely to churn")
    summary: "IDs of the segments the signed-in customer belongs to (for page-builder block targeting)",
    auth: "customer",
    permission: "self.profile.read",
    response: z.object({ segmentIds: z.array(z.string()) }),
    handler: async ({ actor }) => ({
      segmentIds: (await prisma.segmentMembership.findMany({ where: { customerId: actor!.id }, select: { segmentId: true } })).map((m) => m.segmentId),
    }),
  })
  .route({
    method: "patch",
    path: "/",
    summary: "Update profile",
    auth: "customer",
    permission: "self.profile.write",
    body: z.object({
      firstName: z.string().max(100).nullish(),
      lastName: z.string().max(100).nullish(),
      phone: z.string().max(40).nullish(),
      acceptsMarketing: z.boolean().optional(),
    }),
    response: profile,
    handler: ({ actor, body }) =>
      prisma.customer.update({ where: { id: actor!.id }, data: { ...body, version: { increment: 1 } } }).catch((err) => {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new DomainError("ALREADY_EXISTS", "Phone number in use");
        throw err;
      }),
  })
  .route({
    method: "get",
    path: "/addresses",
    summary: "Address book",
    auth: "customer",
    permission: "self.profile.read",
    response: z.array(address),
    handler: ({ actor }) => prisma.address.findMany({ where: { customerId: actor!.id }, orderBy: { createdAt: "asc" } }),
  })
  .route({
    method: "post",
    path: "/addresses",
    summary: "Add an address",
    auth: "customer",
    permission: "self.addresses.write",
    body: addressBody,
    response: address,
    handler: ({ actor, body }) =>
      prisma.$transaction(async (tx) => {
        if ((await tx.address.count({ where: { customerId: actor!.id } })) >= 50) throw new DomainError("BAD_REQUEST", "Address book is full");
        await clearDefaults(tx, actor!.id!, body);
        return tx.address.create({ data: { ...body, customerId: actor!.id! } });
      }),
  })
  .route({
    method: "put",
    path: "/addresses/:id",
    summary: "Update an address",
    auth: "customer",
    permission: "self.addresses.write",
    params: idParam,
    body: addressBody,
    response: address,
    handler: ({ actor, params, body }) =>
      prisma.$transaction(async (tx) => {
        const existing = await tx.address.findFirst({ where: { id: params.id, customerId: actor!.id } });
        if (!existing) throw notFound("Address");
        await clearDefaults(tx, actor!.id!, body, params.id);
        return tx.address.update({ where: { id: params.id }, data: body });
      }),
  })
  .route({
    method: "delete",
    path: "/addresses/:id",
    summary: "Delete an address",
    auth: "customer",
    permission: "self.addresses.write",
    params: idParam,
    handler: async ({ actor, params }) => {
      const res = await prisma.address.deleteMany({ where: { id: params.id, customerId: actor!.id } });
      if (res.count === 0) throw notFound("Address");
    },
  });

const adminCustomer = profile.extend({
  tags: z.array(z.string()),
  groupId: z.string().nullable(),
  customFields: z.unknown(),
  archivedAt: z.date().nullable(),
  hasAccount: z.boolean(),
  version: z.number(),
});

const customerGroup = z.object({ id: z.string(), handle: z.string(), name: z.string(), createdAt: z.date(), updatedAt: z.date() });

const adminCustomerProfile = adminCustomer.extend({
  updatedAt: z.date(),
  deletionRequestedAt: z.date().nullable(),
  anonymizedAt: z.date().nullable(),
  addresses: z.array(address.extend({ createdAt: z.date(), updatedAt: z.date() })),
  roles: z.array(z.string()),
  stats: z.object({ orderCount: z.number(), lifetimeValueMinor: z.number(), averageOrderMinor: z.number() }),
});

const toAdmin = <T extends { passwordHash: string | null }>({ passwordHash, ...c }: T) => ({ ...c, hasAccount: !!passwordHash });

export const adminCustomersRouter = new ApiRouter("/v1/admin", "Customers")
  .route({
    method: "get",
    path: "/customers",
    summary: "List customers",
    auth: "adminOrApiKey",
    permission: "customers.read",
    query: cursorQuery.extend({ q: z.string().optional(), groupId: z.string().optional(), tag: z.string().optional() }),
    response: pageOf(adminCustomer),
    handler: async ({ query }) => {
      const rows = await prisma.customer.findMany({
        ...pageArgs(query),
        where: {
          groupId: query.groupId,
          ...(query.tag ? { tags: { has: query.tag } } : {}),
          ...(query.q
            ? {
                OR: [
                  { email: { contains: query.q, mode: "insensitive" } },
                  { firstName: { contains: query.q, mode: "insensitive" } },
                  { lastName: { contains: query.q, mode: "insensitive" } },
                  { phone: { contains: query.q } },
                ],
              }
            : {}),
        },
      });
      return toPage(rows.map(toAdmin), query.limit);
    },
  })
  .route({
    method: "get",
    path: "/customers/:id",
    summary: "Customer profile with addresses and order stats (LTV, AOV)",
    auth: "adminOrApiKey",
    permission: "customers.read",
    params: idParam,
    response: adminCustomerProfile,
    handler: async ({ params }) => {
      const c = await prisma.customer.findUnique({
        where: { id: params.id },
        include: { addresses: true, roles: { include: { role: { select: { name: true } } } } },
      });
      if (!c) throw notFound("Customer");
      const stats = await prisma.order.aggregate({
        where: { customerId: c.id, status: { notIn: ["CANCELLED", "DRAFT"] } },
        _count: true,
        _sum: { totalMinor: true },
      });
      const { roles, ...rest } = c;
      return {
        ...toAdmin(rest),
        roles: roles.map((r) => r.role.name),
        stats: {
          orderCount: stats._count,
          lifetimeValueMinor: stats._sum.totalMinor ?? 0,
          averageOrderMinor: stats._count ? Math.round((stats._sum.totalMinor ?? 0) / stats._count) : 0,
        },
      };
    },
  })
  .route({
    method: "patch",
    path: "/customers/:id",
    summary: "Update tags, group or custom fields",
    auth: "admin",
    permission: "customers.write",
    params: idParam,
    body: z.object({
      version: z.number().int(),
      tags: z.array(z.string().max(50)).max(50).optional(),
      groupId: z.string().nullish(),
      customFields: jsonObject.optional(),
    }),
    response: adminCustomer,
    handler: ({ actor, params, body }) =>
      prisma.$transaction(async (tx) => {
        const before = await tx.customer.findUnique({ where: { id: params.id } });
        if (!before) throw notFound("Customer");
        const customFields = body.customFields ? await validateCustomFields("CUSTOMER", body.customFields) : undefined;
        const res = await tx.customer.updateMany({
          where: { id: params.id, version: body.version },
          data: { tags: body.tags, groupId: body.groupId, customFields: customFields as Prisma.InputJsonValue | undefined, version: { increment: 1 } },
        });
        if (res.count === 0) throw new DomainError("VERSION_CONFLICT", "Customer was changed; reload");
        const after = await tx.customer.findUniqueOrThrow({ where: { id: params.id } });
        await recordAudit(tx, actor!, { action: "customer.updated", entityType: "Customer", entityId: params.id, before, after });
        return toAdmin(after);
      }),
  })
  .route({
    method: "get",
    path: "/customer-groups",
    summary: "List customer groups (used by price lists)",
    auth: "admin",
    permission: "customers.read",
    response: z.array(customerGroup),
    handler: () => prisma.customerGroup.findMany({ orderBy: { name: "asc" } }),
  })
  .route({
    method: "post",
    path: "/customer-groups",
    summary: "Create a customer group",
    auth: "admin",
    permission: "customers.write",
    body: z.object({ handle, name: z.string().min(1) }),
    response: customerGroup,
    handler: ({ actor, body }) =>
      prisma.$transaction(async (tx) => {
        const group = await tx.customerGroup.create({ data: body }).catch((err) => {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new DomainError("ALREADY_EXISTS", "Handle taken");
          throw err;
        });
        await recordAudit(tx, actor!, { action: "customer_group.created", entityType: "CustomerGroup", entityId: group.id, after: group });
        return group;
      }),
  });
