import { describe, expect, it } from "vitest";

import {
  coreServedRouteWarnings,
  rootServiceWorkerWarnings,
} from "./core-served-routes";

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
    expect(auth!.message).toContain("Morph answers /api/auth on");
    expect(auth!.message).toContain("better-auth");
    expect(products!.message).toContain("Morph answers /api/store/products on");
    expect(products!.message).not.toContain("better-auth");
  });

  it("says it once for all the files at one address", () => {
    const files = [
      "src/pages/api/auth/[...all].ts",
      "src/pages/api/auth/me.ts",
    ];
    const warnings = coreServedRouteWarnings(files);
    expect(warnings).toHaveLength(1);
    for (const file of files) expect(warnings[0]!.message).toContain(file);
  });
});

describe("a site that registers a service worker", () => {
  it.each([
    ["src/routes/__root.tsx", 'const s = new Serwist("/sw.js", { scope: "/" });'],
    ["src/layouts/Base.astro", 'navigator.serviceWorker.register("/sw.js")'],
    ["public/app.js", "navigator.serviceWorker?.register('/sw.js')"],
    ["src/main.ts", 'import { registerSW } from "virtual:pwa-register";'],
    ["astro.config.mjs", 'import pwa from "@vite-pwa/astro";'],
  ])("is told at %s that it does not run", (path, content) => {
    expect(rootServiceWorkerWarnings([{ path, content }])).toMatchObject([
      { code: "NATIVE_SERVICE_WORKER_NOT_RUN", path },
    ]);
  });

  it.each([
    ["src/a.ts", "navigator.serviceWorker.getRegistrations()"],
    ["README.md", 'navigator.serviceWorker.register("/sw.js")'],
    ["src/b.ts", "export {}"],
  ])("%s says nothing", (path, content) => {
    expect(rootServiceWorkerWarnings([{ path, content }])).toEqual([]);
  });
});
