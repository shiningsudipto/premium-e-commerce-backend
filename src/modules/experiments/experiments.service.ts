import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { TtlCache } from "../../core/cache.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { Prisma, type ExperimentStatus } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { mongoReady } from "../../mongo/connection.js";
import { AnalyticsEventModel } from "../../mongo/models.js";
import { assign, compareConversion, variantsSchema, type Variant } from "./experiments.engine.js";

// A/B testing (spec §5.1). The storefront asks for assignments once per visitor and keeps them
// in a cookie; it sends exposures through the analytics beacon and puts the assignments on the
// cart, so orders carry them and results can join conversions to variants.

const running = new TtlCache<Array<{ key: string; variants: Variant[]; trafficPercent: number }>>(30_000);

export function clearExperimentCache() {
  running.clear();
}

export async function assignments(visitorId: string) {
  const list = await running.get("all", async () =>
    (await prisma.experiment.findMany({ where: { status: "RUNNING" } })).map((e) => ({
      key: e.key,
      variants: variantsSchema.parse(e.variants),
      trafficPercent: e.trafficPercent,
    })),
  );
  const out: Record<string, string> = {};
  for (const e of list) {
    const variant = assign(e.key, visitorId, e.variants, e.trafficPercent);
    if (variant) out[e.key] = variant;
  }
  return out;
}

export const listExperiments = () => prisma.experiment.findMany({ orderBy: { createdAt: "desc" } });

export async function saveExperiment(
  actor: Actor,
  id: string | null,
  input: { key: string; name: string; variants: Variant[]; trafficPercent: number; version?: number },
) {
  const row = await prisma.$transaction(async (tx) => {
    const before = id ? await tx.experiment.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Experiment");
    if (before && input.version !== undefined && before.version !== input.version) throw new DomainError("VERSION_CONFLICT", "Experiment was changed; reload");
    // changing variants of a running experiment would reshuffle visitors mid-test
    if (before?.status === "RUNNING" && JSON.stringify(before.variants) !== JSON.stringify(input.variants)) {
      throw new DomainError("CONFLICT", "Stop the experiment before changing its variants");
    }
    const { version: _v, ...data } = input;
    const saved = await (
      id
        ? tx.experiment.update({ where: { id }, data: { ...data, variants: data.variants as Prisma.InputJsonValue, version: { increment: 1 } } })
        : tx.experiment.create({ data: { ...data, variants: data.variants as Prisma.InputJsonValue } })
    ).catch((err) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new DomainError("ALREADY_EXISTS", "Key taken");
      throw err;
    });
    await recordAudit(tx, actor, {
      action: id ? "experiment.updated" : "experiment.created",
      entityType: "Experiment",
      entityId: saved.id,
      before,
      after: saved,
    });
    return saved;
  });
  clearExperimentCache();
  return row;
}

export async function setStatus(actor: Actor, id: string, status: ExperimentStatus) {
  const row = await prisma.$transaction(async (tx) => {
    const before = await tx.experiment.findUnique({ where: { id } });
    if (!before) throw notFound("Experiment");
    if (before.status === "STOPPED" && status === "RUNNING")
      throw new DomainError("INVALID_STATE_TRANSITION", "A stopped experiment can't restart; create a new one");
    const saved = await tx.experiment.update({
      where: { id },
      data: {
        status,
        startedAt: status === "RUNNING" ? new Date() : before.startedAt,
        stoppedAt: status === "STOPPED" ? new Date() : null,
        version: { increment: 1 },
      },
    });
    await recordAudit(tx, actor, {
      action: `experiment.${status.toLowerCase()}`,
      entityType: "Experiment",
      entityId: id,
      before: { status: before.status },
      after: { status },
    });
    await writeEvent(tx, "experiment.updated", { experimentId: id, key: saved.key, status }, actor);
    return saved;
  });
  clearExperimentCache();
  return row;
}

// Per variant: exposed visitors (Mongo), orders, conversion rate, revenue and AOV, with a
// significance test against the first variant (the control).
export async function results(id: string) {
  const e = await prisma.experiment.findUnique({ where: { id } });
  if (!e) throw notFound("Experiment");
  const variants = variantsSchema.parse(e.variants);
  const from = e.startedAt ?? e.createdAt;
  const to = e.stoppedAt ?? new Date();

  const exposures = mongoReady()
    ? await AnalyticsEventModel.aggregate<{ _id: string; visitors: number }>([
        { $match: { type: "experiment_exposure", [`experiments.${e.key}`]: { $exists: true }, occurredAt: { $gte: from, $lte: to } } },
        { $group: { _id: { variant: `$experiments.${e.key}`, visitor: "$visitorId" } } },
        { $group: { _id: "$_id.variant", visitors: { $sum: 1 } } },
      ])
    : [];
  const orders = await prisma.$queryRaw<Array<{ variant: string; orders: bigint; revenue: bigint }>>`
    SELECT o."experiments" ->> ${e.key} AS "variant", COUNT(*) AS "orders", SUM(o."totalMinor") AS "revenue"
    FROM "Order" o
    WHERE o."experiments" ? ${e.key} AND o."status" NOT IN ('CANCELLED', 'DRAFT') AND o."createdAt" BETWEEN ${from} AND ${to}
    GROUP BY 1`;

  const rows = variants.map((v) => {
    const visitors = exposures.find((x) => x._id === v.key)?.visitors ?? 0;
    const o = orders.find((x) => x.variant === v.key);
    const conversions = Number(o?.orders ?? 0);
    const revenue = Number(o?.revenue ?? 0);
    return {
      variant: v.key,
      weight: v.weight,
      visitors,
      orders: conversions,
      conversionRate: visitors ? conversions / visitors : null,
      revenueMinor: revenue,
      averageOrderMinor: conversions ? Math.round(revenue / conversions) : 0,
    };
  });
  const control = rows[0]!;
  return {
    key: e.key,
    status: e.status,
    from,
    to,
    exposuresAvailable: mongoReady(),
    variants: rows.map((r, i) => ({
      ...r,
      ...(i === 0
        ? { lift: null, pValue: null }
        : compareConversion({ visitors: control.visitors, conversions: control.orders }, { visitors: r.visitors, conversions: r.orders })),
    })),
  };
}
