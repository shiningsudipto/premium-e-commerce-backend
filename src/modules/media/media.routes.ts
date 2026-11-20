import { randomUUID } from "node:crypto";
import { z } from "zod";
import { storage } from "../../adapters/storage.js";
import { idParam } from "../../contracts/common.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery, pageArgs, pageOf, toPage } from "../../core/pagination.js";
import { prisma } from "../../lib/prisma.js";

const ALLOWED_TYPES = /^(image\/(png|jpeg|webp|avif|gif|svg\+xml)|video\/(mp4|webm)|application\/pdf)$/;
const MAX_BYTES = 50 * 1024 * 1024;

const media = z.object({
  id: z.string(),
  key: z.string(),
  url: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  alt: z.string().nullable(),
  focalPoint: z.unknown(),
  tags: z.array(z.string()),
  createdAt: z.date(),
});

const safeFilename = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "") || "file";
const newKey = (filename: string) => `media/${new Date().toISOString().slice(0, 7)}/${randomUUID()}-${safeFilename(filename)}`;

// Two upload flows (spec §3.9):
// - POST /upload: the file comes to the API (multipart, field "file"), which stores it with the
//   configured provider (Cloudinary or S3) and records the row in one step;
// - signed URL (S3 only): client uploads straight to storage, then the API records the row.
export const mediaRouter = new ApiRouter("/v1/admin/media", "Media")
  .route({
    method: "post",
    path: "/upload",
    summary: 'Upload a file (multipart field "file") and add it to the media library',
    auth: "admin",
    permission: "media.write",
    upload: { field: "file", maxBytes: MAX_BYTES },
    body: z.object({
      alt: z.string().max(500).optional(),
      // comma-separated in the form
      tags: z.string().max(500).optional(),
    }),
    response: media,
    handler: async ({ actor, body, req }) => {
      const file = req.file;
      if (!file) throw new DomainError("VALIDATION_FAILED", "Choose a file to upload");
      if (!ALLOWED_TYPES.test(file.mimetype)) throw new DomainError("VALIDATION_FAILED", "Unsupported file type");
      const stored = await storage.upload({ key: newKey(file.originalname), contentType: file.mimetype, data: file.buffer });
      const tags = (body.tags ?? "")
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      return prisma.$transaction(async (tx) => {
        const row = await tx.media.create({
          data: {
            key: stored.key,
            url: stored.url,
            mimeType: file.mimetype,
            sizeBytes: stored.sizeBytes,
            width: stored.width,
            height: stored.height,
            alt: body.alt,
            tags,
            createdById: actor!.id,
          },
        });
        await recordAudit(tx, actor!, { action: "media.created", entityType: "Media", entityId: row.id, after: row });
        return row;
      });
    },
  })
  .route({
    method: "post",
    path: "/upload-url",
    summary: "Get a signed URL to upload a file directly to storage",
    auth: "admin",
    permission: "media.write",
    status: 200,
    body: z.object({
      filename: z.string().min(1).max(200),
      mimeType: z.string().regex(ALLOWED_TYPES, "unsupported file type"),
      sizeBytes: z.number().int().positive().max(MAX_BYTES),
    }),
    response: z.object({ key: z.string(), uploadUrl: z.string(), headers: z.record(z.string(), z.string()) }),
    handler: async ({ body }) => {
      const key = newKey(body.filename);
      const { url, headers } = await storage.getUploadUrl({ key, contentType: body.mimeType, sizeBytes: body.sizeBytes });
      return { key, uploadUrl: url, headers };
    },
  })
  .route({
    method: "post",
    path: "/",
    summary: "Record an uploaded file in the media library",
    auth: "admin",
    permission: "media.write",
    body: z.object({
      key: z.string().startsWith("media/"),
      mimeType: z.string().regex(ALLOWED_TYPES),
      sizeBytes: z.number().int().positive().max(MAX_BYTES),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      alt: z.string().max(500).optional(),
      tags: z.array(z.string()).default([]),
    }),
    response: media,
    handler: async ({ actor, body }) => {
      if (!(await storage.exists(body.key))) throw new DomainError("BAD_REQUEST", "File has not been uploaded yet");
      return prisma.$transaction(async (tx) => {
        const row = await tx.media.create({ data: { ...body, url: storage.publicUrl(body.key), createdById: actor!.id } });
        await recordAudit(tx, actor!, { action: "media.created", entityType: "Media", entityId: row.id, after: row });
        return row;
      });
    },
  })
  .route({
    method: "get",
    path: "/",
    summary: "List media",
    auth: "admin",
    permission: "products.read",
    query: cursorQuery.extend({ tag: z.string().optional() }),
    response: pageOf(media),
    handler: async ({ query }) => {
      const rows = await prisma.media.findMany({ ...pageArgs(query), where: { archivedAt: null, ...(query.tag ? { tags: { has: query.tag } } : {}) } });
      return toPage(rows, query.limit);
    },
  })
  .route({
    method: "patch",
    path: "/:id",
    summary: "Update alt text, focal point or tags",
    auth: "admin",
    permission: "media.write",
    params: idParam,
    body: z.object({
      alt: z.string().max(500).nullish(),
      focalPoint: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).nullish(),
      tags: z.array(z.string()).optional(),
    }),
    response: media,
    handler: ({ actor, params, body }) =>
      prisma.$transaction(async (tx) => {
        const before = await tx.media.findUnique({ where: { id: params.id } });
        if (!before) throw notFound("Media");
        const row = await tx.media.update({
          where: { id: params.id },
          data: { alt: body.alt, tags: body.tags, focalPoint: body.focalPoint === null ? undefined : body.focalPoint },
        });
        await recordAudit(tx, actor!, { action: "media.updated", entityType: "Media", entityId: row.id, before, after: row });
        return row;
      }),
  })
  .route({
    method: "delete",
    path: "/:id",
    summary: "Archive a media item (file is kept; product links are removed)",
    auth: "admin",
    permission: "media.write",
    params: idParam,
    handler: ({ actor, params }) =>
      prisma.$transaction(async (tx) => {
        const before = await tx.media.findUnique({ where: { id: params.id } });
        if (!before) throw notFound("Media");
        await tx.productMedia.deleteMany({ where: { mediaId: params.id } });
        await tx.media.update({ where: { id: params.id }, data: { archivedAt: new Date() } });
        await recordAudit(tx, actor!, { action: "media.archived", entityType: "Media", entityId: params.id, before });
      }),
  });
