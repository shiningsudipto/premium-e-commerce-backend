import { describe, expect, it } from "vitest";
import {
  checkSubdomainAvailability,
  normalizeSlug,
  PLATFORM_PLANS,
  RESERVED_SLUGS,
  validateSlug,
} from "./platform.service.js";

describe("platform.service", () => {
  describe("normalizeSlug", () => {
    it("lowercases and replaces spaces/special characters with hyphens", () => {
      expect(normalizeSlug("Rahim Fashion")).toBe("rahim-fashion");
      expect(normalizeSlug("My_Store__101 ")).toBe("my-store-101");
      expect(normalizeSlug("---Leading-And-Trailing---")).toBe("leading-and-trailing");
      expect(normalizeSlug("Special$$Chars!!Store")).toBe("special-chars-store");
    });
  });

  describe("validateSlug", () => {
    it("rejects slugs that are too short or too long", () => {
      expect(validateSlug("ab").valid).toBe(false);
      expect(validateSlug("a".repeat(64)).valid).toBe(false);
      expect(validateSlug("abc").valid).toBe(true);
      expect(validateSlug("rahim-fashion").valid).toBe(true);
    });

    it("rejects reserved system handles", () => {
      expect(validateSlug("admin").valid).toBe(false);
      expect(validateSlug("api").valid).toBe(false);
      expect(validateSlug("billing").valid).toBe(false);
      expect(validateSlug("checkout").valid).toBe(false);
      expect(validateSlug("store").valid).toBe(false);
    });

    it("rejects invalid characters or formats", () => {
      expect(validateSlug("rahim--fashion").valid).toBe(false);
      expect(validateSlug("-rahim").valid).toBe(false);
      expect(validateSlug("rahim-").valid).toBe(false);
    });
  });

  describe("PLATFORM_PLANS", () => {
    it("contains valid Starter, Growth, and Pro tiers with pricing", () => {
      expect(PLATFORM_PLANS.length).toBeGreaterThanOrEqual(3);
      const planIds = PLATFORM_PLANS.map((p) => p.id);
      expect(planIds).toContain("starter");
      expect(planIds).toContain("growth");
      expect(planIds).toContain("pro");

      for (const plan of PLATFORM_PLANS) {
        expect(plan.priceBdt).toBeGreaterThan(0);
        expect(plan.features.length).toBeGreaterThan(0);
      }
    });
  });

  describe("checkSubdomainAvailability", () => {
    it("returns available for a fresh valid handle", async () => {
      const res = await checkSubdomainAvailability("my-unique-leather-boutique");
      expect(res.available).toBe(true);
      expect(res.slug).toBe("my-unique-leather-boutique");
      expect(res.subdomain).toContain("my-unique-leather-boutique");
    });

    it("returns unavailable and offers suggestions for reserved words", async () => {
      const res = await checkSubdomainAvailability("admin");
      expect(res.available).toBe(false);
      expect(res.reason).toContain("reserved");
      expect(res.suggestions.length).toBeGreaterThan(0);
    });
  });
});
