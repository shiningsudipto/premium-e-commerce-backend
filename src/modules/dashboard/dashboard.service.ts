import type { Response } from "express";
import { settings } from "../../contracts/settings.js";
import { onChange } from "../../core/change-listener.js";
import { logger } from "../../core/logger.js";
import { prisma } from "../../lib/prisma.js";

// Admin dashboard (spec §6.1): today against yesterday at the same time, live carts, work
// queues and alerts. The real-time stream (flag `realtime_dashboard`) pushes a fresh summary
// when orders, payments or stock change.

const startOfDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

async function salesBetween(from: Date, to: Date) {
  const rows = await prisma.order.groupBy({
    by: ["currency"],
    where: { placedAt: { gte: from, lt: to }, status: { notIn: ["CANCELLED", "DRAFT"] } },
    _count: true,
    _sum: { totalMinor: true },
  });
  return rows.map((r) => ({ currency: r.currency, orders: r._count, revenueMinor: r._sum.totalMinor ?? 0 }));
}

export async function summary() {
  const now = new Date();
  const today = startOfDay(now);
  const yesterday = new Date(today.getTime() - 86400_000);
  const sameTimeYesterday = new Date(now.getTime() - 86400_000);
  const threshold = await settings.get("inventory.low_stock_threshold");

  const [todaySales, yesterdaySales, activeCarts, toFulfill, lowStock, fraud, webhooks, approvals, reviews, returns, failedPayments, applications] =
    await Promise.all([
      salesBetween(today, now),
      salesBetween(yesterday, sameTimeYesterday),
      prisma.cart.count({ where: { status: "ACTIVE", updatedAt: { gte: new Date(now.getTime() - 15 * 60_000) }, lines: { some: {} } } }),
      prisma.order.count({ where: { status: { in: ["PAID", "PROCESSING", "PARTIALLY_FULFILLED"] } } }),
      prisma.$queryRaw<[{ n: bigint }]>`SELECT COUNT(*) AS "n" FROM "InventoryLevel" WHERE "available" <= COALESCE("lowStockThreshold", ${threshold})`,
      prisma.affiliateFraudFlag.count({ where: { status: "OPEN" } }),
      prisma.webhookSubscription.count({ where: { isActive: false, disabledAt: { not: null } } }),
      prisma.approvalRequest.count({ where: { status: "PENDING" } }),
      prisma.review.count({ where: { status: "PENDING" } }),
      prisma.returnRequest.count({ where: { status: "REQUESTED" } }),
      prisma.payment.count({ where: { status: "FAILED", updatedAt: { gte: today } } }),
      prisma.affiliateProfile.count({ where: { status: "PENDING" } }),
    ]);

  return {
    generatedAt: now.toISOString(),
    today: todaySales,
    yesterdaySameTime: yesterdaySales,
    activeCarts,
    queues: { ordersToFulfill: toFulfill, pendingReturns: returns, pendingReviews: reviews, pendingApprovals: approvals, affiliateApplications: applications },
    alerts: {
      lowStockLevels: Number(lowStock[0].n),
      paymentFailuresToday: failedPayments,
      // "unusual affiliate activity" (spec §6.1)
      openAffiliateFraudFlags: fraud,
      disabledWebhooks: webhooks,
    },
  };
}

// ── Real-time stream (server-sent events) ────────────────────────────────────

const clients = new Set<Response>();
let listening = false;
let pending: NodeJS.Timeout | undefined;

const RELEVANT = /^(order|payment|inventory|fulfillment|return|review|approval|affiliate\.fraud|webhook)\./;

async function broadcast() {
  pending = undefined;
  if (!clients.size) return;
  try {
    const data = `event: summary\ndata: ${JSON.stringify(await summary())}\n\n`;
    for (const res of clients) res.write(data);
  } catch (err) {
    logger.warn({ err }, "dashboard broadcast failed");
  }
}

function ensureListening() {
  if (listening) return;
  listening = true;
  onChange((type) => {
    // throttled: at most one summary every 2 seconds however busy the store is
    if (RELEVANT.test(type) && clients.size && !pending) pending = setTimeout(() => void broadcast(), 2000);
  });
}

export async function stream(res: Response) {
  ensureListening();
  res.status(200);
  res.setHeader("content-type", "text/event-stream");
  res.setHeader("cache-control", "no-store");
  res.setHeader("connection", "keep-alive");
  res.setHeader("x-accel-buffering", "no");
  res.flushHeaders();
  res.write(`event: summary\ndata: ${JSON.stringify(await summary())}\n\n`);
  clients.add(res);
  const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 25_000);
  res.on("close", () => {
    clearInterval(heartbeat);
    clients.delete(res);
  });
}
