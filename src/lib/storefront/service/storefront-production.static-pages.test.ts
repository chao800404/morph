// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { StorefrontProductionService } from "./storefront-production.service";
import {
  servingHostDeps,
  type ServingHostParts,
} from "@/lib/test-utils/serving-host";
import { ServiceBindingThemeRuntime } from "./theme-runtimes";
import {
  EXPECTED_THEME_BUILD_HEADER,
  releaseWorkerMatchEnabled,
} from "./theme-worker-build-match";
import type { ThemeRuntime } from "./theme-runtime.types";

/**
 * Core serves a registered static page itself, from the active release's
 * immutable build artifact; the Theme Worker never sees the request.
 */

const HOST = "shop.example.com";
const PREFIX = "storefronts/sf_1/themes/th_1/builds/bld_1";
const HOME_HTML = "<!doctype html><h1>Home, release one</h1>";
const ABOUT_HTML = "<!doctype html><h1>About, release one</h1>";
const LANDING_HTML = "<!doctype html><h1>Landing, never registered</h1>";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const size = (text: string) => new TextEncoder().encode(text).byteLength;

function manifest(
  staticPages: unknown = [
    { path: "/", artifactPath: "runtime/client/index.html", sha256: sha(HOME_HTML) },
    {
      path: "/about",
      artifactPath: "runtime/client/about/index.html",
      sha256: sha(ABOUT_HTML),
    },
  ],
) {
  return {
    artifactEntry: "runtime/server/index.js",
    files: [
      {
        path: "runtime/client/index.html",
        sha256: sha(HOME_HTML),
        sizeBytes: size(HOME_HTML),
        contentType: "text/html",
      },
      {
        path: "runtime/client/about/index.html",
        sha256: sha(ABOUT_HTML),
        sizeBytes: size(ABOUT_HTML),
        contentType: "text/html",
      },
      {
        path: "runtime/client/landing/index.html",
        sha256: sha(LANDING_HTML),
        sizeBytes: size(LANDING_HTML),
        contentType: "text/html",
      },
      {
        path: "runtime/client/assets/app.js",
        sha256: "f".repeat(64),
        sizeBytes: size("export {};"),
        contentType: "application/javascript; charset=utf-8",
      },
    ],
    runtime: {
      kind: "cloudflare-worker",
      workerEntry: "runtime/server/index.js",
      clientAssetsDirectory: "runtime/client",
      ...(staticPages === null ? {} : { staticPages }),
    },
  };
}

function resolverDeps(manifestJson: unknown, releaseId = "rel_1"): ServingHostParts {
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
        id: releaseId,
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
        artifactPrefix: PREFIX,
        compilerId: "astro-native",
        sourceRevisionId: "rev_1",
        contentDependency: "dependent",
        contentPublicationId: "pub_1",
        manifestJson,
      }),
    },
  };
}

function r2(objects: Record<string, string> = {
  [`${PREFIX}/runtime/client/index.html`]: HOME_HTML,
  [`${PREFIX}/runtime/client/about/index.html`]: ABOUT_HTML,
  [`${PREFIX}/runtime/client/landing/index.html`]: LANDING_HTML,
  [`${PREFIX}/runtime/client/assets/app.js`]: "export {};",
}) {
  return {
    get: vi.fn(async (key: string) => {
      const body = objects[key];
      if (body === undefined) return null;
      return {
        body: null,
        size: size(body),
        httpEtag: '"r2-etag"',
        httpMetadata: {},
        arrayBuffer: async () => new TextEncoder().encode(body).buffer,
      };
    }),
  } as any;
}

function runtime() {
  return {
    kind: "local-direct",
    handle: vi.fn(async () => ({
      success: true as const,
      response: new Response("rendered by the Theme Worker", {
        headers: { "content-type": "text/html" },
      }),
    })),
  } as unknown as ThemeRuntime & { handle: ReturnType<typeof vi.fn> };
}

function service(
  options: {
    astroThemes?: boolean;
    manifestJson?: unknown;
    bucket?: ReturnType<typeof r2>;
    theme?: ReturnType<typeof runtime>;
    releaseId?: string;
  } = {},
) {
  const theme = options.theme ?? runtime();
  const bucket = options.bucket ?? r2();
  return {
    theme,
    bucket,
    service: new StorefrontProductionService({
      astroThemes: options.astroThemes,
      runtime: theme,
      r2Bucket: bucket,
      resolverDeps: servingHostDeps(
        resolverDeps(options.manifestJson ?? manifest(), options.releaseId),
      ),
    }),
  };
}

const req = (path: string, init?: RequestInit) =>
  new Request(`https://${HOST}${path}`, init);

describe("registered static pages on the production storefront", () => {
  // The RENDER_CONTEXT_UNCONFIGURED 503 sits at the runtime boundary, below
  // every Core-owned answer: a registered page is Core's, so it is served
  // with a deployed runtime and no render-context secret, and only a page
  // the Theme would render is refused.
  it("serves a registered page with a remote runtime and no render-context secret, refusing only what the Theme would render", async () => {
    const handle = vi.fn();
    const remote = { kind: "service-binding", handle } as unknown as ThemeRuntime;
    const core = new StorefrontProductionService({
      runtime: remote,
      r2Bucket: r2(),
      resolverDeps: servingHostDeps(resolverDeps(manifest())),
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const page = await core.handleRequest(req("/about"));
      expect(page.status).toBe(200);
      expect(await page.text()).toBe(ABOUT_HTML);

      const rendered = await core.handleRequest(req("/not-registered"));
      expect(rendered.status).toBe(503);
      expect(await rendered.text()).toMatch(/^RENDER_CONTEXT_UNCONFIGURED: /);
      expect(handle).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("serves the registered page's HTML from the active release's artifact, with release-bound caching", async () => {
    const { service: core, theme, bucket } = service();
    const response = await core.handleRequest(req("/"));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(HOME_HTML);
    expect(response.headers.get("content-type")).toMatch(/^text\/html/);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache",
    );
    expect(response.headers.get("etag")).toBe(`"ssg:rel_1:${sha(HOME_HTML)}"`);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(bucket.get).toHaveBeenCalledWith(`${PREFIX}/runtime/client/index.html`);
    expect(theme.handle).not.toHaveBeenCalled();
  });

  it("answers 304 only to the ETag of this release's bytes", async () => {
    const { service: core } = service();
    const etag = `"ssg:rel_1:${sha(HOME_HTML)}"`;
    const fresh = await core.handleRequest(req("/", { headers: { "if-none-match": etag } }));
    expect(fresh.status).toBe(304);
    expect(fresh.headers.get("etag")).toBe(etag);
    expect(fresh.headers.get("cache-control")).toBe(
      "private, no-cache",
    );

    // The same bytes under another release are another representation.
    const { service: other } = service({ releaseId: "rel_2" });
    const stale = await other.handleRequest(req("/", { headers: { "if-none-match": etag } }));
    expect(stale.status).toBe(200);
    expect(stale.headers.get("etag")).toBe(`"ssg:rel_2:${sha(HOME_HTML)}"`);
    expect(await stale.text()).toBe(HOME_HTML);
  });

  it.each(["/about", "/about/", "/about/index.html"])(
    "serves %s from the same registered page",
    async (path) => {
      const { service: core, theme } = service();
      const response = await core.handleRequest(req(path));
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(ABOUT_HTML);
      expect(response.headers.get("etag")).toBe(`"ssg:rel_1:${sha(ABOUT_HTML)}"`);
      expect(theme.handle).not.toHaveBeenCalled();
    },
  );

  it("answers HEAD with the headers and no body", async () => {
    const { service: core } = service();
    const response = await core.handleRequest(req("/about", { method: "HEAD" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe(`"ssg:rel_1:${sha(ABOUT_HTML)}"`);
    expect(await response.text()).toBe("");
  });

  it("fails a registered page whose HTML object is missing, never falling back to SSR", async () => {
    const theme = runtime();
    const { service: core } = service({
      theme,
      bucket: r2({ [`${PREFIX}/runtime/client/assets/app.js`]: "export {};" }),
    });
    const response = await core.handleRequest(req("/about"));
    expect(response.status).toBe(503);
    expect(await response.text()).toMatch(/^SSG_ARTIFACT_UNAVAILABLE/);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(theme.handle).not.toHaveBeenCalled();
  });

  it("fails a registered page whose stored object is not the size the build recorded", async () => {
    const theme = runtime();
    const { service: core } = service({
      theme,
      bucket: r2({
        [`${PREFIX}/runtime/client/about/index.html`]: `${ABOUT_HTML}<!-- appended -->`,
      }),
    });
    const response = await core.handleRequest(req("/about"));
    expect(response.status).toBe(503);
    expect(await response.text()).toMatch(/^SSG_ARTIFACT_UNAVAILABLE/);
    expect(theme.handle).not.toHaveBeenCalled();
  });

  // Intended: a release whose registration cannot be read cannot say which
  // pages are static, so every GET and HEAD of it fails, JS and CSS included.
  it("fails every page of a release whose registration is malformed, never falling back to SSR", async () => {
    const theme = runtime();
    const { service: core } = service({
      theme,
      manifestJson: manifest([
        {
          path: "/about",
          artifactPath: "runtime/client/about/index.html",
          sha256: sha("other bytes"),
        },
      ]),
    });
    for (const path of ["/about", "/account", "/assets/app.js"]) {
      const response = await core.handleRequest(req(path));
      expect(response.status).toBe(503);
      expect(await response.text()).toMatch(/^SSG_ARTIFACT_UNAVAILABLE/);
    }
    expect(theme.handle).not.toHaveBeenCalled();
  });

  it("fails a registered page when no artifact bucket is configured", async () => {
    const theme = runtime();
    const core = new StorefrontProductionService({
      runtime: theme,
      resolverDeps: servingHostDeps(resolverDeps(manifest())),
    });
    const response = await core.handleRequest(req("/"));
    expect(response.status).toBe(503);
    expect(theme.handle).not.toHaveBeenCalled();
  });

  it("leaves unregistered pages and non-read methods to the Theme Worker", async () => {
    const { service: core, theme } = service();
    expect(await (await core.handleRequest(req("/account"))).text()).toBe(
      "rendered by the Theme Worker",
    );
    expect(
      await (await core.handleRequest(req("/about", { method: "POST", body: "x" }))).text(),
    ).toBe("rendered by the Theme Worker");
    expect(theme.handle).toHaveBeenCalledTimes(2);
  });

  it("still serves declared client assets through the generic entry", async () => {
    const { service: core, theme } = service();
    const response = await core.handleRequest(req("/assets/app.js"));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("export {};");
    expect(theme.handle).not.toHaveBeenCalled();
  });

  it("answers 304 for weak and multi-tag If-None-Match on /about and /about/index.html, and refuses same-length tampered R2 HTML", async () => {
    const etag = `"ssg:rel_1:${sha(ABOUT_HTML)}"`;
    const { service: core } = service();
    for (const path of ["/about", "/about/index.html"]) {
      for (const header of [etag, `W/${etag}`, `"other", W/${etag}`]) {
        const res = await core.handleRequest(
          req(path, { headers: { "If-None-Match": header } }),
        );
        expect(res.status).toBe(304);
        expect(res.headers.get("etag")).toBe(etag);
        expect(res.headers.get("CDN-Cache-Control")).toBe("no-store");
        expect(res.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
      }
    }

    const tampered = ABOUT_HTML.replace("About", "Xbout");
    expect(size(tampered)).toBe(size(ABOUT_HTML));
    const corrupted = service({
      bucket: r2({
        [`${PREFIX}/runtime/client/about/index.html`]: tampered,
      }),
    });
    for (const init of [
      undefined,
      { method: "HEAD" },
      { headers: { "If-None-Match": etag } },
      { headers: { "If-None-Match": "*" } },
    ] satisfies Array<RequestInit | undefined>) {
      const res = await corrupted.service.handleRequest(req("/about", init));
      expect(res.status).toBe(503);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("CDN-Cache-Control")).toBe("no-store");
    }
    expect(corrupted.theme.handle).not.toHaveBeenCalled();
  });

  it("bypasses shared edge caches and marks personalized, auth, cart, preview and query requests private, no-store", async () => {
    const { service: core } = service();
    const anon = await core.handleRequest(req("/about"));
    expect(anon.status).toBe(200);
    expect(anon.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(anon.headers.get("CDN-Cache-Control")).toBe("no-store");
    expect(anon.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");

    for (const [path, headers] of [
      ["/about", { cookie: "session=member-a" }],
      ["/about", { authorization: "Bearer token-1" }],
      ["/about", { "x-morph-preview": "1" }],
      ["/about?cart=1", {}],
    ] as const) {
      const res = await core.handleRequest(req(path, { headers }));
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(res.headers.get("CDN-Cache-Control")).toBe("no-store");
      expect(res.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
    }
  });

  it("keeps the registered page private across anonymous, member A and member B visits", async () => {
    const { service: core, theme } = service();
    for (const cookie of [
      undefined,
      "session=member-a",
      "session=member-b",
      undefined,
    ]) {
      const res = await core.handleRequest(
        req("/about", cookie ? { headers: { cookie } } : undefined),
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(ABOUT_HTML);
      expect(res.headers.get("Cache-Control")).toBe(
        cookie ? "private, no-store" : "private, no-cache",
      );
      expect(res.headers.get("CDN-Cache-Control")).toBe("no-store");
      expect(res.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
      expect(res.headers.has("Set-Cookie")).toBe(false);
    }
    expect(theme.handle).not.toHaveBeenCalled();
  });

  it("isolates anonymous and member responses on the SSR account route", async () => {
    const theme = {
      kind: "local-direct",
      handle: vi.fn(async ({ request }: { request: Request }) => {
        const cookie = request.headers.get("cookie") ?? "anonymous";
        const body = `identity=${cookie}`;
        return {
          success: true as const,
          response: new Response(body, {
            headers: {
              "content-type": "text/html",
              "cache-control": "public, max-age=3600",
              "cdn-cache-control": "max-age=3600",
              "cloudflare-cdn-cache-control": "max-age=3600",
              ...(cookie === "anonymous"
                ? {}
                : { "set-cookie": `${cookie}; Path=/` }),
            },
          }),
        };
      }),
    } as unknown as ThemeRuntime & { handle: ReturnType<typeof vi.fn> };
    const { service: core } = service({ theme });

    for (const [cookie, expectedBody, expectSetCookie] of [
      [undefined, "identity=anonymous", false],
      ["session=member-a", "identity=session=member-a", true],
      ["session=member-b", "identity=session=member-b", true],
      [undefined, "identity=anonymous", false],
    ] as const) {
      const res = await core.handleRequest(
        req("/account", cookie ? { headers: { cookie } } : undefined),
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(expectedBody);
      // One shopper's page is kept by nobody; the anonymous one by the
      // browser alone, as its author asked.
      expect(res.headers.get("Cache-Control")).toBe(
        expectSetCookie ? "private, no-store" : "public, max-age=3600",
      );
      expect(res.headers.get("CDN-Cache-Control")).toBe("no-store");
      expect(res.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
      if (expectSetCookie) {
        expect(res.headers.get("Set-Cookie")).toContain(cookie!);
      }
    }
  });
});

describe("the generic asset entry and prerendered HTML", () => {
  it.each([
    ["an unregistered page's", "/landing/index.html"],
    ["the root", "/index.html"],
  ])("does not serve %s index.html directly", async (_, path) => {
    const { service: core, theme, bucket } = service({ manifestJson: manifest(null) });
    const response = await core.handleRequest(req(path));
    expect(await response.text()).toBe("rendered by the Theme Worker");
    expect(theme.handle).toHaveBeenCalledTimes(1);
    expect(bucket.get).not.toHaveBeenCalled();
  });

  it("hands an unregistered page's index.html to the Theme Worker in a release that registers others", async () => {
    const { service: core, theme, bucket } = service();
    const response = await core.handleRequest(req("/landing/index.html"));
    expect(await response.text()).toBe("rendered by the Theme Worker");
    expect(theme.handle).toHaveBeenCalledTimes(1);
    expect(bucket.get).not.toHaveBeenCalled();
  });

  it.each([["sitemap.xml", "application/xml"], ["verify.html", "text/html"]])(
    "keeps SSR asset dispatch unchanged for %s", async (name, contentType) => {
      const base = manifest([]);
      const path = "runtime/client/" + name;
      const body = "<verification/>";
      const {service: core, theme} = service({
        bucket: r2({[`${PREFIX}/${path}`]: body}),
        manifestJson: {...base, files:[...base.files, {path, contentType, sha256:sha(body), sizeBytes:size(body)}]},
      });
      expect(await (await core.handleRequest(req("/" + name))).text()).toBe(body);
      expect(theme.handle).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["sitemap.xml", "application/xml"],
    ["rss.xml", "application/rss+xml; charset=utf-8"],
    ["feeds/news.xml", "text/xml"],
    ["atom.xml", "application/atom+xml"],
  ])(
    "serves %s from Core alongside registered SSG pages",
    async (name, contentType) => {
      const base = manifest();
      const path = "runtime/client/" + name;
      const body = "<feed>published</feed>";
      const { service: core, theme } = service({
        manifestJson: {
          ...base,
          compilerId: "tanstack-start-native",
          files: [
            ...base.files,
            { path, contentType, sha256: sha(body), sizeBytes: size(body) },
          ],
        },
        bucket: r2({ [`${PREFIX}/${path}`]: body }),
      });
      const response = await core.handleRequest(req("/" + name));
      expect(response.status).toBe(200);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("cache-control")).toBe("private, no-cache");
      const head = await core.handleRequest(
        req("/" + name, { method: "HEAD" }),
      );
      expect(head.status).toBe(200);
      expect(head.body).toBeNull();
      expect(theme.handle).not.toHaveBeenCalled();
      expect(response.headers.get("content-type")?.split(";")[0]).toBe(
        contentType.split(";")[0],
      );
      expect(await response.text()).toBe(body);
    },
  );

  it("serves the SSG sitemap with build match enabled and no Worker asset fallback", async () => {
    const releaseWorkerMatch = releaseWorkerMatchEnabled({
      ENVIRONMENT: "staging",
      MORPH_RELEASE_WORKER_MATCH: "1",
    });
    expect(releaseWorkerMatch).toBe(true);
    const workerFetch = vi.fn(
      async (_request: Request) => new Response("No route", { status: 404 }),
    );
    const base = manifest();
    const path = "runtime/client/sitemap.xml";
    const body = "<urlset/>";
    const core = new StorefrontProductionService({
      runtime: new ServiceBindingThemeRuntime(
        () => ({ ok: true, binding: { fetch: workerFetch } }),
        { releaseWorkerMatch },
      ),
      resolverDeps: servingHostDeps(resolverDeps({
        ...base,
        compilerId: "tanstack-start-native",
        files: [
          ...base.files,
          {
            path,
            contentType: "application/xml",
            sha256: sha(body),
            sizeBytes: size(body),
          },
        ],
      })),
      r2Bucket: r2({ [`${PREFIX}/${path}`]: body }),
      renderContextSecret: "test-only-render-context",
    });

    // A real miss reaches the Worker with the release's build identity.
    expect((await core.handleRequest(req("/missing.xml"))).status).toBe(404);
    expect(
      workerFetch.mock.calls[0]?.[0].headers.get(EXPECTED_THEME_BUILD_HEADER),
    ).toBe("bld_1");
    const response = await core.handleRequest(req("/sitemap.xml"));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(body);
    expect(workerFetch).toHaveBeenCalledTimes(1);
  });

  it("serves only verified public HTML on a mixed release", async () => {
    const base = manifest();
    const path = "runtime/client/google1234.html";
    const body = "verification";
    const manifestJson = {
      ...base,
      compilerId: "tanstack-start-native",
      runtime: {
        ...base.runtime,
        publicHtml: [path],
        nativeProof: { html: [{ path, source: "public" }] },
      },
      files: [...base.files, { path, sha256:sha(body), sizeBytes:size(body), contentType:"text/html" }],
    };
    const {service: core, theme} = service({manifestJson, bucket:r2({[`${PREFIX}/${path}`]:body})});
    const res = await core.handleRequest(req("/google1234.html"));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(body);
    expect(theme.handle).not.toHaveBeenCalled();
    const unverified = service({manifestJson:{...manifestJson,runtime:{...manifestJson.runtime,publicHtml:[]}}});
    await unverified.service.handleRequest(req("/google1234.html"));
    expect(unverified.theme.handle).toHaveBeenCalled();
  });

  it("never serves unverified .html/.htm files or HTML/XHTML payloads from tryServeClientAsset", async () => {
    const base = manifest();
    const customManifest = {
      ...base,
      files: [
        ...base.files,
        {
          path: "runtime/client/promo.html",
          sha256: sha("<h1>promo</h1>"),
          sizeBytes: size("<h1>promo</h1>"),
          contentType: "text/html",
        },
        {
          path: "runtime/client/_shell.html",
          sha256: sha("<html>shell</html>"),
          sizeBytes: size("<html>shell</html>"),
          contentType: "text/html",
        },
        {
          path: "runtime/client/nested/doc.htm",
          sha256: sha("<html>doc</html>"),
          sizeBytes: size("<html>doc</html>"),
          contentType: "text/html",
        },
        {
          path: "runtime/client/doc-payload",
          sha256: sha("<html>payload</html>"),
          sizeBytes: size("<html>payload</html>"),
          contentType: "text/html; charset=utf-8",
        },
        {
          path: "runtime/client/xhtml.xml",
          sha256: sha("<html/>"),
          sizeBytes: size("<html/>"),
          contentType: "Application/XHTML+XML; charset=UTF-8",
        },
        {
          path: "runtime/client/xhtml-payload",
          sha256: sha("<html/>"),
          sizeBytes: size("<html/>"),
          contentType: "application/xhtml+xml",
        },
      ],
    };
    const { service: core, theme, bucket } = service({ manifestJson: customManifest });
    for (const path of [
      "/promo.html",
      "/_shell.html",
      "/nested/doc.htm",
      "/doc-payload",
      "/xhtml-payload",
      "/xhtml.xml",
    ]) {
      const response = await core.handleRequest(req(path));
      expect(await response.text()).toBe("rendered by the Theme Worker");
    }
    expect(theme.handle).toHaveBeenCalledTimes(6);
    expect(bucket.get).not.toHaveBeenCalled();
  });

  it("returns /about, /about/ and /about/index.html to the Theme Worker when switched from SSG back to SSR", async () => {
    const ssg = service();
    for (const path of ["/about", "/about/", "/about/index.html"]) {
      const res = await ssg.service.handleRequest(req(path));
      expect(await res.text()).toBe(ABOUT_HTML);
    }
    expect(ssg.theme.handle).not.toHaveBeenCalled();

    const ssr = service({ manifestJson: manifest([]), releaseId: "rel_ssr" });
    for (const path of ["/about", "/about/", "/about/index.html"]) {
      const res = await ssr.service.handleRequest(req(path));
      expect(await res.text()).toBe("rendered by the Theme Worker");
    }
    expect(ssr.theme.handle).toHaveBeenCalledTimes(3);
  });
});

describe("asset-only Astro releases", () => {
  function staticSite() {
    const base = manifest();
    return {
      buildId: "bld_1",
      themeId: "th_1",
      storefrontId: "sf_1",
      sourceRevisionId: "rev_1",
      compilerId: "astro-native",
      artifactEntry: "runtime/client/index.html",
      runtime: {
        kind: "static",
        clientAssetsDirectory: "runtime/client",
        staticPages: base.runtime.staticPages,
      },
      files: [
        ...base.files.slice(0, 2),
        {
          path: "runtime/client/assets/app.js",
          sha256: sha("export {};"),
          sizeBytes: size("export {};"),
          contentType: "application/javascript",
        },
      ],
    };
  }

  it("closes the Worker fallback on misses, disabled sites and unsafe methods", async () => {
    for (const [path, method, enabled, status] of [
      ["/missing", "GET", true, 404],
      ["/", "POST", true, 405],
      ["/", "GET", false, 503],
      ["/landing/index.html", "GET", true, 404],
    ] as const) {
      const api = service({ astroThemes: enabled, manifestJson: staticSite() });
      const response = await api.service.handleRequest(req(path, { method }));
      expect(response.status).toBe(status);
      expect(api.theme.handle).not.toHaveBeenCalled();
    }
  });

  it("verifies the object even on HEAD and revalidation", async () => {
    for (const method of ["GET", "HEAD"]) {
      const api = service({
        astroThemes: true,
        manifestJson: staticSite(),
        bucket: r2({
          [PREFIX + "/runtime/client/index.html"]: HOME_HTML.replace(
            "one",
            "two",
          ),
        }),
      });
      const response = await api.service.handleRequest(
        req("/", { method, headers: { "If-None-Match": "*" } }),
      );
      expect(response.status).toBe(503);
      expect(api.theme.handle).not.toHaveBeenCalled();
    }
  });

  it("revalidates release-scoped assets and HTML and bypasses shared caches", async () => {
    const api = service({ astroThemes: true, manifestJson: staticSite() });
    for (const path of ["/about/index.html", "/assets/app.js"]) {
      const response = await api.service.handleRequest(req(path));
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).not.toContain("immutable");
      expect(response.headers.get("CDN-Cache-Control")).toBe("no-store");
      const tag = response.headers.get("etag");
      expect(tag).toBeTruthy();
      const conditional = await api.service.handleRequest(
        req(path, {
          headers: { "If-None-Match": '"other", W/' + tag },
        }),
      );
      expect(conditional.status).toBe(304);
      const head = await api.service.handleRequest(
        req(path, { method: "HEAD", headers: { cookie: "cart=1" } }),
      );
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
      expect(head.headers.get("Cache-Control")).toBe("private, no-store");
    }
    expect(api.theme.handle).not.toHaveBeenCalled();
  });
});

describe("native SPA document routing", () => {
  const artifactPath = "runtime/client/_shell.html";
  const shell = "<html>author shell</html>";
  function setup(routes: string[], body = shell, releaseId = "rel_1") {
    const m = manifest([
      {
        path: "/_shell.html",
        artifactPath,
        sha256: sha(shell),
        spaRoutes: routes,
      },
    ]);
    const manifestJson = {
      ...m,
      compilerId: "tanstack-start-native",
      files: [
        {
          ...m.files[0]!,
          path: artifactPath,
          sha256: sha(shell),
          sizeBytes: size(shell),
        },
      ],
    };
    return service({
      manifestJson,
      releaseId,
      bucket: r2({ [`${PREFIX}/${artifactPath}`]: body }),
    });
  }
  it("keeps an offline shell scoped to its file across release changes and rollback", async () => {
    const { service: a, theme } = setup([]);
    const { service: b } = setup([], shell, "rel_2");
    const url = "/_shell.html";
    const first = await a.handleRequest(req(url));
    expect(first.status).toBe(200);
    expect(await first.text()).toBe(shell);
    expect(theme.handle).not.toHaveBeenCalled();
    const etag = first.headers.get("etag");
    expect(etag).toBe(`"ssg:rel_1:${sha(shell)}"`);
    const conditional = () => req(url, { headers: { "if-none-match": etag! } });
    const changed = await b.handleRequest(conditional());
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).toBe(`"ssg:rel_2:${sha(shell)}"`);
    expect(await changed.text()).toBe(shell);
    expect((await a.handleRequest(conditional())).status).toBe(304);
    for (const path of ["/", "/faq", "/api/search", "/missing"]) {
      const response = await a.handleRequest(
        req(path, { headers: { accept: "text/html" } }),
      );
      expect(await response.text()).toBe("rendered by the Theme Worker");
    }
    expect(theme.handle).toHaveBeenCalledTimes(4);
  });

  it("serves a verified document on direct visit and reload and preserves server requests", async () => {
    const { service: core, theme } = setup(["/", "/deep/path"]);
    for (const path of ["/", "/deep/path", "/deep/path/?utm=example"]) {
      const response = await core.handleRequest(
        req(path, { headers: { accept: "text/html" } }),
      );
      expect(await response.text()).toBe(shell);
    }
    expect(theme.handle).not.toHaveBeenCalled();
    for (const request of [
      req("/_serverFn/id", { method: "POST" }),
      req("/deep/path", { headers: { accept: "application/json" } }),
      req("/deep/path", { headers: { accept: "text/html;q=0" } }),
      req("/deep/path", {
        headers: { accept: "text/html", "sec-fetch-mode": "cors" },
      }),
      req("/api/unknown", { headers: { accept: "text/html" } }),
    ])
      expect(await (await core.handleRequest(request)).text()).toBe(
        "rendered by the Theme Worker",
      );
  });
  it("never falls through on a corrupt shell or an invalid route list", async () => {
    for (const { service: core, theme } of [
      setup(["/"], "bad"),
      setup(["/", "/../unsafe"]),
    ]) {
      expect(
        (
          await core.handleRequest(
            req("/", { headers: { accept: "text/html" } }),
          )
        ).status,
      ).toBe(503);
      expect(theme.handle).not.toHaveBeenCalled();
    }
  });
});

describe("reserved Core API namespace", () => {
  it.each([
    "/__morph/api/v1/unknown",
    "/%5f_morph/api/v1/unknown",
    "//__morph/api/v1/unknown",
  ])("keeps %s away from Theme code", async (path) => {
    const { service: core, theme, bucket } = service({});
    const response = await core.handleRequest(
      new Request("https://" + HOST + path),
    );
    expect(response.status).toBe(404);
    expect(theme.handle).not.toHaveBeenCalled();
    expect(bucket.get).not.toHaveBeenCalled();
  });
});

it("retires a root service worker the release has none for", async () => {
  const { service: core } = service();
  const response = await core.handleRequest(
    new Request("https://" + HOST + "/sw.js", {
      headers: { "Service-Worker": "script" },
    }),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("javascript");
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.text()).toContain("registration.unregister()");
});

it.each(["/100%25ab", "/x%3Fy"])(
  "preserves non-platform Theme requests for %s",
  async (path) => {
    const { service: core, theme } = service();
    const res = await core.handleRequest(new Request("https://" + HOST + path));
    expect(res.status).toBe(200);
    expect(theme.handle).toHaveBeenCalledOnce();
  },
);
it("prevents a Theme script from expanding its service worker scope", async () => {
  const { service: core, theme } = service();
  theme.handle.mockResolvedValueOnce({
    success: true,
    response: new Response("script", {
      headers: { "Service-Worker-Allowed": "/" },
    }),
  });
  const response = await core.handleRequest(
    new Request("https://" + HOST + "/scripts/sw.js"),
  );
  expect(response.status).toBe(200);
  expect(response.headers.has("Service-Worker-Allowed")).toBe(false);
});

it("guards release prefixes before serving assets or rendering the Theme", async () => {
  const deps = resolverDeps(manifest(null));
  const active = await deps.releaseDal!.getActive("sf_1");
  const releaseDal = {
    getActive: async () => ({
      ...active!,
      metadata: { staffPaths: ["/member"] },
    }),
  };
  const theme = runtime(),
    bucket = r2();
  const core = new StorefrontProductionService({
    runtime: theme,
    r2Bucket: bucket,
    resolverDeps: servingHostDeps({ ...deps, releaseDal }),
  });
  for (const path of [
    "/member",
    "/%6dember/a",
    "//member/a.js",
    "/member%2Fprivate.png",
  ]) {
    const res = await core.handleRequest(req(path));
    expect(res.status).toBe(401);
  }
  const page = await core.handleRequest(
    req("/member", { headers: { "sec-fetch-mode": "navigate" } }),
  );
  expect(page.status).toBe(303);
  expect(page.headers.get("location")).toContain("/__morph/staff-auth/begin?");
  expect(theme.handle).not.toHaveBeenCalled();
  expect(bucket.get).not.toHaveBeenCalled();
  expect((await core.handleRequest(req("/membership"))).status).toBe(200);
});

it("does not serve the retirement script for a normal resource or non-GET", async () => {
  const { service: core } = service();
  const res = await core.handleRequest(
    req("/ordinary", { headers: { "Service-Worker": "not-script" } }),
  );
  expect(await res.text()).toBe("rendered by the Theme Worker");
  const post = await core.handleRequest(
    req("/sw.js", { method: "POST", headers: { "Service-Worker": "script" } }),
  );
  expect(await post.text()).not.toContain("registration.unregister");
});

/**
 * A page subdomain (`storefront_domains.route_path`): `member.example.com/x`
 * is the Theme's `/member/x`. The rule is `resolveSubdomainMapping`; these
 * are its effects on the published request path, with the real resolver.
 */
describe("a page on its own subdomain", () => {
  const SUB = "member.example.com";
  const MEMBER_HTML = "<!doctype html><h1>Member home</h1>";
  const LOGO = "png bytes";
  const MEMBER_PAGE = {
    path: "/member",
    artifactPath: "runtime/client/member/index.html",
    sha256: sha(MEMBER_HTML),
  };
  const HOME_PAGE = {
    path: "/",
    artifactPath: "runtime/client/index.html",
    sha256: sha(HOME_HTML),
  };
  const memberFiles = [
    {
      path: "runtime/client/member/index.html",
      sha256: sha(MEMBER_HTML),
      sizeBytes: size(MEMBER_HTML),
      contentType: "text/html",
    },
    {
      path: "runtime/client/member/logo.png",
      sha256: sha(LOGO),
      sizeBytes: size(LOGO),
      contentType: "image/png",
    },
  ];

  function mappedManifest(staticPages: unknown = null) {
    const base = manifest(staticPages);
    return { ...base, files: [...base.files, ...memberFiles] };
  }

  /** An asset-only Astro release with a prerendered `/member`. */
  function staticAstroManifest() {
    const base = manifest();
    return {
      buildId: "bld_1",
      themeId: "th_1",
      storefrontId: "sf_1",
      sourceRevisionId: "rev_1",
      compilerId: "astro-native",
      artifactEntry: "runtime/client/index.html",
      runtime: {
        kind: "static",
        clientAssetsDirectory: "runtime/client",
        staticPages: [HOME_PAGE, MEMBER_PAGE],
      },
      files: [
        base.files[0]!,
        ...memberFiles,
        {
          path: "runtime/client/assets/app.js",
          sha256: sha("export {};"),
          sizeBytes: size("export {};"),
          contentType: "application/javascript",
        },
      ],
    };
  }

  type Mapping = {
    hostname: string;
    routePath: string;
    routeState?: "ok" | "missing" | "unverified";
  };

  function mapped(
    options: {
      manifestJson?: unknown;
      mappings?: Mapping[];
      /** Whether the domain port can list mappings at all. */
      listing?: boolean;
      staffPaths?: string[];
      verifyStaff?: unknown;
      astroThemes?: boolean;
      catalogHandler?: unknown;
      primaryHostname?: string | null;
      routeManifestJson?: string | null;
    } = {},
  ) {
    const mappings = options.mappings ?? [{ hostname: SUB, routePath: "/member" }];
    const base = resolverDeps(options.manifestJson ?? mappedManifest());
    const listServedRouteMappings = vi.fn(async () => mappings);
    const findByHostname = vi.fn(async (hostname: string) => {
      if (hostname === HOST) {
        return {
          id: "dom_1",
          storefrontId: "sf_1",
          hostname,
          status: "active",
          routePath: null,
        };
      }
      const mapping = mappings.find((entry) => entry.hostname === hostname);
      return mapping
        ? {
            id: "dom_2",
            storefrontId: "sf_1",
            hostname,
            status: "active",
            routePath: mapping.routePath,
            ...(mapping.routeState ? { routeState: mapping.routeState } : {}),
          }
        : null;
    });
    const releaseDal = options.staffPaths
      ? {
          getActive: async () => ({
            ...(await base.releaseDal!.getActive("sf_1"))!,
            metadata: { staffPaths: options.staffPaths },
          }),
        }
      : base.releaseDal;
    const theme = runtime();
    const bucket = r2({
      [`${PREFIX}/runtime/client/index.html`]: HOME_HTML,
      [`${PREFIX}/runtime/client/member/index.html`]: MEMBER_HTML,
      [`${PREFIX}/runtime/client/member/logo.png`]: LOGO,
      [`${PREFIX}/runtime/client/assets/app.js`]: "export {};",
    });
    const core = new StorefrontProductionService({
      astroThemes: options.astroThemes,
      runtime: theme,
      r2Bucket: bucket,
      verifyStaff: options.verifyStaff as never,
      catalogHandler: options.catalogHandler as never,
      resolverDeps: servingHostDeps({
        ...base,
        storefrontDalRef:
          options.primaryHostname !== undefined
            ? {
                findActive: async () => ({
                  id: "sf_1",
                  status: "published",
                  domain: options.primaryHostname,
                }),
              }
            : base.storefrontDalRef,
        buildDal:
          options.routeManifestJson !== undefined
            ? {
                getBuildById: async (id: string) => ({
                  ...(await base.buildDal!.getBuildById(id))!,
                  routeManifestJson: options.routeManifestJson,
                }),
              }
            : base.buildDal,
        releaseDal,
        domainDal:
          options.listing === false
            ? { findByHostname }
            : { findByHostname, listServedRouteMappings },
      }),
    });
    return { core, theme, bucket };
  }

  const on = (host: string, path: string, init?: RequestInit) =>
    new Request(`https://${host}${path}`, init);

  /** What the Theme was last asked for: host, path and query. */
  function asked(theme: ReturnType<typeof runtime>) {
    const { request } = theme.handle.mock.calls.at(-1)![0] as {
      request: Request;
    };
    const url = new URL(request.url);
    return { request, target: url.host + url.pathname + url.search };
  }

  it("serves the mapped page's subtree at the subdomain's root, query kept, from the resolved domain row alone", async () => {
    const { core, theme } = mapped();

    const nested = await core.handleRequest(on(SUB, "/profile?tab=1&q=a%20b"));
    expect(nested.status).toBe(200);
    expect(asked(theme).target).toBe(`${SUB}/member/profile?tab=1&q=a%20b`);

    await core.handleRequest(on(SUB, "/"));
    expect(asked(theme).target).toBe(`${SUB}/member`);

    await core.handleRequest(
      on(SUB, "/form?step=2", {
        method: "POST",
        body: "a=1",
        headers: { "content-type": "application/x-www-form-urlencoded" },
      }),
    );
    const post = asked(theme);
    expect(post.target).toBe(`${SUB}/member/form?step=2`);
    expect(post.request.method).toBe("POST");
    expect(await post.request.text()).toBe("a=1");

    expect(theme.handle).toHaveBeenCalledTimes(3);
  });

  it("serves a registered static page of the mapped subtree from Core, never the Theme", async () => {
    const { core, theme } = mapped({
      manifestJson: mappedManifest([HOME_PAGE, MEMBER_PAGE]),
    });
    const res = await core.handleRequest(on(SUB, "/"));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(MEMBER_HTML);
    expect(theme.handle).not.toHaveBeenCalled();
  });

  it("301s a prefixed path on the subdomain back to the bare one, for GET and HEAD only", async () => {
    const { core, theme } = mapped();
    for (const [method, path, location] of [
      ["GET", "/member/profile?x=1&y=%2F", `https://${SUB}/profile?x=1&y=%2F`],
      ["HEAD", "/member/profile?x=1", `https://${SUB}/profile?x=1`],
      ["GET", "/member", `https://${SUB}/`],
      ["GET", "/member/?x=1", `https://${SUB}/?x=1`],
    ] as const) {
      const res = await core.handleRequest(on(SUB, path, { method }));
      expect(res.status, `${method} ${path}`).toBe(301);
      expect(res.headers.get("location")).toBe(location);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe("");
    }
    expect(theme.handle).not.toHaveBeenCalled();

    // A write is served where the 301 would have led: it cannot be replayed.
    await core.handleRequest(on(SUB, "/member/profile", { method: "POST" }));
    expect(asked(theme).target).toBe(`${SUB}/member/profile`);
  });

  it("301s the mapped route and its subtree from another host of the store to the subdomain", async () => {
    const { core, theme } = mapped();
    for (const [method, path, location] of [
      ["GET", "/member/profile?x=1", `https://${SUB}/profile?x=1`],
      ["HEAD", "/member", `https://${SUB}/`],
      ["GET", "/member/", `https://${SUB}/`],
    ] as const) {
      const res = await core.handleRequest(on(HOST, path, { method }));
      expect(res.status, `${method} ${path}`).toBe(301);
      expect(res.headers.get("location")).toBe(location);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(theme.handle).not.toHaveBeenCalled();

    // Not the mapped route, and not a redirectable method: served as before.
    expect((await core.handleRequest(on(HOST, "/membership?x=1"))).status).toBe(200);
    expect(asked(theme).target).toBe(`${HOST}/membership?x=1`);
    expect(
      (await core.handleRequest(on(HOST, "/member/profile", { method: "POST" })))
        .status,
    ).toBe(200);
    expect(asked(theme).target).toBe(`${HOST}/member/profile`);
  });

  it("leaves Core's own paths alone on a subdomain: never rewritten, redirected or answered by the Theme", async () => {
    const catalogHandler = vi.fn(async () => new Response("catalog"));
    const { core, theme } = mapped({ catalogHandler });
    const media = "/_storefront-media/11111111-1111-4111-8111-111111111111";

    for (const host of [SUB, HOST]) {
      const catalog = await core.handleRequest(on(host, "/api/store/products?q=1"));
      expect(await catalog.text()).toBe("catalog");
      expect(catalogHandler).toHaveBeenLastCalledWith(
        expect.objectContaining({ url: `https://${host}/api/store/products?q=1` }),
        expect.objectContaining({ hostname: host, storefrontId: "sf_1" }),
      );

      const content = await core.handleRequest(on(host, "/_morph/content?path=/"));
      expect(await content.text()).toBe("Storefront content is not configured.");

      const published = await core.handleRequest(on(host, media));
      expect(await published.text()).toBe("Storefront media is not configured.");

      const auth = await core.handleRequest(on(host, "/api/auth/get-session"));
      expect(await auth.text()).toBe("Storefront authentication unavailable.");

      const platform = await core.handleRequest(
        on(host, "/__morph/api/v1/auth/viewer"),
      );
      // Core's own refusal of a bare request (no grant, no same-origin
      // proof): the point is who answered.
      expect([401, 403]).toContain(platform.status);
      expect(platform.headers.has("location")).toBe(false);
    }
    expect(theme.handle).not.toHaveBeenCalled();
  });

  it("judges a staff path by the rewritten path, so a subdomain cannot reach a protected page unverified", async () => {
    const verifyStaff = vi.fn(async () => ({ credentialId: "cred_1" }));
    const { core, theme, bucket } = mapped({
      staffPaths: ["/member/staff"],
      verifyStaff,
    });

    // `/staff` on the subdomain is the Theme's `/member/staff`.
    for (const path of ["/staff", "/staff/reports?x=1", "/%73taff", "/staff.json"]) {
      const res = await core.handleRequest(on(SUB, path));
      expect(res.status, path).toBe(401);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
    }
    const post = await core.handleRequest(on(SUB, "/staff", { method: "POST" }));
    expect(post.status).toBe(401);
    // The prefixed spelling is not redirected for a write; still guarded.
    const prefixed = await core.handleRequest(
      on(SUB, "/member/staff", { method: "POST" }),
    );
    expect(prefixed.status).toBe(401);
    expect(theme.handle).not.toHaveBeenCalled();
    expect(bucket.get).not.toHaveBeenCalled();
    expect(verifyStaff).not.toHaveBeenCalled();

    // The sign-in returns to the address the visitor asked for, on this host.
    const navigation = await core.handleRequest(
      on(SUB, "/staff/reports?x=1", { headers: { "sec-fetch-mode": "navigate" } }),
    );
    expect(navigation.status).toBe(303);
    const begin = new URL(navigation.headers.get("location")!);
    expect(begin.origin + begin.pathname).toBe(
      `https://${SUB}/__morph/staff-auth/begin`,
    );
    expect(begin.searchParams.get("return")).toBe("/staff/reports?x=1");

    // A verified grant for this host reaches the rewritten page, privately.
    const allowed = await core.handleRequest(
      on(SUB, "/staff/reports?x=1", {
        headers: { cookie: "__Host-morph-staff=grant-token" },
      }),
    );
    expect(allowed.status).toBe(200);
    expect(verifyStaff).toHaveBeenCalledWith("grant-token", "sf_1", SUB);
    expect(asked(theme).target).toBe(`${SUB}/member/staff/reports?x=1`);
    expect(allowed.headers.get("cache-control")).toBe("private, no-store");

    // The rest of the subtree is public, and needs no grant.
    verifyStaff.mockClear();
    expect((await core.handleRequest(on(SUB, "/profile"))).status).toBe(200);
    expect(asked(theme).target).toBe(`${SUB}/member/profile`);
    expect(verifyStaff).not.toHaveBeenCalled();
  });

  it("guards a wholly protected mapped subtree at the subdomain's root, files included", async () => {
    const { core, theme, bucket } = mapped({ staffPaths: ["/member"] });
    for (const path of ["/", "/profile", "/logo.png", "/member/logo.png"]) {
      expect((await core.handleRequest(on(SUB, path))).status, path).toBe(401);
    }
    expect(theme.handle).not.toHaveBeenCalled();
    expect(bucket.get).not.toHaveBeenCalled();
    // A file outside the protected subtree is still the store's public file.
    expect((await core.handleRequest(on(SUB, "/assets/app.js"))).status).toBe(200);
  });

  it("serves the release's files where they are: a root file unprefixed, a subtree file with or without the prefix", async () => {
    const { core, theme, bucket } = mapped();

    // `/assets/app.js` is the store's file on every host (an exact hit).
    const root = await core.handleRequest(on(SUB, "/assets/app.js?v=1"));
    expect(root.status).toBe(200);
    expect(bucket.get).toHaveBeenLastCalledWith(
      `${PREFIX}/runtime/client/assets/app.js`,
    );

    // A file of the mapped subtree: at the subdomain's root through the
    // rewrite, and at its full path directly, with no redirect hop.
    const bare = await core.handleRequest(on(SUB, "/logo.png"));
    expect(bare.status).toBe(200);
    expect(bucket.get).toHaveBeenLastCalledWith(
      `${PREFIX}/runtime/client/member/logo.png`,
    );
    const prefixed = await core.handleRequest(on(SUB, "/member/logo.png"));
    expect(prefixed.status).toBe(200);
    expect(prefixed.headers.has("location")).toBe(false);

    // The main host keeps serving the same file where the pages link it.
    const main = await core.handleRequest(on(HOST, "/member/logo.png"));
    expect(main.status).toBe(200);
    expect(main.headers.has("location")).toBe(false);
    expect(theme.handle).not.toHaveBeenCalled();
  });

  it("applies the same rule to an asset-only Astro release", async () => {
    const { core, theme } = mapped({
      astroThemes: true,
      manifestJson: staticAstroManifest(),
    });
    const home = await core.handleRequest(on(SUB, "/"));
    expect(home.status).toBe(200);
    expect(await home.text()).toBe(MEMBER_HTML);
    expect((await core.handleRequest(on(SUB, "/assets/app.js"))).status).toBe(200);
    expect((await core.handleRequest(on(SUB, "/logo.png"))).status).toBe(200);
    expect((await core.handleRequest(on(SUB, "/missing"))).status).toBe(404);

    const back = await core.handleRequest(on(SUB, "/member/index.html"));
    expect(back.status).toBe(301);
    expect(back.headers.get("location")).toBe(`https://${SUB}/index.html`);
    expect(await (await core.handleRequest(on(SUB, "/index.html"))).text()).toBe(
      MEMBER_HTML,
    );

    const main = await core.handleRequest(on(HOST, "/member"));
    expect(main.status).toBe(301);
    expect(main.headers.get("location")).toBe(`https://${SUB}/`);
    expect(await (await core.handleRequest(on(HOST, "/"))).text()).toBe(HOME_HTML);
    expect(theme.handle).not.toHaveBeenCalled();
  });

  it("changes nothing for a store with no page subdomain", async () => {
    for (const options of [{ mappings: [] }, { listing: false }]) {
      const { core, theme } = mapped(options);
      const res = await core.handleRequest(on(HOST, "/member/profile?x=1"));
      expect(res.status).toBe(200);
      expect(res.headers.has("location")).toBe(false);
      expect(asked(theme).target).toBe(`${HOST}/member/profile?x=1`);
    }
  });

  it("ignores a route path that could never be mapped, serving the host as an ordinary one", async () => {
    const { core, theme } = mapped({
      mappings: [{ hostname: SUB, routePath: "/api" }],
    });
    expect((await core.handleRequest(on(SUB, "/profile"))).status).toBe(200);
    expect(asked(theme).target).toBe(`${SUB}/profile`);
    expect((await core.handleRequest(on(HOST, "/api/x"))).status).toBe(200);
    expect(asked(theme).target).toBe(`${HOST}/api/x`);
  });

  it("never applies mappings to a host that is not the store's, a preview host included", async () => {
    const { core, theme } = mapped();
    for (const host of [
      `pv-${"0".repeat(32)}.preview.morph.example`,
      "other.example.com",
    ]) {
      const res = await core.handleRequest(on(host, "/member/profile"));
      expect(res.status).toBe(404);
      expect(res.headers.has("location")).toBe(false);
    }
    expect(theme.handle).not.toHaveBeenCalled();
  });

  it("fails closed with 404 on a subdomain whose route_state is missing, while keeping Core paths reachable", async () => {
    const { core, theme } = mapped({
      mappings: [{ hostname: SUB, routePath: "/member", routeState: "missing" }],
    });

    for (const path of ["/", "/profile", "/member", "/assets/app.js"]) {
      const res = await core.handleRequest(on(SUB, path));
      expect(res.status, path).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.has("location")).toBe(false);
    }
    expect(theme.handle).not.toHaveBeenCalled();

    // Platform paths on the subdomain remain Core-owned even when route_state is missing.
    const platform = await core.handleRequest(on(SUB, "/__morph/api/v1/auth/viewer"));
    expect([401, 403]).toContain(platform.status);
    expect(platform.headers.has("location")).toBe(false);
  });

  it("keeps serving a subdomain whose route_state is unverified", async () => {
    const { core, theme } = mapped({
      mappings: [{ hostname: SUB, routePath: "/member", routeState: "unverified" }],
    });

    const res = await core.handleRequest(on(SUB, "/profile"));
    expect(res.status).toBe(200);
    expect(asked(theme).target).toBe(`${SUB}/member/profile`);
  });

  it("rule 7: 302s main-site paths on a subdomain to the primary host, keeping query string, while rewriting mapped routes and unknown paths", async () => {
    const routeManifestJson = JSON.stringify({
      schema: "morph.route-manifest.v1",
      framework: "tanstack-start",
      status: "ok",
      pages: [
        { path: "/", routeId: "/", dynamic: false },
        { path: "/products", routeId: "/products", dynamic: false },
        { path: "/products/$slug", routeId: "/products/$slug", dynamic: true },
        { path: "/member", routeId: "/member", dynamic: false },
        { path: "/member/profile", routeId: "/member/profile", dynamic: false },
      ],
    });
    const { core, theme } = mapped({
      primaryHostname: HOST,
      routeManifestJson,
    });

    for (const [method, path, expectedLocation] of [
      ["GET", "/products?sort=asc", `https://${HOST}/products?sort=asc`],
      ["HEAD", "/products/red-tee?v=2", `https://${HOST}/products/red-tee?v=2`],
    ] as const) {
      const res = await core.handleRequest(on(SUB, path, { method }));
      expect(res.status, `${method} ${path}`).toBe(302);
      expect(res.headers.get("location")).toBe(expectedLocation);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(theme.handle).not.toHaveBeenCalled();

    // Mapped route still rewrites to Theme.
    const profile = await core.handleRequest(on(SUB, "/profile"));
    expect(profile.status).toBe(200);
    expect(asked(theme).target).toBe(`${SUB}/member/profile`);

    // Unknown path falls back to Rule 5 (rewrite, Theme renders 404).
    const unknown = await core.handleRequest(on(SUB, "/no-such-page"));
    expect(unknown.status).toBe(200);
    expect(asked(theme).target).toBe(`${SUB}/member/no-such-page`);

    // POST is never redirected by Rule 7.
    const post = await core.handleRequest(on(SUB, "/products", { method: "POST" }));
    expect(post.status).toBe(200);
    expect(asked(theme).target).toBe(`${SUB}/member/products`);
  });

  it("rule 7 never redirects platform paths or the release's own asset files on a subdomain", async () => {
    const catalogHandler = vi.fn(async () => new Response("catalog"));
    // Even with a root catch-all `/$` in the route manifest, platform paths and
    // declared client assets must never be 302'd to the primary host.
    const routeManifestJson = JSON.stringify({
      schema: "morph.route-manifest.v1",
      framework: "tanstack-start",
      status: "ok",
      pages: [
        { path: "/", routeId: "/", dynamic: false },
        { path: "/$", routeId: "/$", dynamic: true },
        { path: "/member", routeId: "/member", dynamic: false },
      ],
    });
    const { core, theme } = mapped({
      catalogHandler,
      primaryHostname: HOST,
      routeManifestJson,
    });
    const media = "/_storefront-media/11111111-1111-4111-8111-111111111111";

    const platform = await core.handleRequest(on(SUB, "/__morph/api/v1/auth/viewer"));
    expect([401, 403]).toContain(platform.status);
    expect(platform.headers.has("location")).toBe(false);

    const morphContent = await core.handleRequest(on(SUB, "/_morph/content?path=/"));
    expect(morphContent.status).not.toBe(302);
    expect(morphContent.headers.has("location")).toBe(false);

    const apiCatalog = await core.handleRequest(on(SUB, "/api/store/products?q=1"));
    expect(apiCatalog.status).toBe(200);
    expect(await apiCatalog.text()).toBe("catalog");
    expect(apiCatalog.headers.has("location")).toBe(false);

    const apiAuth = await core.handleRequest(on(SUB, "/api/auth/get-session"));
    expect(apiAuth.status).not.toBe(302);
    expect(apiAuth.headers.has("location")).toBe(false);

    const publishedMedia = await core.handleRequest(on(SUB, media));
    expect(publishedMedia.status).not.toBe(302);
    expect(publishedMedia.headers.has("location")).toBe(false);

    // Release's own declared asset files are served directly, never redirected.
    for (const assetPath of ["/assets/app.js", "/member/logo.png", "/logo.png"]) {
      const asset = await core.handleRequest(on(SUB, assetPath));
      expect(asset.status, assetPath).toBe(200);
      expect(asset.headers.has("location"), assetPath).toBe(false);
    }
    expect(theme.handle).not.toHaveBeenCalled();
  });

  it("rule 7 does not redirect a subtree client asset even when a single-segment root route matches it but the rewritten path does not", async () => {
    // `/$file` matches `/logo.png` and `/other.txt`, but does NOT match
    // `/member/logo.png`. Without the `isDeclaredClientFile(rewrittenCandidate)`
    // guard, `/logo.png` would 302 to the primary host instead of serving
    // `runtime/client/member/logo.png`.
    const routeManifestJson = JSON.stringify({
      schema: "morph.route-manifest.v1",
      framework: "tanstack-start",
      status: "ok",
      pages: [
        { path: "/", routeId: "/", dynamic: false },
        { path: "/$file", routeId: "/$file", dynamic: true },
        { path: "/member", routeId: "/member", dynamic: false },
      ],
    });
    const { core, theme } = mapped({
      primaryHostname: HOST,
      routeManifestJson,
    });

    const asset = await core.handleRequest(on(SUB, "/logo.png"));
    expect(asset.status).toBe(200);
    expect(asset.headers.has("location")).toBe(false);

    // A non-asset path matching `/$file` still 302s to the primary host.
    const nonAsset = await core.handleRequest(on(SUB, "/other.txt"));
    expect(nonAsset.status).toBe(302);
    expect(nonAsset.headers.get("location")).toBe(`https://${HOST}/other.txt`);
    expect(theme.handle).not.toHaveBeenCalled();
  });

  it("rule 7 does not weaken the staff protected-path guard on a mapped subdomain", async () => {
    const routeManifestJson = JSON.stringify({
      schema: "morph.route-manifest.v1",
      framework: "tanstack-start",
      status: "ok",
      pages: [
        { path: "/", routeId: "/", dynamic: false },
        { path: "/staff", routeId: "/staff", dynamic: false },
        { path: "/member", routeId: "/member", dynamic: false },
        { path: "/member/staff", routeId: "/member/staff", dynamic: false },
      ],
    });
    const { core, theme } = mapped({
      primaryHostname: HOST,
      routeManifestJson,
      staffPaths: ["/member/staff"],
    });

    const unauth = await core.handleRequest(on(SUB, "/staff"));
    expect(unauth.status).toBe(401);
    expect(unauth.headers.has("location")).toBe(false);
    expect(theme.handle).not.toHaveBeenCalled();
  });
});
