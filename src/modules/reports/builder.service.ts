import { stringify } from "csv-stringify/sync";
import { notificationSender } from "../../adapters/notification.js";
import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { SOURCES, reportDefinition, type ReportDefinition } from "./builder.engine.js";

const sql = Prisma.sql;
const raw = Prisma.raw;

// Runs a definition: only whitelisted SQL fragments are used for columns; values are bound.
export async function runReport(def: ReportDefinition, range?: { from?: Date; to?: Date }) {
  const src = SOURCES[def.source];
  const dims = src.dimensions as Record<string, string>;
  const mets = src.metrics as Record<string, string>;
  const filt = src.filters as Record<string, string>;
  const to = range?.to ?? new Date();
  const from = range?.from ?? new Date(to.getTime() - def.lastDays * 86400_000);

  const select = [...def.dimensions.map((d) => raw(`${dims[d]} AS "${d}"`)), ...def.metrics.map((m) => raw(`${mets[m]} AS "${m}"`))];
  const where = [raw(src.baseWhere), sql`${raw(src.dateColumn)} BETWEEN ${from} AND ${to}`];
  for (const f of def.filters) {
    const values = Array.isArray(f.value) ? f.value : [f.value];
    where.push(f.op === "in" ? sql`${raw(filt[f.field]!)} = ANY(${values}::text[])` : sql`${raw(filt[f.field]!)} = ${values[0]}`);
  }
  const group = def.dimensions.length ? sql`GROUP BY ${raw(def.dimensions.map((_, i) => String(i + 1)).join(", "))}` : Prisma.empty;
  const order = def.sort
    ? raw(`ORDER BY "${def.sort.by}" ${def.sort.dir === "asc" ? "ASC" : "DESC"} NULLS LAST`)
    : def.dimensions.length
      ? raw(`ORDER BY 1`)
      : Prisma.empty;

  const rows = await prisma.$queryRaw<Array<Record<string, unknown>>>`
    SELECT ${Prisma.join(select, ", ")} FROM ${raw(src.table)}
    WHERE ${Prisma.join(where, " AND ")}
    ${group} ${order} LIMIT ${def.limit}`;
  const columns = [...def.dimensions, ...def.metrics];
  return {
    from,
    to,
    columns,
    rows: rows.map((r) =>
      Object.fromEntries(
        columns.map((c) => [c, typeof r[c] === "bigint" ? Number(r[c]) : r[c] instanceof Date ? (r[c] as Date).toISOString() : (r[c] ?? null)]),
      ),
    ),
  };
}

export const toCsv = (result: { columns: string[]; rows: Array<Record<string, unknown>> }) => stringify(result.rows, { header: true, columns: result.columns });

// ── Saved and scheduled reports ──────────────────────────────────────────────

export type SavedReportInput = { name: string; definition: unknown; schedule?: "daily" | "weekly" | null; recipients?: string[] };

export const listSaved = (ownerId: string, all: boolean) => prisma.savedReport.findMany({ where: all ? {} : { ownerId }, orderBy: { updatedAt: "desc" } });

export async function getSaved(id: string) {
  const r = await prisma.savedReport.findUnique({ where: { id } });
  if (!r) throw notFound("Report");
  return r;
}

export async function saveReport(actor: Actor, id: string | null, input: SavedReportInput) {
  const definition = reportDefinition.parse(input.definition);
  if (input.schedule && !input.recipients?.length) throw new DomainError("VALIDATION_FAILED", "Scheduled reports need at least one recipient");
  return prisma.$transaction(async (tx) => {
    const before = id ? await tx.savedReport.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Report");
    const data = {
      name: input.name,
      source: definition.source,
      definition: definition as Prisma.InputJsonValue,
      schedule: input.schedule ?? null,
      recipients: input.recipients ?? [],
    };
    const saved = id ? await tx.savedReport.update({ where: { id }, data }) : await tx.savedReport.create({ data: { ...data, ownerId: actor.id! } });
    await recordAudit(tx, actor, { action: id ? "report.updated" : "report.created", entityType: "SavedReport", entityId: saved.id, before, after: saved });
    return saved;
  });
}

export async function deleteReport(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const before = await tx.savedReport.findUnique({ where: { id } });
    if (!before) throw notFound("Report");
    await tx.savedReport.delete({ where: { id } });
    await recordAudit(tx, actor, { action: "report.deleted", entityType: "SavedReport", entityId: id, before });
  });
}

// Scheduled (hourly): emails due reports as CSV attachments (spec §6.12 scheduled delivery).
export async function sendDueReports() {
  const now = Date.now();
  const due = (await prisma.savedReport.findMany({ where: { schedule: { not: null } } })).filter((r) => {
    const every = r.schedule === "weekly" ? 7 * 86400_000 : 86400_000;
    return !r.lastRunAt || now - r.lastRunAt.getTime() >= every - 5 * 60_000;
  });
  for (const r of due) {
    const result = await runReport(reportDefinition.parse(r.definition));
    const csv = toCsv(result);
    for (const to of r.recipients) {
      await notificationSender.sendEmail({
        to,
        subject: `Report: ${r.name}`,
        text: `${r.name}: ${result.rows.length} rows, ${result.from.toISOString().slice(0, 10)} to ${result.to.toISOString().slice(0, 10)}. The CSV is attached.`,
        html: `<p>${r.name.replace(/[<>&]/g, "")}: ${result.rows.length} rows. The CSV is attached.</p>`,
        attachments: [{ filename: `${r.name.replace(/[^\w-]+/g, "-").toLowerCase()}.csv`, content: csv, contentType: "text/csv" }],
      });
    }
    await prisma.savedReport.update({ where: { id: r.id }, data: { lastRunAt: new Date() } });
  }
  return due.length;
}
