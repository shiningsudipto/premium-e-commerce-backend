import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { TtlCache } from "../../core/cache.js";
import { DomainError, notFound } from "../../core/errors.js";
import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { calculateTax, type TaxInput, type TaxRateInfo, type TaxResult } from "./tax.engine.js";

// TaxCalculator adapter boundary (spec §11.4): Phase 1 uses manual rates; an external
// service would replace `calculate` without changing callers.
const rateCache = new TtlCache<TaxRateInfo[]>(30_000);

export async function calculate(input: Omit<TaxInput, "rates">): Promise<TaxResult> {
  const rates = await rateCache.get("all", () =>
    prisma.taxRate.findMany({ select: { taxClassId: true, country: true, region: true, rateBps: true, shipping: true } }),
  );
  return calculateTax({ ...input, rates });
}

// ── Admin ────────────────────────────────────────────────────────────────────

export const listTaxClasses = () => prisma.taxClass.findMany({ orderBy: { name: "asc" } });
export const listTaxRates = () => prisma.taxRate.findMany({ orderBy: [{ country: "asc" }, { region: "asc" }] });

export async function saveTaxClass(actor: Actor, id: string | null, input: { handle: string; name: string }) {
  return prisma.$transaction(async (tx) => {
    const before = id ? await tx.taxClass.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Tax class");
    const saved = await (id ? tx.taxClass.update({ where: { id }, data: input }) : tx.taxClass.create({ data: input })).catch((err) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new DomainError("ALREADY_EXISTS", "Handle taken");
      throw err;
    });
    await recordAudit(tx, actor, { action: id ? "tax_class.updated" : "tax_class.created", entityType: "TaxClass", entityId: saved.id, before, after: saved });
    return saved;
  });
}

export type TaxRateInput = { taxClassId?: string | null; name: string; country: string; region?: string | null; rateBps: number; shipping?: boolean };

export async function saveTaxRate(actor: Actor, id: string | null, input: TaxRateInput) {
  const rate = await prisma.$transaction(async (tx) => {
    const before = id ? await tx.taxRate.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Tax rate");
    const saved = id ? await tx.taxRate.update({ where: { id }, data: input }) : await tx.taxRate.create({ data: input });
    await recordAudit(tx, actor, { action: id ? "tax_rate.updated" : "tax_rate.created", entityType: "TaxRate", entityId: saved.id, before, after: saved });
    return saved;
  });
  rateCache.clear();
  return rate;
}

export async function deleteTaxRate(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const before = await tx.taxRate.findUnique({ where: { id } });
    if (!before) throw notFound("Tax rate");
    await tx.taxRate.delete({ where: { id } });
    await recordAudit(tx, actor, { action: "tax_rate.deleted", entityType: "TaxRate", entityId: id, before });
  });
  rateCache.clear();
}
