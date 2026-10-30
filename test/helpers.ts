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
  // products created by imports are found by their handle prefix
  const imported = await prisma.product.findMany({ where: { handle: { startsWith: run } }, select: { id: true } });
  const productIds = [...new Set([...products, ...imported.map((p) => p.id)])];
  const variants = await prisma.variant.findMany({ where: { productId: { in: productIds } }, select: { id: true } });
  const guestCustomers = await prisma.customer.findMany({ where: { email: { startsWith: run } }, select: { id: true } });
  const customerIds = [...new Set([...customers, ...guestCustomers.map((c) => c.id)])];
  const orderIds = [
    ...new Set([...orders, ...(await prisma.order.findMany({ where: { email: { startsWith: run } }, select: { id: true } })).map((o) => o.id)]),
  ];

  // exchange orders belong to the same customers, so they go too
  await prisma.order.deleteMany({ where: { OR: [{ id: { in: orderIds } }, { customerId: { in: customerIds } }] } });
  const affiliates = (await prisma.affiliateProfile.findMany({ where: { customerId: { in: customerIds } }, select: { id: true } })).map((a) => a.id);
  await prisma.affiliateEarning.deleteMany({ where: { affiliateId: { in: affiliates } } });
  await prisma.affiliatePayout.deleteMany({ where: { affiliateId: { in: affiliates } } });
  await prisma.affiliateClickDaily.deleteMany({ where: { affiliateId: { in: affiliates } } });
  await prisma.affiliatePayoutBatch.deleteMany({ where: { preparedBy: { in: staff } } });
  await prisma.affiliateProfile.deleteMany({ where: { id: { in: affiliates } } });
  await prisma.affiliateTier.deleteMany({ where: { handle: { startsWith: run } } });
  const assets = (await prisma.affiliateAsset.findMany({ where: { title: { contains: run } }, select: { id: true } })).map((a) => a.id);
  await prisma.affiliateAssetDaily.deleteMany({ where: { assetId: { in: assets } } });
  await prisma.affiliateAsset.deleteMany({ where: { id: { in: assets } } });
  await prisma.experiment.deleteMany({ where: { key: { startsWith: run } } });
  await prisma.workflowRule.deleteMany({ where: { name: { contains: run } } });
  await prisma.approvalRequest.deleteMany({ where: { requestedBy: { in: staff } } });
  const hooks = (await prisma.webhookSubscription.findMany({ where: { description: { contains: run } }, select: { id: true } })).map((w) => w.id);
  await prisma.webhookSubscription.deleteMany({ where: { id: { in: hooks } } });
  await prisma.searchSynonym.deleteMany({ where: { terms: { has: `${run}couch` } } });
  await prisma.searchRedirect.deleteMany({ where: { query: { contains: run } } });
  await prisma.searchRule.deleteMany({ where: { query: { contains: run } } });
  await prisma.savedReport.deleteMany({ where: { ownerId: { in: staff } } });
  await prisma.promotion.deleteMany({ where: { name: { contains: run } } });
  await prisma.segment.deleteMany({ where: { handle: { startsWith: run } } });
  await prisma.page.deleteMany({ where: { handle: { startsWith: run } } });
  await prisma.channel.updateMany({ where: { activeTheme: { handle: { startsWith: run } } }, data: { activeThemeId: null } });
  await prisma.theme.deleteMany({ where: { handle: { startsWith: run } } });
  await prisma.dataJob.deleteMany({ where: { createdById: { in: staff } } });
  await prisma.cart.deleteMany({ where: { OR: [{ id: { in: carts } }, { customerId: { in: customerIds } }] } });
  await prisma.inventoryAdjustment.deleteMany({ where: { variantId: { in: variants.map((v) => v.id) } } });
  await prisma.redirect.deleteMany({ where: { fromPath: { contains: run } } });
  await prisma.productRelation.deleteMany({ where: { OR: [{ productId: { in: productIds } }, { relatedId: { in: productIds } }] } });
  await prisma.product.deleteMany({ where: { id: { in: productIds } } });
  await prisma.refreshToken.deleteMany({ where: { subjectId: { in: [...staff, ...customerIds] } } });
  await prisma.customer.deleteMany({ where: { id: { in: customerIds } } });
  await prisma.adminUser.deleteMany({ where: { id: { in: staff } } });
  // events from this run aren't needed once the assertions are done
  await prisma.outboxEvent.deleteMany({ where: { occurredAt: { gte: startedAt } } });
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.db!.collection("audit_logs").deleteMany({ "actor.id": { $in: staff } });
    await mongoose.connection.db!.collection("affiliate_clicks").deleteMany({ affiliateId: { $in: affiliates } });
    await mongoose.connection.db!.collection("analytics_events").deleteMany({ visitorId: { $regex: `^${run}` } });
    await mongoose.connection.db!.collection("webhook_deliveries").deleteMany({ subscriptionId: { $in: hooks } });
  }
}

// Settings and flags changed by a test are put back afterwards.
export async function withSetting<T>(token: string, key: string, value: unknown, fn: () => Promise<T>): Promise<T> {
  await api().put(`/v1/admin/settings/${key}`).set(bearer(token)).send({ scope: "global", value }).expect(200);
  try {
    return await fn();
  } finally {
    await api().delete(`/v1/admin/settings/${key}?scope=global`).set(bearer(token)).expect(204);
  }
}

export async function withFlag<T>(token: string, key: string, fn: () => Promise<T>): Promise<T> {
  const before = await prisma.featureFlag.findUniqueOrThrow({ where: { key } });
  await api().put(`/v1/admin/flags/${key}`).set(bearer(token)).send({ enabled: true, targeting: {} }).expect(200);
  try {
    return await fn();
  } finally {
    await api()
      .put(`/v1/admin/flags/${key}`)
      .set(bearer(token))
      .send({ enabled: before.enabled, targeting: before.targeting as object })
      .expect(200);
  }
}

// A published product with plenty of stock; returns its only variant.
export async function stockedProduct(token: string, opts: { suffix: string; priceMinor?: number; stock?: number; tags?: string[] }) {
  const market = await prisma.market.findFirstOrThrow({ where: { isDefault: true } });
  const res = await api()
    .post("/v1/admin/products")
    .set(bearer(token))
    .send({
      handle: `${run}-${opts.suffix}`,
      title: `Item ${opts.suffix} ${run}`,
      tags: opts.tags ?? [],
      variants: [
        {
          sku: `${run}-${opts.suffix}`.toUpperCase(),
          costMinor: 1000,
          prices: [{ priceListId: market.priceListId, amountMinor: opts.priceMinor ?? 100000 }],
          initialStock: opts.stock ?? 50,
        },
      ],
    })
    .expect(201);
  created.products.push(res.body.id);
  await api().post(`/v1/admin/products/${res.body.id}/status`).set(bearer(token)).send({ status: "ACTIVE" }).expect(200);
  return { productId: res.body.id as string, handle: res.body.handle as string, variantId: res.body.variants[0].id as string };
}

export async function placeOrder(token: string, cartId: string, key: string, body: Record<string, unknown> = {}) {
  return api()
    .post(`/v1/store/checkout/${cartId}/place-order`)
    .set(bearer(token))
    .set("Idempotency-Key", key)
    .send({ paymentProvider: "manual", ...body });
}

export async function teardown() {
  await cleanup();
  await stopBoss();
  await prisma.$disconnect();
  await mongoose.disconnect();
}
