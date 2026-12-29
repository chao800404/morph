// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { answerSealedContentRead } from "../compiler/theme-prerender-content";
import { normalizeRoutePath } from "../theme-template-routes";
import {
  ASTRO_PRERENDER_SHIM_MARKER,
  NATIVE_PRERENDER_FONTS_PATH,
  astroArtifactLeaks,
  astroBuildIntegrationSource,
  astroPrerenderRecordsFailure,
  astroPrerenderWorkspaceFiles,
  astroRouteRegistry,
  buildPrerenderFontsManifest,
  parseAstroFontsResolverModule,
  tryReadLocalBuildFont,
} from "./astro-native-prerender";

const NONCE = "a".repeat(32);
const ndjson = (...records: object[]) =>
  records.map((record) => `${JSON.stringify(record)}\n`).join("");

describe("Astro prerender content keys", () => {
  it("are Core's: one key with or without a trailing slash, never one for two paths", () => {
    expect(normalizeRoutePath("/about/")).toBe("/about");
    expect(normalizeRoutePath("/about")).toBe("/about");
    expect(normalizeRoutePath("/")).toBe("/");
    expect(normalizeRoutePath("")).toBe("/");
    const paths = [
      "/",
      "/about",
      "/abou",
      "/about/team",
      "/aboutteam",
      `/${encodeURIComponent("關於")}`,
      `/${encodeURIComponent("關於")}/team`,
      "/products/a",
      "/products/a-b",
      "/%2F",
    ];
    const keys = paths.map(normalizeRoutePath);
    expect(new Set(keys).size).toBe(paths.length);
  });

  it("come from src/pages file names, as URL paths", () => {
    const registry = astroRouteRegistry([
      { path: "src/pages/index.astro" },
      { path: "src/pages/about.astro" },
      { path: "src/pages/blog/index.md" },
      { path: "src/pages/blog/[slug].astro" },
      { path: "src/pages/docs/[...rest].astro" },
      { path: "src/pages/關於.astro" },
      { path: "src/pages/_draft.astro" },
      { path: "src/pages/_parts/card.astro" },
      { path: "src/pages/feed.xml.ts" },
      { path: "src/components/Hero.astro" },
      { path: "src/pages/notes.txt" },
    ]);
    expect(
      registry.routes.map((route) => [route.path, route.dynamic]),
    ).toEqual([
      ["/", false],
      ["/about", false],
      ["/blog", false],
      ["/blog/[slug]", true],
      ["/docs/[...rest]", true],
      [`/${encodeURIComponent("關於")}`, false],
      ["/feed.xml", false],
    ]);
  });

  it("mark a .js or .ts file as an endpoint, and leave every page record as it was", () => {
    const registry = astroRouteRegistry([
      { path: "src/pages/index.astro" },
      { path: "src/pages/blog/index.md" },
      { path: "src/pages/feed.xml.ts" },
      { path: "src/pages/api/ping.js" },
    ]);
    expect(
      registry.routes.map((route) => [route.path, route.isEndpoint]),
    ).toEqual([
      ["/", undefined],
      ["/blog", undefined],
      ["/feed.xml", true],
      ["/api/ping", true],
    ]);
    // Not `isServerOnly`: that decides what a build prerenders.
    expect(registry.routes.some((route) => route.isServerOnly)).toBe(false);
    expect(Object.keys(registry.routes[0]!)).not.toContain("isEndpoint");
  });
});

describe("Astro prerender workspace files", () => {
  it("keeps the default static project's Node prerenderer only for the supplied adapter", () => {
    const files = astroPrerenderWorkspaceFiles({
      themeConfigPath: "astro.config.mjs",
      nonce: NONCE,
    });
    const wrapper = files.find((file) => file.path === ".morph/astro.build.config.mjs")!;
    expect(wrapper.content).toContain('own.adapter === undefined');
    expect(wrapper.content).toContain('"prerenderEnvironment":"node"');
  });

  it("builds Pages Functions with Astro's native static renderer and no Workers adapter", () => {
    const files = astroPrerenderWorkspaceFiles({
      themeConfigPath: "astro.config.mjs",
      nativeStatic: true,
      nonce: NONCE,
    });
    const source = files.find((f) => f.path === ".morph/astro.build.config.mjs")!.content;
    expect(source).not.toContain('import("@astrojs/cloudflare")');
    expect(source).toContain("ASTRO_STATIC_OUTPUT_REQUIRED");
    expect(source).toContain("const adapterlessStatic = true");
    expect(source).toContain("nativeStatic: true");
  });

  it("keeps output: static only for verified adapterless all-static candidates without redirects", () => {
    const files = astroPrerenderWorkspaceFiles({
      themeConfigPath: "astro.config.mjs",
      nonce: NONCE,
      allowStaticAdapterless: true,
    });
    const wrapper = files.find((file) => file.path === ".morph/astro.build.config.mjs")!;
    expect(wrapper.content).toContain("const adapterlessStatic = true && adapterless && !hasRedirects;");
    expect(wrapper.content).toContain('output: adapterlessStatic ? "static" : "server"');
    const integration = files.find((file) => file.path === ".morph/astro-build-integration.mjs")!;
    expect(integration.content).toContain("static-adapterless.json");
    expect(integration.content).toContain("ASTRO_ADAPTER_REQUIRED");
  });

  it("keeps morphPrerenderFetch strict against external origins even when image.domains is set", () => {
    const source = astroBuildIntegrationSource({ nonce: NONCE, testFaults: {} });
    expect(source).toContain('if (url.origin !== CONTENT_ORIGIN || url.pathname !== "/_morph/content")');
    expect(source).not.toContain("image.domains");
    expect(source).toContain("is not allowed while prerendering");
  });
  it("are refused without a usable nonce", () => {
    expect(() =>
      astroPrerenderWorkspaceFiles({
        themeConfigPath: "astro.config.mjs",
        nonce: "short",
      }),
    ).toThrow("ASTRO_PRERENDER_NONCE_INVALID");
  });

  it("have every defence on unless a test switches one off", () => {
    const source = astroBuildIntegrationSource({ nonce: NONCE, testFaults: {} });
    expect(source).toContain("const FAIL_FAST = true;");
    expect(source).toContain("const CONTENT_SERVER_FAULT = null;");
    expect(source).toContain(
      'const ENTRY = "@astrojs/cloudflare/entrypoints/server";',
    );
    expect(source).toContain('const NODE_ENTRY = "astro/entrypoints/prerender";');
    expect(source).toContain("const entry = prerenderEveryRoute ? NODE_ENTRY : ENTRY;");
    // Core's key and the shared answer, by their own source.
    expect(source).toContain(normalizeRoutePath.toString());
    expect(source).toContain(answerSealedContentRead.toString());
  });
});

describe("astroPrerenderRecordsFailure", () => {
  const done = { nonce: NONCE, done: true };
  const outputs = (files: Record<string, string>) =>
    new Map(Object.entries(files));

  it("passes a build whose every prerendered page has its stamp", async () => {
    expect(
      (await astroPrerenderRecordsFailure(
        outputs({
          ".morph/prerender-pages.ndjson": ndjson(
            { nonce: NONCE, path: "/" },
            { nonce: NONCE, path: "/plain" },
            done,
          ),
          ".morph/prerender-stamped.ndjson": ndjson(
            { nonce: NONCE, path: "/", reads: 1, failures: 0 },
            { nonce: NONCE, path: "/plain", reads: 0, failures: 0 },
          ),
        }),
        NONCE,
      )),
    ).toBeNull();
  });

  it("passes a build that prerendered nothing, once it says it is done", async () => {
    expect(
      (await astroPrerenderRecordsFailure(
        outputs({ ".morph/prerender-pages.ndjson": ndjson(done) }),
        NONCE,
      )),
    ).toBeNull();
  });

  it("refuses a torn record", async () => {
    expect(
      (await astroPrerenderRecordsFailure(
        outputs({
          ".morph/prerender-pages.ndjson": ndjson(done),
          ".morph/prerender-refused-reads.ndjson": '{"nonce":',
        }),
        NONCE,
      ))?.code,
    ).toBe("NATIVE_PRERENDER_RECORD_INVALID");
  });

  it("refuses a stamp that does not say how many reads failed", async () => {
    expect(
      (await astroPrerenderRecordsFailure(
        outputs({
          ".morph/prerender-pages.ndjson": ndjson(
            { nonce: NONCE, path: "/" },
            done,
          ),
          ".morph/prerender-stamped.ndjson": ndjson({
            nonce: NONCE,
            path: "/",
            reads: 1,
          }),
        }),
        NONCE,
      ))?.code,
    ).toBe("NATIVE_PRERENDER_CONTENT_READ_FAILED");
  });
});

describe("astroArtifactLeaks", () => {
  it("finds the wrapper, the prerender bundle and Morph's records in dist", () => {
    expect(
      astroArtifactLeaks(
        new Map([
          ["dist/server/entry.mjs", "export default {}"],
          ["dist/server/chunks/a.mjs", `const m = "${ASTRO_PRERENDER_SHIM_MARKER}";`],
          ["dist/server/.prerender/entry.mjs", ""],
          ["dist/client/.morph/prerender-stamped.ndjson", ""],
          ["dist/client/.morph/prerender-fonts.json", ""],
          [".morph/prerender-stamped.ndjson", ""],
        ]),
      ),
    ).toEqual([
      "dist/server/chunks/a.mjs (prerender wrapper)",
      "dist/server/.prerender/entry.mjs (prerender bundle)",
      "dist/client/.morph/prerender-stamped.ndjson (Morph record)",
      "dist/client/.morph/prerender-fonts.json (Morph record)",
    ]);
  });
});

describe("local build-generated font reading during Astro prerendering", () => {
  const resolverModule = (
    address: Record<string, unknown> | null,
    urls: readonly string[],
  ) => `import { RemoteRuntimeFontFileUrlResolver } from "file:///astro/remote.js";
const __ASTRO_FONTS_SERVER_ADDRESS__ = ${JSON.stringify(address)};
export const runtimeFontFileUrlResolver = new RemoteRuntimeFontFileUrlResolver({
  urls: new Set(${JSON.stringify(urls)}),
  address: __ASTRO_FONTS_SERVER_ADDRESS__,
});`;

  it("parses Astro's emitted resolver module and refuses malformed declarations", () => {
    expect(
      parseAstroFontsResolverModule(
        resolverModule({ address: "::", family: "IPv6", port: 41057 }, [
          "/_astro/fonts/abc123.ttf",
        ]),
      ),
    ).toEqual({
      origin: "http://[::]:41057",
      urls: ["/_astro/fonts/abc123.ttf"],
    });
    expect(
      parseAstroFontsResolverModule(
        resolverModule({ address: "127.0.0.1", family: "IPv4", port: 41058 }, [
          "/_astro/fonts/abc123.woff2",
        ]),
      ),
    ).toEqual({
      origin: "http://127.0.0.1:41058",
      urls: ["/_astro/fonts/abc123.woff2"],
    });
    expect(
      parseAstroFontsResolverModule(
        resolverModule(null, ["/_astro/fonts/abc123.woff"]),
      ),
    ).toEqual({ origin: null, urls: ["/_astro/fonts/abc123.woff"] });
    expect(parseAstroFontsResolverModule("export const foo = 1;")).toBeNull();
    expect(
      parseAstroFontsResolverModule(
        resolverModule({ address: "::", family: "IPv6", port: 99999 }, [
          "/_astro/fonts/abc123.ttf",
        ]),
      ),
    ).toBeNull();
  });

  function setupFontWorkspace(
    address: Record<string, unknown> | null,
    options: {
      base?: string;
      buildAssets?: string;
      urls?: readonly string[];
      manifestOverride?: (manifest: Record<string, unknown>) => Record<string, unknown>;
    } = {},
  ) {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "morph-font-test-")));
    const clientOutDir = path.join(tmp, "dist/client");
    const buildAssets = options.buildAssets ?? "_astro";
    const fontsDir = path.join(clientOutDir, buildAssets, "fonts");
    fs.mkdirSync(fontsDir, { recursive: true });
    fs.mkdirSync(path.join(tmp, ".morph"), { recursive: true });
    const fontBytes = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]);
    fs.writeFileSync(path.join(fontsDir, "sample.ttf"), fontBytes);
    fs.writeFileSync(path.join(fontsDir, "sample.woff2"), fontBytes);
    fs.writeFileSync(path.join(fontsDir, "sample.woff"), fontBytes);
    fs.writeFileSync(path.join(fontsDir, "sample.otf"), fontBytes);
    fs.writeFileSync(path.join(fontsDir, "sample.eot"), fontBytes);
    fs.writeFileSync(path.join(fontsDir, "secret.json"), "{}");
    fs.writeFileSync(path.join(tmp, "package.json"), "{}");
    const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "morph-font-outside-")));
    const outsideFont = path.join(outsideDir, "escape.ttf");
    fs.writeFileSync(outsideFont, fontBytes);
    fs.symlinkSync(outsideFont, path.join(fontsDir, "escape.ttf"));

    const urls = options.urls ?? [
      "/_astro/fonts/sample.ttf",
      "/_astro/fonts/sample.woff2",
      "/_astro/fonts/sample.woff",
      "/_astro/fonts/sample.otf",
      "/_astro/fonts/sample.eot",
      "/_astro/fonts/escape.ttf",
      "/_astro/fonts/secret.json",
    ];
    const manifest = buildPrerenderFontsManifest({
      code: resolverModule(address, urls),
      nonce: NONCE,
      workspaceRoot: tmp,
      clientOutDir,
      base: options.base ?? "/",
      buildAssets,
      path,
    });
    const finalManifest =
      manifest && options.manifestOverride
        ? options.manifestOverride(manifest as Record<string, unknown>)
        : manifest;
    if (finalManifest) {
      fs.writeFileSync(
        path.join(tmp, NATIVE_PRERENDER_FONTS_PATH),
        JSON.stringify(finalManifest),
      );
    }
    return {
      tmp,
      outsideDir,
      fontsDir,
      fontBytes,
      cleanup: () => {
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.rmSync(outsideDir, { recursive: true, force: true });
      },
    };
  }

  it("reads only verified local font files emitted by this build with exact MIME types and HEAD support", async () => {
    const ws = setupFontWorkspace({ address: "::", family: "IPv6", port: 41057 });
    try {
      const mimes: readonly [string, string][] = [
        ["ttf", "font/ttf"],
        ["woff2", "font/woff2"],
        ["woff", "font/woff"],
        ["otf", "font/otf"],
        ["eot", "font/eot"],
      ];
      for (const [ext, expectedMime] of mimes) {
        const target = `http://[::]:41057/_astro/fonts/sample.${ext}`;
        const getRes = tryReadLocalBuildFont({
          request: new Request(target),
          url: new URL(target),
          requestOrigin: "http://127.0.0.1:4321",
          workspaceRoot: ws.tmp,
          manifestFile: NATIVE_PRERENDER_FONTS_PATH,
          nonce: NONCE,
          fs,
          path,
        });
        expect(getRes, ext).not.toBeNull();
        expect(getRes!.status).toBe(200);
        expect(getRes!.headers.get("content-type")).toBe(expectedMime);
        expect(getRes!.headers.get("content-length")).toBe(String(ws.fontBytes.byteLength));
        expect(new Uint8Array(await getRes!.arrayBuffer())).toEqual(ws.fontBytes);

        const headRes = tryReadLocalBuildFont({
          request: new Request(target, { method: "HEAD" }),
          url: new URL(target),
          requestOrigin: "http://127.0.0.1:4321",
          workspaceRoot: ws.tmp,
          manifestFile: NATIVE_PRERENDER_FONTS_PATH,
          nonce: NONCE,
          fs,
          path,
        });
        expect(headRes!.status).toBe(200);
        expect(headRes!.body).toBeNull();
        expect(headRes!.headers.get("content-length")).toBe(String(ws.fontBytes.byteLength));
      }
    } finally {
      ws.cleanup();
    }
  });

  it("supports custom base, assetsPrefix pathname extraction, and query parameters", async () => {
    const ws = setupFontWorkspace(
      { address: "127.0.0.1", family: "IPv4", port: 41059 },
      {
        base: "/docs/",
        buildAssets: "_assets",
        urls: ["https://cdn.example.com/docs/_assets/fonts/sample.ttf?dpl=abc"],
      },
    );
    try {
      for (const target of [
        "http://127.0.0.1:41059/docs/_assets/fonts/sample.ttf?dpl=abc",
        "http://127.0.0.1:41059/docs/_assets/fonts/sample.ttf",
      ]) {
        const res = tryReadLocalBuildFont({
          request: new Request(target),
          url: new URL(target),
          requestOrigin: "http://127.0.0.1:41059",
          workspaceRoot: ws.tmp,
          manifestFile: NATIVE_PRERENDER_FONTS_PATH,
          nonce: NONCE,
          fs,
          path,
        });
        expect(res, target).not.toBeNull();
        expect(new Uint8Array(await res!.arrayBuffer())).toEqual(ws.fontBytes);
      }
    } finally {
      ws.cleanup();
    }
  });

  it("accepts ONLY activeRequestOrigin when Astro's font server address is null", () => {
    const ws = setupFontWorkspace(null);
    try {
      const target = "http://127.0.0.1:4321/_astro/fonts/sample.ttf";
      expect(
        tryReadLocalBuildFont({
          request: new Request(target),
          url: new URL(target),
          requestOrigin: "http://127.0.0.1:4321",
          workspaceRoot: ws.tmp,
          manifestFile: NATIVE_PRERENDER_FONTS_PATH,
          nonce: NONCE,
          fs,
          path,
        })?.status,
      ).toBe(200);
      expect(
        tryReadLocalBuildFont({
          request: new Request("http://127.0.0.1:9999/_astro/fonts/sample.ttf"),
          url: new URL("http://127.0.0.1:9999/_astro/fonts/sample.ttf"),
          requestOrigin: "http://127.0.0.1:4321",
          workspaceRoot: ws.tmp,
          manifestFile: NATIVE_PRERENDER_FONTS_PATH,
          nonce: NONCE,
          fs,
          path,
        }),
      ).toBeNull();
    } finally {
      ws.cleanup();
    }
  });

  it("refuses wrong nonce, wrong origin/port, external URL, non-GET/HEAD, traversal, non-font files, symlinks, and tampered manifests", () => {
    const ws = setupFontWorkspace({ address: "::", family: "IPv6", port: 41057 });
    try {
      const read = (rawUrl: string, method = "GET", nonce = NONCE) =>
        tryReadLocalBuildFont({
          request: new Request(rawUrl, { method }),
          url: new URL(rawUrl),
          requestOrigin: "http://[::]:41057",
          workspaceRoot: ws.tmp,
          manifestFile: NATIVE_PRERENDER_FONTS_PATH,
          nonce,
          fs,
          path,
        });

      const validUrl = "http://[::]:41057/_astro/fonts/sample.ttf";
      expect(read(validUrl, "GET", "b".repeat(32))).toBeNull();
      expect(read("http://127.0.0.1:9999/_astro/fonts/sample.ttf")).toBeNull();
      expect(read("http://[::]:12345/_astro/fonts/sample.ttf")).toBeNull();
      expect(read("https://images.unsplash.com/photo-1.jpg")).toBeNull();
      expect(read("https://fonts.gstatic.com/s/font.woff2")).toBeNull();
      expect(read(validUrl, "POST")).toBeNull();
      expect(read(validUrl, "PUT")).toBeNull();
      expect(read(validUrl, "DELETE")).toBeNull();
      expect(read("http://[::]:41057/_astro/fonts/../../package.json")).toBeNull();
      expect(read("http://[::]:41057/_astro/fonts/%2e%2e/secret.txt")).toBeNull();
      expect(read("http://[::]:41057/_astro/fonts/other.ttf")).toBeNull();
      expect(read("http://[::]:41057/_astro/fonts/secret.json")).toBeNull();
      expect(read("http://[::]:41057/_astro/fonts/escape.ttf")).toBeNull();

      // Tampered manifest with path traversal in fileName or escaping dirs.
      for (const override of [
        (m: Record<string, unknown>) => ({
          ...m,
          files: { "/_astro/fonts/sample.ttf": "../secret.ttf" },
        }),
        (m: Record<string, unknown>) => ({
          ...m,
          fontsDir: ws.outsideDir,
        }),
        (m: Record<string, unknown>) => ({
          ...m,
          clientOutDir: ws.outsideDir,
        }),
      ]) {
        const tampered = setupFontWorkspace(
          { address: "::", family: "IPv6", port: 41057 },
          { manifestOverride: override },
        );
        try {
          expect(
            tryReadLocalBuildFont({
              request: new Request(validUrl),
              url: new URL(validUrl),
              requestOrigin: "http://[::]:41057",
              workspaceRoot: tampered.tmp,
              manifestFile: NATIVE_PRERENDER_FONTS_PATH,
              nonce: NONCE,
              fs,
              path,
            }),
          ).toBeNull();
        } finally {
          tampered.cleanup();
        }
      }
    } finally {
      ws.cleanup();
    }
  });
});
