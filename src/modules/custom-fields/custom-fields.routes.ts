import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { ApiRouter } from "../../core/http.js";
import { writeEvent } from "../../core/outbox.js";
import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { clearCustomFieldCache } from "./custom-fields.service.js";

const entityType = z.enum(["PRODUCT", "VARIANT", "CATEGORY", "COLLECTION", "CUSTOMER", "ORDER", "PAGE"]);

const definition = z.object({
  id: z.string(),
  entityType,
  key: z.string(),
  label: z.string(),
  type: z.string(),
  required: z.boolean(),
  options: z.unknown(),
  storefrontVisible: z.boolean(),
  position: z.number(),
});

const input = z.object({
  entityType,
  key: z.string().regex(/^[a-z][a-z0-9_]*$/),
  label: z.string().min(1),
  type: z.enum(["text", "number", "boolean", "select", "multi_select", "date", "url", "json"]),
  required: z.boolean().default(false),
  options: z.array(z.object({ value: z.string(), label: z.string() })).default([]),
  storefrontVisible: z.boolean().default(false),
  position: z.number().int().default(0),
});

export const customFieldsRouter = new ApiRouter("/v1/admin/custom-fields", "Custom fields")
  .route({
    method: "get",
    path: "/",
    summary: "List custom field definitions",
    auth: "admin",
    permission: "settings.read",
    query: z.object({ entityType: entityType.optional() }),
    response: z.array(definition),
    handler: ({ query }) =>
      prisma.customFieldDefinition.findMany({ where: { entityType: query.entityType }, orderBy: [{ entityType: "asc" }, { position: "asc" }] }),
  })
  .route({
    method: "post",
    path: "/",
    summary: "Define a custom field",
    auth: "admin",
    permission: "settings.write",
    body: input,
    response: definition,
    handler: async ({ actor, body }) => {
      const row = await prisma.$transaction(async (tx) => {
        const created = await tx.customFieldDefinition.create({ data: body }).catch((err) => {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")
            throw new DomainError("ALREADY_EXISTS", "Key already defined for this entity");
          throw err;
        });
        await recordAudit(tx, actor!, { action: "custom_field.created", entityType: "CustomFieldDefinition", entityId: created.id, after: created });
        await writeEvent(tx, "custom_field.updated", { id: created.id }, actor!);
        return created;
      });
      clearCustomFieldCache();
      return row;
    },
  })
  .route({
    method: "put",
    path: "/:id",
    summary: "Update a custom field definition (key and entity are fixed)",
    auth: "admin",
    permission: "settings.write",
    params: idParam,
    body: input.omit({ entityType: true, key: true }),
    response: definition,
    handler: async ({ actor, params, body }) => {
      const row = await prisma.$transaction(async (tx) => {
        const before = await tx.customFieldDefinition.findUnique({ where: { id: params.id } });
        if (!before) throw notFound("Custom field");
        const after = await tx.customFieldDefinition.update({ where: { id: params.id }, data: body });
        await recordAudit(tx, actor!, { action: "custom_field.updated", entityType: "CustomFieldDefinition", entityId: after.id, before, after });
        await writeEvent(tx, "custom_field.updated", { id: after.id }, actor!);
        return after;
      });
      clearCustomFieldCache();
      return row;
    },
  })
  .route({
    method: "delete",
    path: "/:id",
    summary: "Delete a custom field definition (stored values are dropped the next time each entity is saved)",
    auth: "admin",
    permission: "settings.write",
    params: idParam,
    handler: async ({ actor, params }) => {
      await prisma.$transaction(async (tx) => {
        const before = await tx.customFieldDefinition.findUnique({ where: { id: params.id } });
        if (!before) throw notFound("Custom field");
        await tx.customFieldDefinition.delete({ where: { id: params.id } });
        await recordAudit(tx, actor!, { action: "custom_field.deleted", entityType: "CustomFieldDefinition", entityId: params.id, before });
        await writeEvent(tx, "custom_field.updated", { id: params.id }, actor!);
      });
      clearCustomFieldCache();
    },
  });
