import { describe, expect, it } from "vitest";

import {
  coreServedRouteWarnings,
  serviceWorkerWarnings,
  siteOwnedRoutes,
} from "./core-served-routes";

const owned = (...files: (string | [string, string])[]) =>
  siteOwnedRoutes(
    files.map((file) =>
      typeof file === "string"
        ? { path: file, content: "" }
        : { path: file[0], content: file[1] },
    ),
  );
const SDK: [string, string] = ["src/a.ts", 'import { morph } from "@morph/sdk";'];
const ALL = [
  "/api/auth",
  "/api/store/customers/me",
  "/api/store/products",
  "/api/store/assets",
  "/api/store/orders",
];

describe("an address a site answers itself", () => {
  it.each([
    ["src/pages/api/auth/[...all].ts", "/api/auth"],
    ["src/pages/api/auth.ts", "/api/auth"],
    ["src/pages/api/store/products/[id].ts", "/api/store/products"],
    ["src/routes/api/auth/$.ts", "/api/auth"],
    ["src/routes/api.auth.$.ts", "/api/auth"],
    ["src/routes/_site/api/auth_/$.ts", "/api/auth"],
    ["src/routes/(shop)/api/store/customers/me.tsx", "/api/store/customers/me"],
    ["functions/api/auth/[[path]].ts", "/api/auth"],
  ])("%s, with the Morph SDK or without", (path, address) => {
    expect(owned(path)).toEqual([address]);
    expect(owned(path, SDK)).toEqual([address]);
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
    // A page for whatever is not found is no API.
    "src/routes/$.tsx",
    "src/pages/[...slug].astro",
  ])("%s is not one", (path) => {
    expect(owned(path)).toEqual([]);
  });

  it.each([
    ["src/pages/api/[...path].ts", ALL],
    ["src/routes/api/$.ts", ALL],
    ["src/routes/api.$.ts", ALL],
    ["functions/api/[[path]].ts", ALL],
    ["functions/api/_middleware.ts", []],
    // One segment: /api/auth only, never a path below it.
    ["src/pages/api/[name].ts", ["/api/auth"]],
    ["src/routes/api/$name.ts", ["/api/auth"]],
    ["src/pages/api/store/[...path].ts", ALL.slice(1)],
  ])("%s answers them when the site does not use the Morph SDK", (path, expected) => {
    expect(owned(path)).toEqual(expected);
    // With it, those addresses are the Core API its pages may call.
    expect(owned(path, SDK)).toEqual([]);
  });

  it("only what Core keeps is reported", () => {
    expect(
      coreServedRouteWarnings(["src/routes/[_]morph/content.ts", "src/pages/api/auth.ts"]),
    ).toEqual([
      expect.objectContaining({
        code: "NATIVE_ROUTE_SERVED_BY_MORPH",
        path: "src/routes/[_]morph/content.ts",
      }),
    ]);
  });
});

describe("a site that registers a service worker", () => {
  it.each([
    ["src/routes/__root.tsx", 'const s = new Serwist("/sw.js", { scope: "/" });'],
    ["src/layouts/Base.astro", 'navigator.serviceWorker.register("/sw.js")'],
    ["public/app.js", "navigator.serviceWorker?.register('/sw.js')"],
    ["src/main.ts", 'import { registerSW } from "virtual:pwa-register";'],
    ["astro.config.mjs", 'import pwa from "@vite-pwa/astro";'],
  ])("is told at %s that previews do not run it", (path, content) => {
    expect(serviceWorkerWarnings([{ path, content }])).toMatchObject([
      { code: "NATIVE_SERVICE_WORKER_PUBLISHED_ONLY", path },
    ]);
  });

  it.each([
    ["src/a.ts", "navigator.serviceWorker.getRegistrations()"],
    ["README.md", 'navigator.serviceWorker.register("/sw.js")'],
    ["src/b.ts", "export {}"],
  ])("%s says nothing", (path, content) => {
    expect(serviceWorkerWarnings([{ path, content }])).toEqual([]);
  });
});
