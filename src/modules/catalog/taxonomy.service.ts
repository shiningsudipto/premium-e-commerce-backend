import { z } from "zod";
import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { Prisma, type AttributeType } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { redirectOnHandleChange } from "../content/content.service.js";
import { validateCustomFields } from "../custom-fields/custom-fields.service.js";

type Tx = Prisma.TransactionClient;

function taken(err: unknown, what: string): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new DomainError("ALREADY_EXISTS", `${what} handle taken`);
  throw err;
}

// ── Categories (tree) ────────────────────────────────────────────────────────

export type CategoryInput = {
  handle: string;
  name: string;
  description?: unknown;
  parentId?: string | null;
  position?: number;
  seo?: Record<string, unknown>;
  customFields?: Record<string, unknown>;
};

export const listCategories = () =>
  prisma.category.findMany({ where: { archivedAt: null }, orderBy: [{ parentId: "asc" }, { position: "asc" }, { name: "asc" }] });

async function assertNoCycle(tx: Tx, id: string, parentId: string | null | undefined) {
  let current = parentId ?? null;
  for (let depth = 0; current; depth++) {
    if (current === id) throw new DomainError("BAD_REQUEST", "A category cannot be moved under itself");
    if (depth > 50) throw new DomainError("BAD_REQUEST", "Category tree too deep");
    const parent: { parentId: string | null } | null = await tx.category.findUnique({ where: { id: current }, select: { parentId: true } });
    if (!parent) throw new DomainError("BAD_REQUEST", "Parent category not found");
    current = parent.parentId;
  }
}

export async function saveCategory(actor: Actor, id: string | null, input: CategoryInput & { version?: number }) {
  return prisma.$transaction(async (tx) => {
    const before = id ? await tx.category.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Category");
    if (before && input.version !== undefined && before.version !== input.version) throw new DomainError("VERSION_CONFLICT", "Category was changed; reload");
    if (id) await assertNoCycle(tx, id, input.parentId);
    else if (input.parentId && !(await tx.category.findUnique({ where: { id: input.parentId } })))
      throw new DomainError("BAD_REQUEST", "Parent category not found");
    const customFields = await validateCustomFields("CATEGORY", input.customFields ?? (before?.customFields as object) ?? {});
    const data = {
      handle: input.handle,
      name: input.name,
      description: input.description as Prisma.InputJsonValue | undefined,
      parentId: input.parentId ?? null,
      position: input.position ?? before?.position ?? 0,
      seo: (input.seo ?? before?.seo ?? {}) as Prisma.InputJsonValue,
      customFields: customFields as Prisma.InputJsonValue,
    };
    const saved = await (id ? tx.category.update({ where: { id }, data: { ...data, version: { increment: 1 } } }) : tx.category.create({ data })).catch((e) =>
      taken(e, "Category"),
    );
    if (before) await redirectOnHandleChange(tx, actor, "/categories", before.handle, saved.handle);
    await recordAudit(tx, actor, { action: id ? "category.updated" : "category.created", entityType: "Category", entityId: saved.id, before, after: saved });
    await writeEvent(tx, "category.updated", { categoryId: saved.id, handle: saved.handle }, actor);
    return saved;
  });
}

export async function archiveCategory(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const before = await tx.category.findUnique({ where: { id }, include: { _count: { select: { children: { where: { archivedAt: null } } } } } });
    if (!before) throw notFound("Category");
    if (before._count.children) throw new DomainError("CONFLICT", "Move or archive subcategories first");
    await tx.category.update({ where: { id }, data: { archivedAt: new Date(), version: { increment: 1 } } });
    await tx.productCategory.deleteMany({ where: { categoryId: id } });
    await recordAudit(tx, actor, { action: "category.archived", entityType: "Category", entityId: id, before });
    await writeEvent(tx, "category.updated", { categoryId: id, handle: before.handle, archived: true }, actor);
  });
}

export async function setCategoryProducts(actor: Actor, categoryId: string, productIds: string[]) {
  await prisma.$transaction(async (tx) => {
    const category = await tx.category.findUnique({ where: { id: categoryId } });
    if (!category) throw notFound("Category");
    await tx.productCategory.deleteMany({ where: { categoryId } });
    await tx.productCategory.createMany({ data: productIds.map((productId, position) => ({ categoryId, productId, position })) });
    await recordAudit(tx, actor, { action: "category.products_set", entityType: "Category", entityId: categoryId, after: { productIds } });
    await writeEvent(tx, "category.updated", { categoryId, handle: category.handle }, actor);
  });
}

// ── Collections (manual or rule-based) ───────────────────────────────────────

export const collectionRule = z.object({
  field: z.enum(["tag", "vendor", "product_type", "title", "attribute"]),
  op: z.enum(["eq", "neq", "contains"]),
  value: z.string().min(1),
  attribute: z.string().optional(),
});

export const collectionRules = z.object({
  match: z.enum(["all", "any"]).default("all"),
  conditions: z.array(collectionRule).max(20).default([]),
});

export type CollectionInput = {
  handle: string;
  title: string;
  description?: unknown;
  type: "MANUAL" | "RULE";
  rules?: z.infer<typeof collectionRules>;
  seo?: Record<string, unknown>;
  customFields?: Record<string, unknown>;
  isPublished?: boolean;
};

export const listCollections = () => prisma.collection.findMany({ where: { archivedAt: null }, orderBy: { title: "asc" } });

export async function saveCollection(actor: Actor, id: string | null, input: CollectionInput & { version?: number }) {
  if (input.type === "RULE" && !input.rules?.conditions.length) throw new DomainError("BAD_REQUEST", "Rule collections need at least one condition");
  return prisma.$transaction(async (tx) => {
    const before = id ? await tx.collection.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Collection");
    if (before && input.version !== undefined && before.version !== input.version) throw new DomainError("VERSION_CONFLICT", "Collection was changed; reload");
    const customFields = await validateCustomFields("COLLECTION", input.customFields ?? (before?.customFields as object) ?? {});
    const data = {
      handle: input.handle,
      title: input.title,
      description: input.description as Prisma.InputJsonValue | undefined,
      type: input.type,
      rules: (input.rules ?? {}) as Prisma.InputJsonValue,
      seo: (input.seo ?? before?.seo ?? {}) as Prisma.InputJsonValue,
      customFields: customFields as Prisma.InputJsonValue,
      isPublished: input.isPublished ?? before?.isPublished ?? false,
    };
    const saved = await (id ? tx.collection.update({ where: { id }, data: { ...data, version: { increment: 1 } } }) : tx.collection.create({ data })).catch(
      (e) => taken(e, "Collection"),
    );
    if (before) await redirectOnHandleChange(tx, actor, "/collections", before.handle, saved.handle);
    await recordAudit(tx, actor, {
      action: id ? "collection.updated" : "collection.created",
      entityType: "Collection",
      entityId: saved.id,
      before,
      after: saved,
    });
    await writeEvent(tx, "collection.updated", { collectionId: saved.id, handle: saved.handle }, actor);
    return saved;
  });
}

export async function setCollectionProducts(actor: Actor, collectionId: string, productIds: string[]) {
  await prisma.$transaction(async (tx) => {
    const collection = await tx.collection.findUnique({ where: { id: collectionId } });
    if (!collection) throw notFound("Collection");
    if (collection.type !== "MANUAL") throw new DomainError("BAD_REQUEST", "Rule collections are filled by their rules");
    await tx.collectionProduct.deleteMany({ where: { collectionId } });
    await tx.collectionProduct.createMany({ data: productIds.map((productId, position) => ({ collectionId, productId, position })) });
    await recordAudit(tx, actor, { action: "collection.products_set", entityType: "Collection", entityId: collectionId, after: { productIds } });
    await writeEvent(tx, "collection.updated", { collectionId, handle: collection.handle }, actor);
  });
}

export async function archiveCollection(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const before = await tx.collection.findUnique({ where: { id } });
    if (!before) throw notFound("Collection");
    await tx.collection.update({ where: { id }, data: { archivedAt: new Date(), isPublished: false, version: { increment: 1 } } });
    await recordAudit(tx, actor, { action: "collection.archived", entityType: "Collection", entityId: id, before });
    await writeEvent(tx, "collection.updated", { collectionId: id, handle: before.handle, archived: true }, actor);
  });
}

// ── Product types & attributes ───────────────────────────────────────────────

export type AttributeInput = {
  handle: string;
  label: string;
  type: AttributeType;
  values?: Array<{ value: string; label: string; swatch?: string }>;
  filterable?: boolean;
  displayType?: string | null;
  position?: number;
};

export const listAttributes = () => prisma.attributeDefinition.findMany({ orderBy: [{ position: "asc" }, { label: "asc" }] });

export async function saveAttribute(actor: Actor, id: string | null, input: AttributeInput) {
  return prisma.$transaction(async (tx) => {
    const before = id ? await tx.attributeDefinition.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Attribute");
    if (before && before.handle !== input.handle) throw new DomainError("BAD_REQUEST", "An attribute's handle cannot change (products store values by handle)");
    const data = { ...input, values: (input.values ?? []) as Prisma.InputJsonValue };
    const saved = await (id ? tx.attributeDefinition.update({ where: { id }, data }) : tx.attributeDefinition.create({ data })).catch((e) =>
      taken(e, "Attribute"),
    );
    await recordAudit(tx, actor, {
      action: id ? "attribute.updated" : "attribute.created",
      entityType: "AttributeDefinition",
      entityId: saved.id,
      before,
      after: saved,
    });
    return saved;
  });
}

export const listProductTypes = () =>
  prisma.productType.findMany({
    orderBy: { name: "asc" },
    include: { attributes: { orderBy: { position: "asc" }, include: { attribute: true } } },
  });

export async function saveProductType(
  actor: Actor,
  id: string | null,
  input: { handle: string; name: string; attributes: Array<{ attributeId: string; required?: boolean }> },
) {
  return prisma.$transaction(async (tx) => {
    const before = id ? await tx.productType.findUnique({ where: { id }, include: { attributes: true } }) : null;
    if (id && !before) throw notFound("Product type");
    const saved = await (
      id
        ? tx.productType.update({ where: { id }, data: { handle: input.handle, name: input.name } })
        : tx.productType.create({ data: { handle: input.handle, name: input.name } })
    ).catch((e) => taken(e, "Product type"));
    await tx.productTypeAttribute.deleteMany({ where: { productTypeId: saved.id } });
    await tx.productTypeAttribute.createMany({
      data: input.attributes.map((a, position) => ({ productTypeId: saved.id, attributeId: a.attributeId, required: a.required ?? false, position })),
    });
    const after = await tx.productType.findUniqueOrThrow({
      where: { id: saved.id },
      include: { attributes: { orderBy: { position: "asc" }, include: { attribute: true } } },
    });
    await recordAudit(tx, actor, {
      action: id ? "product_type.updated" : "product_type.created",
      entityType: "ProductType",
      entityId: saved.id,
      before,
      after,
    });
    return after;
  });
}
