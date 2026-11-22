import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "../src/config/env.js";
import { decryptSecret } from "../src/core/crypto.js";
import { prisma } from "../src/lib/prisma.js";
import { api, bearer, run, setup, staffSession, teardown } from "./helpers.js";

// AI keys (Integrations → AI): checked with Google before saving, stored encrypted, never
// returned; only staff with settings.secrets.write can add or remove them.

let owner: Awaited<ReturnType<typeof staffSession>>;

beforeAll(async () => {
  await setup();
  owner = await staffSession("Owner");
});

afterAll(async () => {
  await prisma.aiKey.deleteMany({ where: { name: { contains: run } } });
  await teardown();
});

describe("AI keys", () => {
  it("refuses a key Google doesn't accept, without saving it", async () => {
    const res = await api()
      .post("/v1/admin/ai/keys")
      .set(bearer(owner.token))
      .send({ name: `${run} bad`, key: "AIzaSy-not-a-real-key-0000000000000" })
      .expect(400);
    expect(res.body.details.fieldErrors.key[0]).toMatch(/refused/);
    expect(await prisma.aiKey.count({ where: { name: `${run} bad` } })).toBe(0);
  });

  it.skipIf(!env.GEMINI_API_KEY)("stores a working key encrypted, shows only its last 4 characters, and removes it", async () => {
    const key = env.GEMINI_API_KEY!;
    const created = await api()
      .post("/v1/admin/ai/keys")
      .set(bearer(owner.token))
      .send({ name: `${run} main`, key })
      .expect(201);
    expect(created.body).toMatchObject({ name: `${run} main`, last4: key.slice(-4) });
    expect(JSON.stringify(created.body)).not.toContain(key);

    const row = await prisma.aiKey.findUniqueOrThrow({ where: { id: created.body.id } });
    expect(row.encryptedKey).not.toContain(key);
    expect(decryptSecret(row.encryptedKey)).toBe(key);

    const list = await api().get("/v1/admin/ai/keys").set(bearer(owner.token)).expect(200);
    expect(list.body.keys.some((k: { id: string }) => k.id === created.body.id)).toBe(true);
    expect(JSON.stringify(list.body)).not.toContain(key);

    const models = await api().get("/v1/admin/ai/models").set(bearer(owner.token)).expect(200);
    expect(models.body.models.length).toBeGreaterThan(0);
    expect(models.body.models.every((m: { id: string }) => m.id.startsWith("gemini-"))).toBe(true);

    // the product editor's key picker: names only
    expect(models.body.keys).toContainEqual({ id: created.body.id, name: `${run} main`, last4: key.slice(-4), failing: false });
    expect(JSON.stringify(models.body)).not.toContain(key);

    // suggesting with a picked key uses that key (and marks it used)
    const suggestion = await api()
      .post("/v1/admin/products/ai-suggest")
      .set(bearer(owner.token))
      .send({ title: "Canvas tote bag", keyId: created.body.id, model: "gemini-3.1-flash-lite" })
      .expect(201);
    expect(suggestion.body.title).toBeTruthy();
    expect((await prisma.aiKey.findUniqueOrThrow({ where: { id: created.body.id } })).lastUsedAt).not.toBeNull();

    await api().delete(`/v1/admin/ai/keys/${created.body.id}`).set(bearer(owner.token)).expect(204);
    // a removed key can't be picked any more
    const gone = await api()
      .post("/v1/admin/products/ai-suggest")
      .set(bearer(owner.token))
      .send({ title: "Canvas tote bag", keyId: created.body.id })
      .expect(400);
    expect(gone.body.message).toMatch(/removed/);
    expect(await prisma.aiKey.findUnique({ where: { id: created.body.id } })).toBeNull();
  });

  it("is limited to staff who manage secrets", async () => {
    const editor = await staffSession("Content Editor");
    await api()
      .post("/v1/admin/ai/keys")
      .set(bearer(editor.token))
      .send({ name: `${run} x`, key: "x".repeat(30) })
      .expect(403);
    await api().get("/v1/admin/ai/keys").set(bearer(editor.token)).expect(403);
  });
});
