import { describe, expect, it } from "vitest";
import { buildSchema } from "../modules/custom-fields/custom-fields.service.js";
import { tagsFor } from "../jobs/subscribers.js";
import { diff } from "./audit.js";
import { decryptSecret, encryptSecret } from "./crypto.js";
import { evaluateFlag } from "./flags.js";
import { hasPermission, defaultRoles } from "./permissions.js";

describe("evaluateFlag (spec §10.3)", () => {
  const flag = (targeting = {}, extra = {}) => ({ key: "reviews", enabled: true, killSwitch: false, targeting, ...extra });
  const customer = (id: string, groupId: string | null = null) => ({ type: "customer" as const, id, roles: [], permissions: [], groupId });

  it("is off when disabled or killed, on when enabled without targeting", () => {
    expect(evaluateFlag(undefined, {})).toBe(false);
    expect(evaluateFlag(flag({}, { enabled: false }), {})).toBe(false);
    expect(evaluateFlag(flag({}, { killSwitch: true }), {})).toBe(false);
    expect(evaluateFlag(flag(), {})).toBe(true);
  });

  it("targets markets, channels, customers and groups", () => {
    expect(evaluateFlag(flag({ markets: ["bd"] }), { marketHandle: "bd" })).toBe(true);
    expect(evaluateFlag(flag({ markets: ["bd"] }), { marketHandle: "in" })).toBe(false);
    expect(evaluateFlag(flag({ channels: ["app"] }), { channelHandle: "web" })).toBe(false);
    expect(evaluateFlag(flag({ customerIds: ["c1"] }), { actor: customer("c1") })).toBe(true);
    expect(evaluateFlag(flag({ customerIds: ["c1"] }), { actor: customer("c2") })).toBe(false);
    expect(evaluateFlag(flag({ groups: ["vip"] }), { actor: customer("c2", "vip") })).toBe(true);
  });

  it("buckets percentage rollouts stably and excludes anonymous traffic", () => {
    const f = flag({ percentage: 50 });
    const ids = Array.from({ length: 400 }, (_, i) => `c${i}`);
    const on = ids.filter((id) => evaluateFlag(f, { actor: customer(id) }));
    expect(on.length).toBeGreaterThan(140);
    expect(on.length).toBeLessThan(260);
    expect(ids.every((id) => evaluateFlag(f, { actor: customer(id) }) === on.includes(id))).toBe(true);
    expect(evaluateFlag(f, {})).toBe(false);
  });
});

describe("permissions (spec §4)", () => {
  it("grants everything to the wildcard and nothing implicit to others", () => {
    expect(hasPermission(["*"], "orders.refund")).toBe(true);
    expect(hasPermission(["orders.read"], "orders.refund")).toBe(false);
  });

  it("keeps Owner-only powers out of the Admin role", () => {
    const admin = defaultRoles.find((r) => r.name === "Admin")!;
    for (const p of ["store.delete", "api_keys.manage", "roles.manage", "affiliates.payouts.approve", "settings.secrets.write"]) {
      expect(admin.permissions).not.toContain(p);
    }
    expect(admin.permissions).toContain("orders.refund");
  });
});

describe("encryptSecret", () => {
  it("round-trips and detects tampering", () => {
    const sealed = encryptSecret("JBSWY3DPEHPK3PXP");
    expect(sealed).not.toContain("JBSWY3DPEHPK3PXP");
    expect(decryptSecret(sealed)).toBe("JBSWY3DPEHPK3PXP");
    const parts = sealed.split(".");
    parts[3] = Buffer.from("tampered").toString("base64url");
    expect(() => decryptSecret(parts.join("."))).toThrow();
  });
});

describe("custom field schemas (spec §10.2)", () => {
  const schema = buildSchema([
    { key: "care", type: "text", required: true, options: [] },
    { key: "fit", type: "select", required: false, options: [{ value: "slim" }, { value: "regular" }] },
    { key: "launch", type: "date", required: false, options: [] },
  ]);

  it("validates types and required fields, and drops unknown keys", () => {
    expect(schema.parse({ care: "Wipe clean", fit: "slim", extra: 1 })).toEqual({ care: "Wipe clean", fit: "slim" });
    expect(schema.safeParse({ fit: "slim" }).success).toBe(false);
    expect(schema.safeParse({ care: "x", fit: "baggy" }).success).toBe(false);
    expect(schema.safeParse({ care: "x", launch: "2026-11-01" }).success).toBe(true);
  });
});

describe("audit diff", () => {
  it("lists changed fields only", () => {
    expect(diff({ a: 1, b: [1], c: "x" }, { a: 1, b: [2], d: true })).toEqual({
      b: { from: [1], to: [2] },
      c: { from: "x", to: undefined },
      d: { from: undefined, to: true },
    });
  });
});

describe("revalidation tags (spec §3.5)", () => {
  const event = (type: string, data: Record<string, unknown>) => ({ id: "e1", type, version: 1, occurredAt: "", actor: { type: "system" as const }, data });

  it("refreshes the translated content's own tags when a translation changes", async () => {
    const t = (data: Record<string, unknown>) => tagsFor(event("translation.updated", { locale: "bn", ...data }));
    expect(await t({ entityType: "PRODUCT", entityId: "p1", handle: "bag" })).toEqual(["product:p1", "product:handle:bag", "products"]);
    expect(await t({ entityType: "CATEGORY", entityId: "c1", handle: "bags" })).toEqual(["category:bags", "categories", "products"]);
    expect(await t({ entityType: "PAGE", entityId: "pg", handle: "about", kind: "PAGE" })).toEqual(["page:about"]);
    expect(await t({ entityType: "PAGE", entityId: "pg", handle: "promo", kind: "SECTION" })).toEqual(["section:promo"]);
    expect(await t({ entityType: "MENU", entityId: "m1", handle: "main" })).toEqual(["menu:main"]);
  });

  it("maps catalog and content events to cache tags", async () => {
    expect(await tagsFor(event("product.updated", { productId: "p1", handle: "new", previousHandle: "old" }))).toEqual([
      "product:p1",
      "product:handle:new",
      "product:handle:old",
      "products",
      "sitemap",
    ]);
    expect(await tagsFor(event("menu.updated", { handle: "main" }))).toEqual(["menu:main"]);
    expect(await tagsFor(event("order.placed", {}))).toEqual([]);
  });
});
