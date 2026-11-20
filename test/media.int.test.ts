import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, bearer, registerCustomer, setup, staffSession, teardown } from "./helpers.js";

// Media upload (POST /v1/admin/media/upload, multipart). Only the refusals are tested here: they
// are decided before anything reaches the storage provider, so no file is stored in Cloudinary.

let owner: Awaited<ReturnType<typeof staffSession>>;
const png = Buffer.from("89504e470d0a1a0a", "hex");

beforeAll(async () => {
  await setup();
  owner = await staffSession("Owner");
});

afterAll(teardown);

describe("media upload", () => {
  it("refuses callers without media.write before reading the file", async () => {
    await api().post("/v1/admin/media/upload").attach("file", png, { filename: "a.png", contentType: "image/png" }).expect(401);
    const customer = await registerCustomer();
    await api().post("/v1/admin/media/upload").set(bearer(customer.token)).attach("file", png, { filename: "a.png", contentType: "image/png" }).expect(403);
  });

  it("asks for a file", async () => {
    const res = await api().post("/v1/admin/media/upload").set(bearer(owner.token)).field("alt", "nothing attached").expect(400);
    expect(res.body.code).toBe("VALIDATION_FAILED");
  });

  it("refuses file types the library doesn't take", async () => {
    const res = await api()
      .post("/v1/admin/media/upload")
      .set(bearer(owner.token))
      .attach("file", Buffer.from("#!/bin/sh"), { filename: "run.sh", contentType: "application/x-sh" })
      .expect(400);
    expect(res.body.message).toMatch(/Unsupported file type/);
  });
});
