import { describe, expect, it } from "vitest";
import {
  createStorefrontDomainInputSchema,
  normalizeHostname,
  updateStorefrontDomainRouteInputSchema,
} from "./storefront-domain";

describe("storefront domain validation", () => {
  it("normalizes hostnames before persistence", () => {
    expect(normalizeHostname(" Shop.Example.COM. ")).toBe("shop.example.com");
    expect(
      createStorefrontDomainInputSchema.parse({
        hostname: " Shop.Example.COM. ",
      }),
    ).toEqual({ hostname: "shop.example.com" });
  });

  it.each([
    "https://example.com",
    "example.com/path",
    "localhost",
    "example.com:443",
    "-shop.example.com",
  ])("rejects %s", (hostname) => {
    expect(
      createStorefrontDomainInputSchema.safeParse({ hostname }).success,
    ).toBe(false);
  });

  describe("a page subdomain's route path", () => {
    const hostname = "member.example.com";
    const id = "11111111-1111-4111-8111-111111111111";
    const expectedUpdatedAt = "2026-12-15T00:00:00.000Z";

    it("normalizes the path, and reads an empty choice as none", () => {
      expect(
        createStorefrontDomainInputSchema.parse({
          hostname,
          routePath: " /member/ ",
        }),
      ).toEqual({ hostname, routePath: "/member" });
      for (const routePath of ["", null, undefined]) {
        expect(
          createStorefrontDomainInputSchema.parse({ hostname, routePath })
            .routePath,
        ).toBeUndefined();
      }
    });

    it.each([
      "/",
      "member",
      "/a//b",
      "/a/../b",
      "/a?b",
      "/a%2Fb",
      "/$id",
      "/__morph",
      "/__morph/api/v1",
      "/_morph/content",
      "/api/store",
      "/admin",
      "/dashboard/settings",
    ])("refuses %s on create and on update", (routePath) => {
      const created = createStorefrontDomainInputSchema.safeParse({
        hostname,
        routePath,
      });
      expect(created.success).toBe(false);
      expect(created.error?.issues[0]?.path).toEqual(["routePath"]);
      expect(
        updateStorefrontDomainRouteInputSchema.safeParse({
          id,
          routePath,
          expectedUpdatedAt,
        }).success,
      ).toBe(false);
    });

    it("an update names a path or null, and the version it was read at", () => {
      expect(
        updateStorefrontDomainRouteInputSchema.parse({
          id,
          routePath: "/member/",
          expectedUpdatedAt,
        }),
      ).toEqual({ id, routePath: "/member", expectedUpdatedAt });
      for (const routePath of ["", null]) {
        expect(
          updateStorefrontDomainRouteInputSchema.parse({
            id,
            routePath,
            expectedUpdatedAt,
          }).routePath,
        ).toBeNull();
      }
      expect(
        updateStorefrontDomainRouteInputSchema.safeParse({ id, routePath: null })
          .success,
      ).toBe(false);
      expect(
        updateStorefrontDomainRouteInputSchema.safeParse({
          id,
          expectedUpdatedAt,
        }).success,
      ).toBe(false);
    });
  });
});
