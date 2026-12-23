import { describe, expect, it } from "vitest";

import { coreServedRouteWarnings } from "./core-served-routes";

const flagged = (...paths: string[]) =>
  coreServedRouteWarnings(paths).map(({ path }) => path);

describe("a Theme route at an address Core answers itself", () => {
  it.each([
    "src/pages/api/auth/[...all].ts",
    "src/pages/api/auth.ts",
    "src/pages/api/store/products/[id].ts",
    "src/routes/api/auth/$.ts",
    "src/routes/api.auth.$.ts",
    "src/routes/_site/api/auth_/$.ts",
    "src/routes/(shop)/api/store/customers/me.tsx",
    "src/routes/[_]morph/content.ts",
  ])("%s is reported", (path) => {
    expect(coreServedRouteWarnings([path])).toEqual([
      expect.objectContaining({ code: "NATIVE_ROUTE_SERVED_BY_MORPH", path }),
    ]);
  });

  it.each([
    "src/pages/api/authors.ts",
    "src/pages/api/member/[...all].ts",
    "src/pages/api/store/index.ts",
    "src/pages/_api/auth.ts",
    "src/pages/api/auth/_helper.ts",
    "src/pages/api/auth/README.txt",
    "src/routes/api/authors.ts",
    "src/routes/api/-auth/client.ts",
    "src/routes/_site/account.tsx",
    "src/server/api/auth/index.ts",
  ])("%s is not", (path) => {
    expect(flagged(path)).toEqual([]);
  });

  it("names the address, and the cookie prefix only for sign-in", () => {
    const [auth, products] = coreServedRouteWarnings([
      "src/pages/api/auth/[...all].ts",
      "src/pages/api/store/products/index.ts",
    ]);
    expect(auth!.message).toContain("/api/auth itself");
    expect(auth!.message).toContain("better-auth");
    expect(products!.message).toContain("/api/store/products itself");
    expect(products!.message).not.toContain("better-auth");
  });
});
