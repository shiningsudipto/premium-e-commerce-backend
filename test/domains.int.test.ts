import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "../src/config/env.js";
import { isAllowedOrigin } from "../src/core/csrf.js";
import { prisma } from "../src/lib/prisma.js";
import { clearDomainCache, liveDomains, primaryUrl } from "../src/modules/domains/domains.service.js";
import { storefrontUrl } from "../src/modules/notifications/notifications.service.js";
import { api, bearer, run, setup, staffSession, teardown } from "./helpers.js";

// Hosted stores: the platform subdomain from configuration, connecting the owner's own domain
// (DNS records shown, checked, connected), the primary address, and everything that follows it
// (origins the API accepts, email links, the storefront's redirect list, certificate checks).
// `.invalid` names never resolve, so lookups here always come back empty.

let owner: Awaited<ReturnType<typeof staffSession>>;
const saved = { ...env };
const slug = `s${run}`.slice(0, 30);
const host = (sub: string) => `${sub}.${run}.invalid`;

beforeAll(async () => {
  await setup();
  owner = await staffSession("Owner");
  Object.assign(env, {
    PLATFORM_DOMAIN: "shopkit.test",
    STORE_SLUG: slug,
    CUSTOM_DOMAIN_TARGET: undefined,
    CUSTOM_DOMAIN_IPS: ["203.0.113.10"],
    DOMAIN_SCHEME: "https",
  });
  clearDomainCache();
});

afterAll(async () => {
  await prisma.domain.deleteMany({ where: { hostname: { endsWith: `${run}.invalid` } } });
  Object.assign(env, saved);
  clearDomainCache();
  await teardown();
});

describe("domains", () => {
  it("shows the platform subdomain as the primary address to begin with", async () => {
    const res = await api().get("/v1/admin/domains").set(bearer(owner.token)).expect(200);
    expect(res.body.platform).toEqual({ hostname: `${slug}.shopkit.test`, url: `https://${slug}.shopkit.test`, isPrimary: true });
    expect(res.body.target).toEqual({ cname: "stores.shopkit.test", ips: ["203.0.113.10"] });
    expect(res.body.primaryUrl).toBe(`https://${slug}.shopkit.test`);
  });

  it("adds a domain with the DNS records to create, pending until they're found", async () => {
    const res = await api()
      .post("/v1/admin/domains")
      .set(bearer(owner.token))
      .send({ hostname: `HTTPS://${host("www").toUpperCase()}/about` })
      .expect(201);
    expect(res.body).toMatchObject({ hostname: host("www"), status: "PENDING", isPrimary: false });
    expect(res.body.lastError).toMatch(/isn't there yet/);
    expect(res.body.lastCheckedAt).not.toBeNull();
    expect(res.body.records.map((r: { type: string; host: string }) => `${r.type} ${r.host}`)).toEqual([
      `CNAME www`,
      `TXT _shop-verify.www`,
    ]);

    // the same name twice, a platform address, and garbage are refused
    await api().post("/v1/admin/domains").set(bearer(owner.token)).send({ hostname: host("www") }).expect(409);
    await api().post("/v1/admin/domains").set(bearer(owner.token)).send({ hostname: "other.shopkit.test" }).expect(400);
    const bad = await api().post("/v1/admin/domains").set(bearer(owner.token)).send({ hostname: "not a domain" }).expect(400);
    expect(bad.body.message).toMatch(/just the domain/);
  });

  it("won't make a domain primary before it's connected", async () => {
    const d = await prisma.domain.findUniqueOrThrow({ where: { hostname: host("www") } });
    await api().put("/v1/admin/domains/primary").set(bearer(owner.token)).send({ domainId: d.id }).expect(400);
    // a pending domain isn't served: no certificate, not an accepted origin
    await api().get(`/v1/store/domains/tls-check?domain=${host("www")}`).expect(404);
    expect(isAllowedOrigin(`https://${host("www")}`)).toBe(env.CORS_ORIGINS.length === 0 && env.NODE_ENV !== "production");
  });

  it("makes a connected domain primary: links, redirects, origins and certificates follow", async () => {
    // stands in for the DNS records being found
    const d = await prisma.domain.update({ where: { hostname: host("www") }, data: { status: "ACTIVE", verifiedAt: new Date() } });
    const res = await api().put("/v1/admin/domains/primary").set(bearer(owner.token)).send({ domainId: d.id }).expect(200);
    expect(res.body.primaryUrl).toBe(`https://${host("www")}`);
    expect(res.body.platform.isPrimary).toBe(false);

    expect(await primaryUrl()).toBe(`https://${host("www")}`);
    expect(await storefrontUrl("/cart")).toMatch(new RegExp(`^https://${host("www").replace(/\./g, "\\.")}/[a-z]{2}-[a-z]+/cart$`));
    const store = await api().get("/v1/store/domains").expect(200);
    expect(store.body).toEqual({ primaryUrl: `https://${host("www")}`, hosts: [`${slug}.shopkit.test`, host("www")] });
    await api().get(`/v1/store/domains/tls-check?domain=${host("www")}`).expect(200);
    await api().get(`/v1/store/domains/tls-check?domain=${slug}.shopkit.test`).expect(200);
    await api().get(`/v1/store/domains/tls-check?domain=evil.example.com`).expect(404);
    await liveDomains();
    expect(isAllowedOrigin(`https://${host("www")}`)).toBe(true);
  });

  it("keeps a connected domain live when a later check fails, showing the problem instead", async () => {
    const d = await prisma.domain.findUniqueOrThrow({ where: { hostname: host("www") } });
    const res = await api().post(`/v1/admin/domains/${d.id}/check`).set(bearer(owner.token)).expect(200);
    expect(res.body.status).toBe("ACTIVE");
    expect(res.body.lastError).toMatch(/isn't there yet/);
  });

  it("falls back to the platform subdomain when the primary domain is removed", async () => {
    const d = await prisma.domain.findUniqueOrThrow({ where: { hostname: host("www") } });
    await api().delete(`/v1/admin/domains/${d.id}`).set(bearer(owner.token)).expect(204);
    expect(await primaryUrl()).toBe(`https://${slug}.shopkit.test`);
    const audit = await prisma.outboxEvent.count({ where: { type: "domain.updated", occurredAt: { gte: d.createdAt } } });
    expect(audit).toBeGreaterThanOrEqual(2);
  });

  it("needs settings.write to change domains", async () => {
    const viewer = await staffSession("Content Editor");
    await api().post("/v1/admin/domains").set(bearer(viewer.token)).send({ hostname: host("shop") }).expect(403);
  });
});
