import { generate } from "otplib";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { env } from "../src/config/env.js";
import { hashPassword } from "../src/core/crypto.js";
import { prisma } from "../src/lib/prisma.js";
import { app, created, run, setup, staffSession, teardown } from "./helpers.js";

// Cookie sessions for browser apps (ADR 0012): the API sets httpOnly cookies, reads them back,
// and refuses cookie-authenticated writes from other sites.

const ORIGIN = env.CORS_ORIGINS[0] ?? "http://localhost:3000";
const cookiesOf = (res: request.Response) => (res.headers["set-cookie"] as unknown as string[] | undefined) ?? [];
const cookie = (res: request.Response, name: string) => cookiesOf(res).find((c) => c.startsWith(`${name}=`));
const valueOf = (res: request.Response, name: string) =>
  cookie(res, name)
    ?.split(";")[0]!
    .slice(name.length + 1);

// a staff user who has never signed in, so MFA enrollment is still ahead of them
async function newStaff(roleName: string) {
  const role = await prisma.role.findUniqueOrThrow({ where: { name: roleName } });
  const email = `${run}-fresh-${randomBytes(2).toString("hex")}@test.local`;
  const password = randomBytes(12).toString("base64url");
  const user = await prisma.adminUser.create({
    data: { email, passwordHash: await hashPassword(password), roles: { create: { roleId: role.id } } },
  });
  created.staff.push(user.id);
  return { email, password };
}

beforeAll(setup);
afterAll(teardown);

describe("staff cookie sessions", () => {
  it("signs in through the MFA step without tokens ever reaching the response body", async () => {
    const staff = await staffSession("Owner");
    const agent = request.agent(app);

    const login = await agent.post("/v1/admin/session/login").set("origin", ORIGIN).send({ email: staff.email, password: staff.password }).expect(200);
    expect(login.body).toEqual({ status: "mfa_required" });
    expect(cookie(login, "pa_mfa")).toMatch(/HttpOnly/);
    expect(cookie(login, "pa_mfa")).toMatch(/SameSite=Lax/);

    const verified = await agent
      .post("/v1/admin/session/mfa/verify")
      .set("origin", ORIGIN)
      .send({ code: await generate({ secret: staff.secret }) })
      .expect(200);
    expect(verified.body).toMatchObject({ status: "authenticated" });
    expect(JSON.stringify(verified.body)).not.toMatch(/accessToken"|refreshToken/);
    expect(cookie(verified, "pa_at")).toMatch(/HttpOnly/);
    expect(cookie(verified, "pa_rt")).toMatch(/HttpOnly/);
    expect(valueOf(verified, "pa_mfa")).toBe("");

    // the cookie authenticates admin API calls; reads work from anywhere
    const me = await agent.get("/v1/admin/auth/me").expect(200);
    expect(me.body.email).toBe(staff.email);
    // but a write carrying the cookie from another site is refused before the handler runs
    const forged = await agent.put(`/v1/admin/flags/${run}_forged`).set("origin", "https://evil.example").send({ enabled: true }).expect(403);
    expect(forged.body.code).toBe("FORBIDDEN");
    // and the staff cookie means nothing to storefront APIs
    const shopper = await agent.get("/v1/store/auth/me").expect(401);
    expect(shopper.body.code).toBe("UNAUTHENTICATED");
  });

  it("rotates from the refresh cookie, refuses a replayed one and clears the cookies", async () => {
    const staff = await staffSession("Content Editor", { mfa: false });
    const agent = request.agent(app);
    const login = await agent.post("/v1/admin/session/login").set("origin", ORIGIN).send({ email: staff.email, password: staff.password }).expect(200);
    expect(login.body.status).toBe("authenticated");
    const firstRefresh = valueOf(login, "pa_rt")!;

    // an expired or garbled access cookie doesn't get in the way of refreshing
    const rotated = await agent.post("/v1/admin/session/refresh").set("origin", ORIGIN).set("cookie", `pa_at=garbage; pa_rt=${firstRefresh}`).expect(200);
    expect(valueOf(rotated, "pa_rt")).not.toBe(firstRefresh);

    const replay = await request(app).post("/v1/admin/session/refresh").set("cookie", `pa_rt=${firstRefresh}`).expect(401);
    expect(valueOf(replay, "pa_rt")).toBe("");
    expect(valueOf(replay, "pa_at")).toBe("");
  });

  it("signs out: the session is revoked and the cookies cleared", async () => {
    const staff = await staffSession("Content Editor", { mfa: false });
    const agent = request.agent(app);
    const login = await agent.post("/v1/admin/session/login").set("origin", ORIGIN).send({ email: staff.email, password: staff.password }).expect(200);
    const refresh = valueOf(login, "pa_rt")!;
    await agent.post("/v1/admin/session/logout").set("origin", "https://evil.example").expect(403);
    const out = await agent.post("/v1/admin/session/logout").set("origin", ORIGIN).expect(200);
    expect(valueOf(out, "pa_at")).toBe("");
    await agent.get("/v1/admin/auth/me").expect(401);
    await request(app).post("/v1/admin/session/refresh").set("cookie", `pa_rt=${refresh}`).expect(401);
  });

  it("staff whose role requires MFA enroll through the step cookie", async () => {
    const staff = await newStaff("Owner");
    const agent = request.agent(app);
    const login = await agent.post("/v1/admin/session/login").set("origin", ORIGIN).send({ email: staff.email, password: staff.password }).expect(200);
    expect(login.body).toEqual({ status: "mfa_enrollment_required" });
    const enroll = await agent.post("/v1/admin/session/mfa/enroll").set("origin", ORIGIN).send({}).expect(200);
    expect(enroll.body.otpauthUrl).toMatch(/^otpauth:\/\//);
    await agent
      .post("/v1/admin/session/mfa/enroll/confirm")
      .set("origin", ORIGIN)
      .send({ code: await generate({ secret: enroll.body.secret }) })
      .expect(200);
    await agent.get("/v1/admin/auth/me").expect(200);
    // without the step cookie there's nothing to enroll
    await request(app).post("/v1/admin/session/mfa/enroll").send({}).expect(401);
  });
});

describe("shopper cookie sessions", () => {
  it("a guest session carries the cart, and signing in and out keeps the guest cookie", async () => {
    const agent = request.agent(app);
    const guest = await agent.post("/v1/store/session/guest").set("origin", ORIGIN).expect(200);
    expect(cookie(guest, "pe_guest")).toMatch(/HttpOnly/);
    expect(guest.body).not.toHaveProperty("guestToken");
    const cart = await agent.post("/v1/store/carts").set("origin", ORIGIN).expect(200);
    expect(cart.body.itemCount).toBe(0);

    const email = `${run}-cookie@test.local`;
    const registered = await agent.post("/v1/store/session/register").set("origin", ORIGIN).send({ email, password: "a-long-password" }).expect(201);
    created.customers.push(registered.body.customerId);
    expect(cookie(registered, "pe_at")).toMatch(/HttpOnly/);
    expect((await agent.get("/v1/store/auth/me").expect(200)).body.type).toBe("customer");

    const out = await agent.post("/v1/store/session/logout").set("origin", ORIGIN).expect(200);
    expect(valueOf(out, "pe_at")).toBe("");
    expect(cookie(out, "pe_guest")).toBeUndefined();
    expect((await agent.get("/v1/store/auth/me").expect(200)).body.type).toBe("guest");
  });

  it("Authorization headers still win over cookies for API clients", async () => {
    const staff = await staffSession("Admin");
    const res = await request(app).get("/v1/admin/auth/me").set("cookie", "pa_at=garbage").set("authorization", `Bearer ${staff.token}`).expect(200);
    expect(res.body.email).toBe(staff.email);
  });
});
