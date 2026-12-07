import { DomainError, notFound } from "../../core/errors.js";
import { currentTenantId, prisma } from "../../lib/prisma.js";
import type { Prisma } from "../../generated/prisma/client.js";

export type CoverMedia = {
  id: string;
  url: string;
  alt: string | null;
  width: number | null;
  height: number | null;
};

type RichNode = { text?: string; content?: RichNode[] };

export function computeReadingTime(content: unknown): number {
  const words: string[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const n = node as RichNode;
    if (typeof n.text === "string") {
      words.push(...n.text.trim().split(/\s+/).filter(Boolean));
    }
    if (Array.isArray(n.content)) {
      for (const child of n.content) walk(child);
    }
  };
  if (typeof content === "string") {
    words.push(...content.trim().split(/\s+/).filter(Boolean));
  } else {
    walk(content);
  }
  return Math.max(1, Math.ceil(words.length / 200));
}

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

async function resolveCoverMap(mediaIds: (string | null | undefined)[]): Promise<Map<string, CoverMedia>> {
  const ids = [...new Set(mediaIds.filter((x): x is string => Boolean(x)))];
  if (!ids.length) return new Map();
  const rows = await prisma.media.findMany({
    where: { id: { in: ids } },
    select: { id: true, url: true, alt: true, width: true, height: true },
  });
  return new Map(rows.map((r) => [r.id, r]));
}

export async function listStorePosts(params: {
  page: number;
  pageSize: number;
  category?: string;
  tag?: string;
  q?: string;
}) {
  const where: Prisma.BlogPostWhereInput = { status: "ACTIVE" };
  if (params.category?.trim()) where.category = { equals: params.category.trim(), mode: "insensitive" };
  if (params.tag?.trim()) where.tags = { has: params.tag.trim() };
  if (params.q?.trim()) {
    const q = params.q.trim();
    where.OR = [
      { title: { contains: q, mode: "insensitive" } },
      { excerpt: { contains: q, mode: "insensitive" } },
      { category: { contains: q, mode: "insensitive" } },
    ];
  }

  const [items, total, catRows] = await Promise.all([
    prisma.blogPost.findMany({
      where,
      orderBy: [{ publishedAt: "desc" }, { createdAt: "desc" }],
      skip: (params.page - 1) * params.pageSize,
      take: params.pageSize,
    }),
    prisma.blogPost.count({ where }),
    prisma.blogPost.findMany({
      where: { status: "ACTIVE", category: { not: "" } },
      select: { category: true },
      distinct: ["category"],
      orderBy: { category: "asc" },
    }),
  ]);

  const covers = await resolveCoverMap(items.map((i) => i.coverImageMediaId));

  return {
    items: items.map((p) => ({
      ...p,
      coverImage: p.coverImageMediaId ? (covers.get(p.coverImageMediaId) ?? null) : null,
    })),
    total,
    page: params.page,
    pageSize: params.pageSize,
    hasNext: params.page * params.pageSize < total,
    hasPrev: params.page > 1,
    categories: catRows.map((c) => c.category).filter(Boolean),
  };
}

export async function getStorePostBySlug(slug: string) {
  const post = await prisma.blogPost.findFirst({
    where: { slug, status: "ACTIVE" },
  });
  if (!post) throw notFound("BlogPost");

  const related = await prisma.blogPost.findMany({
    where: {
      status: "ACTIVE",
      id: { not: post.id },
      ...(post.category ? { category: post.category } : {}),
    },
    orderBy: [{ publishedAt: "desc" }, { createdAt: "desc" }],
    take: 3,
  });

  const covers = await resolveCoverMap([post.coverImageMediaId, ...related.map((r) => r.coverImageMediaId)]);

  return {
    post: {
      ...post,
      coverImage: post.coverImageMediaId ? (covers.get(post.coverImageMediaId) ?? null) : null,
    },
    related: related.map((r) => ({
      ...r,
      coverImage: r.coverImageMediaId ? (covers.get(r.coverImageMediaId) ?? null) : null,
    })),
  };
}

export async function listAdminPosts(params: { status?: "DRAFT" | "ACTIVE" | "ARCHIVED"; q?: string }) {
  const where: Prisma.BlogPostWhereInput = {};
  if (params.status) where.status = params.status;
  if (params.q?.trim()) {
    const q = params.q.trim();
    where.OR = [
      { title: { contains: q, mode: "insensitive" } },
      { slug: { contains: q, mode: "insensitive" } },
      { category: { contains: q, mode: "insensitive" } },
    ];
  }
  const items = await prisma.blogPost.findMany({
    where,
    orderBy: [{ updatedAt: "desc" }],
    take: 100,
  });
  const covers = await resolveCoverMap(items.map((i) => i.coverImageMediaId));
  return items.map((p) => ({
    ...p,
    coverImage: p.coverImageMediaId ? (covers.get(p.coverImageMediaId) ?? null) : null,
  }));
}

export async function getAdminPost(id: string) {
  const post = await prisma.blogPost.findUnique({ where: { id } });
  if (!post) throw notFound("BlogPost");
  const covers = await resolveCoverMap([post.coverImageMediaId]);
  return {
    ...post,
    coverImage: post.coverImageMediaId ? (covers.get(post.coverImageMediaId) ?? null) : null,
  };
}

import { assertBlogQuota } from "../platform/platform.service.js";

export async function createAdminPost(input: {
  title: string;
  slug?: string;
  excerpt?: string;
  content?: unknown;
  coverImageMediaId?: string | null;
  authorName?: string;
  category?: string;
  tags?: string[];
  seo?: Record<string, unknown>;
}) {
  await assertBlogQuota();
  const baseSlug = slugify(input.slug || input.title) || `post-${Date.now().toString(36)}`;
  const existing = await prisma.blogPost.findUnique({ where: { tenantId_slug: { tenantId: currentTenantId(), slug: baseSlug } } });
  if (existing) throw new DomainError("ALREADY_EXISTS", `A post with slug "${baseSlug}" already exists`);

  const content = input.content ?? { type: "doc", content: [{ type: "paragraph" }] };
  const post = await prisma.blogPost.create({
    data: {
      slug: baseSlug,
      title: input.title.trim(),
      excerpt: (input.excerpt ?? "").trim(),
      content: content as Prisma.InputJsonValue,
      coverImageMediaId: input.coverImageMediaId ?? null,
      authorName: (input.authorName ?? "").trim(),
      category: (input.category ?? "").trim(),
      tags: (input.tags ?? []).map((t) => t.trim()).filter(Boolean),
      readingTimeMinutes: computeReadingTime(content),
      seo: (input.seo ?? {}) as Prisma.InputJsonValue,
    },
  });
  const covers = await resolveCoverMap([post.coverImageMediaId]);
  return {
    ...post,
    coverImage: post.coverImageMediaId ? (covers.get(post.coverImageMediaId) ?? null) : null,
  };
}

export async function updateAdminPost(
  id: string,
  input: {
    title: string;
    slug?: string;
    excerpt?: string;
    content?: unknown;
    coverImageMediaId?: string | null;
    authorName?: string;
    category?: string;
    tags?: string[];
    seo?: Record<string, unknown>;
    version: number;
  },
) {
  const existing = await prisma.blogPost.findUnique({ where: { id } });
  if (!existing) throw notFound("BlogPost");
  if (existing.version !== input.version) throw new DomainError("VERSION_CONFLICT", "Someone else updated this post");

  const slug = slugify(input.slug?.trim() || input.title) || existing.slug;
  if (slug !== existing.slug) {
    const taken = await prisma.blogPost.findUnique({ where: { tenantId_slug: { tenantId: currentTenantId(), slug } } });
    if (taken) throw new DomainError("ALREADY_EXISTS", `A post with slug "${slug}" already exists`);
  }

  const content = input.content ?? existing.content;
  const post = await prisma.blogPost.update({
    where: { id },
    data: {
      slug,
      title: input.title.trim(),
      excerpt: (input.excerpt ?? "").trim(),
      content: content as Prisma.InputJsonValue,
      coverImageMediaId: input.coverImageMediaId === undefined ? existing.coverImageMediaId : input.coverImageMediaId,
      authorName: (input.authorName ?? "").trim(),
      category: (input.category ?? "").trim(),
      tags: (input.tags ?? []).map((t) => t.trim()).filter(Boolean),
      readingTimeMinutes: computeReadingTime(content),
      seo: (input.seo ?? existing.seo ?? {}) as Prisma.InputJsonValue,
      version: { increment: 1 },
    },
  });
  const covers = await resolveCoverMap([post.coverImageMediaId]);
  return {
    ...post,
    coverImage: post.coverImageMediaId ? (covers.get(post.coverImageMediaId) ?? null) : null,
  };
}

export async function publishAdminPost(id: string) {
  const existing = await prisma.blogPost.findUnique({ where: { id } });
  if (!existing) throw notFound("BlogPost");
  const post = await prisma.blogPost.update({
    where: { id },
    data: {
      status: "ACTIVE",
      publishedAt: existing.publishedAt ?? new Date(),
      version: { increment: 1 },
    },
  });
  const covers = await resolveCoverMap([post.coverImageMediaId]);
  return {
    ...post,
    coverImage: post.coverImageMediaId ? (covers.get(post.coverImageMediaId) ?? null) : null,
  };
}

export async function unpublishAdminPost(id: string) {
  const existing = await prisma.blogPost.findUnique({ where: { id } });
  if (!existing) throw notFound("BlogPost");
  const post = await prisma.blogPost.update({
    where: { id },
    data: {
      status: "DRAFT",
      version: { increment: 1 },
    },
  });
  const covers = await resolveCoverMap([post.coverImageMediaId]);
  return {
    ...post,
    coverImage: post.coverImageMediaId ? (covers.get(post.coverImageMediaId) ?? null) : null,
  };
}

export async function deleteAdminPost(id: string) {
  const existing = await prisma.blogPost.findUnique({ where: { id } });
  if (!existing) throw notFound("BlogPost");
  await prisma.blogPost.delete({ where: { id } });
  return { deleted: true };
}
