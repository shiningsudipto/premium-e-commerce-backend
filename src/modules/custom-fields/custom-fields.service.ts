import { z } from "zod";
import { TtlCache } from "../../core/cache.js";
import { DomainError } from "../../core/errors.js";
import type { CustomFieldEntity } from "../../generated/prisma/enums.js";
import { prisma } from "../../lib/prisma.js";

// Custom fields (spec §10.2): admin-defined typed fields; a Zod schema per entity type is
// built at runtime from the definitions and validates the entity's `customFields` JSON.
type Definition = { key: string; type: string; required: boolean; options: unknown };

const cache = new TtlCache<z.ZodObject>(60_000);

export function clearCustomFieldCache() {
  cache.clear();
}

function fieldSchema(def: Definition): z.ZodType {
  const choices = Array.isArray(def.options) ? (def.options as Array<{ value: string }>).map((o) => String(o.value)) : [];
  switch (def.type) {
    case "number":
      return z.number();
    case "boolean":
      return z.boolean();
    case "select":
      return choices.length ? z.enum(choices as [string, ...string[]]) : z.string();
    case "multi_select":
      return z.array(choices.length ? z.enum(choices as [string, ...string[]]) : z.string());
    case "date":
      return z.iso.date().or(z.iso.datetime());
    case "url":
      return z.url();
    case "json":
      return z.unknown();
    default:
      return z.string().max(10_000);
  }
}

export function buildSchema(defs: Definition[]): z.ZodObject {
  const shape: Record<string, z.ZodType> = {};
  for (const def of defs) {
    const base = fieldSchema(def);
    shape[def.key] = def.required ? base : base.nullish();
  }
  // keys without a definition (typos, deleted fields) are dropped on save
  return z.object(shape);
}

async function schemaFor(entityType: CustomFieldEntity) {
  return cache.get(entityType, async () => {
    const defs = await prisma.customFieldDefinition.findMany({ where: { entityType } });
    return buildSchema(defs);
  });
}

export async function validateCustomFields(entityType: CustomFieldEntity, value: unknown): Promise<Record<string, unknown>> {
  const result = (await schemaFor(entityType)).safeParse(value ?? {});
  if (!result.success) throw new DomainError("CUSTOM_FIELDS_INVALID", "Custom fields are invalid", z.flattenError(result.error));
  return result.data as Record<string, unknown>;
}
