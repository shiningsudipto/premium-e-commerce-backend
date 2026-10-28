import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { ApiRouter } from "../../core/http.js";
import { currencyCode } from "../../core/money.js";
import { cursorQuery } from "../../core/pagination.js";
import * as credit from "../store-credit/store-credit.service.js";
import * as privacy from "./privacy.service.js";

// Privacy center and store credit for the signed-in customer (spec §4.5, §5.8, §5.10).
export const accountPrivacyRouter = new ApiRouter("/v1/store/account", "Store account")
  .route({
    method: "get",
    path: "/export",
    summary: "Download everything the store holds about you (JSON)",
    auth: "customer",
    permission: "self.privacy.export",
    handler: ({ actor, res }) => {
      res.setHeader("content-disposition", 'attachment; filename="my-data.json"');
      return privacy.exportCustomerData(actor!.id!);
    },
  })
  .route({
    method: "post",
    path: "/deletion",
    summary: "Request account deletion (anonymized after the grace period; blocked while affiliate earnings are unpaid)",
    auth: "customer",
    permission: "self.privacy.delete",
    status: 202,
    response: z.object({ scheduledFor: z.string() }),
    handler: ({ actor }) => privacy.requestDeletion(actor!),
  })
  .route({
    method: "delete",
    path: "/deletion",
    summary: "Cancel a pending deletion request",
    auth: "customer",
    permission: "self.privacy.delete",
    handler: ({ actor }) => privacy.cancelDeletion(actor!),
  })
  .route({
    method: "get",
    path: "/store-credit",
    summary: "Store credit balances and ledger",
    auth: "customer",
    permission: "self.loyalty.read",
    query: cursorQuery,
    handler: async ({ actor, query }) => ({ balances: await credit.balances(actor!.id!), ledger: await credit.ledger(actor!.id!, query) }),
  });

export const adminPrivacyRouter = new ApiRouter("/v1/admin/customers", "Customers")
  .route({
    method: "get",
    path: "/:id/export",
    summary: "Export a customer's data (data subject request)",
    auth: "admin",
    permission: "customers.write",
    params: idParam,
    handler: ({ params }) => privacy.exportCustomerData(params.id),
  })
  .route({
    method: "post",
    path: "/:id/anonymize",
    summary: "Anonymize a customer now (orders are kept without personal data)",
    auth: "admin",
    permission: "customers.write",
    params: idParam,
    status: 200,
    body: z.object({ reason: z.string().min(3).max(500) }),
    response: z.object({ ok: z.literal(true) }),
    handler: async ({ actor, params, body }) => {
      await privacy.anonymize(actor!, params.id, body.reason);
      return { ok: true as const };
    },
  })
  .route({
    method: "get",
    path: "/:id/store-credit",
    summary: "A customer's store credit balances and ledger",
    auth: "admin",
    permission: "customers.read",
    params: idParam,
    query: cursorQuery,
    handler: async ({ params, query }) => ({ balances: await credit.balances(params.id), ledger: await credit.ledger(params.id, query) }),
  })
  .route({
    method: "post",
    path: "/:id/store-credit",
    summary: "Add or remove store credit (note required)",
    auth: "admin",
    permission: "customers.write",
    params: idParam,
    body: z.object({
      amountMinor: z
        .number()
        .int()
        .refine((v) => v !== 0),
      currency: currencyCode,
      note: z.string().min(3).max(500),
      expiresAt: z.coerce.date().nullish(),
    }),
    handler: ({ actor, params, body }) => credit.adjustByAdmin(actor!, params.id, body),
  });
