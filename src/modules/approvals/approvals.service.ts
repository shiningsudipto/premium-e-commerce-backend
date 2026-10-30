import { settings } from "../../contracts/settings.js";
import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { pageArgs, toPage, type CursorQuery } from "../../core/pagination.js";
import type { ApprovalStatus, Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { refund, refundAmountFor } from "../orders/orders.service.js";

// Second-approver rules (spec §10.4): a sensitive action above a threshold is stored as a
// request and runs only when a different staff member with the same permission approves it.

const EXPIRES_AFTER_DAYS = 7;

type RefundInput = Parameters<typeof refund>[2];

export async function refundWithApproval(actor: Actor, orderId: string, input: RefundInput) {
  const threshold = await settings.get("approvals.refund_threshold_minor");
  if (threshold === null) return { executed: true as const, order: await refund(actor, orderId, input) };
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { lines: true } });
  if (!order) throw notFound("Order");
  const amountMinor = refundAmountFor(order, input);
  if (amountMinor <= threshold) return { executed: true as const, order: await refund(actor, orderId, input) };

  const request = await prisma.$transaction(async (tx) => {
    const created = await tx.approvalRequest.create({
      data: {
        action: "order.refund",
        entityType: "Order",
        entityId: orderId,
        payload: { ...input, amountMinor } as Prisma.InputJsonValue,
        reason: input.reason,
        requestedBy: actor.id!,
      },
    });
    await recordAudit(tx, actor, { action: "approval.requested", entityType: "ApprovalRequest", entityId: created.id, after: created });
    await writeEvent(tx, "approval.requested", { approvalId: created.id, action: "order.refund", orderId, amountMinor }, actor);
    return created;
  });
  return { executed: false as const, approval: request };
}

async function expireOld() {
  await prisma.approvalRequest.updateMany({
    where: { status: "PENDING", createdAt: { lt: new Date(Date.now() - EXPIRES_AFTER_DAYS * 86400_000) } },
    data: { status: "EXPIRED" },
  });
}

export async function list(q: CursorQuery & { status?: ApprovalStatus }) {
  await expireOld();
  return toPage(await prisma.approvalRequest.findMany({ ...pageArgs(q), where: { status: q.status } }), q.limit);
}

export async function decide(actor: Actor, id: string, decision: "APPROVED" | "REJECTED", note?: string) {
  await expireOld();
  const request = await prisma.approvalRequest.findUnique({ where: { id } });
  if (!request) throw notFound("Approval request");
  if (request.status !== "PENDING") throw new DomainError("INVALID_STATE_TRANSITION", `This request is ${request.status.toLowerCase()}`);
  if (request.requestedBy === actor.id) throw new DomainError("FORBIDDEN", "A different staff member has to approve this");

  // claim it first so two approvers can't both execute it
  const claimed = await prisma.approvalRequest.updateMany({
    where: { id, status: "PENDING" },
    data: { status: decision, decidedBy: actor.id, decidedAt: new Date() },
  });
  if (!claimed.count) throw new DomainError("CONFLICT", "Someone else decided this request");

  let result: Prisma.InputJsonValue = { note: note ?? null };
  if (decision === "APPROVED") {
    try {
      const payload = request.payload as RefundInput & { amountMinor: number };
      const order = await refund(actor, request.entityId, payload);
      result = { note: note ?? null, refundId: order.refunds.at(-1)?.id ?? null };
    } catch (err) {
      // execution failed: put the request back so it can be retried or rejected
      await prisma.approvalRequest.update({ where: { id }, data: { status: "PENDING", decidedBy: null, decidedAt: null } });
      throw err;
    }
  }
  return prisma.$transaction(async (tx) => {
    const saved = await tx.approvalRequest.update({ where: { id }, data: { result } });
    await recordAudit(tx, actor, { action: `approval.${decision.toLowerCase()}`, entityType: "ApprovalRequest", entityId: id, after: saved, reason: note });
    await writeEvent(tx, `approval.${decision.toLowerCase()}`, { approvalId: id, action: request.action, entityId: request.entityId }, actor);
    return saved;
  });
}
