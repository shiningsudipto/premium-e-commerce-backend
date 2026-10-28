import { parse as parseCsv } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";
import { z } from "zod";
import type { Actor } from "../../core/actor.js";
import { DomainError, notFound } from "../../core/errors.js";
import { logger } from "../../core/logger.js";
import { currencyDigits } from "../../core/money.js";
import { pageArgs, toPage, type CursorQuery } from "../../core/pagination.js";
import { enqueue, queueNames } from "../../core/queue.js";
import { loadTopology } from "../../core/request-context.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { importProduct, type ImportedProduct } from "../catalog/product.service.js";

// Product import/export (spec §6.2): one row per variant, Shopify-style. Prices and weights
// are in human units (price "1850.00"); the job converts them with the currency's digits.
export const PRODUCT_COLUMNS = [
  "handle",
  "title",
  "description",
  "vendor",
  "tags",
  "status",
  "option1_name",
  "option1_value",
  "option2_name",
  "option2_value",
  "option3_name",
  "option3_value",
  "sku",
  "price",
  "compare_at_price",
  "cost",
  "weight_grams",
  "barcode",
  "stock",
  "categories",
] as const;
type Column = (typeof PRODUCT_COLUMNS)[number];
type Row = Partial<Record<Column, string>>;

const MAX_CONTENT = 8 * 1024 * 1024;
const MAX_ROWS = 20_000;

export type RowError = { row: number; field?: string; message: string };

function money(value: string | undefined, digits: number): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const n = Number(value.replace(/,/g, ""));
  if (!Number.isFinite(n) || n < 0) throw new Error("must be a non-negative number");
  return Math.round(n * 10 ** digits);
}

function int(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error("must be a whole number");
  return n;
}

function readRows(format: string, content: string, mapping: Record<string, string>): Row[] {
  const raw: Record<string, unknown>[] =
    format === "json"
      ? (JSON.parse(content) as Record<string, unknown>[])
      : parseCsv(content, { columns: true, skip_empty_lines: true, trim: true, bom: true });
  if (!Array.isArray(raw)) throw new DomainError("IMPORT_INVALID", "JSON imports must be an array of rows");
  if (raw.length > MAX_ROWS) throw new DomainError("IMPORT_INVALID", `At most ${MAX_ROWS} rows per import`);
  return raw.map((r) => {
    const row: Row = {};
    for (const [key, value] of Object.entries(r)) {
      const target = (mapping[key] ?? key) as Column;
      if ((PRODUCT_COLUMNS as readonly string[]).includes(target) && value !== null && value !== undefined) row[target] = String(value);
    }
    return row;
  });
}

// Groups rows into products and checks everything that can be checked without writing.
export async function planImport(format: string, content: string, mapping: Record<string, string>) {
  const rows = readRows(format, content, mapping);
  const errors: RowError[] = [];
  const market = (await loadTopology()).markets[0];
  if (!market?.priceListId) throw new DomainError("IMPORT_INVALID", "The default market has no base price list");
  const digits = currencyDigits(market.currency);

  const categories = await prisma.category.findMany({ where: { archivedAt: null }, select: { id: true, handle: true } });
  const categoryByHandle = new Map(categories.map((c) => [c.handle, c.id]));
  const products = new Map<string, ImportedProduct>();
  const skusInFile = new Map<string, number>();

  rows.forEach((row, i) => {
    const n = i + 2; // header is row 1
    const fail = (message: string, field?: Column) => errors.push({ row: n, field, message });
    if (!row.handle || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.handle)) return fail("handle is required (lowercase letters, numbers, dashes)", "handle");
    if (!row.sku) return fail("sku is required", "sku");
    if (skusInFile.has(row.sku)) return fail(`sku duplicates row ${skusInFile.get(row.sku)}`, "sku");
    skusInFile.set(row.sku, n);

    let product = products.get(row.handle);
    if (!product) {
      if (!row.title) return fail("title is required on a product's first row", "title");
      const options = ([1, 2, 3] as const).flatMap((k) => (row[`option${k}_name`] ? [{ name: row[`option${k}_name`]!, values: [] as string[] }] : []));
      const categoryIds: string[] = [];
      for (const h of (row.categories ?? "")
        .split(/[;|]/)
        .map((s) => s.trim())
        .filter(Boolean)) {
        const id = categoryByHandle.get(h);
        if (id) categoryIds.push(id);
        else fail(`unknown category ${h}`, "categories");
      }
      if (row.status && !["DRAFT", "ACTIVE"].includes(row.status.toUpperCase())) fail("status must be DRAFT or ACTIVE", "status");
      product = {
        handle: row.handle,
        title: row.title,
        description: row.description || undefined,
        vendor: row.vendor || null,
        tags: (row.tags ?? "")
          .split(/[;|,]/)
          .map((t) => t.trim())
          .filter(Boolean),
        status: row.status?.toUpperCase() === "ACTIVE" ? "ACTIVE" : "DRAFT",
        options,
        categoryIds: row.categories ? categoryIds : undefined,
        variants: [],
      };
      products.set(row.handle, product);
    }

    const optionValues: Record<string, string> = {};
    product.options.forEach((o, idx) => {
      const value = row[`option${(idx + 1) as 1 | 2 | 3}_value`];
      if (!value) return fail(`${o.name} value is required`, `option${(idx + 1) as 1 | 2 | 3}_value`);
      optionValues[o.name] = value;
      if (!o.values.includes(value)) o.values.push(value);
    });
    try {
      product.variants.push({
        sku: row.sku,
        optionValues,
        priceMinor: money(row.price, digits),
        compareAtMinor: money(row.compare_at_price, digits) ?? null,
        costMinor: money(row.cost, digits) ?? null,
        weightGrams: int(row.weight_grams) ?? null,
        barcode: row.barcode || null,
        stock: int(row.stock),
      });
    } catch (err) {
      fail((err as Error).message);
    }
  });

  // a SKU may only move within its own product
  const existing = await prisma.variant.findMany({
    where: { sku: { in: [...skusInFile.keys()] } },
    select: { sku: true, product: { select: { handle: true } } },
  });
  for (const v of existing) {
    const target = [...products.values()].find((p) => p.variants.some((x) => x.sku === v.sku));
    if (target && target.handle !== v.product.handle)
      errors.push({ row: skusInFile.get(v.sku)!, field: "sku", message: `sku ${v.sku} belongs to product ${v.product.handle}` });
  }
  const existingHandles = new Set(
    (await prisma.product.findMany({ where: { handle: { in: [...products.keys()] } }, select: { handle: true } })).map((p) => p.handle),
  );
  return {
    products: [...products.values()],
    priceListId: market.priceListId,
    errors,
    summary: {
      rows: rows.length,
      productsToCreate: [...products.keys()].filter((h) => !existingHandles.has(h)).length,
      productsToUpdate: [...products.keys()].filter((h) => existingHandles.has(h)).length,
      variants: skusInFile.size,
      errors: errors.length,
    },
  };
}

export async function createImport(actor: Actor, input: { format: "csv" | "json"; content: string; mapping: Record<string, string>; dryRun: boolean }) {
  if (input.content.length > MAX_CONTENT) throw new DomainError("IMPORT_INVALID", "File is larger than 8 MB");
  const job = await prisma.dataJob.create({
    data: {
      kind: "IMPORT",
      entity: "products",
      format: input.format,
      dryRun: input.dryRun,
      mapping: input.mapping,
      content: input.content,
      createdById: actor.id,
    },
  });
  await enqueue(queueNames.dataJob, { jobId: job.id });
  return job;
}

export async function createExport(actor: Actor, input: { format: "csv" | "json" }) {
  const job = await prisma.dataJob.create({ data: { kind: "EXPORT", entity: "products", format: input.format, createdById: actor.id } });
  await enqueue(queueNames.dataJob, { jobId: job.id });
  return job;
}

async function exportProducts(format: string) {
  const market = (await loadTopology()).markets[0];
  const digits = market ? currencyDigits(market.currency) : 2;
  const products = await prisma.product.findMany({
    where: { archivedAt: null },
    orderBy: { handle: "asc" },
    include: {
      variants: {
        where: { archivedAt: null },
        orderBy: { position: "asc" },
        include: { prices: { where: { priceListId: market?.priceListId ?? "", minQty: 1 } }, inventory: true },
      },
      categories: { include: { category: { select: { handle: true } } } },
    },
  });
  const major = (minor: number | null | undefined) => (minor === null || minor === undefined ? "" : (minor / 10 ** digits).toFixed(digits));
  const rows: Row[] = products.flatMap((p) => {
    const options = p.options as Array<{ name: string }>;
    return p.variants.map((v, i) => {
      const ov = v.optionValues as Record<string, string>;
      const first = i === 0;
      return {
        handle: p.handle,
        title: first ? p.title : "",
        description: first ? ((p.description as { text?: string } | null)?.text ?? "") : "",
        vendor: first ? (p.vendor ?? "") : "",
        tags: first ? p.tags.join(";") : "",
        status: first ? p.status : "",
        option1_name: options[0]?.name ?? "",
        option1_value: options[0] ? (ov[options[0].name] ?? "") : "",
        option2_name: options[1]?.name ?? "",
        option2_value: options[1] ? (ov[options[1].name] ?? "") : "",
        option3_name: options[2]?.name ?? "",
        option3_value: options[2] ? (ov[options[2].name] ?? "") : "",
        sku: v.sku,
        price: major(v.prices[0]?.amountMinor),
        compare_at_price: major(v.prices[0]?.compareAtMinor),
        cost: major(v.costMinor),
        weight_grams: v.weightGrams?.toString() ?? "",
        barcode: v.barcode ?? "",
        stock: String(v.inventory.reduce((s, l) => s + l.onHand, 0)),
        categories: first ? p.categories.map((c) => c.category.handle).join(";") : "",
      };
    });
  });
  return format === "json" ? JSON.stringify(rows, null, 2) : stringify(rows, { header: true, columns: [...PRODUCT_COLUMNS] });
}

// Worker: runs one job and stores its report.
export async function runJob(jobId: string) {
  const job = await prisma.dataJob.findUnique({ where: { id: jobId } });
  if (!job || job.status !== "PENDING") return;
  await prisma.dataJob.update({ where: { id: jobId }, data: { status: "RUNNING", startedAt: new Date() } });
  try {
    if (job.kind === "EXPORT") {
      const content = await exportProducts(job.format);
      await prisma.dataJob.update({ where: { id: jobId }, data: { status: "COMPLETED", content, finishedAt: new Date(), report: { bytes: content.length } } });
      return;
    }
    const plan = await planImport(job.format, job.content ?? "", job.mapping as Record<string, string>);
    if (job.dryRun || plan.errors.length) {
      await prisma.dataJob.update({
        where: { id: jobId },
        data: {
          status: plan.errors.length && !job.dryRun ? "FAILED" : "COMPLETED",
          finishedAt: new Date(),
          report: { ...plan.summary, errorList: plan.errors.slice(0, 500), applied: false } as Prisma.InputJsonValue,
        },
      });
      return;
    }
    const results: Array<{ handle: string; ok: boolean; error?: string }> = [];
    for (const p of plan.products) {
      try {
        await importProduct({ type: "admin", id: job.createdById ?? "import", roles: [], permissions: [] }, p, plan.priceListId);
        results.push({ handle: p.handle, ok: true });
      } catch (err) {
        results.push({ handle: p.handle, ok: false, error: (err as Error).message });
      }
    }
    const failed = results.filter((r) => !r.ok);
    await prisma.dataJob.update({
      where: { id: jobId },
      data: {
        status: failed.length === results.length && results.length ? "FAILED" : "COMPLETED",
        finishedAt: new Date(),
        report: { ...plan.summary, applied: true, imported: results.length - failed.length, failed: failed.slice(0, 500) } as Prisma.InputJsonValue,
      },
    });
  } catch (err) {
    logger.error({ err, jobId }, "data job failed");
    await prisma.dataJob.update({ where: { id: jobId }, data: { status: "FAILED", finishedAt: new Date(), report: { error: (err as Error).message } } });
  }
}

const jobSelect = {
  id: true,
  kind: true,
  entity: true,
  format: true,
  status: true,
  dryRun: true,
  report: true,
  createdById: true,
  startedAt: true,
  finishedAt: true,
  createdAt: true,
};

export async function listJobs(q: CursorQuery) {
  return toPage(await prisma.dataJob.findMany({ ...pageArgs(q), select: jobSelect }), q.limit);
}

export async function getJob(id: string) {
  const job = await prisma.dataJob.findUnique({ where: { id }, select: jobSelect });
  if (!job) throw notFound("Job");
  return job;
}

export async function download(id: string) {
  const job = await prisma.dataJob.findUnique({ where: { id } });
  if (!job || job.kind !== "EXPORT" || job.status !== "COMPLETED" || !job.content) throw notFound("Export file");
  return job;
}

export const importMapping = z.record(z.string(), z.enum(PRODUCT_COLUMNS));
