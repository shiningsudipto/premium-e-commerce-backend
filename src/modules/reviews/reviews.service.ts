import { settings } from "../../contracts/settings.js";
import type { Actor } from "../../core/actor.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { writeEvent } from "../../core/outbox.js";
import { pageArgs, toPage, type CursorQuery } from "../../core/pagination.js";
import { Prisma, type ModerationStatus } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";

type Tx = Prisma.TransactionClient;

async function productIdByHandle(handle: string) {
  const p = await prisma.product.findFirst({ where: { handle, status: "ACTIVE", archivedAt: null }, select: { id: true } });
  if (!p) throw notFound("Product");
  return p.id;
}

// Average and count over approved reviews, stored on the product for listings and JSON-LD.
async function refreshRating(tx: Tx, productId: string) {
  const agg = await tx.review.aggregate({ where: { productId, status: "APPROVED" }, _avg: { rating: true }, _count: true });
  await tx.product.update({ where: { id: productId }, data: { ratingAverage: agg._avg.rating ?? null, ratingCount: agg._count } });
}

// A verified buyer has a shipped order containing the product.
async function isVerifiedBuyer(customerId: string, productId: string) {
  return (
    (await prisma.orderLine.count({
      where: { productId, fulfilledQuantity: { gt: 0 }, order: { customerId, status: { in: ["PARTIALLY_FULFILLED", "FULFILLED", "SHIPPING", "DELIVERED", "COMPLETED"] } } },
    })) > 0
  );
}

const publicReview = {
  id: true,
  rating: true,
  title: true,
  body: true,
  mediaUrls: true,
  verifiedBuyer: true,
  helpfulCount: true,
  reply: true,
  repliedAt: true,
  createdAt: true,
  // first name and last initial only
  customer: { select: { firstName: true, lastName: true } },
} satisfies Prisma.ReviewSelect;

const displayName = (c: { firstName: string | null; lastName: string | null }) =>
  c.firstName ? `${c.firstName}${c.lastName ? ` ${c.lastName[0]}.` : ""}` : "Customer";

export async function productReviews(handle: string, q: { sort: "newest" | "helpful" | "highest" | "lowest"; page: number; pageSize: number }) {
  const productId = await productIdByHandle(handle);
  const orderBy: Prisma.ReviewOrderByWithRelationInput[] = {
    newest: [{ createdAt: "desc" as const }],
    helpful: [{ helpfulCount: "desc" as const }, { createdAt: "desc" as const }],
    highest: [{ rating: "desc" as const }, { createdAt: "desc" as const }],
    lowest: [{ rating: "asc" as const }, { createdAt: "desc" as const }],
  }[q.sort];
  const where = { productId, status: "APPROVED" as const };
  const [rows, total, distribution, product] = await Promise.all([
    prisma.review.findMany({ where, orderBy, skip: (q.page - 1) * q.pageSize, take: q.pageSize, select: publicReview }),
    prisma.review.count({ where }),
    prisma.review.groupBy({ by: ["rating"], where, _count: true }),
    prisma.product.findUniqueOrThrow({ where: { id: productId }, select: { ratingAverage: true, ratingCount: true } }),
  ]);
  return {
    summary: {
      average: product.ratingAverage,
      count: product.ratingCount,
      distribution: Object.fromEntries([1, 2, 3, 4, 5].map((r) => [r, distribution.find((d) => d.rating === r)?._count ?? 0])),
    },
    items: rows.map(({ customer, ...r }) => ({ ...r, author: displayName(customer) })),
    total,
    page: q.page,
    pageSize: q.pageSize,
  };
}

export async function submitReview(actor: Actor, handle: string, input: { rating: number; title?: string; body: string; mediaUrls?: string[] }) {
  if (actor.type !== "customer") throw new DomainError("FORBIDDEN", "Sign in to review");
  const productId = await productIdByHandle(handle);
  const verifiedBuyer = await isVerifiedBuyer(actor.id, productId);
  if (!verifiedBuyer && (await settings.get("reviews.require_purchase")))
    throw new DomainError("REVIEW_NOT_ALLOWED", "Only customers who bought this product can review it");
  const autoApprove = await settings.get("reviews.auto_approve");
  return prisma.$transaction(async (tx) => {
    const review = await tx.review
      .create({
        data: { productId, customerId: actor.id, ...input, mediaUrls: input.mediaUrls ?? [], verifiedBuyer, status: autoApprove ? "APPROVED" : "PENDING" },
        select: { ...publicReview, status: true },
      })
      .catch((err) => {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")
          throw new DomainError("ALREADY_EXISTS", "You've already reviewed this product");
        throw err;
      });
    await writeEvent(tx, "review.submitted", { reviewId: review.id, productId }, actor);
    if (autoApprove) {
      await refreshRating(tx, productId);
      await writeEvent(tx, "review.approved", { reviewId: review.id, productId }, actor);
    }
    const { customer, ...rest } = review;
    return { ...rest, author: displayName(customer) };
  });
}

export async function voteHelpful(actor: Actor, reviewId: string) {
  if (actor.type !== "customer") throw new DomainError("FORBIDDEN", "Sign in to vote");
  return prisma.$transaction(async (tx) => {
    const review = await tx.review.findFirst({ where: { id: reviewId, status: "APPROVED" } });
    if (!review) throw notFound("Review");
    if (review.customerId === actor.id) throw new DomainError("BAD_REQUEST", "You can't vote on your own review");
    const created = await tx.reviewVote.createMany({ data: [{ reviewId, customerId: actor.id }], skipDuplicates: true });
    if (created.count) await tx.review.update({ where: { id: reviewId }, data: { helpfulCount: { increment: 1 } } });
    return { helpfulCount: review.helpfulCount + created.count };
  });
}

// ── Q&A ──────────────────────────────────────────────────────────────────────

export async function productQuestions(handle: string, q: CursorQuery) {
  const productId = await productIdByHandle(handle);
  const rows = await prisma.question.findMany({
    ...pageArgs(q),
    where: { productId, status: "APPROVED" },
    select: { id: true, body: true, createdAt: true, answers: { select: { id: true, body: true, createdAt: true }, orderBy: { createdAt: "asc" } } },
  });
  return toPage(rows, q.limit);
}

export async function askQuestion(actor: Actor, handle: string, body: string) {
  if (actor.type !== "customer") throw new DomainError("FORBIDDEN", "Sign in to ask a question");
  const productId = await productIdByHandle(handle);
  return prisma.$transaction(async (tx) => {
    const question = await tx.question.create({
      data: { productId, customerId: actor.id, body },
      select: { id: true, body: true, status: true, createdAt: true },
    });
    await writeEvent(tx, "question.submitted", { questionId: question.id, productId }, actor);
    return question;
  });
}

// ── Moderation (spec §5.12) ──────────────────────────────────────────────────

export async function moderationQueue(q: CursorQuery & { status: ModerationStatus; kind: "reviews" | "questions" }) {
  if (q.kind === "questions") {
    const rows = await prisma.question.findMany({
      ...pageArgs(q),
      where: { status: q.status },
      include: { product: { select: { handle: true, title: true } }, answers: true },
    });
    return toPage(rows, q.limit);
  }
  const rows = await prisma.review.findMany({
    ...pageArgs(q),
    where: { status: q.status },
    include: { product: { select: { handle: true, title: true } }, customer: { select: { email: true, firstName: true, lastName: true } } },
  });
  return toPage(rows, q.limit);
}

export async function moderateReview(actor: Actor, id: string, input: { status?: "APPROVED" | "REJECTED"; reply?: string | null }) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.review.findUnique({ where: { id } });
    if (!before) throw notFound("Review");
    const after = await tx.review.update({
      where: { id },
      data: {
        status: input.status,
        moderatedById: input.status ? actor.id : undefined,
        ...(input.reply !== undefined ? { reply: input.reply, repliedAt: input.reply ? new Date() : null, repliedById: actor.id } : {}),
      },
    });
    if (input.status && input.status !== before.status) {
      await refreshRating(tx, before.productId);
      if (input.status === "APPROVED") await writeEvent(tx, "review.approved", { reviewId: id, productId: before.productId }, actor);
      else await writeEvent(tx, "review.rejected", { reviewId: id, productId: before.productId }, actor);
    }
    await recordAudit(tx, actor, { action: "review.moderated", entityType: "Review", entityId: id, before, after });
    return after;
  });
}

export async function moderateQuestion(actor: Actor, id: string, input: { status?: "APPROVED" | "REJECTED"; answer?: string }) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.question.findUnique({ where: { id } });
    if (!before) throw notFound("Question");
    if (input.answer) await tx.answer.create({ data: { questionId: id, body: input.answer, authorId: actor.id! } });
    // answering a pending question publishes it
    const status = input.status ?? (input.answer && before.status === "PENDING" ? "APPROVED" : undefined);
    const after = await tx.question.update({ where: { id }, data: { status }, include: { answers: true } });
    if (status === "APPROVED" && before.status !== "APPROVED")
      await writeEvent(tx, "question.approved", { questionId: id, productId: before.productId }, actor);
    await recordAudit(tx, actor, { action: "question.moderated", entityType: "Question", entityId: id, before, after: { status, answer: input.answer } });
    return after;
  });
}
