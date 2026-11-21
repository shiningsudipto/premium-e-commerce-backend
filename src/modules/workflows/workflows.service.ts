import { notificationSender } from "../../adapters/notification.js";
import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { TtlCache } from "../../core/cache.js";
import { DomainError, notFound } from "../../core/errors.js";
import { logger } from "../../core/logger.js";
import type { DomainEvent } from "../../core/outbox.js";
import { pageArgs, toPage, type CursorQuery } from "../../core/pagination.js";
import { assertCallbackUrl } from "../../core/urls.js";
import type { Prisma, WorkflowRule } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { decide as decideAffiliate } from "../affiliates/affiliates.service.js";
import { addNote, hold, setTags } from "../orders/orders.service.js";
import { interpolate, matches, workflowActions, workflowConditions, type WorkflowAction } from "./workflows.engine.js";

// No-code automation (spec §10.4): trigger event → conditions → actions, evaluated in the
// worker as an outbox subscriber. Each (rule, event) pair runs once; runs are logged.

// Events a rule may trigger on (spec §11.2 catalog, minus internal bookkeeping events).
export const TRIGGERS = [
  "order.placed",
  "order.paid",
  "order.processing",
  "order.cancelled",
  "order.fulfilled",
  "order.shipping",
  "order.delivered",
  "payment.failed",
  "payment.refunded",
  "return.requested",
  "return.completed",
  "customer.created",
  "customer.segment_entered",
  "inventory.low_stock",
  "inventory.out_of_stock",
  "review.submitted",
  "affiliate.applied",
  "affiliate.order_attributed",
  "affiliate.earning_created",
  "affiliate.fraud_flagged",
] as const;

const cache = new TtlCache<WorkflowRule[]>(30_000);
export const clearWorkflowCache = () => cache.clear();

const activeRules = () => cache.get("all", () => prisma.workflowRule.findMany({ where: { isActive: true } }));

// What conditions can look at, built from the event.
export async function factsFor(event: Pick<DomainEvent, "type" | "data">) {
  const d = event.data as Record<string, unknown>;
  const facts: Record<string, unknown> = { event: { type: event.type, ...d } };
  const orderId = typeof d.orderId === "string" ? d.orderId : null;
  if (orderId) {
    const o = await prisma.order.findUnique({ where: { id: orderId }, include: { lines: true, payments: { select: { provider: true, status: true } } } });
    if (o) {
      facts.order = {
        id: o.id,
        number: o.number,
        status: o.status,
        email: o.email,
        currency: o.currency,
        totalMinor: o.totalMinor,
        discountMinor: o.discountMinor,
        itemCount: o.lines.reduce((s, l) => s + l.quantity, 0),
        tags: o.tags,
        shippingCountry: (o.shippingAddress as { country?: string } | null)?.country ?? null,
        paymentProvider: o.payments[0]?.provider ?? null,
        affiliateId: o.affiliateId,
        customerId: o.customerId,
      };
    }
  }
  const customerId = (typeof d.customerId === "string" ? d.customerId : null) ?? (facts.order as { customerId?: string } | undefined)?.customerId ?? null;
  if (customerId) {
    const c = await prisma.customer.findUnique({
      where: { id: customerId },
      select: { id: true, email: true, tags: true, groupId: true, acceptsMarketing: true, createdAt: true },
    });
    if (c) facts.customer = { ...c, orderCount: await prisma.order.count({ where: { customerId, status: { notIn: ["CANCELLED", "DRAFT"] } } }) };
  }
  const affiliateId = (typeof d.affiliateId === "string" ? d.affiliateId : null) ?? (facts.order as { affiliateId?: string } | undefined)?.affiliateId ?? null;
  if (affiliateId) {
    facts.affiliate = await prisma.affiliateProfile.findUnique({
      where: { id: affiliateId },
      select: { id: true, status: true, tierId: true, customerId: true },
    });
  }
  return facts;
}

async function execute(action: WorkflowAction, facts: Record<string, unknown>, who: Actor) {
  const order = facts.order as { id: string; tags: string[] } | undefined;
  const customer = facts.customer as { id: string; tags: string[] } | undefined;
  const affiliate = facts.affiliate as { id: string; status: string } | undefined;
  const need = <T>(v: T | undefined, what: string): T => {
    if (!v) throw new Error(`event has no ${what}`);
    return v;
  };
  switch (action.type) {
    case "tag_order": {
      const o = need(order, "order");
      if (!o.tags.includes(action.tag)) await setTags(who, o.id, [...o.tags, action.tag]);
      return;
    }
    case "tag_customer": {
      const c = need(customer, "customer");
      if (!c.tags.includes(action.tag)) await prisma.customer.update({ where: { id: c.id }, data: { tags: { push: action.tag } } });
      return;
    }
    case "hold_order":
      await hold(who, need(order, "order").id, action.reason);
      return;
    case "add_order_note":
      await addNote(who, need(order, "order").id, interpolate(action.note, facts));
      return;
    case "notify":
      for (const to of action.to) {
        const text = interpolate(action.message, facts);
        await notificationSender.sendEmail({
          to,
          subject: interpolate(action.subject, facts),
          text,
          html: `<pre style="font-family:inherit">${text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)}</pre>`,
        });
      }
      return;
    case "call_webhook": {
      assertCallbackUrl(action.url);
      const res = await fetch(action.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ facts }),
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
      });
      if (!res.ok) throw new Error(`webhook answered ${res.status}`);
      return;
    }
    case "suspend_affiliate": {
      const a = need(affiliate, "affiliate");
      if (a.status === "ACTIVE") await decideAffiliate(who, a.id, "SUSPENDED", action.reason);
      return;
    }
    case "hold_affiliate_earnings": {
      const a = need(affiliate, "affiliate");
      // pending earnings stop counting down until staff look at them
      await prisma.affiliateEarning.updateMany({ where: { affiliateId: a.id, status: "PENDING" }, data: { approvableAt: null } });
      return;
    }
  }
}

export async function runForEvent(event: DomainEvent) {
  const rules = (await activeRules()).filter((r) => r.trigger === event.type);
  if (!rules.length) return 0;
  const facts = await factsFor(event);
  for (const rule of rules) {
    if (await prisma.workflowRun.findUnique({ where: { ruleId_eventId: { ruleId: rule.id, eventId: event.id } } })) continue;
    const conditions = workflowConditions.safeParse(rule.conditions);
    const actions = workflowActions.safeParse(rule.actions);
    const matched = conditions.success && actions.success && matches(facts, conditions.data);
    const who = { type: "system", id: `workflow:${rule.id}` } as Actor;
    const result: Array<{ type: string; ok: boolean; error?: string }> = [];
    if (matched) {
      for (const action of actions.data!) {
        try {
          await execute(action, facts, who);
          result.push({ type: action.type, ok: true });
        } catch (err) {
          logger.warn({ err, ruleId: rule.id, action: action.type }, "workflow action failed");
          result.push({ type: action.type, ok: false, error: (err as Error).message });
        }
      }
    }
    await prisma.workflowRun.create({ data: { ruleId: rule.id, eventId: event.id, matched, result } }).catch(() => {});
  }
  return rules.length;
}

// ── Admin ────────────────────────────────────────────────────────────────────

export type RuleInput = { name: string; trigger: string; conditions: unknown; actions: unknown; isActive?: boolean; version?: number };

function validate(input: RuleInput) {
  if (!(TRIGGERS as readonly string[]).includes(input.trigger))
    throw new DomainError("VALIDATION_FAILED", `Unknown trigger ${input.trigger}`, { triggers: TRIGGERS });
  const actions = workflowActions.parse(input.actions);
  for (const a of actions) if (a.type === "call_webhook") assertCallbackUrl(a.url);
  return { conditions: workflowConditions.parse(input.conditions ?? {}), actions };
}

export const listRules = () => prisma.workflowRule.findMany({ orderBy: { createdAt: "desc" } });

export async function saveRule(actor: Actor, id: string | null, input: RuleInput) {
  const { conditions, actions } = validate(input);
  const rule = await prisma.$transaction(async (tx) => {
    const before = id ? await tx.workflowRule.findUnique({ where: { id } }) : null;
    if (id && !before) throw notFound("Workflow rule");
    if (before && input.version !== undefined && before.version !== input.version) throw new DomainError("VERSION_CONFLICT", "Rule was changed; reload");
    const data = {
      name: input.name,
      trigger: input.trigger,
      conditions: conditions as Prisma.InputJsonValue,
      actions: actions as Prisma.InputJsonValue,
      isActive: input.isActive ?? true,
    };
    const saved = id ? await tx.workflowRule.update({ where: { id }, data: { ...data, version: { increment: 1 } } }) : await tx.workflowRule.create({ data });
    await recordAudit(tx, actor, {
      action: id ? "workflow.updated" : "workflow.created",
      entityType: "WorkflowRule",
      entityId: saved.id,
      before,
      after: saved,
    });
    return saved;
  });
  clearWorkflowCache();
  return rule;
}

export async function deleteRule(actor: Actor, id: string) {
  await prisma.$transaction(async (tx) => {
    const before = await tx.workflowRule.findUnique({ where: { id } });
    if (!before) throw notFound("Workflow rule");
    await tx.workflowRule.delete({ where: { id } });
    await recordAudit(tx, actor, { action: "workflow.deleted", entityType: "WorkflowRule", entityId: id, before });
  });
  clearWorkflowCache();
}

export async function runs(ruleId: string, q: CursorQuery) {
  return toPage(await prisma.workflowRun.findMany({ ...pageArgs(q), where: { ruleId } }), q.limit);
}

// Dry run: would this rule match the given event data? Nothing is executed.
export async function test(input: { trigger: string; conditions: unknown; data: Record<string, unknown> }) {
  const conditions = workflowConditions.parse(input.conditions ?? {});
  const facts = await factsFor({ type: input.trigger, data: input.data });
  return { matched: matches(facts, conditions), facts };
}
