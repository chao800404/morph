// @vitest-environment node
/**
 * Runs outside jsdom on purpose.
 *
 * These are runtime transports: they build one `Request` from another, which
 * copies the source's `AbortSignal`. Under jsdom the page gets jsdom's
 * `AbortSignal` while `Request` still comes from undici, and undici rejects a
 * signal it does not recognise — so `new Request(target, request)` throws for
 * a reason that exists nowhere but the test environment. Workers have one
 * realm and no DOM, and nothing here touches a document.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { SVG_VALIDATOR_VERSION } from "@/lib/security/svg-validation";
import { describe, expect, it, vi } from "vitest";

// The Theme side of a forwarded request: Start's request-scoped
// `getRequest()`, stood in for by the same AsyncLocalStorage mechanism, so the
// SDK's Start thin entry can run as the Theme Worker would.
const themeRequest = vi.hoisted(() => ({
  scope: null as null | { getStore(): Request | undefined },
}));
vi.mock("@tanstack/react-start/server", () => ({
  getRequest: () => {
    const request = themeRequest.scope?.getStore();
    if (!request) throw new Error("No Start request in scope.");
    return request;
  },
}));

import { morph as startMorph } from "../../../../packages/morph-sdk/start/index";
import {
  RENDER_CONTEXT_UNCONFIGURED_LOG_LABEL,
  StorefrontProductionService,
  THEME_RUNTIME_FAILURE_LOG_LABEL,
  THEME_RUNTIME_UNAVAILABLE_PUBLIC_MESSAGE,
} from "./storefront-production.service";
import { createThemeRuntime } from "./storefront-request-routing";
import type { ThemeRuntime } from "./theme-runtime.types";
import {
  DispatchNamespaceThemeRuntime,
  LocalDirectThemeRuntime,
  ServiceBindingThemeRuntime,
  UnavailableThemeRuntime,
  type ThemeServiceBinding,
} from "./theme-runtimes";
import { themeWorkerScriptName } from "./theme-runtime.types";
import {
  servingHostDeps,
  type ServingHostParts,
} from "@/lib/test-utils/serving-host";

const HOST = "shop.example.com";

/** A resolver that always answers with `binding`. */
const bound = (binding: ThemeServiceBinding) => () =>
  ({ ok: true, binding }) as const;

const ASSET_PATH = "runtime/client/assets/app-Bc12_3xY.js";

// Canonical manifest shape as persisted to D1: the artifact store maps the
// runner's `metadata` onto `runtime` before storing.
const manifest = {
  artifactEntry: "preview/index.html",
  files: [
    {
      path: ASSET_PATH,
      sha256: "deadbeef",
      contentType: "application/javascript; charset=utf-8",
    },
  ],
  runtime: {
    kind: "cloudflare-worker",
    workerEntry: "runtime/server/index.js",
    clientAssetsDirectory: "runtime/client",
  },
};

function resolverDeps(): ServingHostParts {
  return {
    domainDal: {
      findByHostname: async () => ({
        id: "dom_1",
        storefrontId: "sf_1",
        hostname: HOST,
        status: "active",
      }),
    },
    storefrontDalRef: {
      findActive: async () => ({ id: "sf_1", status: "published" }),
    },
    releaseDal: {
      getActive: async () => ({
        id: "rel_1",
        themeId: "th_1",
        sourceRevisionId: "rev_1",
        themeBuildId: "bld_1",
        contentPublicationId: "pub_1",
      }),
    },
    buildDal: {
      getBuildById: async () => ({
        id: "bld_1",
        storefrontId: "sf_1",
        themeId: "th_1",
        status: "succeeded",
        artifactPrefix: "themes/th_1/builds/bld_1",
        manifestJson: manifest,
      }),
    },
  };
}

function r2(body = "console.log(1)") {
  return {
    get: vi.fn(async () => ({
      body: null,
      httpEtag: '"deadbeef"',
      httpMetadata: { contentType: "application/javascript; charset=utf-8" },
      arrayBuffer: async () => new TextEncoder().encode(body).buffer,
    })),
  } as any;
}

function req(path: string, init?: RequestInit) {
  return new Request(`https://${HOST}${path}`, init);
}

describe("StorefrontProductionService", () => {
  it("routes only read-only catalog requests using the resolved storefront", async () => {
    const catalogHandler = vi.fn(async () => new Response("catalog"));
    const runtime = new UnavailableThemeRuntime();
    const service = new StorefrontProductionService({
      runtime,
      resolverDeps: servingHostDeps(resolverDeps()),
      catalogHandler,
    });
    const response = await service.handleRequest(
      req("/api/store/products", {
        headers: { "x-storefront-host": "attacker.example" },
      }),
    );
    expect(await response.text()).toBe("catalog");
    expect(catalogHandler).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ storefrontId: "sf_1", hostname: HOST }),
    );
    expect(
      (
        await service.handleRequest(
          req("/api/store/products", { method: "POST" }),
        )
      ).status,
    ).toBe(405);
    expect(catalogHandler).toHaveBeenCalledTimes(1);
  });

  it("exposes only token-authorized order transfer confirmation on the store host", async () => {
    const confirmationHandler = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ orderTransfer: { status: "accepted" } }),
          {
            headers: {
              "access-control-allow-origin": "*",
              "access-control-allow-methods": "GET, POST, OPTIONS",
              "cache-control": "private, no-store",
              "content-type": "application/json",
            },
          },
        ),
    );
    const accountApiHandler = vi.fn(
      async () =>
        new Response(JSON.stringify({ orderTransfer: { status: "pending" } }), {
          headers: { "content-type": "application/json" },
        }),
    );
    const service = new StorefrontProductionService({
      runtime: new UnavailableThemeRuntime(),
      resolverDeps: servingHostDeps(resolverDeps()),
      orderTransferConfirmationHandler: confirmationHandler,
      storefrontCustomerApiHandler: accountApiHandler,
    });

    const response = await service.handleRequest(
      req("/api/store/orders/ord_123/transfer/accept", {
        method: "POST",
        headers: { "x-storefront-host": "attacker.example" },
      }),
    );

    expect(response.status).toBe(200);
    expect(confirmationHandler).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ storefrontId: "sf_1", hostname: HOST }),
      "ord_123",
      "accept",
    );
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(response.headers.get("access-control-allow-methods")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");

    const methodRejected = await service.handleRequest(
      req("/api/store/orders/ord_123/transfer/accept"),
    );
    const requestStarted = await service.handleRequest(
      req("/api/store/orders/ord_123/transfer/request", { method: "POST" }),
    );
    expect(methodRejected.status).toBe(405);
    expect(requestStarted.status).toBe(200);
    expect(accountApiHandler).toHaveBeenCalledWith(
      "POST",
      "orders/ord_123/transfer/request",
      expect.any(Request),
      expect.objectContaining({ storefrontId: "sf_1", hostname: HOST }),
    );
    expect(confirmationHandler).toHaveBeenCalledTimes(1);
  });

  it("proxies only the storefront sign-in and verification endpoints", async () => {
    const authHandler = vi.fn(
      async () =>
        new Response(JSON.stringify({ user: null }), {
          headers: {
            "access-control-allow-origin": "*",
            "cache-control": "public, max-age=60",
            "content-type": "application/json",
            "set-cookie":
              "better-auth.session_token=opaque; HttpOnly; Secure; Path=/; SameSite=Lax",
          },
        }),
    );
    const service = new StorefrontProductionService({
      runtime: new UnavailableThemeRuntime(),
      resolverDeps: servingHostDeps(resolverDeps()),
      storefrontAuthHandler: authHandler,
    });

    const response = await service.handleRequest(
      req("/api/auth/get-session", {
        headers: { "x-storefront-host": "attacker.example" },
      }),
    );
    expect(response.status).toBe(200);
    expect(authHandler).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ storefrontId: "sf_1", hostname: HOST }),
    );
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("set-cookie")).toContain(
      "better-auth.session_token=opaque",
    );

    const signUp = await service.handleRequest(
      req("/api/auth/sign-up/email", { method: "POST" }),
    );
    const otp = await service.handleRequest(
      req("/api/auth/email-otp/verify-email", { method: "POST" }),
    );
    const adminPlugin = await service.handleRequest(
      req("/api/auth/admin/set-role", { method: "POST" }),
    );
    const preflight = await service.handleRequest(
      req("/api/auth/get-session", { method: "OPTIONS" }),
    );
    expect(signUp.status).toBe(200);
    expect(otp.status).toBe(200);
    expect(adminPlugin.status).toBe(404);
    expect(preflight.status).toBe(404);
    expect(authHandler).toHaveBeenCalledTimes(3);
  });

  it("allows only ownership-scoped customer Store API routes on the store host", async () => {
    const accountApiHandler = vi.fn(
      async () =>
        new Response(JSON.stringify({ customer: { id: "cus_1" } }), {
          headers: {
            "access-control-allow-origin": "*",
            "content-type": "application/json",
          },
        }),
    );
    const service = new StorefrontProductionService({
      runtime: new UnavailableThemeRuntime(),
      resolverDeps: servingHostDeps(resolverDeps()),
      storefrontCustomerApiHandler: accountApiHandler,
    });

    const response = await service.handleRequest(
      req("/api/store/customers/me/orders?limit=20"),
    );
    const cancelReturn = await service.handleRequest(
      req("/api/store/customers/me/orders/order_1/returns/return_1", {
        method: "DELETE",
      }),
    );
    const claims = await service.handleRequest(
      req("/api/store/customers/me/orders/order_1/claims"),
    );
    const exchanges = await service.handleRequest(
      req("/api/store/customers/me/orders/order_1/exchanges"),
    );
    const unknown = await service.handleRequest(
      req("/api/store/customers/me/role"),
    );
    const preflight = await service.handleRequest(
      req("/api/store/customers/me", { method: "OPTIONS" }),
    );

    expect(response.status).toBe(200);
    expect(cancelReturn.status).toBe(200);
    expect(claims.status).toBe(200);
    expect(exchanges.status).toBe(200);
    expect(accountApiHandler).toHaveBeenCalledWith(
      "GET",
      "customers/me/orders",
      expect.any(Request),
      expect.objectContaining({ storefrontId: "sf_1", hostname: HOST }),
    );
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(accountApiHandler).toHaveBeenCalledWith(
      "DELETE",
      "customers/me/orders/order_1/returns/return_1",
      expect.any(Request),
      expect.objectContaining({ storefrontId: "sf_1", hostname: HOST }),
    );
    expect(accountApiHandler).toHaveBeenCalledWith(
      "GET",
      "customers/me/orders/order_1/claims",
      expect.any(Request),
      expect.objectContaining({ storefrontId: "sf_1", hostname: HOST }),
    );
    expect(accountApiHandler).toHaveBeenCalledWith(
      "GET",
      "customers/me/orders/order_1/exchanges",
      expect.any(Request),
      expect.objectContaining({ storefrontId: "sf_1", hostname: HOST }),
    );
    expect(unknown.status).toBe(404);
    expect(preflight.status).toBe(405);
    expect(accountApiHandler).toHaveBeenCalledTimes(4);
  });

  it("sends Worker-first assets to the runtime without bypassing path validation", async () => {
    const bucket = r2();
    const handle = vi.fn(async () => ({ success: true as const, response: new Response("worker") }));
    const base = resolverDeps();
    const build = await base.buildDal!.getBuildById("bld_1");
    const service = new StorefrontProductionService({
      runtime: { kind: "local-direct", handle },
      r2Bucket: bucket,
      resolverDeps: servingHostDeps({
        ...base,
        buildDal: {
          getBuildById: async () => ({
            ...build!,
            manifestJson: {
              ...manifest,
              compilerId: "tanstack-start-native",
              runtime: { ...manifest.runtime, runWorkerFirst: ["/assets/*"] },
            },
          }),
        },
      }),
    });
    expect((await service.handleRequest(req("/assets/a%2fb"))).status).toBe(400);
    expect(handle).not.toHaveBeenCalled();
    const res = await service.handleRequest(req("/assets/app-Bc12_3xY.js"));
    expect(await res.text()).toBe("worker");
    expect(handle).toHaveBeenCalledOnce();
    expect(bucket.get).not.toHaveBeenCalled();
  });

  it("asks the Theme Worker for a page Core does not serve, before the site's 404 page", async () => {
    const handled: string[] = [];
    const runtime: ThemeRuntime = {
      kind: "local-direct",
      handle: async ({ request }) => {
        handled.push(new URL(request.url).pathname);
        return { success: true, response: new Response("from the Worker") };
      },
    };
    const deps = resolverDeps();
    const build = await deps.buildDal!.getBuildById("bld_1");
    const service = new StorefrontProductionService({
      runtime,
      resolverDeps: servingHostDeps({
        ...deps,
        buildDal: {
          getBuildById: async () => ({
            ...build!,
            manifestJson: {
              ...manifest,
              files: ["index.html", "about/index.html", "404.html"].map((path) => ({
                path: `runtime/client/${path}`,
                sha256: "deadbeef",
                contentType: "text/html",
              })),
              runtime: { ...manifest.runtime, notFoundHandling: "404-page" },
            },
          }),
        },
      }),
      r2Bucket: r2("404"),
    });
    // What has no file is the Worker's too: its own assets hold the 404 page,
    // and a route of its own may answer the path.
    for (const path of ["/", "/about", "/about/", "/api/items"]) {
      const response = await service.handleRequest(req(path));
      expect([path, response.status]).toEqual([path, 200]);
    }
    expect(handled).toEqual(["/", "/about", "/about/", "/api/items"]);
  });

  describe("a part of a video the site's Worker answers whole", () => {
    // Over a service binding an answer has no `content-length` (measured in
    // workerd and on staging); `answered` adds what one case needs.
    async function ask(
      path: string,
      headers: Record<string, string>,
      answered: Record<string, string> = { etag: '"worker"' },
    ) {
      const deps = resolverDeps();
      const build = await deps.buildDal!.getBuildById("bld_1");
      const service = new StorefrontProductionService({
        runtime: {
          kind: "local-direct",
          handle: async () => ({
            success: true,
            response: new Response("0123456789", {
              headers: { "content-type": "video/mp4", ...answered },
            }),
          }),
        },
        r2Bucket: r2(),
        resolverDeps: servingHostDeps({
          ...deps,
          buildDal: {
            getBuildById: async () => ({
              ...build!,
              manifestJson: {
                ...manifest,
                files: [
                  {
                    path: "runtime/client/intro.mp4",
                    sha256: "deadbeef",
                    contentType: "video/mp4",
                    sizeBytes: 10,
                  },
                ],
                runtime: { ...manifest.runtime, runWorkerFirst: ["/*"] },
              },
            }),
          },
        }),
      });
      const request = req(path);
      return service.handleRequest(
        new Request(request, {
          headers: { ...Object.fromEntries(request.headers), ...headers },
        }),
      );
    }

    it("answers the part asked for", async () => {
      const response = await ask("/intro.mp4", { range: "bytes=2-4" });
      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe("bytes 2-4/10");
      expect(await response.text()).toBe("234");
    });

    it("leaves an answer the site made itself at a file's address", async () => {
      const response = await ask("/intro.mp4", { range: "bytes=2-4" }, {});
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("0123456789");
    });

    it("answers the whole file when no part is asked for", async () => {
      const response = await ask("/intro.mp4", {});
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("0123456789");
    });

    it("leaves the site's own route as it answered", async () => {
      const response = await ask("/api/stream", { range: "bytes=2-4" });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("0123456789");
    });
  });

  it("serves a declared client asset from the immutable artifact with public caching", async () => {
    const bucket = r2();
    const runtime = { kind: "local-direct" as const, handle: vi.fn() };
    const service = new StorefrontProductionService({
      runtime: runtime as any,
      r2Bucket: bucket,
      resolverDeps: servingHostDeps(resolverDeps()),
    });

    const res = await service.handleRequest(req("/assets/app-Bc12_3xY.js"));

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(res.headers.get("Content-Security-Policy")).toBeNull();
    expect(bucket.get).toHaveBeenCalledWith(
      "themes/th_1/builds/bld_1/runtime/client/assets/app-Bc12_3xY.js",
    );
    expect(runtime.handle).not.toHaveBeenCalled();
  });

  it("honours a non-default client assets directory from the canonical manifest", async () => {
    const customManifest = {
      artifactEntry: "preview/index.html",
      files: [
        {
          path: "dist/browser/app.js",
          sha256: "cafe",
          contentType: "application/javascript; charset=utf-8",
        },
      ],
      runtime: {
        kind: "cloudflare-worker",
        workerEntry: "runtime/server/index.js",
        clientAssetsDirectory: "dist/browser",
      },
    };
    const bucket = r2();
    const base = resolverDeps();
    const service = new StorefrontProductionService({
      runtime: { kind: "local-direct", handle: vi.fn() } as any,
      r2Bucket: bucket,
      resolverDeps: servingHostDeps({
        ...base,
        buildDal: {
          getBuildById: async () => ({
            id: "bld_1",
            storefrontId: "sf_1",
            themeId: "th_1",
            status: "succeeded",
            artifactPrefix: "themes/th_1/builds/bld_1",
            manifestJson: customManifest,
          }),
        },
      }),
    });

    const res = await service.handleRequest(req("/app.js"));

    expect(res.status).toBe(200);
    expect(bucket.get).toHaveBeenCalledWith(
      "themes/th_1/builds/bld_1/dist/browser/app.js",
    );
  });

  it("delegates page requests to the Theme Worker runtime", async () => {
    let seenReleaseId: string | null = null;
    const handle = vi.fn(async (invocation: any) => {
      seenReleaseId = invocation.resolved.releaseId;
      return {
        success: true as const,
        response: new Response("<!doctype html>ssr", {
          headers: { "Content-Type": "text/html" },
        }),
      };
    });
    const service = new StorefrontProductionService({
      runtime: { kind: "local-direct", handle } as any,
      r2Bucket: r2(),
      resolverDeps: servingHostDeps(resolverDeps()),
    });

    const res = await service.handleRequest(req("/about"));

    expect(res.status).toBe(200);
    expect(await res.text()).toContain("ssr");
    expect(handle).toHaveBeenCalledOnce();
    expect(seenReleaseId).toBe("rel_1");
  });

  it("treats an undeclared asset-looking path as a page request, never as an R2 probe", async () => {
    const bucket = r2();
    const handle = vi.fn(async () => ({
      success: true as const,
      response: new Response("404 page", { status: 404 }),
    }));
    const service = new StorefrontProductionService({
      runtime: { kind: "local-direct", handle } as any,
      r2Bucket: bucket,
      resolverDeps: servingHostDeps(resolverDeps()),
    });

    const res = await service.handleRequest(req("/assets/not-in-manifest.js"));

    expect(bucket.get).not.toHaveBeenCalled();
    expect(handle).toHaveBeenCalledOnce();
    expect(res.status).toBe(404);
  });

  it("refuses a traversal-shaped path instead of handing it to the Theme Worker", async () => {
    const handle = vi.fn();
    const service = new StorefrontProductionService({
      runtime: { kind: "local-direct", handle } as any,
      r2Bucket: r2(),
      resolverDeps: servingHostDeps(resolverDeps()),
    });

    const res = await service.handleRequest(
      req("/assets/%2e%2e%2f%2e%2e%2fsecret"),
    );

    expect(res.status).toBe(400);
    expect(handle).not.toHaveBeenCalled();
  });

  it("fails closed when the host resolves to no active release", async () => {
    const deps = resolverDeps();
    const service = new StorefrontProductionService({
      runtime: new UnavailableThemeRuntime(),
      r2Bucket: r2(),
      resolverDeps: servingHostDeps({ ...deps, releaseDal: { getActive: async () => null } }),
    });

    const res = await service.handleRequest(req("/"));
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("no active release");
  });

  it("reports an unconfigured runtime instead of serving a substitute page", async () => {
    const service = new StorefrontProductionService({
      runtime: new UnavailableThemeRuntime(),
      r2Bucket: r2(),
      resolverDeps: servingHostDeps(resolverDeps()),
    });

    const res = await service.handleRequest(req("/"));
    expect(res.status).toBe(503);
    expect(res.headers.get("Content-Type")).toContain("text/plain");
  });

  describe("a not-configured Theme runtime", () => {
    // Values a misconfigured environment might hold. None of them may reach
    // the public body or the log line, whichever runtime reports the failure.
    const FAKE_ORIGIN = "http://10.1.2.3:8799/internal?key=abc";
    const FAKE_TOKEN = "tok_9f8e7d6c5b4a39281706f5e4d3c2b1a0";
    const FAKE_BINDING = "THEME_WORKER_PRIVATE_A";
    const FORBIDDEN = [
      "http://",
      "https://",
      "10.1.2.3",
      "8799",
      "key=abc",
      "localhost",
      FAKE_TOKEN,
      FAKE_BINDING,
      "sf_other",
      "{oops",
      // The runtimes' own free-text messages.
      "not configured",
      "is configured",
      "Storefront runtime",
    ];

    const variants: ReadonlyArray<{
      name: string;
      runtime: () => ThemeRuntime;
      kind: ThemeRuntime["kind"];
      code: string;
      subcode?: string;
    }> = [
      {
        name: "nothing configured (the runtime the real environment selects)",
        runtime: () => createThemeRuntime({}),
        kind: "unavailable",
        code: "NO_TRANSPORT",
      },
      {
        name: "an unavailable runtime whose detail carries an origin and a token",
        runtime: () =>
          new UnavailableThemeRuntime(
            `MORPH_LOCAL_THEME_ORIGIN=${FAKE_ORIGIN} refused; also localhost:8799; token ${FAKE_TOKEN}`,
          ),
        kind: "unavailable",
        code: "NO_TRANSPORT",
      },
      {
        name: "a malformed service binding map",
        runtime: () =>
          createThemeRuntime({
            MORPH_THEME_SERVICE_BINDINGS: `{oops ${FAKE_ORIGIN} ${FAKE_TOKEN}`,
            MORPH_LOCAL_THEME_ORIGIN: FAKE_ORIGIN,
          }),
        kind: "service-binding",
        code: "BINDING_UNMAPPED",
        subcode: "MAP_MALFORMED",
      },
      {
        name: "a service binding map with no entry for the storefront",
        runtime: () =>
          createThemeRuntime({
            MORPH_THEME_SERVICE_BINDINGS: JSON.stringify({
              sf_other: FAKE_BINDING,
            }),
          }),
        kind: "service-binding",
        code: "BINDING_UNMAPPED",
        subcode: "ENTRY_MISSING",
      },
      {
        name: "a mapped service binding that is not bound",
        runtime: () =>
          createThemeRuntime({
            MORPH_THEME_SERVICE_BINDINGS: JSON.stringify({
              sf_1: FAKE_BINDING,
            }),
          }),
        kind: "service-binding",
        code: "BINDING_UNMAPPED",
        subcode: "BINDING_ABSENT",
      },
      {
        name: "a service binding resolver that finds no binding",
        runtime: () =>
          new ServiceBindingThemeRuntime(() => ({
            ok: false,
            unmapped: "BINDING_ABSENT",
          })),
        kind: "service-binding",
        code: "BINDING_UNMAPPED",
        subcode: "BINDING_ABSENT",
      },
      {
        name: "a dispatch runtime with no namespace bound",
        runtime: () => new DispatchNamespaceThemeRuntime(),
        kind: "dispatch-namespace",
        code: "DISPATCH_UNBOUND",
      },
    ];

    for (const variant of variants) {
      it(`sends generic copy and logs a fixed code for ${variant.name}`, async () => {
        const errorSpy = vi
          .spyOn(console, "error")
          .mockImplementation(() => {});
        try {
          const runtime = variant.runtime();
          expect(runtime.kind).toBe(variant.kind);
          const service = new StorefrontProductionService({
            runtime,
            r2Bucket: r2(),
            resolverDeps: servingHostDeps(resolverDeps()),
            // Configured, so the runtime's own outcome is what answers; a
            // missing secret is refused first (RENDER_CONTEXT_UNCONFIGURED).
            renderContextSecret: "render-context-secret",
          });

          const res = await service.handleRequest(req("/"));
          const body = await res.text();

          expect(res.status).toBe(503);
          expect(Object.fromEntries(res.headers)).toEqual({
            "cache-control": "no-store",
            "content-type": "text/plain; charset=utf-8",
            "x-content-type-options": "nosniff",
          });
          expect(body).toBe(THEME_RUNTIME_UNAVAILABLE_PUBLIC_MESSAGE);
          for (const name of [
            ...FORBIDDEN,
            "THEME_WORKER",
            "MORPH_LOCAL_THEME_ORIGIN",
            "MORPH_THEME_SERVICE_BINDINGS",
            "THEME_DISPATCHER",
            "bind",
          ]) {
            expect(body).not.toContain(name);
          }

          expect(errorSpy).toHaveBeenCalledTimes(1);
          const [label, entry] = errorSpy.mock.calls[0]!;
          expect(label).toBe(THEME_RUNTIME_FAILURE_LOG_LABEL);
          // Exactly the allow-listed fields: anything else is a regression.
          expect(entry).toEqual({
            code: variant.code,
            ...(variant.subcode ? { subcode: variant.subcode } : {}),
            runtime: variant.kind,
            status: 503,
            storefrontId: "sf_1",
            hint: expect.any(String),
          });
          const logged = JSON.stringify(errorSpy.mock.calls);
          for (const value of FORBIDDEN) {
            expect(logged).not.toContain(value);
          }
        } finally {
          errorSpy.mockRestore();
        }
      });
    }

    it("never puts a token or URL from a detail or the env into any log argument", async () => {
      const token = "sk_live_FAKE_7f3a9c2e1b4d6f8a0c2e4a6b8d0f2a4c";
      const url = "https://user:pass@origin.private.example:8443/secret?t=1";
      const runtimes: ThemeRuntime[] = [
        new UnavailableThemeRuntime(`refused ${url} with ${token}`),
        createThemeRuntime({
          MORPH_THEME_SERVICE_BINDINGS: `not json ${url} ${token}`,
        }),
        createThemeRuntime({
          MORPH_THEME_SERVICE_BINDINGS: JSON.stringify({ sf_1: token }),
          MORPH_LOCAL_THEME_ORIGIN: url,
        }),
      ];
      const allowedKeys = [
        "code",
        "hint",
        "runtime",
        "status",
        "storefrontId",
        "subcode",
      ];
      for (const runtime of runtimes) {
        const errorSpy = vi
          .spyOn(console, "error")
          .mockImplementation(() => {});
        try {
          const service = new StorefrontProductionService({
            runtime,
            r2Bucket: r2(),
            resolverDeps: servingHostDeps(resolverDeps()),
          });
          const res = await service.handleRequest(req("/"));
          const body = await res.text();
          expect(errorSpy).toHaveBeenCalledTimes(1);
          for (const arg of errorSpy.mock.calls[0]!) {
            const text =
              typeof arg === "string"
                ? arg
                : (JSON.stringify(arg) ?? String(arg));
            for (const value of [
              token,
              url,
              "origin.private.example",
              "sk_live",
            ]) {
              expect(text).not.toContain(value);
            }
            if (typeof arg === "object" && arg !== null) {
              for (const key of Object.keys(arg)) {
                expect(allowedKeys).toContain(key);
              }
            }
          }
          for (const value of [token, url, "origin.private.example"]) {
            expect(body).not.toContain(value);
          }
        } finally {
          errorSpy.mockRestore();
        }
      }
    });
  });

  it("leaves other runtime failures unchanged", async () => {
    // Temporary: pins today's pass-through body for a failure outside the
    // not-configured class. The approved follow-up moves these reasons onto
    // the fixed-code path too, and this assertion changes with it.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const service = new StorefrontProductionService({
        runtime: new DispatchNamespaceThemeRuntime({
          get: () => ({
            fetch: async () => {
              throw new Error("Worker not found");
            },
          }),
        }),
        r2Bucket: r2(),
        resolverDeps: servingHostDeps(resolverDeps()),
        renderContextSecret: "render-context-secret",
      });
      const res = await service.handleRequest(req("/"));
      expect(res.status).toBe(503);
      expect(await res.text()).toBe(
        'Released Theme Worker "morph-theme-bld-1" is not deployed.',
      );
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("themeWorkerScriptName", () => {
  it("derives one deterministic name per immutable build", () => {
    expect(themeWorkerScriptName("bld_ABC123")).toBe("morph-theme-bld-abc123");
    expect(themeWorkerScriptName("bld_ABC123")).toBe(
      themeWorkerScriptName("bld_ABC123"),
    );
  });

  it("refuses build ids that cannot form a valid script name", () => {
    expect(() => themeWorkerScriptName("")).toThrow(/INVALID_THEME_BUILD_ID/);
    expect(() => themeWorkerScriptName("b".repeat(80))).toThrow(
      /INVALID_THEME_BUILD_ID/,
    );
  });
});

describe("ThemeRuntime transports", () => {
  const invocation = {
    request: new Request(`https://${HOST}/about?x=1`),
    resolved: {
      hostname: HOST,
      themeBuildId: "bld_1",
      releaseId: "rel_1",
    },
  } as any;

  it("dispatch runtime reports an undeployed script as unavailable, not as a 200", async () => {
    const runtime = new DispatchNamespaceThemeRuntime({
      get: () => ({
        fetch: async () => {
          throw new Error("Worker not found");
        },
      }),
    });

    const result = await runtime.handle(invocation);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe("SCRIPT_NOT_DEPLOYED");
    expect(result.status).toBe(503);
  });

  it("dispatch runtime fails closed with no binding configured", async () => {
    const result = await new DispatchNamespaceThemeRuntime().handle(invocation);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe("RUNTIME_NOT_CONFIGURED");
  });

  it("dispatch runtime targets the script name derived from the build", async () => {
    const get = vi.fn(() => ({
      fetch: async () => new Response("ok"),
    }));
    const result = await new DispatchNamespaceThemeRuntime({ get }).handle(
      invocation,
    );
    expect(result.success).toBe(true);
    expect(get).toHaveBeenCalledWith("morph-theme-bld-1");
  });

  it("local runtime preserves path, query and storefront identity headers", async () => {
    const fetchImpl = vi.fn(async (input: any) => {
      const forwarded = input as Request;
      expect(new URL(forwarded.url).pathname).toBe("/about");
      expect(new URL(forwarded.url).search).toBe("?x=1");
      expect(forwarded.headers.get("x-morph-storefront-host")).toBe(HOST);
      expect(forwarded.headers.get("x-morph-release-id")).toBe("rel_1");
      return new Response("local");
    });

    const result = await new LocalDirectThemeRuntime(
      "http://127.0.0.1:8788",
      fetchImpl as any,
    ).handle(invocation);

    expect(result.success).toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("local runtime negotiates identity upstream without changing the shopper request or consuming the stream", async () => {
    const original = new Request(invocation.request, {
      headers: {
        "accept-encoding": "gzip, deflate, br",
        cookie: "cart=fixture",
      },
    });
    const streamed = new Response(new ReadableStream());
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      expect(input).toBeInstanceOf(Request);
      return streamed;
    });
    const result = await new LocalDirectThemeRuntime(
      "http://127.0.0.1:8799",
      fetchImpl,
    ).handle({ ...invocation, request: original });
    expect(result).toEqual({ success: true, response: streamed });
    expect(streamed.bodyUsed).toBe(false);
    expect(fetchImpl.mock.calls).toHaveLength(1);
    const forwarded = fetchImpl.mock.calls[0]![0] as Request;
    expect(forwarded.headers.get("accept-encoding")).toBe("identity");
    expect(forwarded.headers.get("cookie")).toBe("cart=fixture");
    expect(original.headers.get("accept-encoding")).toBe("gzip, deflate, br");
  });

  it("production service bindings retain the shopper compression negotiation", async () => {
    const input = new Request(invocation.request, {
      headers: { "accept-encoding": "gzip, deflate, br" },
    });
    const fetch = vi.fn(async (forwarded: Request) => {
      expect(forwarded.headers.get("accept-encoding")).toBe(
        "gzip, deflate, br",
      );
      return new Response("ok");
    });
    const result = await new ServiceBindingThemeRuntime(
      bound({
        fetch,
      }),
    ).handle({
      ...invocation,
      request: input,
    });
    expect(result.success).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("local runtime tells the Theme to fetch content from Morph Core, not from itself", async () => {
    // The forwarded request's URL has already been rewritten to the local Theme
    // Worker. Deriving the callback origin from it would send the Theme to its
    // own address, where there is no content endpoint, and the storefront would
    // silently render component defaults instead of published content.
    const fetchImpl = vi.fn(async (input: any) => {
      expect((input as Request).headers.get("x-morph-content-origin")).toBe(
        `https://${HOST}`,
      );
      return new Response("local");
    });

    const result = await new LocalDirectThemeRuntime(
      "http://127.0.0.1:8788",
      fetchImpl as any,
    ).handle(invocation);

    // Asserted explicitly: the transport catches everything the fetch throws,
    // so a failed expectation inside it would otherwise pass silently.
    expect(result.success).toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("service binding runtime forwards the origin the request arrived on", async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(request.headers.get("x-morph-content-origin")).toBe(
        `https://${HOST}`,
      );
      return new Response("ok");
    });

    const result = await new ServiceBindingThemeRuntime(
      bound({
        fetch,
      }),
    ).handle(invocation);

    expect(result.success).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("never lets a client spoof the content origin", async () => {
    const spoofed = {
      ...invocation,
      request: new Request(`https://${HOST}/about?x=1`, {
        headers: { "x-morph-content-origin": "https://attacker.example" },
      }),
    };
    const fetch = vi.fn(async (request: Request) => {
      expect(request.headers.get("x-morph-content-origin")).toBe(
        `https://${HOST}`,
      );
      return new Response("ok");
    });

    const result = await new ServiceBindingThemeRuntime(
      bound({
        fetch,
      }),
    ).handle(spoofed);

    expect(result.success).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("forwards only the render context Core issued, never one a client sent, on any transport", async () => {
    const seen: (string | null)[] = [];
    const theme = async (request: Request) => {
      seen.push(request.headers.get("x-morph-render-context"));
      return new Response("ok");
    };
    const spoofed = (renderContext?: string) => ({
      ...invocation,
      renderContext,
      request: new Request(`https://${HOST}/about?x=1`, {
        headers: { "x-morph-render-context": "v1.chosen-by-visitor.sig" },
      }),
    });
    const transports = [
      new ServiceBindingThemeRuntime(bound({ fetch: theme })),
      new DispatchNamespaceThemeRuntime({ get: () => ({ fetch: theme }) }),
      new LocalDirectThemeRuntime("http://127.0.0.1:8788", (async (
        input: RequestInfo | URL,
      ) => theme(input as Request)) as typeof fetch),
    ];

    for (const transport of transports) {
      expect((await transport.handle(spoofed("v1.issued.sig"))).success).toBe(
        true,
      );
      expect((await transport.handle(spoofed())).success).toBe(true);
    }

    expect(seen).toEqual(transports.flatMap(() => ["v1.issued.sig", null]));
  });

  it("a forged content origin never reaches the SDK's Start thin entry, on any transport", async () => {
    const scope = new AsyncLocalStorage<Request>();
    themeRequest.scope = scope;
    const contentReads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input);
        contentReads.push(url);
        return Response.json({ slots: {}, hiddenSlots: [] });
      }),
    );
    // What the Theme Worker does with a page request: read through the thin
    // entry while serving it.
    const theme = async (request: Request) =>
      scope.run(request, async () => {
        await startMorph.pages.get("/");
        return new Response("ok");
      });
    const spoofed = {
      ...invocation,
      renderContext: "v1.issued.sig",
      request: new Request(`https://${HOST}/about?x=1`, {
        headers: { "x-morph-content-origin": "https://attacker.example" },
      }),
    };
    const transports = [
      new ServiceBindingThemeRuntime(bound({ fetch: theme })),
      new DispatchNamespaceThemeRuntime({ get: () => ({ fetch: theme }) }),
      new LocalDirectThemeRuntime("http://127.0.0.1:8788", (async (
        input: RequestInfo | URL,
      ) => theme(input as Request)) as typeof fetch),
    ];
    try {
      for (const transport of transports) {
        const result = await transport.handle(spoofed);
        expect(result.success, transport.kind).toBe(true);
      }
    } finally {
      vi.unstubAllGlobals();
      themeRequest.scope = null;
    }
    expect(contentReads).toEqual(
      transports.map(() => `https://${HOST}/_morph/content?path=%2F`),
    );
  });
});

describe("ServiceBindingThemeRuntime", () => {
  const resolved = {
    hostname: HOST,
    storefrontId: "sf_1",
    releaseId: "rel_1",
    themeBuildId: "bld_1",
    contentPublicationId: "pub_1",
  } as any;

  it("forwards to the bound Theme Worker with resolved storefront context", async () => {
    let seen: Request | null = null;
    const runtime = new ServiceBindingThemeRuntime(
      bound({
        fetch: async (request: Request) => {
          seen = request;
          return new Response("themed");
        },
      }),
    );

    const result = await runtime.handle({
      request: new Request(`https://${HOST}/about`),
      resolved,
    });

    expect(result.success).toBe(true);
    expect(seen!.headers.get("x-morph-storefront-id")).toBe("sf_1");
    expect(seen!.headers.get("x-morph-release-id")).toBe("rel_1");
    expect(seen!.headers.get("x-morph-theme-build-id")).toBe("bld_1");
    expect(seen!.headers.get("x-morph-content-publication-id")).toBe("pub_1");
  });

  it("overwrites client-supplied storefront context headers", async () => {
    let seen: Request | null = null;
    const runtime = new ServiceBindingThemeRuntime(
      bound({
        fetch: async (request: Request) => {
          seen = request;
          return new Response("themed");
        },
      }),
    );

    await runtime.handle({
      request: new Request(`https://${HOST}/about`, {
        headers: {
          "x-morph-storefront-id": "sf_ATTACKER",
          "x-morph-release-id": "rel_ATTACKER",
        },
      }),
      resolved,
    });

    expect(seen!.headers.get("x-morph-storefront-id")).toBe("sf_1");
    expect(seen!.headers.get("x-morph-release-id")).toBe("rel_1");
  });

  it("strips a spoofed content publication header when the release has none", async () => {
    let seen: Request | null = null;
    const runtime = new ServiceBindingThemeRuntime(
      bound({
        fetch: async (request: Request) => {
          seen = request;
          return new Response("themed");
        },
      }),
    );

    await runtime.handle({
      request: new Request(`https://${HOST}/about`, {
        headers: { "x-morph-content-publication-id": "pub_ATTACKER" },
      }),
      resolved: { ...resolved, contentPublicationId: null },
    });

    expect(seen!.headers.get("x-morph-content-publication-id")).toBeNull();
  });

  it("refuses an unmapped storefront instead of using another Theme Worker", async () => {
    const result = await new ServiceBindingThemeRuntime(() => ({
      ok: false,
      unmapped: "BINDING_ABSENT",
    })).handle({
      request: new Request(`https://${HOST}/`),
      resolved,
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.reason).toBe("RUNTIME_NOT_CONFIGURED");
    expect(result.status).toBe(503);
  });
});

describe("DispatchNamespaceThemeRuntime storefront context", () => {
  const resolved = {
    hostname: HOST,
    storefrontId: "sf_1",
    releaseId: "rel_1",
    themeBuildId: "bld_1",
    contentPublicationId: "pub_1",
  } as any;

  function dispatchRuntime() {
    const fetch = vi.fn(async (_request: Request) => new Response("themed"));
    const runtime = new DispatchNamespaceThemeRuntime({
      get: () => ({ fetch }),
    });
    return { runtime, fetch };
  }

  function dispatched(fetch: ReturnType<typeof dispatchRuntime>["fetch"]) {
    expect(fetch).toHaveBeenCalledOnce();
    return fetch.mock.calls[0]![0];
  }

  it("forwards the resolved storefront context to the dispatched Theme Worker", async () => {
    const { runtime, fetch } = dispatchRuntime();

    const result = await runtime.handle({
      request: new Request(`https://${HOST}/about?x=1`),
      resolved,
    });

    expect(result.success).toBe(true);
    const seen = dispatched(fetch);
    expect(new URL(seen.url).pathname).toBe("/about");
    expect(seen.headers.get("x-morph-storefront-host")).toBe(HOST);
    expect(seen.headers.get("x-morph-content-origin")).toBe(`https://${HOST}`);
    expect(seen.headers.get("x-morph-storefront-id")).toBe("sf_1");
    expect(seen.headers.get("x-morph-release-id")).toBe("rel_1");
    expect(seen.headers.get("x-morph-theme-build-id")).toBe("bld_1");
    expect(seen.headers.get("x-morph-content-publication-id")).toBe("pub_1");
  });

  it("overwrites every client-supplied storefront context header", async () => {
    // A visitor-supplied content origin would make the Theme render "published
    // content" fetched from an origin the visitor controls.
    const { runtime, fetch } = dispatchRuntime();

    const result = await runtime.handle({
      request: new Request(`https://${HOST}/about`, {
        headers: {
          "x-morph-storefront-host": "attacker.example",
          "x-morph-content-origin": "https://attacker.example",
          "x-morph-storefront-id": "sf_ATTACKER",
          "x-morph-release-id": "rel_ATTACKER",
          "x-morph-theme-build-id": "bld_ATTACKER",
          "x-morph-content-publication-id": "pub_ATTACKER",
        },
      }),
      resolved,
    });

    expect(result.success).toBe(true);
    const seen = dispatched(fetch);
    expect(seen.headers.get("x-morph-storefront-host")).toBe(HOST);
    expect(seen.headers.get("x-morph-content-origin")).toBe(`https://${HOST}`);
    expect(seen.headers.get("x-morph-storefront-id")).toBe("sf_1");
    expect(seen.headers.get("x-morph-release-id")).toBe("rel_1");
    expect(seen.headers.get("x-morph-theme-build-id")).toBe("bld_1");
    expect(seen.headers.get("x-morph-content-publication-id")).toBe("pub_1");
  });

  it("strips a spoofed content publication header when the release has none", async () => {
    const { runtime, fetch } = dispatchRuntime();

    const result = await runtime.handle({
      request: new Request(`https://${HOST}/about`, {
        headers: { "x-morph-content-publication-id": "pub_ATTACKER" },
      }),
      resolved: { ...resolved, contentPublicationId: null },
    });

    expect(result.success).toBe(true);
    expect(
      dispatched(fetch).headers.get("x-morph-content-publication-id"),
    ).toBeNull();
  });
});

describe("LocalDirectThemeRuntime global binding", () => {
  it("calls the runtime fetch with the global receiver, not the instance", async () => {
    // Workers reject a `fetch` invoked with any other receiver:
    // "Illegal invocation: function called with incorrect `this` reference".
    // Storing the global on the instance and calling `this.fetchImpl(...)`
    // does exactly that, so the default must wrap instead of alias.
    const seen: unknown[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = function (this: unknown) {
      seen.push(this);
      return Promise.resolve(new Response("ok"));
    } as unknown as typeof fetch;

    try {
      const runtime = new LocalDirectThemeRuntime("http://127.0.0.1:8799");
      const result = await runtime.handle({
        request: new Request(`https://${HOST}/about`),
        resolved: {
          hostname: HOST,
          storefrontId: "sf_1",
          releaseId: "rel_1",
          themeBuildId: "bld_1",
          contentPublicationId: null,
        } as never,
      });

      expect(result.success).toBe(true);
      expect(seen).toHaveLength(1);
      expect(seen[0] === globalThis || seen[0] === undefined).toBe(true);
      expect(seen[0]).not.toBeInstanceOf(LocalDirectThemeRuntime);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("what of a shopper's request reaches the Theme Worker", () => {
  const resolved = {
    hostname: HOST,
    storefrontId: "sf_1",
    releaseId: "rel_1",
    themeBuildId: "bld_1",
    contentPublicationId: "pub_1",
  } as any;

  /** Each transport, run once, returning the request the Theme received. */
  const transports: ReadonlyArray<
    readonly [string, (request: Request) => Promise<Request>]
  > = [
    [
      "service binding",
      async (request) => {
        const fetch = vi.fn(async (_r: Request) => new Response("ok"));
        const result = await new ServiceBindingThemeRuntime(
          bound({
            fetch,
          }),
        ).handle({ request, resolved });
        expect(result.success).toBe(true);
        expect(fetch).toHaveBeenCalledOnce();
        return fetch.mock.calls[0]![0];
      },
    ],
    [
      "dispatch namespace",
      async (request) => {
        const fetch = vi.fn(async (_r: Request) => new Response("ok"));
        const result = await new DispatchNamespaceThemeRuntime({
          get: () => ({ fetch }),
        }).handle({ request, resolved });
        expect(result.success).toBe(true);
        expect(fetch).toHaveBeenCalledOnce();
        return fetch.mock.calls[0]![0];
      },
    ],
    [
      "local direct",
      async (request) => {
        const fetchImpl = vi.fn(
          async (_input: RequestInfo | URL) => new Response("ok"),
        );
        const result = await new LocalDirectThemeRuntime(
          "http://127.0.0.1:8788",
          fetchImpl,
        ).handle({ request, resolved });
        expect(result.success).toBe(true);
        expect(fetchImpl).toHaveBeenCalledOnce();
        return fetchImpl.mock.calls[0]![0] as Request;
      },
    ],
  ];

  describe.each(transports)("over the %s transport", (_name, forward) => {
    it("keeps Core's storefront context over forged values", async () => {
      const seen = await forward(
        new Request(`https://${HOST}/about`, {
          headers: {
            "x-morph-storefront-host": "attacker.example",
            "x-morph-content-origin": "https://attacker.example",
            "x-morph-storefront-id": "sf_ATTACKER",
            "x-morph-release-id": "rel_ATTACKER",
            "x-morph-theme-build-id": "bld_ATTACKER",
            "x-morph-content-publication-id": "pub_ATTACKER",
          },
        }),
      );
      expect(seen.headers.get("x-morph-storefront-host")).toBe(HOST);
      expect(seen.headers.get("x-morph-content-origin")).toBe(
        `https://${HOST}`,
      );
      expect(seen.headers.get("x-morph-storefront-id")).toBe("sf_1");
      expect(seen.headers.get("x-morph-release-id")).toBe("rel_1");
      expect(seen.headers.get("x-morph-theme-build-id")).toBe("bld_1");
      expect(seen.headers.get("x-morph-content-publication-id")).toBe("pub_1");
    });

    it("drops every other inbound x-morph-* header", async () => {
      const seen = await forward(
        new Request(`https://${HOST}/about`, {
          headers: {
            "x-morph-preview-id": "prv_ATTACKER",
            "x-morph-draft": "1",
          },
        }),
      );
      expect(seen.headers.get("x-morph-preview-id")).toBeNull();
      expect(seen.headers.get("x-morph-draft")).toBeNull();
      const morphHeaders = [...seen.headers.keys()]
        .filter((name) => name.startsWith("x-morph-"))
        .sort();
      expect(morphHeaders).toEqual(
        [
          "x-morph-content-origin",
          "x-morph-content-publication-id",
          "x-morph-release-id",
          "x-morph-storefront-host",
          "x-morph-storefront-id",
          "x-morph-theme-build-id",
        ].sort(),
      );
    });

    it("removes platform credential cookies and keeps the Theme's, in order", async () => {
      const seen = await forward(
        new Request(`https://${HOST}/about`, {
          headers: {
            cookie:
              "better-auth.session_token=secret; theme_pref=1; __Secure-better-auth.x=y; cart=fixture",
          },
        }),
      );
      expect(seen.headers.get("cookie")).toBe("theme_pref=1; cart=fixture");
    });

    it("sends no cookie header when every cookie is a platform credential", async () => {
      const seen = await forward(
        new Request(`https://${HOST}/about`, {
          headers: {
            cookie: "better-auth.session_token=secret; __Host-verify_access=z",
          },
        }),
      );
      expect(seen.headers.has("cookie")).toBe(false);
    });

    it.each<readonly [string, HeadersInit, string]>([
      [
        "whitespace around pairs and the `=`",
        { cookie: " better-auth.session_token =x ;theme=1" },
        "theme=1",
      ],
      // A pair with no name is never a platform cookie; it passes untouched.
      ["a nameless pair", { cookie: "=value; theme=1" }, "=value; theme=1"],
      [
        "a __Host- platform name",
        { cookie: "__Host-better-auth.session_token=s; theme=1" },
        "theme=1",
      ],
      [
        "a lowercase __secure- prefix",
        { cookie: "__secure-better-auth.x=y; theme=1" },
        "theme=1",
      ],
      [
        "a mixed-case __HoSt- prefix",
        { cookie: "__HoSt-better-auth.x=y; theme=1" },
        "theme=1",
      ],
      [
        "the password-reset grant",
        { cookie: "verify_access=t; theme=1" },
        "theme=1",
      ],
      // Assumption, not verified: workerd joins repeated `cookie` headers
      // into one value with "; ", as Node's (undici's) `Headers` does here.
      // If it joined them otherwise, this case would not describe production.
      [
        "two cookie headers on one request",
        [
          ["cookie", "better-auth.session_token=s; theme=1"],
          ["cookie", "cart=fixture"],
        ],
        "theme=1; cart=fixture",
      ],
    ])("filters cookies given %s", async (_case, headers, expected) => {
      const seen = await forward(
        new Request(`https://${HOST}/about`, { headers }),
      );
      expect(seen.headers.get("cookie")).toBe(expected);
    });

    it("leaves other headers, and an Authorization that is not a Morph secret API key, as they were", async () => {
      const seen = await forward(
        new Request(`https://${HOST}/about`, {
          headers: {
            "accept-language": "zh-TW,en;q=0.8",
            "user-agent": "Shopper/1.0",
            authorization: "Bearer theme-own",
          },
        }),
      );
      expect(seen.headers.get("accept-language")).toBe("zh-TW,en;q=0.8");
      expect(seen.headers.get("user-agent")).toBe("Shopper/1.0");
      expect(seen.headers.get("authorization")).toBe("Bearer theme-own");
    });

    const morphKey = `sk_123e4567-e89b-12d3-a456-426614174000_${"a".repeat(48)}`;
    it.each<readonly [string, string]>([
      ["a direct Basic key", `Basic ${morphKey}`],
      ["a base64 Basic key", `Basic ${btoa(`${morphKey}:`)}`],
      ["a lowercase basic scheme", `basic ${morphKey}`],
    ])(
      "removes a Morph secret API key from Authorization given %s",
      async (_case, authorization) => {
        const seen = await forward(
          new Request(`https://${HOST}/about`, {
            headers: { authorization, "accept-language": "en" },
          }),
        );
        expect(seen.headers.has("authorization")).toBe(false);
        expect(seen.headers.get("accept-language")).toBe("en");
      },
    );
  });
});

describe("published content endpoint", () => {
  const contentPorts = {
    getPublishedDocument: vi.fn(async () => ({
      sections: [
        { id: "starter-hero", enabled: true, props: { heading: "Published" } },
      ],
    })),
  };

  function service(overrides: Record<string, unknown> = {}) {
    return new StorefrontProductionService({
      runtime: { kind: "local-direct", handle: vi.fn() } as never,
      r2Bucket: r2(),
      resolverDeps: servingHostDeps(resolverDeps()),
      contentPorts: contentPorts as never,
      ...overrides,
    });
  }

  it("serves the active release's content for a route", async () => {
    contentPorts.getPublishedDocument.mockClear();
    const res = await service().handleRequest(req("/_morph/content?path=/"));

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    // `hiddenSlots` travels with the slots: a section the author hid has to be
    // named, because an absent slot means "no stored values" and the theme
    // answers that with the component's own defaults.
    expect(await res.json()).toEqual({
      slots: { "starter-hero": { heading: "Published" } },
      hiddenSlots: [],
    });
    // Scoped to the publication the active release points at, never a draft.
    expect(contentPorts.getPublishedDocument).toHaveBeenCalledWith({
      publicationId: "pub_1",
      templateType: "index",
    });
  });

  it("reads only the active release's publication, whatever else the request names", async () => {
    // Every selector a client might try for another publication, a draft or
    // a preview. The endpoint reads `path` and nothing else: the publication
    // comes from host resolution of the active release alone.
    const selectors = new URLSearchParams({
      path: "/",
      publicationId: "pub_draft",
      contentPublicationId: "pub_draft",
      publication: "pub_draft",
      releaseId: "rel_draft",
      release: "rel_draft",
      draft: "1",
      preview: "1",
      source: "draft",
      ticket: "99",
      storefrontId: "sf_other",
      themeId: "theme_other",
    });
    contentPorts.getPublishedDocument.mockClear();
    const plain = await (
      await service().handleRequest(req("/_morph/content?path=/"))
    ).json();
    const plainCalls = contentPorts.getPublishedDocument.mock.calls.length;

    contentPorts.getPublishedDocument.mockClear();
    const res = await service().handleRequest(
      req(`/_morph/content?${selectors}`, {
        headers: {
          "x-morph-content-publication-id": "pub_draft",
          "x-morph-release-id": "rel_draft",
          "x-morph-preview": "1",
        },
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(plain);
    const calls = contentPorts.getPublishedDocument.mock.calls as unknown as [
      { publicationId: string },
    ][];
    expect(calls.length).toBe(plainCalls);
    expect(calls.length).toBeGreaterThan(0);
    for (const [read] of calls) expect(read.publicationId).toBe("pub_1");
    expect(res.headers.get("ETag")).toContain("rel_1");
  });

  it("versions the response by release so rollback restores content", async () => {
    const res = await service().handleRequest(req("/_morph/content?path=/"));
    expect(res.headers.get("ETag")).toContain("rel_1");
  });

  it("never reaches the Theme Worker for this path", async () => {
    const handle = vi.fn();
    await service({
      runtime: { kind: "local-direct", handle } as never,
    }).handleRequest(req("/_morph/content?path=/"));
    expect(handle).not.toHaveBeenCalled();
  });

  it("refuses a path that could not be a route", async () => {
    const res = await service().handleRequest(
      req("/_morph/content?path=notapath"),
    );
    expect(res.status).toBe(400);
  });

  it("refuses a write method", async () => {
    const res = await service().handleRequest(
      req("/_morph/content?path=/", { method: "POST" }),
    );
    expect(res.status).toBe(405);
  });

  it("reports an unconfigured content source instead of serving empty content", async () => {
    // Silently returning no slots would render the site with placeholder copy
    // and look like a successful publish.
    const res = await service({ contentPorts: undefined }).handleRequest(
      req("/_morph/content?path=/"),
    );
    expect(res.status).toBe(503);
  });

  it("isolates an SVG a Theme route answers with, and leaves pages alone", async () => {
    const answers: Record<string, Response> = {
      "/icon": new Response("<svg/>", {
        headers: { "Content-Type": "image/svg+xml" },
      }),
      "/page": new Response("<p>", {
        headers: { "Content-Type": "text/html" },
      }),
    };
    const runtime = {
      kind: "local-direct" as const,
      handle: vi.fn(async ({ request }: { request: Request }) => ({
        success: true as const,
        response: answers[new URL(request.url).pathname]!,
      })),
    };
    const service = new StorefrontProductionService({
      runtime: runtime as any,
      r2Bucket: r2(),
      resolverDeps: servingHostDeps(resolverDeps()),
    });

    const icon = await service.handleRequest(req("/icon"));
    expect(icon.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(icon.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const page = await service.handleRequest(req("/page"));
    expect(page.headers.get("Content-Security-Policy")).toBeNull();
  });

  it("sends published SVG media as an isolated download, whatever its stored verdict", async () => {
    const key = "assets/11111111-1111-4111-8111-111111111111.svg";
    const service = new StorefrontProductionService({
      runtime: new UnavailableThemeRuntime(),
      r2Bucket: {
        get: vi.fn(async () => ({
          body: "<svg/>",
          httpMetadata: { contentType: "image/svg+xml" },
          // Even a file that passed the current rules is never inline here.
          customMetadata: {
            svgValidatorVersion: String(SVG_VALIDATOR_VERSION),
          },
        })),
      } as any,
      resolverDeps: servingHostDeps(resolverDeps()),
      mediaPorts: {
        listPublishedAssetKeys: async () =>
          new Map([["11111111-1111-4111-8111-111111111111", new Set([key])]]),
      },
    });

    const res = await service.handleRequest(
      req("/_storefront-media/11111111-1111-4111-8111-111111111111"),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toBe("attachment");
    expect(res.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});

/**
 * A published picture at a width (`w`). Whether the visitor may have the
 * picture is decided exactly as without one, and first.
 */
describe("published media at a width", () => {
  const ID = "11111111-1111-4111-8111-111111111111";
  const KEY = `assets/${ID}.jpg`;
  const WEBP = { headers: { accept: "image/webp,*/*" } };
  const TAG = `"rel_1:${encodeURIComponent(KEY)}`;

  function setup(
    options: {
      contentType?: string;
      resizeFails?: boolean;
      keys?: string[];
    } = {},
  ) {
    const contentType = options.contentType ?? "image/jpeg";
    const get = vi.fn(async () => ({
      size: 8,
      body: new Response("original").body,
      httpMetadata: { contentType },
    }));
    const transform = vi.fn();
    const cached = new Map<string, Response>();
    const transformer = {
      transform: (size: unknown) => {
        transform(size);
        return transformer;
      },
      output: async () => {
        if (options.resizeFails) throw new Error("9422: over the quota");
        return { response: () => new Response("small") };
      },
    };
    const service = new StorefrontProductionService({
      runtime: new UnavailableThemeRuntime(),
      r2Bucket: { get } as any,
      resolverDeps: servingHostDeps(resolverDeps()),
      mediaPorts: {
        listPublishedAssetKeys: async () =>
          new Map([[ID, new Set(options.keys ?? [KEY])]]),
      },
      imageVariants: {
        images: { input: () => transformer },
        cache: {
          match: async (key) => cached.get(key)?.clone(),
          put: async (key, value) => void cached.set(key, value),
        },
      },
    });
    const ask = (query: string, init: RequestInit = WEBP, id = ID) =>
      service.handleRequest(req(`/_storefront-media/${id}?${query}`, init));
    return { ask, get, transform };
  }
  const VERSION = `version=${encodeURIComponent(KEY)}`;

  it("answers a smaller copy, tagged by release, version, width and format", async () => {
    const { ask, transform } = setup();
    const res = await ask(`${VERSION}&w=960`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("small");
    expect(transform).toHaveBeenCalledWith({ width: 960, fit: "scale-down" });
    expect(res.headers.get("Content-Type")).toBe("image/webp");
    expect(res.headers.get("ETag")).toBe(`${TAG}:w960:webp"`);
    expect(res.headers.get("Vary")).toBe("Accept");
    expect(res.headers.get("Cache-Control")).toBe(
      "public, max-age=300, must-revalidate",
    );
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const older = await ask(`${VERSION}&w=960`, {});
    expect(older.headers.get("Content-Type")).toBe("image/jpeg");
    expect(older.headers.get("ETag")).toBe(`${TAG}:w960:source"`);
  });

  it("resizes nothing for a visitor who may not have the picture", async () => {
    for (const { ask, get, transform } of [
      setup({ keys: ["assets/another.jpg"] }),
    ]) {
      const other = await ask(`${VERSION}&w=960`);
      const unknown = await ask(
        "w=960",
        WEBP,
        "22222222-2222-4222-8222-222222222222",
      );
      expect([other.status, unknown.status]).toEqual([404, 404]);
      expect(get).not.toHaveBeenCalled();
      expect(transform).not.toHaveBeenCalled();
    }
  });

  it("refuses again once a picture is withdrawn, though its copy was made", async () => {
    const keys = [KEY];
    const { ask, get } = setup({ keys });
    expect((await ask(`${VERSION}&w=320`)).status).toBe(200);
    expect((await ask(`${VERSION}&w=320`)).status).toBe(200);
    // The second came from the made copy.
    expect(get).toHaveBeenCalledTimes(1);
    keys[0] = "assets/its-successor.jpg";
    expect((await ask(`${VERSION}&w=320`)).status).toBe(404);
  });

  it("takes only the widths on the list", async () => {
    const { ask, get } = setup();
    for (const width of ["961", "0", "", "99999", "960&w=320"]) {
      expect((await ask(`${VERSION}&w=${width}`)).status, width).toBe(400);
    }
    expect(get).not.toHaveBeenCalled();
  });

  it("says a held copy is current without reading or resizing", async () => {
    const { ask, get } = setup();
    const res = await ask(`${VERSION}&w=640`, {
      headers: { ...WEBP.headers, "if-none-match": `${TAG}:w640:webp"` },
    });
    expect(res.status).toBe(304);
    expect(get).not.toHaveBeenCalled();
    // A copy of another width is not this one.
    const other = await ask(`${VERSION}&w=640`, {
      headers: { ...WEBP.headers, "if-none-match": `${TAG}:w320:webp"` },
    });
    expect(other.status).toBe(200);
  });

  it("answers HEAD with the headers alone", async () => {
    const { ask } = setup();
    const res = await ask(`${VERSION}&w=640`, { ...WEBP, method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe("5");
    expect(await res.text()).toBe("");
  });

  it("sends the original for a short while when the resize fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ask } = setup({ resizeFails: true });
    const res = await ask(`${VERSION}&w=640`);
    warn.mockRestore();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("original");
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(res.headers.get("ETag")).toBeNull();
  });

  it("keeps an SVG an isolated download, with a width or without", async () => {
    const { ask, transform } = setup({ contentType: "image/svg+xml" });
    const res = await ask(`${VERSION}&w=640`);
    expect(await res.text()).toBe("original");
    expect(res.headers.get("Content-Disposition")).toBe("attachment");
    expect(res.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(transform).not.toHaveBeenCalled();
  });

  it("answers the original, as before, when no width is named", async () => {
    const { ask, transform } = setup();
    const res = await ask(VERSION);
    expect(await res.text()).toBe("original");
    expect(res.headers.get("ETag")).toBe(`${TAG}"`);
    expect(res.headers.get("Vary")).toBeNull();
    expect(transform).not.toHaveBeenCalled();
  });
});

/**
 * M1 source isolation, G3: one page render reads one release.
 *
 * A page request is resolved to the active release and handed to that
 * release's Theme build, with a signed render context naming the release and
 * its ContentPublication. The Theme's content reads (`/_morph/content`) are
 * separate requests; they carry the context back, and are served from the
 * release it names even if a publish or rollback has made another one active
 * since (user decision, 2026-11-01). A new page request is resolved afresh.
 */
describe("a page render during a release change (G3)", () => {
  const SECRET = "g3-render-context-secret";
  const releases = [
    { id: "rel_1", contentPublicationId: "pub_1" },
    { id: "rel_2", contentPublicationId: "pub_2" },
  ];

  /**
   * A storefront whose active release the test switches, served end to end:
   * the Theme reads through the SDK's Start thin entry, and its reads are
   * answered by the same service, as on a real merchant host.
   */
  function storefront(options: { secret?: string } = {}) {
    const state = { active: 0, reads: [] as string[] };
    const base = resolverDeps();
    const scope = new AsyncLocalStorage<Request>();
    // The Theme reads twice while rendering one page; a publish lands between.
    const theme = async (request: Request) =>
      scope.run(request, async () => {
        const first = await startMorph.pages.get("/");
        state.active = 1;
        const second = await startMorph.pages.get("/");
        return Response.json({
          release: request.headers.get("x-morph-release-id"),
          headings: [first, second].map(
            (page) => (page["starter-hero"] as { heading: string }).heading,
          ),
        });
      });
    const service = new StorefrontProductionService({
      runtime: new ServiceBindingThemeRuntime(bound({ fetch: theme })),
      r2Bucket: r2(),
      renderContextSecret: options.secret,
      resolverDeps: servingHostDeps({
        ...base,
        releaseDal: {
          getActive: async () => ({
            ...(await base.releaseDal!.getActive("sf_1" as never))!,
            ...releases[state.active]!,
          }),
        },
      }),
      contentPorts: {
        getPublishedDocument: vi.fn(
          async (input: { publicationId: string }) => {
            state.reads.push(input.publicationId);
            return {
              sections: [
                {
                  id: "starter-hero",
                  enabled: true,
                  props: { heading: input.publicationId },
                },
              ],
            };
          },
        ),
      } as never,
    });
    return {
      state,
      service,
      /** Serves a page, with the Theme's content reads routed back to Core. */
      async page(path: string) {
        themeRequest.scope = scope;
        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
            service.handleRequest(new Request(input, init)),
          ),
        );
        try {
          return await service.handleRequest(req(path));
        } finally {
          vi.unstubAllGlobals();
          themeRequest.scope = null;
        }
      },
    };
  }

  /** The render context Core sends the Theme with a page request. */
  async function issuedContext(secret: string): Promise<string | null> {
    let captured: string | null = null;
    const capture = new StorefrontProductionService({
      runtime: new ServiceBindingThemeRuntime(
        bound({
          fetch: async (request: Request) => {
            captured = request.headers.get("x-morph-render-context");
            return new Response("ok");
          },
        }),
      ),
      r2Bucket: r2(),
      renderContextSecret: secret,
      resolverDeps: servingHostDeps(resolverDeps()),
    });
    await capture.handleRequest(req("/"));
    return captured;
  }

  it("keeps every content read of one render on the release its page was resolved to", async () => {
    const site = storefront({ secret: SECRET });

    const res = await site.page("/");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      release: "rel_1",
      headings: ["pub_1", "pub_1"],
    });
    expect(site.state.reads.length).toBeGreaterThan(0);
    expect(new Set(site.state.reads)).toEqual(new Set(["pub_1"]));
  });

  it("serves the new release from the next page request on", async () => {
    const site = storefront({ secret: SECRET });
    await site.page("/");
    site.state.reads.length = 0;

    const res = await site.page("/");

    expect(await res.json()).toEqual({
      release: "rel_2",
      headings: ["pub_2", "pub_2"],
    });
    expect(site.state.reads.length).toBeGreaterThan(0);
    expect(new Set(site.state.reads)).toEqual(new Set(["pub_2"]));
  });

  it("marks a pinned answer as one render's, never to be cached for other reads", async () => {
    const site = storefront({ secret: SECRET });
    const context = await issuedContext(SECRET);
    expect(context).toEqual(expect.any(String));
    site.state.active = 1;

    const res = await site.service.handleRequest(
      req("/_morph/content?path=/", {
        headers: { "x-morph-render-context": context! },
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      slots: { "starter-hero": { heading: "pub_1" } },
      hiddenSlots: [],
    });
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("Vary")).toBe("x-morph-render-context");
    expect(res.headers.get("ETag")).toContain("rel_1");
  });

  it("reads the active release when a read names no render, as a browser's navigation does", async () => {
    const site = storefront({ secret: SECRET });
    site.state.active = 1;

    const res = await site.service.handleRequest(req("/_morph/content?path=/"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      slots: { "starter-hero": { heading: "pub_2" } },
      hiddenSlots: [],
    });
    expect(res.headers.get("Cache-Control")).toBe(
      "public, max-age=60, must-revalidate",
    );
    expect(res.headers.get("Vary")).toBe("x-morph-render-context");
    expect(res.headers.get("ETag")).toContain("rel_2");
  });

  it("refuses a context signed with another secret without reading any content", async () => {
    const site = storefront({ secret: SECRET });
    const foreign = await issuedContext("another-secret");

    const res = await site.service.handleRequest(
      req("/_morph/content?path=/", {
        headers: { "x-morph-render-context": foreign! },
      }),
    );

    expect(res.status).toBe(409);
    expect(await res.text()).toContain("RENDER_CONTEXT_INVALID");
    expect(site.state.reads).toEqual([]);
  });

  it("refuses a malformed context without reading any content", async () => {
    const site = storefront({ secret: SECRET });

    const res = await site.service.handleRequest(
      req("/_morph/content?path=/", {
        headers: { "x-morph-render-context": "not-a-context" },
      }),
    );

    expect(res.status).toBe(409);
    expect(site.state.reads).toEqual([]);
  });

  it("refuses a context it cannot check, rather than reading the active release", async () => {
    const site = storefront();
    const context = await issuedContext(SECRET);

    const res = await site.service.handleRequest(
      req("/_morph/content?path=/", {
        headers: { "x-morph-render-context": context! },
      }),
    );

    expect(res.status).toBe(409);
    expect(site.state.reads).toEqual([]);
  });

  // Replaces the unpinned render this suite used to state: without a
  // secret, a deployed Theme is never run, so no render can straddle.
  it("without a signing secret, a service-binding render is refused with 503 RENDER_CONTEXT_UNCONFIGURED before the Theme runs", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const secret of [undefined, "", "   "]) {
        const site = storefront({ secret });
        site.state.reads.length = 0;

        const res = await site.page("/");

        expect(res.status, String(secret)).toBe(503);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(await res.text()).toBe(
          `RENDER_CONTEXT_UNCONFIGURED: ${THEME_RUNTIME_UNAVAILABLE_PUBLIC_MESSAGE}`,
        );
        // The Theme never ran: it reads content first, and nothing was read.
        expect(site.state.reads).toEqual([]);
        expect(site.state.active).toBe(0);
      }
      expect(error).toHaveBeenCalledWith(RENDER_CONTEXT_UNCONFIGURED_LOG_LABEL, {
        code: "RENDER_CONTEXT_UNCONFIGURED",
        runtime: "service-binding",
        storefrontId: "sf_1",
        hint: expect.any(String),
      });
    } finally {
      error.mockRestore();
    }
  });
});

/**
 * Fail closed without a render-context secret (same-zone fetch design,
 * owner decision 2026-11-28): a deployed Theme (service binding, dispatch
 * namespace) reads its content back through Core's public door, where only
 * the signed context pins one render to one release. Without a secret Core
 * answers 503 at the runtime boundary, before signing and before any Theme
 * code runs. Core's own endpoints, local development and the unavailable
 * runtime answer as they did.
 */
describe("a storefront with no render-context secret", () => {
  const quietly = async <T,>(run: () => Promise<T>): Promise<T> => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      return await run();
    } finally {
      error.mockRestore();
    }
  };

  const remoteRuntimes = () => {
    const theme = vi.fn(async () => new Response("rendered"));
    return {
      theme,
      runtimes: [
        new ServiceBindingThemeRuntime(bound({ fetch: theme })),
        new DispatchNamespaceThemeRuntime({ get: () => ({ fetch: theme }) }),
      ] as ThemeRuntime[],
    };
  };

  it.each(["service-binding", "dispatch-namespace"] as const)(
    "refuses a %s page render with a non-cacheable 503, and never calls the Theme",
    async (kind) => {
      const { theme, runtimes } = remoteRuntimes();
      const runtime = runtimes.find((candidate) => candidate.kind === kind)!;
      const service = new StorefrontProductionService({
        runtime,
        r2Bucket: r2(),
        resolverDeps: servingHostDeps(resolverDeps()),
      });

      for (const method of ["GET", "POST"]) {
        const res = await quietly(() =>
          service.handleRequest(req("/products/a", { method })),
        );
        expect(res.status).toBe(503);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(await res.text()).toMatch(/^RENDER_CONTEXT_UNCONFIGURED: /);
      }
      expect(theme).not.toHaveBeenCalled();
    },
  );

  it("logs fixed fields only, never a binding's value", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const service = new StorefrontProductionService({
        runtime: createThemeRuntime({
          THEME_WORKER: { fetch: async () => new Response("rendered") },
          BETTER_AUTH_SECRET: "   ",
          MORPH_SOME_VALUE: "do-not-log-this-value",
        }),
        r2Bucket: r2(),
        resolverDeps: servingHostDeps(resolverDeps()),
      });
      await service.handleRequest(req("/"));
      expect(error).toHaveBeenCalledOnce();
      const logged = JSON.stringify(error.mock.calls[0]);
      expect(logged).not.toContain("do-not-log-this-value");
      expect(error.mock.calls[0]![1]).toEqual({
        code: "RENDER_CONTEXT_UNCONFIGURED",
        runtime: "service-binding",
        storefrontId: "sf_1",
        hint: "Set THEME_PREVIEW_SECRET (or BETTER_AUTH_SECRET) as a Worker secret.",
      });
    } finally {
      error.mockRestore();
    }
  });

  it("renders through a remote runtime as before once a secret is set, with a signed context", async () => {
    const { theme, runtimes } = remoteRuntimes();
    for (const runtime of runtimes) {
      const service = new StorefrontProductionService({
        runtime,
        r2Bucket: r2(),
        resolverDeps: servingHostDeps(resolverDeps()),
        renderContextSecret: "a-secret",
      });
      const res = await service.handleRequest(req("/"));
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("rendered");
    }
    expect(theme).toHaveBeenCalledTimes(2);
    for (const [request] of theme.mock.calls as unknown as Array<[Request]>) {
      expect(request.headers.get("x-morph-render-context")).toEqual(
        expect.any(String),
      );
    }
  });

  it("keeps local development rendering, unpinned", async () => {
    const handle = vi.fn(async () => ({
      success: true as const,
      response: new Response("local"),
    }));
    const service = new StorefrontProductionService({
      runtime: { kind: "local-direct", handle } as ThemeRuntime,
      r2Bucket: r2(),
      resolverDeps: servingHostDeps(resolverDeps()),
    });

    const res = await service.handleRequest(req("/"));

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("local");
    expect(handle).toHaveBeenCalledWith(
      expect.objectContaining({ renderContext: undefined }),
    );
  });

  it("keeps the unavailable runtime's own 503", async () => {
    const res = await quietly(() =>
      new StorefrontProductionService({
        runtime: new UnavailableThemeRuntime(),
        r2Bucket: r2(),
        resolverDeps: servingHostDeps(resolverDeps()),
      }).handleRequest(req("/")),
    );
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("RENDER_CONTEXT_UNCONFIGURED");
  });

  it("still answers Core's own endpoints: content, catalog, client assets", async () => {
    const { theme, runtimes } = remoteRuntimes();
    const service = new StorefrontProductionService({
      runtime: runtimes[0]!,
      r2Bucket: r2(),
      resolverDeps: servingHostDeps(resolverDeps()),
      catalogHandler: async () => new Response("catalog"),
      contentPorts: {
        getPublishedDocument: async () => ({ sections: [] }),
      } as never,
    });

    const content = await service.handleRequest(req("/_morph/content?path=/"));
    expect(content.status).toBe(200);
    const catalog = await service.handleRequest(req("/api/store/products"));
    expect(await catalog.text()).toBe("catalog");
    const asset = await service.handleRequest(req("/assets/app-Bc12_3xY.js"));
    expect(asset.status).toBe(200);
    // A read naming a render context still cannot be checked, so it is 409.
    const pinned = await service.handleRequest(
      req("/_morph/content?path=/", {
        headers: { "x-morph-render-context": "anything" },
      }),
    );
    expect(pinned.status).toBe(409);
    expect(theme).not.toHaveBeenCalled();
  });

  it("still answers storefront auth, customer and order-transfer routes, which are Core's", async () => {
    const { theme, runtimes } = remoteRuntimes();
    const storefrontAuthHandler = vi.fn(async () => Response.json({ session: null }));
    const storefrontCustomerApiHandler = vi.fn(async () => Response.json({ customer: null }));
    const orderTransferConfirmationHandler = vi.fn(async () => Response.json({ ok: true }));
    for (const runtime of runtimes) {
      const service = new StorefrontProductionService({
        runtime,
        r2Bucket: r2(),
        resolverDeps: servingHostDeps(resolverDeps()),
        storefrontAuthHandler,
        storefrontCustomerApiHandler,
        orderTransferConfirmationHandler,
      });
      const auth = await service.handleRequest(req("/api/auth/get-session"));
      expect(auth.status, runtime.kind).toBe(200);
      expect(await auth.json()).toEqual({ session: null });
      const customer = await service.handleRequest(req("/api/store/customers/me"));
      expect(customer.status, runtime.kind).toBe(200);
      const transfer = await service.handleRequest(
        req("/api/store/orders/order_1/transfer/accept", { method: "POST" }),
      );
      expect(transfer.status, runtime.kind).toBe(200);
    }
    expect(storefrontAuthHandler).toHaveBeenCalledTimes(2);
    expect(storefrontCustomerApiHandler).toHaveBeenCalledTimes(2);
    expect(orderTransferConfirmationHandler).toHaveBeenCalledTimes(2);
    expect(theme).not.toHaveBeenCalled();
  });

  it("still serves published media, which branches before the runtime boundary", async () => {
    const { theme, runtimes } = remoteRuntimes();
    const key = "assets/11111111-1111-4111-8111-111111111111.png";
    for (const runtime of runtimes) {
      const service = new StorefrontProductionService({
        runtime,
        r2Bucket: {
          get: vi.fn(async () => ({
            body: "png",
            httpMetadata: { contentType: "image/png" },
          })),
        } as any,
        resolverDeps: servingHostDeps(resolverDeps()),
        mediaPorts: {
          listPublishedAssetKeys: async () =>
            new Map([["11111111-1111-4111-8111-111111111111", new Set([key])]]),
        },
      });
      const res = await service.handleRequest(
        req("/_storefront-media/11111111-1111-4111-8111-111111111111"),
      );
      expect(res.status, runtime.kind).toBe(200);
      expect(await res.text()).toBe("png");
    }
    expect(theme).not.toHaveBeenCalled();
  });
});

/**
 * The edge-cache bypass for `/_morph/content` (same-zone fetch design): a
 * Theme Worker's content reads now come through the zone's front door, so no
 * shared edge cache may keep an answer, pinned or not. Browsers keep the
 * `Cache-Control` they had.
 */
describe("the content endpoint and edge caches", () => {
  it("tells every CDN, Cloudflare's included, never to store a content answer", async () => {
    const service = new StorefrontProductionService({
      runtime: new UnavailableThemeRuntime(),
      r2Bucket: r2(),
      resolverDeps: servingHostDeps(resolverDeps()),
      contentPorts: {
        getPublishedDocument: async () => ({ sections: [] }),
      } as never,
    });

    for (const path of [
      "/_morph/content?path=/",
      "/_morph/content?path=/about",
    ]) {
      const res = await service.handleRequest(req(path));
      expect(res.status).toBe(200);
      expect(res.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
      expect(res.headers.get("CDN-Cache-Control")).toBe("no-store");
      expect(res.headers.get("Cache-Control")).toBe(
        "public, max-age=60, must-revalidate",
      );
    }
  });
});

describe("Theme Worker responses on the public storefront", () => {
  function serviceAnswering(answer: (request: Request) => Response) {
    const seen: Request[] = [];
    const handle = vi.fn(async ({ request }: { request: Request }) => {
      seen.push(request);
      return { success: true as const, response: answer(request) };
    });
    const service = new StorefrontProductionService({
      runtime: { kind: "local-direct", handle } as any,
      r2Bucket: r2(),
      resolverDeps: servingHostDeps(resolverDeps()),
    });
    return { service, handle, seen };
  }

  it("lets no Set-Cookie through under a platform credential's name", async () => {
    const platform = [
      "better-auth.session_token=planted; Path=/; HttpOnly",
      "__Secure-better-auth.session_token=planted; Path=/; Secure",
      "__Host-better-auth.session_data=planted; Path=/; Secure",
      "__Host-morph-staff=planted; Path=/; Secure",
      "__Host-morph-staffb-abc=planted; Path=/; Secure",
      "better-auth-dont_remember=planted; Path=/",
      "verify_access=planted; Path=/",
    ];
    const { service } = serviceAnswering(() => {
      const headers = new Headers({ "content-type": "text/html" });
      for (const value of platform) headers.append("set-cookie", value);
      return new Response("<p>", { headers });
    });

    const res = await service.handleRequest(req("/about"));

    // A site's own Better Auth keeps its cookies, apart from the platform's.
    expect(res.headers.getSetCookie()).toEqual([
      "theme.better-auth.session_token=planted; Path=/; HttpOnly",
      "__Secure-theme.better-auth.session_token=planted; Path=/; Secure",
      "__Host-theme.better-auth.session_data=planted; Path=/; Secure",
      "theme.better-auth-dont_remember=planted; Path=/",
    ]);
  });

  it("drops a nameless Set-Cookie whose value would come back under a platform name", async () => {
    const { service } = serviceAnswering(() => {
      const headers = new Headers({ "content-type": "text/html" });
      headers.append("set-cookie", "=better-auth.session_token=planted; Path=/");
      headers.append("set-cookie", " =better-auth.session_token=planted; Path=/");
      headers.append("set-cookie", "==better-auth.session_token=planted; Path=/");
      headers.append("set-cookie", "= =better-auth.session_token=planted; Path=/");
      // Whitespace is stripped as `\s`, not only SP and HTAB as browsers trim:
      // better-call trims names with String.prototype.trim, NBSP included.
      headers.append("set-cookie", "\u00a0=better-auth.session_token=planted; Path=/");
      headers.append("set-cookie", "=\u00a0=better-auth.session_token=planted; Path=/");
      headers.append("set-cookie", "=\t=better-auth.session_token=planted; Path=/");
      headers.append("set-cookie", "better-auth.session_token; Path=/");
      headers.append("set-cookie", "=theme_pref=1; Path=/");
      headers.append("set-cookie", "==theme_pref=1; Path=/");
      headers.append("set-cookie", "= =theme_pref=1; Path=/");
      return new Response("<p>", { headers });
    });

    const res = await service.handleRequest(req("/about"));

    expect(res.headers.getSetCookie()).toEqual([
      "=theme_pref=1; Path=/",
      "==theme_pref=1; Path=/",
      "= =theme_pref=1; Path=/",
    ]);
  });

  it("keeps a Theme's cookie off the CMS's own __Host- session name, site-wide Domain or not", async () => {
    // A storefront shares a site with the CMS (stg.example and
    // admin-stg.example): a Theme answering with either would put a session
    // cookie where the platform reads it.
    const { service } = serviceAnswering(() => {
      const headers = new Headers({ "content-type": "text/html" });
      headers.append(
        "set-cookie",
        "__Host-better-auth.session_token=x; Path=/; Secure; HttpOnly",
      );
      headers.append(
        "set-cookie",
        "__Secure-better-auth.session_token=y; Domain=showtrue.com.tw; Path=/; Secure",
      );
      headers.append("set-cookie", "cart=abc; Path=/; SameSite=Lax");
      return new Response("<p>", { headers });
    });

    const res = await service.handleRequest(req("/about"));

    expect(res.headers.getSetCookie()).toEqual([
      "__Host-theme.better-auth.session_token=x; Path=/; Secure; HttpOnly",
      "__Secure-theme.better-auth.session_token=y; Domain=showtrue.com.tw; Path=/; Secure",
      "cart=abc; Path=/; SameSite=Lax",
    ]);
  });

  it("keeps a Theme's own cookie", async () => {
    const { service } = serviceAnswering(
      () =>
        new Response("<p>", {
          headers: { "set-cookie": "cart=abc; Path=/; HttpOnly" },
        }),
    );

    const res = await service.handleRequest(req("/about"));

    expect(res.headers.getSetCookie()).toEqual(["cart=abc; Path=/; HttpOnly"]);
  });

  it("removes only the platform cookies from several, keeping the rest apart and in order", async () => {
    const { service } = serviceAnswering(() => {
      const headers = new Headers();
      headers.append("set-cookie", "cart=abc; Path=/");
      headers.append("set-cookie", "verify_access=planted; Path=/");
      headers.append("set-cookie", "theme_pref=dark; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT");
      headers.append("set-cookie", "__Host-morph-staff=planted; Secure");
      headers.append("set-cookie", "locale=en; Path=/");
      return new Response("<p>", { headers });
    });

    const res = await service.handleRequest(req("/about"));

    expect(res.headers.getSetCookie()).toEqual([
      "cart=abc; Path=/",
      "theme_pref=dark; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT",
      "locale=en; Path=/",
    ]);
  });

  it("leaves status, body and every other header as the Theme sent them", async () => {
    const { service } = serviceAnswering(
      () =>
        new Response("not here", {
          status: 404,
          statusText: "Not Found",
          headers: [
            ["content-type", "text/html; charset=utf-8"],
            ["cache-control", "private, max-age=30"],
            ["x-theme-trace", "t-1"],
            ["vary", "accept-language"],
            ["set-cookie", "verify_access=planted; Path=/"],
            ["set-cookie", "cart=abc; Path=/"],
          ],
        }),
    );

    const res = await service.handleRequest(req("/missing"));

    expect(res.status).toBe(404);
    expect(res.statusText).toBe("Not Found");
    expect(await res.text()).toBe("not here");
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("private, max-age=30");
    expect(res.headers.get("x-theme-trace")).toBe("t-1");
    expect(res.headers.get("vary")).toBe("accept-language");
    expect(res.headers.getSetCookie()).toEqual(["cart=abc; Path=/"]);
  });

  it("streams the body through without buffering it", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const { service } = serviceAnswering(
      () =>
        new Response(body, {
          headers: { "set-cookie": "verify_access=planted" },
        }),
    );

    // Resolves while the Theme's stream is still open: nothing waited for it.
    const res = await service.handleRequest(req("/stream"));
    expect(res.bodyUsed).toBe(false);
    expect(res.headers.getSetCookie()).toEqual([]);

    controller.enqueue(new TextEncoder().encode("first "));
    controller.enqueue(new TextEncoder().encode("second"));
    controller.close();
    expect(await res.text()).toBe("first second");
  });

  it("still isolates an SVG, and drops a platform cookie set with it", async () => {
    const { service } = serviceAnswering(
      () =>
        new Response("<svg/>", {
          headers: [
            ["content-type", "image/svg+xml"],
            ["set-cookie", "verify_access=planted"],
            ["set-cookie", "cart=abc"],
          ],
        }),
    );

    const res = await service.handleRequest(req("/icon"));

    expect(res.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.getSetCookie()).toEqual(["cart=abc"]);
    expect(await res.text()).toBe("<svg/>");
  });

  describe("caching", () => {
    const themeCaching: [string, string][] = [
      ["cache-control", "public, s-maxage=600, max-age=600"],
      ["cdn-cache-control", "max-age=600"],
      ["cloudflare-cdn-cache-control", "max-age=600"],
      ["surrogate-control", "max-age=600"],
    ];

    it.each(["GET", "HEAD"])(
      "answers a %s that sets a cookie with private, no-store, whatever the Theme set",
      async (method) => {
        const { service } = serviceAnswering(
          () =>
            new Response(method === "HEAD" ? null : "<p>page</p>", {
              headers: [
                ["content-type", "text/html; charset=utf-8"],
                ...themeCaching,
                ["etag", '"theme-etag"'],
                ["last-modified", "Wed, 25 Nov 2026 10:00:00 GMT"],
                ["set-cookie", "cart=abc; Path=/"],
              ],
            }),
        );

        const res = await service.handleRequest(req("/products/1", { method }));

        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("private, no-store");
        expect(res.headers.get("cdn-cache-control")).toBe("no-store");
        expect(res.headers.get("cloudflare-cdn-cache-control")).toBe("no-store");
        expect(res.headers.get("surrogate-control")).toBeNull();
        // Validators are harmless without a stored copy, and kept.
        expect(res.headers.get("etag")).toBe('"theme-etag"');
        expect(res.headers.get("last-modified")).toBe(
          "Wed, 25 Nov 2026 10:00:00 GMT",
        );
        expect(res.headers.getSetCookie()).toEqual(["cart=abc; Path=/"]);
        expect(await res.text()).toBe(method === "HEAD" ? "" : "<p>page</p>");
      },
    );

    it("keeps a Theme's own on its error answers too", async () => {
      const { service } = serviceAnswering(
        () =>
          new Response("down", {
            status: 503,
            headers: [["retry-after", "30"], ...themeCaching],
          }),
      );

      const res = await service.handleRequest(req("/"));

      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("30");
      expect(res.headers.get("cache-control")).toBe(themeCaching[0]![1]);
      expect(res.headers.get("cdn-cache-control")).toBe("no-store");
      expect(await res.text()).toBe("down");
    });

    it("sets private, no-store when the Theme sent no Cache-Control at all", async () => {
      const { service } = serviceAnswering(() => new Response("<p>"));

      const res = await service.handleRequest(req("/about"));

      expect(res.headers.get("cache-control")).toBe("private, no-store");
    });

    it("changes only headers on a streamed render, which stays unbuffered", async () => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      const { service } = serviceAnswering(
        () => new Response(body, { headers: themeCaching }),
      );

      // Resolves while the Theme's stream is still open.
      const res = await service.handleRequest(req("/stream"));
      expect(res.bodyUsed).toBe(false);
      expect(res.headers.get("cache-control")).toBe(themeCaching[0]![1]);
      expect(res.headers.get("cdn-cache-control")).toBe("no-store");

      controller.enqueue(new TextEncoder().encode("shell "));
      controller.enqueue(new TextEncoder().encode("suspense"));
      controller.close();
      expect(await res.text()).toBe("shell suspense");
    });

    it("keeps a declared hashed client asset publicly immutable, never reaching the Theme", async () => {
      const { service, handle } = serviceAnswering(
        () => new Response("theme", { headers: themeCaching }),
      );

      const res = await service.handleRequest(req("/assets/app-Bc12_3xY.js"));

      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(handle).not.toHaveBeenCalled();
    });
  });

  it("forwards the shopper's cookies to the Theme Worker unchanged", async () => {
    // Only the response direction is filtered; what the shopper sends, the
    // platform session included, reaches the runtime exactly as it arrived.
    const cookie =
      "better-auth.session_token=shopper; cart=abc; __Secure-better-auth.session_data=x";
    const { service, handle, seen } = serviceAnswering(
      () => new Response("<p>"),
    );

    await service.handleRequest(req("/account", { headers: { cookie } }));

    expect(handle).toHaveBeenCalledOnce();
    expect(seen[0]!.headers.get("cookie")).toBe(cookie);
  });

  it("strips Clear-Site-Data from Theme Worker responses on the public storefront", async () => {
    const { service } = serviceAnswering(
      () =>
        new Response("<p>ok</p>", {
          headers: {
            "content-type": "text/html",
            "clear-site-data": '"cookies", "storage"',
          },
        }),
    );

    const res = await service.handleRequest(req("/"));

    expect(res.status).toBe(200);
    expect(res.headers.get("clear-site-data")).toBeNull();
  });
});
