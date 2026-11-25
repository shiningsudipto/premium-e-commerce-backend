import { describe, expect, it } from "vitest";
import { HostnameError, judge, normalizeHostname, recordsFor, splitHost, verifyValue } from "./domains.engine.js";

describe("normalizeHostname", () => {
  it("cleans up what people paste", () => {
    expect(normalizeHostname("https://Shop.Example.com/about?x=1")).toBe("shop.example.com");
    expect(normalizeHostname("  WWW.rahim.com.bd.  ")).toBe("www.rahim.com.bd");
    expect(normalizeHostname("example.com:443")).toBe("example.com");
  });

  it("turns international names into punycode", () => {
    expect(normalizeHostname("দোকান.com")).toMatch(/^xn--.+\.com$/);
  });

  it("refuses things that aren't domains", () => {
    for (const bad of ["", "localhost", "192.168.1.10", "user@example.com", "exa mple.com", "-bad.com", "example.c0m"]) {
      expect(() => normalizeHostname(bad), bad).toThrow(HostnameError);
    }
  });
});

describe("splitHost", () => {
  it("knows root domains under country second levels", () => {
    expect(splitHost("www.rahim.com.bd")).toEqual({ apex: "rahim.com.bd", sub: "www" });
    expect(splitHost("rahim.com.bd")).toEqual({ apex: "rahim.com.bd", sub: "" });
    expect(splitHost("shop.example.com")).toEqual({ apex: "example.com", sub: "shop" });
    expect(splitHost("example.com")).toEqual({ apex: "example.com", sub: "" });
  });
});

const target = { cname: "stores.shopkit.app", ips: ["203.0.113.10"] };

describe("recordsFor", () => {
  it("gives a subdomain a CNAME and a TXT record, named as DNS panels expect", () => {
    expect(recordsFor("www.example.com", "tok", target)).toEqual([
      { purpose: "point", type: "CNAME", name: "www.example.com", host: "www", value: "stores.shopkit.app" },
      { purpose: "verify", type: "TXT", name: "_shop-verify.www.example.com", host: "_shop-verify.www", value: "shop-verify=tok" },
    ]);
  });

  it("gives a root domain A records", () => {
    const records = recordsFor("rahim.com.bd", "tok", target);
    expect(records[0]).toEqual({ purpose: "point", type: "A", name: "rahim.com.bd", host: "@", value: "203.0.113.10" });
    expect(records[1]).toMatchObject({ type: "TXT", host: "_shop-verify" });
  });

  it("falls back to a flattened CNAME for a root domain when there are no fixed addresses", () => {
    expect(recordsFor("example.com", "tok", { cname: "stores.shopkit.app", ips: [] })[0]).toMatchObject({ type: "CNAME", host: "@" });
  });
});

describe("judge", () => {
  const ok = { cname: [], a: [], txt: [verifyValue("tok")], targetIps: ["203.0.113.10"] };

  it("connects a CNAME to the target with the right TXT record", () => {
    expect(judge({ ...ok, cname: ["Stores.ShopKit.app."] }, "tok", target)).toEqual({ pointing: true, owned: true, error: null });
  });

  it("accepts A records (or a flattened CNAME) that resolve only to the platform", () => {
    expect(judge({ ...ok, a: ["203.0.113.10"] }, "tok", target).pointing).toBe(true);
    expect(judge({ ...ok, a: ["203.0.113.10", "198.51.100.7"] }, "tok", target).pointing).toBe(false);
  });

  it("explains what's missing", () => {
    expect(judge({ ...ok, txt: [] }, "tok", target).error).toBe("The pointing record isn't there yet. DNS changes can take a few minutes, sometimes up to a few hours.");
    expect(judge({ ...ok, a: ["198.51.100.7"] }, "tok", target).error).toMatch(/points somewhere else \(198\.51\.100\.7\)/);
    expect(judge({ ...ok, cname: ["stores.shopkit.app"], txt: [] }, "tok", target)).toMatchObject({ pointing: true, owned: false, error: "The verification TXT record isn't there yet." });
    expect(judge({ ...ok, cname: ["stores.shopkit.app"], txt: ["shop-verify=other"] }, "tok", target).error).toMatch(/different value/);
  });
});
