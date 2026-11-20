import { z } from "zod";
import { EmailSendError } from "../../adapters/notification.js";
import { idParam } from "../../contracts/common.js";
import { recordAudit } from "../../core/audit.js";
import { DomainError, notFound } from "../../core/errors.js";
import { ApiRouter } from "../../core/http.js";
import { hasPermission } from "../../core/permissions.js";
import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { renderTemplate, sampleData, sendTemplatedEmail, validateTemplateSyntax } from "./notifications.service.js";

const template = z.object({
  id: z.string(),
  key: z.string(),
  channel: z.enum(["EMAIL", "SMS"]),
  locale: z.string(),
  subject: z.string(),
  bodyHtml: z.string(),
  bodyText: z.string(),
  isActive: z.boolean(),
  version: z.number(),
  updatedAt: z.date(),
});

const templateBody = z.object({
  subject: z.string().min(1).max(300),
  bodyHtml: z.string().min(1).max(100_000),
  bodyText: z.string().min(1).max(50_000),
  isActive: z.boolean().optional(),
});

// Content Editors hold `notifications.copy.write`: they may change wording but not create,
// deactivate or delete templates (spec §4.4 "Copy only").
function canManage(perms: readonly string[]) {
  return hasPermission(perms, "notifications.templates.write");
}

export const notificationsRouter = new ApiRouter("/v1/admin/notification-templates", "Notifications")
  .route({
    method: "get",
    path: "/",
    summary: "List notification templates",
    auth: "admin",
    response: z.array(template),
    handler: ({ actor }) => {
      const perms = actor!.type === "admin" ? actor!.permissions : [];
      if (!canManage(perms) && !hasPermission(perms, "notifications.copy.write"))
        throw new DomainError("FORBIDDEN", "Missing permission notifications.templates.write");
      return prisma.notificationTemplate.findMany({ orderBy: [{ key: "asc" }, { locale: "asc" }] });
    },
  })
  .route({
    method: "post",
    path: "/",
    summary: "Create a template for a key and locale",
    auth: "admin",
    permission: "notifications.templates.write",
    body: templateBody.extend({ key: z.string().regex(/^[a-z_]+\.[a-z_.]+$/), locale: z.string().min(2) }),
    response: template,
    handler: ({ actor, body }) => {
      validateTemplateSyntax(body);
      return prisma.$transaction(async (tx) => {
        const row = await tx.notificationTemplate.create({ data: body }).catch((err) => {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")
            throw new DomainError("ALREADY_EXISTS", "Template exists for this key and locale");
          throw err;
        });
        await recordAudit(tx, actor!, { action: "notification_template.created", entityType: "NotificationTemplate", entityId: row.id, after: row });
        return row;
      });
    },
  })
  .route({
    method: "put",
    path: "/:id",
    summary: "Update a template's copy",
    auth: "admin",
    params: idParam,
    body: templateBody.extend({ version: z.number().int() }),
    response: template,
    handler: ({ actor, params, body }) => {
      const perms = actor!.type === "admin" ? actor!.permissions : [];
      if (!canManage(perms)) {
        if (!hasPermission(perms, "notifications.copy.write")) throw new DomainError("FORBIDDEN", "Missing permission notifications.copy.write");
        if (body.isActive !== undefined) throw new DomainError("FORBIDDEN", "Only template managers can (de)activate templates");
      }
      validateTemplateSyntax(body);
      return prisma.$transaction(async (tx) => {
        const before = await tx.notificationTemplate.findUnique({ where: { id: params.id } });
        if (!before) throw notFound("Template");
        const { version, ...data } = body;
        const res = await tx.notificationTemplate.updateMany({ where: { id: params.id, version }, data: { ...data, version: { increment: 1 } } });
        if (res.count === 0) throw new DomainError("VERSION_CONFLICT", "Template was changed; reload");
        const after = await tx.notificationTemplate.findUniqueOrThrow({ where: { id: params.id } });
        await recordAudit(tx, actor!, { action: "notification_template.updated", entityType: "NotificationTemplate", entityId: params.id, before, after });
        return after;
      });
    },
  })
  .route({
    method: "post",
    path: "/preview",
    summary: "Render a template with sample (or supplied) data",
    auth: "admin",
    status: 200,
    body: z.object({ key: z.string(), locale: z.string().default("en"), data: z.record(z.string(), z.unknown()).optional() }),
    response: z.object({ subject: z.string(), html: z.string(), text: z.string() }),
    handler: async ({ body }) => {
      const rendered = await renderTemplate(body.key, body.locale, body.data ?? sampleData[body.key] ?? {});
      if (!rendered) throw notFound("Template");
      return rendered;
    },
  })
  .route({
    method: "post",
    path: "/test-send",
    summary: "Send a template with sample data to an address",
    auth: "admin",
    permission: "notifications.templates.write",
    status: 200,
    body: z.object({ key: z.string(), locale: z.string().default("en"), to: z.email() }),
    response: z.object({ sent: z.literal(true) }).or(z.object({ skipped: z.string() })),
    handler: async ({ body }) => {
      try {
        return await sendTemplatedEmail({ templateKey: body.key, to: body.to, locale: body.locale, data: sampleData[body.key] ?? {} });
      } catch (err) {
        // show staff why the provider refused (unverified sender, bad key…) instead of a bare 500
        if (err instanceof EmailSendError) throw new DomainError("BAD_REQUEST", `The email wasn't sent. ${err.message}`);
        throw err;
      }
    },
  });
