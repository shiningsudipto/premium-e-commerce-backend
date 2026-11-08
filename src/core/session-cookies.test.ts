import type { Request } from "express";
import { describe, expect, it } from "vitest";
import { DomainError } from "./errors.js";
import { sessionTokenFromCookies } from "./session-cookies.js";

const req = (path: string, cookies: Record<string, string>) => ({ path, cookies }) as unknown as Request;

describe("sessionTokenFromCookies", () => {
  it("uses the customer's access cookie, else the guest cookie, on storefront APIs", () => {
    expect(sessionTokenFromCookies(req("/v1/store/carts", { pe_at: "a", pe_guest: "g" }))).toBe("a");
    expect(sessionTokenFromCookies(req("/v1/store/carts", { pe_guest: "g" }))).toBe("g");
    expect(sessionTokenFromCookies(req("/v1/store/carts", {}))).toBeUndefined();
  });

  it("reports an expired customer session instead of quietly using the guest cart", () => {
    const call = () => sessionTokenFromCookies(req("/v1/store/carts", { pe_rt: "r", pe_guest: "g" }));
    expect(call).toThrow(DomainError);
    expect(call).toThrow(expect.objectContaining({ code: "TOKEN_EXPIRED" }));
  });

  it("only reads the staff session on admin APIs", () => {
    expect(sessionTokenFromCookies(req("/v1/admin/orders", { pa_at: "s", pe_at: "a" }))).toBe("s");
    expect(sessionTokenFromCookies(req("/v1/admin/orders", { pe_rt: "r" }))).toBeUndefined();
  });
});
