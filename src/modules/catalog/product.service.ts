import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { pageArgs, toPage, type CursorQuery } from "../../core/pagination.js";
import { slugify } from "../../core/text.js";
import { Prisma, type OversellPolicy, type ProductStatus } from "../../generated/prisma/client.js";
import { currentTenantId, prisma } from "../../lib/prisma.js";
import { redirectOnHandleChange } from "../content/content.service.js";
import { validateCustomFields } from "../custom-fields/custom-fields.service.js";
import { adjust } from "../inventory/inventory.service.js";
import { setVariantPrices, type PriceInput } from "../pricing/pricing.service.js";

type Tx = Prisma.TransactionClient;

export type ProductOption = { name: string; values: string[] };

export type VariantInput = {
  sku: string;
  title?: string;
  optionValues: Record<string, string>;
  barcode?: string | null;
  costMinor?: number | null;
  weightGrams?: number | null;
  position?: number;
  customFields?: Record<string, unknown>;
  prices?: PriceInput[];
  initialStock?: number;
};

export type ProductInput = {
  handle?: string;
  title: string;
  description?: unknown;
  vendor?: string | null;
  tags?: string[];
  productTypeId?: string | null;
  taxClassId?: string | null;
  options?: ProductOption[];
  attributes?: Record<string, unknown>;
  customFields?: Record<string, unknown>;
  seo?: Record<string, unknown>;
  oversellPolicy?: OversellPolicy;
  lowStockThreshold?: number | null;
  publishAt?: Date | null;
  channelIds?: string[];
  categoryIds?: string[];
};

const adminInclude = {
  variants: {
    where: { archivedAt: null },
    orderBy: { position: "asc" },
    include: { prices: true, inventory: { select: { locationId: true, onHand: true, reserved: true, available: true } } },
  },
  media: { orderBy: { position: "asc" }, include: { media: { select: { id: true, url: true, alt: true, width: true, height: true, mimeType: true } } } },
  categories: { select: { categoryId: true, position: true } },
  channels: { select: { channelId: true } },
} satisfies Prisma.ProductInclude;

export type AdminProduct = Prisma.ProductGetPayload<{ include: typeof adminInclude }>;

function taken(err: unknown, what: string): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
    throw new DomainError("ALREADY_EXISTS", `${what} already exists`, { target: err.meta?.target });
  }
  throw err;
}

async function uniqueHandle(tx: Tx, base: string): Promise<string> {
  const existing = await tx.product.findMany({ where: { handle: { startsWith: base } }, select: { handle: true } });
  const used = new Set(existing.map((p) => p.handle));
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) if (!used.has(`${base}-${i}`)) return `${base}-${i}`;
}

// Attribute values must reference defined attributes; select-type values must be allowed.
async function validateAttributes(tx: Tx, attributes: Record<string, unknown>) {
  const handles = Object.keys(attributes);
  if (!handles.length) return;
  const defs = await tx.attributeDefinition.findMany({ where: { handle: { in: handles } } });
  const byHandle = new Map(defs.map((d) => [d.handle, d]));
  const errors: Record<string, string> = {};
  for (const [key, value] of Object.entries(attributes)) {
    const def = byHandle.get(key);
    if (!def) {
      errors[key] = "unknown attribute";
      continue;
    }
    if (["SELECT", "MULTI_SELECT", "COLOR"].includes(def.type) && Array.isArray(def.values) && def.values.length) {
      const allowed = new Set((def.values as Array<{ value: string }>).map((v) => v.value));
      const given = Array.isArray(value) ? value : [value];
      const bad = given.filter((v) => !allowed.has(String(v)));
      if (bad.length) errors[key] = `not allowed: ${bad.join(", ")}`;
    }
  }
  if (Object.keys(errors).length) throw new DomainError("VALIDATION_FAILED", "Invalid attributes", errors);
}

function validateVariantOptions(options: ProductOption[], optionValues: Record<string, string>) {
  const names = options.map((o) => o.name);
  const extra = Object.keys(optionValues).filter((k) => !names.includes(k));
  if (extra.length) throw new DomainError("VALIDATION_FAILED", `Unknown option(s): ${extra.join(", ")}`);
  for (const option of options) {
    const value = optionValues[option.name];
    if (value === undefined) throw new DomainError("VALIDATION_FAILED", `Variant is missing option ${option.name}`);
    if (!option.values.includes(value)) throw new DomainError("VALIDATION_FAILED", `${value} is not a value of ${option.name}`);
  }
}

const variantTitle = (v: Pick<VariantInput, "title" | "optionValues">) => v.title || Object.values(v.optionValues).join(" / ") || "Default";

// Denormalized text for the search index (spec §3.6 search).
async function refreshSearchText(tx: Tx, productId: string) {
  const p = await tx.product.findUniqueOrThrow({
    where: { id: productId },
    select: { title: true, handle: true, vendor: true, tags: true, variants: { where: { archivedAt: null }, select: { sku: true, optionValues: true } } },
  });
  const parts = [
    p.title,
    p.vendor ?? "",
    p.tags.join(" "),
    p.handle.replace(/-/g, " "),
    ...p.variants.flatMap((v) => [v.sku, ...Object.values((v.optionValues ?? {}) as Record<string, string>)]),
  ];
  await tx.product.update({ where: { id: productId }, data: { searchText: [...new Set(parts.filter(Boolean))].join(" ").slice(0, 10_000) } });
}

async function createVariantRow(tx: Tx, actor: Actor, productId: string, options: ProductOption[], v: VariantInput) {
  validateVariantOptions(options, v.optionValues);
  const customFields = await validateCustomFields("VARIANT", v.customFields ?? {});
  const row = await tx.variant
    .create({
      data: {
        productId,
        sku: v.sku,
        title: variantTitle(v),
        optionValues: v.optionValues,
        barcode: v.barcode,
        costMinor: v.costMinor,
        weightGrams: v.weightGrams,
        position: v.position ?? 0,
        customFields: customFields as Prisma.InputJsonValue,
      },
    })
    .catch((e) => taken(e, `SKU ${v.sku}`));
  if (v.prices?.length) await setVariantPrices(actor, row.id, v.prices, tx);
  if (v.initialStock) await adjust(tx, actor, { variantId: row.id, delta: v.initialStock, reason: "RECEIVED", note: "Initial stock" });
  return row;
}

async function assertUniqueCombinations(tx: Tx, productId: string) {
  const variants = await tx.variant.findMany({ where: { productId, archivedAt: null }, select: { optionValues: true } });
  const keys = variants.map((v) => JSON.stringify(Object.entries(v.optionValues as Record<string, string>).sort()));
  if (new Set(keys).size !== keys.length) throw new DomainError("CONFLICT", "Two variants have the same option values");
}

export async function getAdminProduct(id: string, db: Tx | typeof prisma = prisma): Promise<AdminProduct> {
  const product = await db.product.findUnique({ where: { id }, include: adminInclude });
  if (!product) throw notFound("Product");
  return product;
}

export async function listAdminProducts(q: CursorQuery & { q?: string; status?: ProductStatus; categoryId?: string; vendor?: string }) {
  const rows = await prisma.product.findMany({
    ...pageArgs(q),
    where: {
      status: q.status,
      vendor: q.vendor,
      ...(q.q ? { OR: [{ title: { contains: q.q, mode: "insensitive" } }, { variants: { some: { sku: { contains: q.q, mode: "insensitive" } } } }] } : {}),
      ...(q.categoryId ? { categories: { some: { categoryId: q.categoryId } } } : {}),
    },
    select: {
      id: true,
      handle: true,
      title: true,
      status: true,
      vendor: true,
      publishAt: true,
      createdAt: true,
      updatedAt: true,
      _count: { select: { variants: { where: { archivedAt: null } } } },
      media: { take: 1, orderBy: { position: "asc" }, select: { media: { select: { url: true, alt: true } } } },
    },
  });
  return toPage(
    rows.map(({ _count, media, ...p }) => ({ ...p, variantCount: _count.variants, image: media[0]?.media ?? null })),
    q.limit,
  );
}

async function setRelations(tx: Tx, productId: string, input: Pick<ProductInput, "channelIds" | "categoryIds">) {
  if (input.channelIds) {
    await tx.productChannel.deleteMany({ where: { productId } });
    await tx.productChannel.createMany({ data: input.channelIds.map((channelId) => ({ productId, channelId })) });
  }
  if (input.categoryIds) {
    await tx.productCategory.deleteMany({ where: { productId, categoryId: { notIn: input.categoryIds } } });
    await tx.productCategory.createMany({ data: input.categoryIds.map((categoryId) => ({ productId, categoryId })), skipDuplicates: true });
  }
}

import { assertProductQuota } from "../platform/platform.service.js";

export async function createProduct(actor: Actor, input: ProductInput & { variants?: VariantInput[] }) {
  await assertProductQuota();
  return prisma.$transaction(
    async (tx) => {
      const handle = input.handle ?? (await uniqueHandle(tx, slugify(input.title)));
      const attributes = input.attributes ?? {};
      await validateAttributes(tx, attributes);
      const customFields = await validateCustomFields("PRODUCT", input.customFields ?? {});
      const options = input.options ?? [];
      const product = await tx.product
        .create({
          data: {
            handle,
            title: input.title,
            description: input.description as Prisma.InputJsonValue | undefined,
            vendor: input.vendor,
            tags: input.tags ?? [],
            productTypeId: input.productTypeId,
            taxClassId: input.taxClassId,
            options: options as Prisma.InputJsonValue,
            attributes: attributes as Prisma.InputJsonValue,
            customFields: customFields as Prisma.InputJsonValue,
            seo: (input.seo ?? {}) as Prisma.InputJsonValue,
            oversellPolicy: input.oversellPolicy,
            lowStockThreshold: input.lowStockThreshold,
            publishAt: input.publishAt,
          },
        })
        .catch((e) => taken(e, `Handle ${handle}`));
      await setRelations(tx, product.id, input);
      for (const [i, v] of (input.variants ?? []).entries()) await createVariantRow(tx, actor, product.id, options, { position: i, ...v });
      await assertUniqueCombinations(tx, product.id);
      await refreshSearchText(tx, product.id);
      const after = await getAdminProduct(product.id, tx);
      await recordAudit(tx, actor, { action: "product.created", entityType: "Product", entityId: product.id, after });
      await writeEvent(tx, "product.created", { productId: product.id, handle }, actor);
      return after;
    },
    { timeout: 30_000 },
  );
}

export async function updateProduct(actor: Actor, id: string, input: Partial<ProductInput> & { version: number }) {
  return prisma.$transaction(
    async (tx) => {
      const before = await getAdminProduct(id, tx);
      if (input.attributes) await validateAttributes(tx, input.attributes);
      const customFields = input.customFields ? await validateCustomFields("PRODUCT", input.customFields) : undefined;
      if (input.options) {
        for (const v of before.variants) validateVariantOptions(input.options, v.optionValues as Record<string, string>);
      }
      const res = await tx.product
        .updateMany({
          where: { id, version: input.version },
          data: {
            handle: input.handle,
            title: input.title,
            description: input.description as Prisma.InputJsonValue | undefined,
            vendor: input.vendor,
            tags: input.tags,
            productTypeId: input.productTypeId,
            taxClassId: input.taxClassId,
            options: input.options as Prisma.InputJsonValue | undefined,
            attributes: input.attributes as Prisma.InputJsonValue | undefined,
            customFields: customFields as Prisma.InputJsonValue | undefined,
            seo: input.seo as Prisma.InputJsonValue | undefined,
            oversellPolicy: input.oversellPolicy,
            lowStockThreshold: input.lowStockThreshold,
            publishAt: input.publishAt,
            version: { increment: 1 },
          },
        })
        .catch((e) => taken(e, `Handle ${input.handle}`));
      if (res.count === 0) throw new DomainError("VERSION_CONFLICT", "Product was changed by someone else; reload");
      await setRelations(tx, id, input);
      if (input.handle) await redirectOnHandleChange(tx, actor, "/products", before.handle, input.handle);
      await refreshSearchText(tx, id);
      const after = await getAdminProduct(id, tx);
      await recordAudit(tx, actor, { action: "product.updated", entityType: "Product", entityId: id, before, after });
      await writeEvent(tx, "product.updated", { productId: id, handle: after.handle, previousHandle: before.handle }, actor);
      return after;
    },
    { timeout: 30_000 },
  );
}

// DRAFT ⇄ ACTIVE, any → ARCHIVED (spec §14.8 subset for products). A future publishAt keeps
// an ACTIVE product hidden until the worker's scheduled-publish job makes it visible.
export async function setProductStatus(actor: Actor, id: string, status: ProductStatus) {
  return prisma.$transaction(async (tx) => {
    const before = await getAdminProduct(id, tx);
    if (status === "ACTIVE" && !before.variants.some((v) => v.prices.length)) {
      throw new DomainError("CONFLICT", "Add at least one priced variant before publishing");
    }
    const visibleNow = status === "ACTIVE" && (!before.publishAt || before.publishAt <= new Date());
    await tx.product.update({
      where: { id },
      data: {
        status,
        archivedAt: status === "ARCHIVED" ? new Date() : null,
        publishedAt: visibleNow ? (before.publishedAt ?? new Date()) : before.publishedAt,
        version: { increment: 1 },
      },
    });
    const after = await getAdminProduct(id, tx);
    await recordAudit(tx, actor, {
      action: `product.status.${status.toLowerCase()}`,
      entityType: "Product",
      entityId: id,
      before: { status: before.status },
      after: { status },
    });
    const event = status === "ARCHIVED" ? "product.archived" : visibleNow ? "product.published" : "product.updated";
    await writeEvent(tx, event, { productId: id, handle: after.handle }, actor);
    return after;
  });
}

// ── Variants ─────────────────────────────────────────────────────────────────

export async function addVariant(actor: Actor, productId: string, input: VariantInput) {
  return prisma.$transaction(async (tx) => {
    const product = await getAdminProduct(productId, tx);
    const variant = await createVariantRow(tx, actor, productId, product.options as ProductOption[], {
      position: product.variants.length,
      ...input,
    });
    await assertUniqueCombinations(tx, productId);
    await refreshSearchText(tx, productId);
    await recordAudit(tx, actor, { action: "variant.created", entityType: "Variant", entityId: variant.id, after: variant });
    await writeEvent(tx, "product.updated", { productId, handle: product.handle }, actor);
    return getAdminProduct(productId, tx);
  });
}

export async function updateVariant(actor: Actor, variantId: string, input: Partial<Omit<VariantInput, "prices" | "initialStock">> & { version: number }) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.variant.findUnique({ where: { id: variantId }, include: { product: true } });
    if (!before) throw notFound("Variant");
    const optionValues = input.optionValues ?? (before.optionValues as Record<string, string>);
    validateVariantOptions(before.product.options as ProductOption[], optionValues);
    const customFields = input.customFields ? await validateCustomFields("VARIANT", input.customFields) : undefined;
    const res = await tx.variant
      .updateMany({
        where: { id: variantId, version: input.version },
        data: {
          sku: input.sku,
          title: input.title ?? (input.optionValues ? variantTitle({ optionValues }) : undefined),
          optionValues: input.optionValues,
          barcode: input.barcode,
          costMinor: input.costMinor,
          weightGrams: input.weightGrams,
          position: input.position,
          customFields: customFields as Prisma.InputJsonValue | undefined,
          version: { increment: 1 },
        },
      })
      .catch((e) => taken(e, `SKU ${input.sku}`));
    if (res.count === 0) throw new DomainError("VERSION_CONFLICT", "Variant was changed by someone else; reload");
    await assertUniqueCombinations(tx, before.productId);
    await refreshSearchText(tx, before.productId);
    const after = await tx.variant.findUniqueOrThrow({ where: { id: variantId } });
    await recordAudit(tx, actor, { action: "variant.updated", entityType: "Variant", entityId: variantId, before, after });
    await writeEvent(tx, "product.updated", { productId: before.productId, handle: before.product.handle }, actor);
    return getAdminProduct(before.productId, tx);
  });
}

export async function archiveVariant(actor: Actor, variantId: string) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.variant.findUnique({ where: { id: variantId }, include: { product: true } });
    if (!before) throw notFound("Variant");
    await tx.variant.update({ where: { id: variantId }, data: { archivedAt: new Date(), version: { increment: 1 } } });
    await refreshSearchText(tx, before.productId);
    await recordAudit(tx, actor, { action: "variant.archived", entityType: "Variant", entityId: variantId, before });
    await writeEvent(tx, "product.updated", { productId: before.productId, handle: before.product.handle }, actor);
    return getAdminProduct(before.productId, tx);
  });
}

// Variant matrix generator (spec §6.2): creates a variant for every option combination
// that doesn't exist yet. SKUs are "<prefix>-<VALUE>-<VALUE>".
export async function generateVariants(actor: Actor, productId: string, input: { skuPrefix: string; prices?: PriceInput[] }) {
  return prisma.$transaction(
    async (tx) => {
      const product = await getAdminProduct(productId, tx);
      const options = product.options as ProductOption[];
      if (!options.length) throw new DomainError("BAD_REQUEST", "Define product options first");
      const combos = options.reduce<Record<string, string>[]>(
        (acc, o) => acc.flatMap((combo) => o.values.map((value) => ({ ...combo, [o.name]: value }))),
        [{}],
      );
      const existing = new Set(product.variants.map((v) => JSON.stringify(Object.entries(v.optionValues as Record<string, string>).sort())));
      let position = product.variants.length;
      let created = 0;
      for (const combo of combos) {
        if (existing.has(JSON.stringify(Object.entries(combo).sort()))) continue;
        const sku = [input.skuPrefix, ...Object.values(combo).map((v) => slugify(v).toUpperCase())].join("-");
        await createVariantRow(tx, actor, productId, options, { sku, optionValues: combo, prices: input.prices, position: position++ });
        created++;
      }
      await refreshSearchText(tx, productId);
      await recordAudit(tx, actor, { action: "variant.generated", entityType: "Product", entityId: productId, after: { created } });
      await writeEvent(tx, "product.updated", { productId, handle: product.handle }, actor);
      return getAdminProduct(productId, tx);
    },
    { timeout: 60_000 },
  );
}

export async function setProductMedia(actor: Actor, productId: string, items: Array<{ mediaId: string; variantIds?: string[] }>) {
  return prisma.$transaction(async (tx) => {
    const before = await getAdminProduct(productId, tx);
    const variantIds = new Set(before.variants.map((v) => v.id));
    for (const item of items) {
      const bad = (item.variantIds ?? []).filter((v) => !variantIds.has(v));
      if (bad.length) throw new DomainError("BAD_REQUEST", "Media mapped to a variant of another product", { variantIds: bad });
    }
    await tx.productMedia.deleteMany({ where: { productId } });
    await tx.productMedia.createMany({
      data: items.map((item, position) => ({ productId, mediaId: item.mediaId, position, variantIds: item.variantIds ?? [] })),
    });
    const after = await getAdminProduct(productId, tx);
    await recordAudit(tx, actor, { action: "product.media_set", entityType: "Product", entityId: productId, before: before.media, after: after.media });
    await writeEvent(tx, "product.updated", { productId, handle: after.handle }, actor);
    return after;
  });
}

// Worker job: products whose publishAt has passed become visible (spec P8 schedule).
export async function publishDueProducts() {
  const due = await prisma.product.findMany({
    where: { status: "ACTIVE", publishedAt: null, publishAt: { lte: new Date() }, archivedAt: null },
    select: { id: true, handle: true },
    take: 500,
  });
  for (const p of due) {
    await prisma.$transaction(async (tx) => {
      const res = await tx.product.updateMany({ where: { id: p.id, publishedAt: null }, data: { publishedAt: new Date() } });
      if (res.count) await writeEvent(tx, "product.published", { productId: p.id, handle: p.handle, scheduled: true }, { type: "system" });
    });
  }
  return due.length;
}

// ── Import (spec §6.2) ───────────────────────────────────────────────────────

export type ImportedVariant = {
  sku: string;
  optionValues: Record<string, string>;
  priceMinor?: number;
  compareAtMinor?: number | null;
  costMinor?: number | null;
  weightGrams?: number | null;
  barcode?: string | null;
  // absolute on-hand count at the default location
  stock?: number;
};

export type ImportedProduct = {
  handle: string;
  title: string;
  description?: string;
  vendor?: string | null;
  tags?: string[];
  status?: "DRAFT" | "ACTIVE";
  options: ProductOption[];
  categoryIds?: string[];
  variants: ImportedVariant[];
};

// Upserts one product by handle and its variants by SKU. Prices go to `priceListId`; stock
// is set as a cycle count so the ledger shows the import.
export async function importProduct(actor: Actor, p: ImportedProduct, priceListId: string) {
  return prisma.$transaction(
    async (tx) => {
      const existing = await tx.product.findUnique({
        where: { tenantId_handle: { tenantId: currentTenantId(), handle: p.handle } },
        include: { variants: true },
      });
      const description = p.description?.trim()
        ? ({
            type: "doc",
            content: p.description
              .split(/\n{2,}/)
              .map((para) => para.trim())
              .filter(Boolean)
              .map((para) => ({ type: "paragraph", content: [{ type: "text", text: para }] })),
          } as Prisma.InputJsonValue)
        : undefined;
      const product = existing
        ? await tx.product.update({
            where: { id: existing.id },
            data: { title: p.title, description, vendor: p.vendor, tags: p.tags, options: p.options as Prisma.InputJsonValue, version: { increment: 1 } },
          })
        : await tx.product.create({
            data: { handle: p.handle, title: p.title, description, vendor: p.vendor, tags: p.tags ?? [], options: p.options as Prisma.InputJsonValue },
          });
      if (p.categoryIds) await setRelations(tx, product.id, { categoryIds: p.categoryIds });

      let created = 0;
      let updated = 0;
      for (const [i, v] of p.variants.entries()) {
        const prices =
          v.priceMinor !== undefined ? [{ priceListId, amountMinor: v.priceMinor, compareAtMinor: v.compareAtMinor ?? null, minQty: 1 }] : undefined;
        const current = existing?.variants.find((x) => x.sku === v.sku);
        if (!current) {
          await createVariantRow(tx, actor, product.id, p.options, {
            sku: v.sku,
            optionValues: v.optionValues,
            costMinor: v.costMinor,
            weightGrams: v.weightGrams,
            barcode: v.barcode,
            position: i,
            prices,
            initialStock: v.stock,
          });
          created++;
          continue;
        }
        validateVariantOptions(p.options, v.optionValues);
        await tx.variant.update({
          where: { id: current.id },
          data: {
            optionValues: v.optionValues,
            title: variantTitle({ optionValues: v.optionValues }),
            costMinor: v.costMinor,
            weightGrams: v.weightGrams,
            barcode: v.barcode,
            archivedAt: null,
            version: { increment: 1 },
          },
        });
        if (prices) await setVariantPrices(actor, current.id, prices, tx);
        if (v.stock !== undefined) {
          const level = await tx.inventoryLevel.findFirst({ where: { variantId: current.id }, orderBy: { updatedAt: "desc" } });
          const delta = v.stock - (level?.onHand ?? 0);
          if (delta !== 0) await adjust(tx, actor, { variantId: current.id, delta, reason: "CYCLE_COUNT", note: "Import" });
        }
        updated++;
      }
      await assertUniqueCombinations(tx, product.id);
      if (p.status === "ACTIVE" && product.status !== "ACTIVE") {
        await tx.product.update({ where: { id: product.id }, data: { status: "ACTIVE", publishedAt: product.publishedAt ?? new Date() } });
      }
      await refreshSearchText(tx, product.id);
      await recordAudit(tx, actor, {
        action: "product.imported",
        entityType: "Product",
        entityId: product.id,
        after: { handle: p.handle, variantsCreated: created, variantsUpdated: updated },
      });
      await writeEvent(tx, existing ? "product.updated" : "product.created", { productId: product.id, handle: product.handle }, actor);
      return { created: !existing, variantsCreated: created, variantsUpdated: updated };
    },
    { timeout: 60_000 },
  );
}
