import { z } from "zod";
import { idParam } from "../../contracts/common.js";
import { DomainError } from "../../core/errors.js";
import { ApiRouter } from "../../core/http.js";
import * as domains from "./domains.service.js";

const record = z.object({
  purpose: z.enum(["point", "verify"]),
  type: z.enum(["CNAME", "A", "TXT"]),
  name: z.string(),
  host: z.string(),
  value: z.string(),
});

const domainView = z.object({
  id: z.string(),
  hostname: z.string(),
  url: z.string(),
  status: z.enum(["PENDING", "ACTIVE"]),
  isPrimary: z.boolean(),
  verifiedAt: z.date().nullable(),
  lastCheckedAt: z.date().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.date(),
  records: z.array(record),
});

const overview = z.object({
  platform: z.object({ hostname: z.string(), url: z.string(), isPrimary: z.boolean() }).nullable(),
  primaryUrl: z.string(),
  target: z.object({ cname: z.string().nullable(), ips: z.array(z.string()) }),
  canConnect: z.boolean(),
  domains: z.array(domainView),
});

// Admin → Domains: the store's platform address and the owner's own domains.
export const adminDomainsRouter = new ApiRouter("/v1/admin/domains", "Domains")
  .route({
    method: "get",
    path: "/",
    summary: "The store's addresses: platform subdomain, connected domains and the DNS records each needs",
    auth: "admin",
    permission: "settings.read",
    response: overview,
    handler: () => domains.overview(),
  })
  .route({
    method: "post",
    path: "/",
    summary: "Connect a domain (checked straight away; connected once its DNS records are found)",
    auth: "admin",
    permission: "settings.write",
    status: 201,
    body: z.object({ hostname: z.string().max(300) }),
    response: domainView,
    handler: ({ actor, body }) => domains.addDomain(actor!, body),
  })
  .route({
    method: "post",
    path: "/:id/check",
    summary: "Look up the domain's DNS records now",
    auth: "admin",
    permission: "settings.write",
    params: idParam,
    status: 200,
    response: domainView,
    handler: ({ actor, params }) => domains.checkDomain(actor!, params.id),
  })
  .route({
    method: "put",
    path: "/primary",
    summary: "Choose the primary address (null = the platform subdomain); the others redirect to it",
    auth: "admin",
    permission: "settings.write",
    body: z.object({ domainId: z.string().nullable() }),
    response: overview,
    handler: ({ actor, body }) => domains.setPrimary(actor!, body.domainId),
  })
  .route({
    method: "delete",
    path: "/:id",
    summary: "Disconnect a domain",
    auth: "admin",
    permission: "settings.write",
    params: idParam,
    status: 204,
    handler: async ({ actor, params }) => {
      await domains.removeDomain(actor!, params.id);
    },
  });

// The storefront's proxy reads where to send visitors; the TLS terminator asks before issuing a
// certificate for a host.
export const storeDomainsRouter = new ApiRouter("/v1/store/domains", "Store domains")
  .route({
    method: "get",
    path: "/",
    summary: "The primary address and every host this store answers on",
    auth: "public",
    response: z.object({ primaryUrl: z.string(), hosts: z.array(z.string()) }),
    handler: () => domains.storeDomains(),
  })
  .route({
    method: "get",
    path: "/tls-check",
    summary: "On-demand TLS ask: 200 when the host is one of this store's addresses, else 404",
    auth: "public",
    query: z.object({ domain: z.string().max(300) }),
    response: z.object({ ok: z.literal(true) }),
    handler: async ({ query }) => {
      if (!(await domains.isServedHost(query.domain))) throw new DomainError("NOT_FOUND", "Not a store address");
      return { ok: true as const };
    },
  });
