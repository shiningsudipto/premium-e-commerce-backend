import { stringify } from "csv-stringify/sync";
import { z } from "zod";
import { idParam, okResponse } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { cursorQuery, pageOf } from "../../core/pagination.js";
import * as newsletter from "./newsletter.service.js";

const status = z.enum(["PENDING", "SUBSCRIBED", "UNSUBSCRIBED"]);

const subscriber = z.object({
  id: z.string(),
  email: z.string(),
  status,
  locale: z.string().nullable(),
  source: z.string().nullable(),
  consentText: z.string().nullable(),
  customerId: z.string().nullable(),
  confirmSentAt: z.date().nullable(),
  confirmedAt: z.date().nullable(),
  unsubscribedAt: z.date().nullable(),
  createdAt: z.date(),
});

// Storefront: sign up, confirm (link in the confirmation email), unsubscribe (link in emails).
export const storeNewsletterRouter = new ApiRouter("/v1/store/newsletter", "Store newsletter")
  .route({
    method: "post",
    path: "/",
    summary: "Sign up for the newsletter; sends a confirmation email (double opt-in) unless turned off",
    auth: "public",
    rateLimit: "newsletter",
    status: 200,
    body: z.object({
      email: z.email().max(254),
      // the page it was submitted from and the consent wording shown, kept as proof
      source: z.string().max(300).optional(),
      consentText: z.string().max(500).optional(),
    }),
    response: z.object({ status: z.enum(["pending", "subscribed"]) }),
    handler: ({ body, ctx }) =>
      newsletter.subscribe({ email: body.email, source: body.source, consentText: body.consentText, locale: ctx.locale }, ctx.market?.id),
  })
  .route({
    method: "post",
    path: "/confirm",
    summary: "Confirm a sign-up with the token from the confirmation email",
    auth: "public",
    rateLimit: "newsletter",
    status: 200,
    body: z.object({ token: z.string().min(1).max(2000) }),
    response: z.object({ status: z.literal("subscribed") }),
    handler: ({ body }) => newsletter.confirm(body.token),
  })
  .route({
    method: "post",
    path: "/unsubscribe",
    summary: "Unsubscribe with the token from a newsletter email",
    auth: "public",
    rateLimit: "newsletter",
    status: 200,
    body: z.object({ token: z.string().min(1).max(2000) }),
    response: z.object({ status: z.literal("unsubscribed") }),
    handler: ({ body }) => newsletter.unsubscribe(body.token),
  });

const filter = z.object({ q: z.string().max(200).optional(), status: status.optional() });

export const adminNewsletterRouter = new ApiRouter("/v1/admin/newsletter", "Newsletter")
  .route({
    method: "get",
    path: "/subscribers",
    summary: "Newsletter sign-ups, newest first (search by email, filter by status)",
    auth: "admin",
    permission: "customers.read",
    query: cursorQuery.extend(filter.shape),
    response: pageOf(subscriber),
    handler: ({ query }) => newsletter.listSubscribers(query),
  })
  .route({
    method: "get",
    path: "/subscribers/counts",
    summary: "How many sign-ups are subscribed, pending confirmation and unsubscribed",
    auth: "admin",
    permission: "customers.read",
    response: z.object({ subscribed: z.number().int(), pending: z.number().int(), unsubscribed: z.number().int() }),
    handler: () => newsletter.subscriberCounts(),
  })
  .route({
    method: "get",
    path: "/subscribers/export",
    summary: "CSV of sign-ups matching the filters (e.g. status=SUBSCRIBED for a mailing list)",
    auth: "admin",
    permission: "customers.read",
    query: filter,
    handler: async ({ query, res }) => {
      const rows = await newsletter.exportSubscribers(query);
      const csv = stringify(
        rows.map((r) => ({
          email: r.email,
          status: r.status,
          language: r.locale ?? "",
          signed_up: r.createdAt.toISOString(),
          confirmed: r.confirmedAt?.toISOString() ?? "",
          unsubscribed: r.unsubscribedAt?.toISOString() ?? "",
          source: r.source ?? "",
        })),
        { header: true },
      );
      res.status(200).type("text/csv").setHeader("content-disposition", 'attachment; filename="newsletter-subscribers.csv"');
      res.send(csv);
      return undefined;
    },
  })
  .route({
    method: "post",
    path: "/subscribers/:id/unsubscribe",
    summary: "Unsubscribe someone (e.g. they asked by phone)",
    auth: "admin",
    permission: "customers.write",
    params: idParam,
    status: 200,
    response: okResponse,
    handler: async ({ actor, params }) => {
      await newsletter.adminUnsubscribe(actor!, params.id);
      return { ok: true as const };
    },
  })
  .route({
    method: "delete",
    path: "/subscribers/:id",
    summary: "Erase a sign-up completely (e.g. a data deletion request)",
    auth: "admin",
    permission: "customers.write",
    params: idParam,
    handler: ({ actor, params }) => newsletter.deleteSubscriber(actor!, params.id),
  });
