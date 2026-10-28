import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import { generate, generateSecret } from "otplib";
import request from "supertest";
import { createApp } from "../src/app.js";
import { encryptSecret, hashPassword } from "../src/core/crypto.js";
import { stopBoss } from "../src/core/queue.js";
import { prisma } from "../src/lib/prisma.js";
import { connectMongo } from "../src/mongo/connection.js";

if (process.env.NODE_ENV === "production" || /prod/i.test(process.env.DATABASE_URL ?? "")) {
  throw new Error("Refusing to run integration tests against a production database");
}

export const app = createApp();
export const api = () => request(app);
export const run = `t${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
export const startedAt = new Date();

// Everything a test creates is recorded here and removed in cleanup().
export const created = {
  staff: [] as string[],
  customers: [] as string[],
  products: [] as string[],
  orders: [] as string[],
  carts: [] as string[],
};

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export async function setup() {
  await connectMongo();
}

export async function staffSession(roleName: string, opts: { mfa?: boolean } = {}) {
  const role = await prisma.role.findUniqueOrThrow({ where: { name: roleName } });
  const email = `${run}-${roleName.toLowerCase().replace(/\W+/g, "-")}-${randomBytes(2).toString("hex")}@test.local`;
  const password = randomBytes(12).toString("base64url");
  const secret = generateSecret();
  const mfa = opts.mfa ?? role.mfaRequired;
  const user = await prisma.adminUser.create({
    data: {
      email,
      passwordHash: await hashPassword(password),
      mfaEnabled: mfa,
      mfaSecret: mfa ? encryptSecret(secret) : null,
      roles: { create: { roleId: role.id } },
    },
  });
  created.staff.push(user.id);

  const login = await api().post("/v1/admin/auth/login").send({ email, password }).expect(200);
  let session = login.body.session;
  if (login.body.status === "mfa_required") {
    const verified = await api()
      .post("/v1/admin/auth/mfa/verify")
      .send({ mfaToken: login.body.mfaToken, code: await generate({ secret }) })
      .expect(200);
    session = verified.body;
  }
  return { id: user.id, email, password, secret, token: session.accessToken as string, refreshToken: session.refreshToken as string };
}

export async function guestToken() {
  const res = await api().post("/v1/store/auth/guest").expect(201);
  return res.body.guestToken as string;
}

export async function registerCustomer() {
  const email = `${run}-c-${randomBytes(3).toString("hex")}@test.local`;
  const password = randomBytes(12).toString("base64url");
  const res = await api().post("/v1/store/auth/register").send({ email, password, firstName: "Test" }).expect(201);
  created.customers.push(res.body.customerId);
  return {
    id: res.body.customerId as string,
    email,
    password,
    token: res.body.session.accessToken as string,
    refreshToken: res.body.session.refreshToken as string,
  };
}

export const shippingAddress = {
  firstName: "Ayesha",
  lastName: "Rahman",
  line1: "House 12, Road 4",
  city: "Dhaka",
  country: "BD",
  phone: "+8801700000000",
};

// Builds a ready-to-place cart for one variant.
export async function readyCart(token: string, variantId: string, quantity: number) {
  const cart = await api().post("/v1/store/carts").set(bearer(token)).expect(200);
  created.carts.push(cart.body.id);
  await api().post(`/v1/store/carts/${cart.body.id}/lines`).set(bearer(token)).send({ variantId, quantity }).expect(200);
  const withAddress = await api()
    .patch(`/v1/store/carts/${cart.body.id}`)
    .set(bearer(token))
    .send({ email: `${run}-buyer@test.local`, shippingAddress })
    .expect(200);
  const rateId = withAddress.body.shippingRates[0].id;
  const ready = await api().put(`/v1/store/carts/${cart.body.id}/shipping-rate`).set(bearer(token)).send({ rateId }).expect(200);
  return ready.body;
}

export async function stockOf(variantId: string) {
  return prisma.inventoryLevel.findFirstOrThrow({ where: { variantId } });
}

export async function cleanup() {
  const { staff, customers, products, orders, carts } = created;
  const variants = await prisma.variant.findMany({ where: { productId: { in: products } }, select: { id: true } });
  const guestCustomers = await prisma.customer.findMany({ where: { email: { startsWith: run } }, select: { id: true } });
  const customerIds = [...new Set([...customers, ...guestCustomers.map((c) => c.id)])];
  const orderIds = [
    ...new Set([...orders, ...(await prisma.order.findMany({ where: { email: { startsWith: run } }, select: { id: true } })).map((o) => o.id)]),
  ];

  await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
  await prisma.cart.deleteMany({ where: { OR: [{ id: { in: carts } }, { customerId: { in: customerIds } }] } });
  await prisma.inventoryAdjustment.deleteMany({ where: { variantId: { in: variants.map((v) => v.id) } } });
  await prisma.redirect.deleteMany({ where: { fromPath: { contains: run } } });
  await prisma.product.deleteMany({ where: { id: { in: products } } });
  await prisma.refreshToken.deleteMany({ where: { subjectId: { in: [...staff, ...customerIds] } } });
  await prisma.customer.deleteMany({ where: { id: { in: customerIds } } });
  await prisma.adminUser.deleteMany({ where: { id: { in: staff } } });
  // events from this run aren't needed once the assertions are done
  await prisma.outboxEvent.deleteMany({ where: { occurredAt: { gte: startedAt } } });
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.db!.collection("audit_logs").deleteMany({ "actor.id": { $in: staff } });
  }
}

export async function teardown() {
  await cleanup();
  await stopBoss();
  await prisma.$disconnect();
  await mongoose.disconnect();
}
