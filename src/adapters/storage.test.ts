import { describe, expect, it } from "vitest";
import { parseCloudinaryUrl } from "./storage.js";

describe("parseCloudinaryUrl", () => {
  it("reads the key, secret and cloud name", () => {
    expect(parseCloudinaryUrl("cloudinary://123456:abc-DEF_9@my-cloud")).toEqual({ apiKey: "123456", apiSecret: "abc-DEF_9", cloudName: "my-cloud" });
  });
  it("rejects anything else", () => {
    expect(() => parseCloudinaryUrl("https://res.cloudinary.com/my-cloud")).toThrow(/CLOUDINARY_URL/);
  });
});
