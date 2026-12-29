// @vitest-environment node
/**
 * What a site that already deploys to Cloudflare keeps on its published
 * Morph host: its own API routes, sign-in cookies, cache headers and service
 * worker. Outside jsdom for the reason storefront-production.service.test.ts
 * gives.
 */
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

import { servingHostDeps } from "@/lib/test-utils/serving-host";
import { previewRequestHeaders, withoutPlatformCookies } from "./preview-proxy-credentials";
import { guardServiceWorkerSource, SERVICE_WORKER_GUARD_PATH } from "../service-worker-guard";
import { StorefrontProductionService } from "./storefront-production.service";
import type { ThemeRuntime } from "./theme-runtime.types";

const HOST = "shop.example.com";
const request = (path: string, init?: RequestInit) =>
  new Request(`https://${HOST}${path}`, { headers: { host: HOST }, ...init });
const worker = { "service-worker": "script", host: HOST };

function site(
  answer: (request: Request) => Response,
  runtime: Record<string, unknown> = {},
) {
  const seen: Request[] = [];
  const core = vi.fn(async () => new Response("core"));
  const theme: ThemeRuntime = {
    kind: "local-direct",
    handle: async ({ request }) => {
      seen.push(request);
      return { success: true, response: answer(request) };
    },
  };
  const service = new StorefrontProductionService({
    runtime: theme,
    catalogHandler: core,
    storefrontAuthHandler: core,
    storefrontCustomerApiHandler: core,
    orderTransferConfirmationHandler: core,
    resolverDeps: servingHostDeps({
      domainDal: {
        findByHostname: async () => ({
          id: "dom_1", storefrontId: "sf_1", hostname: HOST, status: "active",
        }),
      },
      storefrontDalRef: { findActive: async () => ({ id: "sf_1", status: "published" }) },
      releaseDal: {
        getActive: async () => ({
          id: "rel_1", themeId: "th_1", sourceRevisionId: "rev_1",
          themeBuildId: "bld_1", contentPublicationId: "pub_1",
        }),
      },
      buildDal: {
        getBuildById: async () => ({
          id: "bld_1", storefrontId: "sf_1", themeId: "th_1", status: "succeeded",
          artifactPrefix: "themes/th_1/builds/bld_1",
          manifestJson: {
            artifactEntry: "preview/index.html",
            files: [],
            runtime: {
              kind: "cloudflare-worker",
              workerEntry: "runtime/server/index.js",
              clientAssetsDirectory: "runtime/client",
              ...runtime,
            },
          },
        }),
      },
    }),
  });
  return { serve: (r: Request) => service.handleRequest(r), seen, core };
}

describe("an address the release answers itself", () => {
  const ADDRESSES = [
    ["/api/auth", "/api/auth/callback/github"],
    ["/api/store/customers/me", "/api/store/customers/me"],
    ["/api/store/products", "/api/store/products/1"],
    ["/api/store/assets", "/api/store/assets/a.png"],
    ["/api/store/orders", "/api/store/orders/1/transfer/accept"],
  ] as const;

  it.each(ADDRESSES)("%s reaches the site, for any method", async (prefix, path) => {
    const { serve, core } = site(() => new Response("site"), { siteRoutes: [prefix] });
    for (const method of ["GET", "POST", "DELETE"])
      expect(await (await serve(request(path, { method }))).text()).toBe("site");
    expect(core).not.toHaveBeenCalled();
  });

  it.each(ADDRESSES)("%s stays Core's when the release does not say so", async (_, path) => {
    const { serve, seen } = site(() => new Response("site"));
    await serve(request(path, { method: "POST" }));
    expect(seen).toEqual([]);
  });

  it("gives one address away, not the next one", async () => {
    const { serve, core } = site(() => new Response("site"), { siteRoutes: ["/api/auth"] });
    expect(await (await serve(request("/api/store/products"))).text()).toBe("core");
    expect(core).toHaveBeenCalledTimes(1);
  });

  it("ignores a list that is not one, and never gives /__morph away", async () => {
    for (const siteRoutes of ["/api/auth", [1], ["/"], ["/__morph"], ["/_morph/content"]]) {
      const { serve, seen } = site(() => new Response("site"), { siteRoutes });
      await serve(request("/api/auth/get-session"));
      await serve(request("/__morph/api/v1/me"));
      await serve(request("/_morph/content?path=/"));
      expect(seen).toEqual([]);
    }
  });
});

describe("a site's own Better Auth cookies", () => {
  const roundTrip = (setCookie: string) => {
    const [stored] = withoutPlatformCookies(
      new Response(null, { headers: { "set-cookie": setCookie } }),
    ).headers.getSetCookie();
    const pair = stored!.split(";")[0]!;
    return {
      stored: stored!,
      sent: previewRequestHeaders(new Headers({ cookie: pair })).get("cookie"),
    };
  };

  it.each([
    ["better-auth.session_token=a=b; Path=/; HttpOnly", "theme.better-auth.session_token=a=b; Path=/; HttpOnly"],
    ["__Secure-better-auth.session_token=s; Secure", "__Secure-theme.better-auth.session_token=s; Secure"],
    ["__Host-better-auth-x=s; Path=/; Secure", "__Host-theme.better-auth-x=s; Path=/; Secure"],
  ])("%s is kept apart from the platform's and comes back as written", (sets, kept) => {
    const { stored, sent } = roundTrip(sets);
    expect(stored).toBe(kept);
    expect(sent).toBe(sets.split(";")[0]);
  });

  it("never gives the site the platform's cookie of the same name", () => {
    const cookie =
      "better-auth.session_token=platform; theme.better-auth.session_token=site; a=1";
    expect(previewRequestHeaders(new Headers({ cookie })).get("cookie")).toBe(
      "better-auth.session_token=site; a=1",
    );
  });

  it.each(["morph-staff=x", "__Host-morph-staff=x", "morph-pv-1=x", "verify_access=x", "=better-auth.session_token=x"])(
    "still drops %s",
    (value) => {
      expect(
        withoutPlatformCookies(new Response(null, { headers: { "set-cookie": value } }))
          .headers.getSetCookie(),
      ).toEqual([]);
    },
  );

  it.each(["theme.morph-staff=x", "theme.verify_access=x", "theme.a=x"])(
    "does not turn %s into a platform name",
    (cookie) => {
      expect(previewRequestHeaders(new Headers({ cookie })).get("cookie")).toBe(cookie);
    },
  );
});

describe("a site's own Cache-Control", () => {
  const cached = async (
    headers: Record<string, string>,
    init?: RequestInit,
    runtime?: Record<string, unknown>,
  ) => (await site(() => new Response("x", { headers }), runtime).serve(request("/x", init))).headers;

  it.each(["public, max-age=60, s-maxage=600", "private, max-age=30", "no-cache", "public, max-age=31536000, immutable"])(
    "%s reaches the browser",
    async (value) => {
      const headers = await cached({ "cache-control": value, "cloudflare-cdn-cache-control": "max-age=600" });
      expect(headers.get("cache-control")).toBe(value);
      // The only shared copy is the Worker's own cache, keyed by release.
      expect(headers.get("cdn-cache-control")).toBe("no-store");
      expect(headers.get("cloudflare-cdn-cache-control")).toBe("no-store");
      expect(headers.has("surrogate-control")).toBe(false);
    },
  );

  it("is private when the site says nothing", async () => {
    expect((await cached({})).get("cache-control")).toBe("private, no-store");
  });

  it("never lets a shared cache keep a response that sets a cookie", async () => {
    for (const value of ["public, max-age=60", "max-age=60", "s-maxage=60"])
      expect((await cached({ "cache-control": value, "set-cookie": "a=1" })).get("cache-control"))
        .toBe("private, no-store");
    expect((await cached({ "cache-control": "private, max-age=60", "set-cookie": "a=1" })).get("cache-control"))
      .toBe("private, max-age=60");
  });
});

/** Runs a served classic script as a browser would and sends it fetches. */
function run(source: string) {
  type Event = { request: { url: string }; stopped?: true; stopImmediatePropagation(): void };
  const listeners: Record<string, ((event: unknown) => void)[]> = {};
  const routes: unknown[] = [];
  const pending: Promise<unknown>[] = [];
  const self = {
    location: new URL(`https://${HOST}/sw.js`),
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      (listeners[type] ??= []).push(listener),
  };
  const handled: string[] = [];
  vm.runInNewContext(source, { self, URL, handled, addEventListener: self.addEventListener });
  for (const listener of listeners.install ?? [])
    listener({ addRoutes: async (route: unknown) => void routes.push(route), waitUntil: (work: Promise<unknown>) => void pending.push(work) });
  return {
    routes: async () => (await Promise.all(pending), routes),
    fetch(url: string) {
      handled.length = 0;
      const event: Event = {
        request: { url: new URL(url, self.location).href },
        stopImmediatePropagation() { this.stopped = true; },
      };
      for (const listener of listeners.fetch ?? []) {
        if (event.stopped) break;
        listener(event);
      }
      return [...handled];
    },
  };
}

describe("a site's own service worker", () => {
  const SCRIPT = 'addEventListener("fetch", (event) => handled.push(event.request.url));';
  const js = (body = SCRIPT, init: ResponseInit = {}) =>
    new Response(body, { headers: { "content-type": "text/javascript" }, ...init });

  it("runs, and sees every request but /__morph", async () => {
    const { serve } = site(() => js());
    const response = await serve(request("/sw.js", { headers: worker }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-cache");
    const installed = run(await response.text());
    expect(installed.fetch("/about")).toHaveLength(1);
    expect(installed.fetch("https://cdn.example/__morph/x")).toHaveLength(1);
    for (const path of ["/__morph", "/__morph/api/v1/me", "/__morph/staff-auth/callback?code=1", "//__morph/x", "/%5F_morph/x", "/__MORPH/x"])
      expect(installed.fetch(`https://${HOST}${path}`), path).toEqual([]);
    expect(await installed.routes()).toEqual([
      { condition: { urlPattern: `https://${HOST}/__morph/*` }, source: "network" },
    ]);
  });

  it("guards one below the root, which may claim the whole site", async () => {
    const { serve } = site(() =>
      js(SCRIPT, { headers: { "content-type": "text/javascript", "service-worker-allowed": "/" } }));
    const response = await serve(request("/app/sw.js", { headers: worker }));
    expect(response.headers.get("service-worker-allowed")).toBe("/");
    expect(run(await response.text()).fetch("/__morph/x")).toEqual([]);
  });

  it("is never answered with 304, and its own length and tag do not survive", async () => {
    const { serve, seen } = site(() =>
      js(SCRIPT, { headers: { "content-type": "text/javascript", etag: '"a"', "content-length": "9" } }));
    const response = await serve(
      request("/sw.js", { headers: { ...worker, "if-none-match": '"a"', "if-modified-since": "x" } }),
    );
    expect(seen[0]!.headers.has("if-none-match")).toBe(false);
    expect(seen[0]!.headers.has("if-modified-since")).toBe(false);
    expect(response.headers.has("etag")).toBe(false);
    expect(response.headers.has("content-length")).toBe(false);
  });

  it.each([
    ["a 404", () => new Response("no", { status: 404 })],
    ["a page", () => new Response("<html>", { headers: { "content-type": "text/html" } })],
  ])("a release with none at the root retires the last one (%s)", async (_, answer) => {
    const response = await site(answer).serve(request("/sw.js", { headers: worker }));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("registration.unregister()");
  });

  it("a deploy swap does not retire it", async () => {
    const { serve } = site(() => new Response("later", { status: 503 }));
    expect((await serve(request("/sw.js", { headers: worker }))).status).toBe(503);
  });

  it("the file read as an ordinary resource is the site's, unchanged", async () => {
    const { serve } = site(() => js());
    expect(await (await serve(request("/sw.js"))).text()).toBe(SCRIPT);
  });

  it("the guard a module imports is Core's, on every site", async () => {
    const { serve, seen } = site(() => js());
    const guard = await serve(request(SERVICE_WORKER_GUARD_PATH, { headers: worker }));
    expect(guard.headers.get("content-type")).toContain("text/javascript");
    expect(run((await guard.text()) + SCRIPT).fetch("/__morph/x")).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("keeps strict mode, and a module's guard ahead of its imports", async () => {
    expect(await guardServiceWorkerSource('/* a */ "use strict"; x()')).toMatch(/^"use strict";/);
    expect(await guardServiceWorkerSource("x()")).not.toMatch(/^"use strict"/);
    for (const module of ['import "./a.js"; x()', 'import{a}from"./a.js"', "x(); export {}", 'import a from "./a.js"']) {
      const guarded = await guardServiceWorkerSource(module);
      expect(guarded.startsWith(`import "${SERVICE_WORKER_GUARD_PATH}";`), module).toBe(true);
      expect(guarded.endsWith(module)).toBe(true);
    }
    // Not a module: a dynamic import, a word in a string or a comment.
    for (const classic of ['import("./a.js")', '// import "a"\nx()', 's = "export {}"'])
      expect((await guardServiceWorkerSource(classic)).startsWith("import"), classic).toBe(false);
  });
});
