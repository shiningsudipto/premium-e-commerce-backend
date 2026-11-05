import { generate } from "otplib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/core/crypto.js";
import { prisma } from "../src/lib/prisma.js";
import { api, bearer, created, registerCustomer, run, setup, staffSession, teardown } from "./helpers.js";

beforeAll(setup);
afterAll(teardown);

describe("customer sessions (spec §3.4)", () => {
  it("rejects a wrong password with a stable code", async () => {
    const c = await registerCustomer();
    const res = await api().post("/v1/store/auth/login").send({ email: c.email, password: "wrong-password" }).expect(401);
    expect(res.body.code).toBe("INVALID_CREDENTIALS");
  });

  it("rotates refresh tokens and revokes the family when a rotated token is reused", async () => {
    const c = await registerCustomer();
    const rotated = await api().post("/v1/store/auth/refresh").send({ refreshToken: c.refreshToken }).expect(200);
    expect(rotated.body.refreshToken).not.toBe(c.refreshToken);

    // the old token leaked and is replayed: both it and the new one stop working
    await api().post("/v1/store/auth/refresh").send({ refreshToken: c.refreshToken }).expect(401);
    await api().post("/v1/store/auth/refresh").send({ refreshToken: rotated.body.refreshToken }).expect(401);
  });

  it("an expired-looking or foreign token is refused", async () => {
    await api().get("/v1/store/account").set(bearer("not-a-jwt")).expect(401);
    const owner = await staffSession("Owner");
    // a staff token is not a storefront token
    await api().get("/v1/store/auth/me").set(bearer(owner.token)).expect(403);
  });
});

describe("staff sessions (spec §3.4, §4.6)", () => {
  it("a role that requires MFA forces enrollment at first sign-in", async () => {
    const role = await prisma.role.findUniqueOrThrow({ where: { name: "Admin" } });
    const email = `${run}-enroll@test.local`;
    const password = "correct horse battery";
    const user = await prisma.adminUser.create({ data: { email, passwordHash: await hashPassword(password), roles: { create: { roleId: role.id } } } });
    created.staff.push(user.id);

    const login = await api().post("/v1/admin/auth/login").send({ email, password }).expect(200);
    expect(login.body.status).toBe("mfa_enrollment_required");
    expect(login.body).not.toHaveProperty("session");

    const enroll = await api().post("/v1/admin/auth/mfa/enroll").send({ mfaToken: login.body.mfaToken }).expect(200);
    expect(enroll.body.otpauthUrl).toContain("otpauth://totp/");
    const stored = await prisma.adminUser.findUniqueOrThrow({ where: { id: user.id } });
    expect(stored.mfaSecret).not.toContain(enroll.body.secret);

    const bad = await api().post("/v1/admin/auth/mfa/enroll/confirm").send({ mfaToken: login.body.mfaToken, code: "000000" }).expect(401);
    expect(bad.body.code).toBe("MFA_INVALID_CODE");
    const session = await api()
      .post("/v1/admin/auth/mfa/enroll/confirm")
      .send({ mfaToken: login.body.mfaToken, code: await generate({ secret: enroll.body.secret }) })
      .expect(200);
    const me = await api().get("/v1/admin/auth/me").set(bearer(session.body.accessToken)).expect(200);
    expect(me.body).toMatchObject({ email, mfaEnabled: true, roles: ["Admin"] });
    expect(me.body.permissions).toContain("orders.refund");

    // next sign-in asks for a code
    const next = await api().post("/v1/admin/auth/login").send({ email, password }).expect(200);
    expect(next.body.status).toBe("mfa_required");
  });

  it("an Admin cannot hand out the Owner role; disabling a user ends their access", async () => {
    const admin = await staffSession("Admin");
    const ownerRole = await prisma.role.findUniqueOrThrow({ where: { name: "Owner" } });
    const res = await api()
      .post("/v1/admin/staff")
      .set(bearer(admin.token))
      .send({ email: `${run}-escalate@test.local`, roleIds: [ownerRole.id] })
      .expect(403);
    expect(res.body.code).toBe("FORBIDDEN");

    const owner = await staffSession("Owner");
    const target = await staffSession("Content Editor");
    const current = await api().get(`/v1/admin/staff/${target.id}`).set(bearer(owner.token)).expect(200);
    await api().patch(`/v1/admin/staff/${target.id}`).set(bearer(owner.token)).send({ version: current.body.version, status: "DISABLED" }).expect(200);
    const blocked = await api().get("/v1/admin/products").set(bearer(target.token)).expect(403);
    expect(blocked.body.code).toBe("ACCOUNT_DISABLED");
    await api().post("/v1/admin/auth/refresh").send({ refreshToken: target.refreshToken }).expect(401);
  });

  it("role and settings editors get the permission catalog and the settings registry", async () => {
    const admin = await staffSession("Admin");
    const catalog = await api().get("/v1/admin/permissions").set(bearer(admin.token)).expect(200);
    expect(catalog.body.staff).toContain("orders.refund");
    expect(catalog.body.storefront).toContain("self.profile.read");
    const owner = await staffSession("Owner");
    const registry = await api().get("/v1/admin/settings").set(bearer(owner.token)).expect(200);
    const name = registry.body.find((s: { key: string }) => s.key === "store.name");
    expect(name).toMatchObject({ group: "store", secret: false, scopes: expect.arrayContaining(["global"]) });
    expect(name.schema).toMatchObject({ type: "string" });
  });

  it("the OpenAPI document only has references that resolve within it", async () => {
    const doc = (await api().get("/v1/openapi.json").expect(200)).body;
    const refs = [...JSON.stringify(doc).matchAll(/"\$ref":"([^"]+)"/g)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of new Set(refs)) {
      expect(ref).toMatch(/^#\/components\/schemas\//);
      expect(doc.components.schemas).toHaveProperty(ref.split("/").pop()!);
    }
  });

  it("API keys authenticate with their scopes only", async () => {
    const owner = await staffSession("Owner");
    const created = await api()
      .post("/v1/admin/api-keys")
      .set(bearer(owner.token))
      .send({ name: `${run} key`, scopes: ["products.read"] })
      .expect(201);
    expect(created.body.secret).toMatch(/^sk_/);
    try {
      await api().get("/v1/admin/products").set(bearer(created.body.secret)).expect(200);
      await api().get("/v1/admin/orders").set(bearer(created.body.secret)).expect(403);
      await api().post(`/v1/admin/api-keys/${created.body.key.id}/revoke`).set(bearer(owner.token)).expect(200);
      await api().get("/v1/admin/products").set(bearer(created.body.secret)).expect(401);
    } finally {
      await prisma.apiKey.delete({ where: { id: created.body.key.id } });
    }
  });
});
