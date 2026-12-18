import { describe, expect, it } from "vitest";
import { isSiteResourceName, siteResourceName, siteStorefrontSegment } from "./site-resource-naming";

const STOREFRONT = "3F6C2A9E-1b7d-4c8e-9a0b-5d4e3f2a1b0c";

describe("siteResourceName", () => {
  it("names morph-site-<storefront>-<env>-<binding>, lowercased with hyphens", () => {
    expect(siteResourceName(STOREFRONT, "publish", "AUTH_DB")).toBe("morph-site-3f6c2a9e1b7d-publish-auth-db");
    expect(siteResourceName(STOREFRONT, "publish", "UPLOADS")).toBe("morph-site-3f6c2a9e1b7d-publish-uploads");
  });

  it("fits a long binding name in 63 characters without colliding", () => {
    const a = siteResourceName(STOREFRONT, "publish", "A_VERY_LONG_BINDING_NAME_THAT_KEEPS_GOING_ONE");
    const b = siteResourceName(STOREFRONT, "publish", "A_VERY_LONG_BINDING_NAME_THAT_KEEPS_GOING_TWO");
    expect(a.length).toBeLessThanOrEqual(63);
    expect(a).not.toBe(b);
    expect(isSiteResourceName(a)).toBe(true);
  });

  it("is a valid R2 bucket name and recognized as a site name", () => {
    for (const binding of ["UPLOADS", "USAGE", "AUTH_DB", "x", "_lead_and_trail_"]) {
      const name = siteResourceName(STOREFRONT, "publish", binding);
      expect(name).toMatch(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
      expect(isSiteResourceName(name)).toBe(true);
    }
  });

  it("refuses a storefront id or binding that cannot form a name", () => {
    expect(() => siteStorefrontSegment("--")).toThrow();
    expect(() => siteResourceName(STOREFRONT, "publish", "___")).toThrow();
  });

  it("does not recognize Morph's or a Theme's own names", () => {
    for (const name of ["morph-d1-global", "shouzhuo-site-assets", "morph-site-", "morph-site-Upper", "morph-site-a--b"]) {
      expect(isSiteResourceName(name)).toBe(false);
    }
  });
});
