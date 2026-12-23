// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { heldThemeBuildResult } from "./theme-build-artifact-file.test-support";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TAILWIND_VERSION } from "./tailwind-builtin-stylesheets";
import { withThemeManagedStartBuildIdentity } from "./theme-morph-sdk";
import { unstable_startWorker } from "wrangler";

import {
  NATIVE_COMPAT_COOKIE_HELPER_FILES,
  NATIVE_COMPAT_FILES,
} from "@/lib/storefront/compat/native-compat-theme";
import { STARTER_THEME_FILES } from "@/lib/storefront/starter-theme-files";
import { assertNativeRoutes } from "../compat/assert-native-routes";
import { assertNativeSyntax } from "../compat/assert-native-syntax";
import { NATIVE_COMPAT_SYNTAX_FILES } from "../compat/native-compat-syntax";
import {
  assertCustomServerEntry,
  assertSelectiveRendering,
} from "../compat/assert-native-entry";
import {
  assertAdvancedLoader,
  assertDeferredLoader,
} from "../compat/assert-native-advanced";
import {
  NATIVE_COMPAT_SERVER_HELPER_FILES,
  SERVER_HELPER_SENTINEL,
} from "../compat/native-compat-server-helper";
import { NATIVE_COMPAT_PUBLIC_FILES } from "../compat/native-compat-public-files";
import {
  assertRawResponse,
  assertMultipart,
  assertByteStreaming,
} from "../compat/assert-native-transport";
import { calculateThemeSourceSha256 } from "../storage/cloudflare-r2-theme-source-blob-store";
import {
  startCorePublicEntry,
  type CorePublicEntry,
} from "../service/core-public-entry.test-support";

import { LocalViteThemeBuildRunner } from "./local-vite-theme-build-runner";
import { buildThemeRouteRegistry } from "./theme-route-registry";
import type { ThemeBuildRunnerInput } from "./theme-build-runner.types";
import { START_TOOLCHAIN } from "./sandbox-toolchain.test-support";

/**
 * TanStack Start behaviour of a built Theme, in the Worker its build produces.
 *
 * The Theme is the starter plus ordinary Start code (`native-compat-theme.ts`).
 * The claim under test is that a Theme behaves like the same source in a plain
 * Start app on Cloudflare Workers, so the assertions are Start's own behaviour,
 * not Morph's. This covers the built Worker only; Live Preview and the
 * published storefront through Morph Core are covered end to end.
 *
 * A `KNOWN GAP` test asserts that a gap still exists. It fails the moment the
 * gap is closed, so whoever closes it has to turn it into an ordinary test
 * rather than leave a claim about the product that is no longer true.
 */

const BUILD_BUDGET_MS = 240_000;

/**
 * Only Morph Core reaches a released Theme Worker, and Core always names the
 * content source the Worker reads published content from. A Starter that reads
 * content through `@morph/sdk/start` refuses a read with no content source
 * (an explicit error, never default content), so these tests reach the built
 * Worker through Core's public entry on loopback, over real HTTP so streaming
 * and request bodies are the Worker's own. `core.close()` ends it.
 */
const startCoreFor = (
  worker: Awaited<ReturnType<typeof unstable_startWorker>>,
): Promise<CorePublicEntry> =>
  startCorePublicEntry({
    fetch: async (forwarded) => {
      const url = new URL(forwarded.url);
      const headers = new Headers(forwarded.headers);
      for (const name of ["host", "connection", "content-length"]) {
        headers.delete(name);
      }
      const hasBody = forwarded.method !== "GET" && forwarded.method !== "HEAD";
      return fetch(new URL(url.pathname + url.search, await worker.url), {
        method: forwarded.method,
        headers,
        redirect: "manual",
        ...(hasBody ? { body: forwarded.body, duplex: "half" } : {}),
      } as RequestInit);
    },
  });

/**
 * A page request that reaches the Worker with no content source: the read
 * fails, and nothing is shown as published.
 */
const expectExplicitErrorWithoutContentSource = async (
  response: Response,
  path: string,
) => {
  const html = await response.text();
  expect(response.status, path).toBeGreaterThanOrEqual(500);
  expect(html, path).toContain("No content source.");
  expect(html, path).not.toContain("Objects for everyday rituals.");
  expect(html, path).not.toContain("<footer");
  expect(html, path).not.toContain("© Online Store");
};

const input = (
  files: ThemeBuildRunnerInput["files"],
  buildId: string,
): ThemeBuildRunnerInput => ({
  buildId,
  storefrontId: "storefront-compat",
  themeId: "theme-compat",
  sourceRevisionId: `rev-${buildId}`,
  revisionNumber: 1,
  entry: "src/routes/index.tsx",
  inputHash: "c".repeat(64),
  compilerId: "tailwind-v4-build",
  compilerVersion: withThemeManagedStartBuildIdentity(TAILWIND_VERSION),
  toolchainId: START_TOOLCHAIN.id,
  files,
});

const THEME_FILES = [
  ...STARTER_THEME_FILES,
  ...NATIVE_COMPAT_FILES,
  ...NATIVE_COMPAT_SERVER_HELPER_FILES,
  ...NATIVE_COMPAT_SYNTAX_FILES,
];

describe("a Theme's TanStack Start routes, as Code mode reads them", () => {
  it("accepts pages, server routes and a dotted route file without diagnostics", () => {
    const registry = buildThemeRouteRegistry(THEME_FILES as never);
    expect(registry.diagnostics).toEqual([]);
    expect(registry.valid).toBe(true);
    const paths = registry.routes.map((route) => route.fullPath);
    for (const path of [
      "/compat",
      "/compat-other",
      "/compat-redirect",
      "/compat-error",
      "/api/compat",
      "/api/compat-redirect",
      "/robots.txt",
    ]) {
      expect(paths).toContain(path);
    }
  });
});

describe(
  "a built Theme's TanStack Start behaviour in its Worker",
  { timeout: BUILD_BUDGET_MS + 60_000 },
  () => {
    let dir = "";
    let worker: Awaited<ReturnType<typeof unstable_startWorker>> | null = null;
    let core: CorePublicEntry | null = null;

    beforeAll(async () => {
      const blobs = new Map(
        NATIVE_COMPAT_PUBLIC_FILES.map((file) => {
          const bytes = new TextEncoder().encode(file.content);
          return [calculateThemeSourceSha256(bytes), bytes] as const;
        }),
      );
      const result = await heldThemeBuildResult(new LocalViteThemeBuildRunner({
        maxDurationMs: BUILD_BUDGET_MS,
      }).run({
        ...input(THEME_FILES as never, "native-compat"),
        binaryFiles: NATIVE_COMPAT_PUBLIC_FILES.map((file) => {
          const bytes = new TextEncoder().encode(file.content);
          return {
            path: file.path,
            digest: calculateThemeSourceSha256(bytes),
            sizeBytes: bytes.byteLength,
            mimeType: file.mimeType,
          };
        }),
        readBinaryFile: async (digest) => {
          const bytes = blobs.get(digest);
          if (!bytes) throw new Error("Missing fixture blob");
          return bytes;
        },
      }));
      if (!result.success) throw new Error(result.errorMessage);
      const clientCode = result.artifacts
        .filter(
          (artifact) =>
            artifact.path.startsWith("runtime/client/") &&
            artifact.path.endsWith(".js"),
        )
        .map((artifact) =>
          typeof artifact.content === "string"
            ? artifact.content
            : new TextDecoder().decode(artifact.content),
        )
        .join("\n");
      expect(clientCode).not.toContain("compat-transport-server-only-sentinel");
      expect(clientCode).not.toContain(SERVER_HELPER_SENTINEL);
      expect(clientCode.length).toBeGreaterThan(0);
      const previewCode = result.artifacts
        .filter(
          (artifact) =>
            artifact.path.startsWith("preview/") &&
            artifact.path.endsWith(".js"),
        )
        .map((artifact) =>
          typeof artifact.content === "string"
            ? artifact.content
            : new TextDecoder().decode(artifact.content),
        )
        .join("\n");
      expect(previewCode.length).toBeGreaterThan(0);
      expect(previewCode).not.toContain(SERVER_HELPER_SENTINEL);
      expect(previewCode).not.toContain(
        "compat-transport-server-only-sentinel",
      );
      const serverCode = result.artifacts
        .filter(
          (artifact) =>
            artifact.path.startsWith("runtime/server/") &&
            artifact.path.endsWith(".js"),
        )
        .map((artifact) =>
          typeof artifact.content === "string"
            ? artifact.content
            : new TextDecoder().decode(artifact.content),
        )
        .join("\n");
      expect(serverCode).toContain("compat-transport-server-only-sentinel");
      expect(serverCode).toContain(SERVER_HELPER_SENTINEL);

      dir = mkdtempSync(join(tmpdir(), "native-compat-"));
      for (const artifact of result.artifacts) {
        const path = join(dir, artifact.path);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, artifact.content as Uint8Array | string);
      }
      // The build writes the Worker's own config beside its entry; that is
      // what a deployment starts from.
      worker = await unstable_startWorker({
        config: join(dir, "runtime/server/wrangler.json"),
        dev: { server: { port: 0 }, inspector: false, logLevel: "error" },
      });
      await worker.ready;
      core = await startCoreFor(worker);
    }, BUILD_BUDGET_MS + 60_000);

    afterAll(async () => {
      core?.close();
      await worker?.dispose();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    // Through Core's public entry, as a shopper reaches the Theme.
    const request = (path: string, init?: RequestInit) =>
      fetch(core!.origin + path, { redirect: "manual", ...init });

    it("refuses a page request that reaches the Worker with no content source, rendering no defaults", async () => {
      // The Worker called directly, as nothing but Core should: no
      // x-morph-content-origin.
      for (const path of ["/", "/compat"]) {
        await expectExplicitErrorWithoutContentSource(
          (await worker!.fetch(`http://localhost${path}`, {
            redirect: "manual",
          })) as unknown as Response,
          path,
        );
      }
    });

    it("executes a local .server helper through the built Worker", async () => {
      const page = await request("/server-helper");
      expect(page.status).toBe(200);
      const html = await page.text();
      const url = /data-helper-url="([^"]+)"/.exec(html)?.[1];
      expect(url).toBeTruthy();
      expect(html).not.toContain(SERVER_HELPER_SENTINEL);
      const response = await request(url!.replace(/&amp;/g, "&"), {
        headers: { "x-tsr-serverFn": "true" },
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("server-helper-ran");
    });
    // Browser-facing HTTP through Core, not Wrangler's in-process dispatch bridge.
    const transportRequest = async (path: string, init?: RequestInit) =>
      fetch(core!.origin + path, { redirect: "manual", ...init });
    const visibleText = (html: string) =>
      html
        .replace(/<script[\s\S]*?<\/script>/g, "")
        .replace(/<!-- -->/g, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ");

    it("serves data public files byte-for-byte with the correct MIME type", async () => {
      for (const file of NATIVE_COMPAT_PUBLIC_FILES) {
        const response = await request(file.path.slice("public".length));
        expect(response.status, file.path).toBe(200);
        expect(response.headers.get("content-type"), file.path).toContain(
          file.mimeType,
        );
        expect(new Uint8Array(await response.arrayBuffer()), file.path).toEqual(
          new TextEncoder().encode(file.content),
        );
      }
    });

    it("preserves a server function's raw Response status, headers and binary body", async () => {
      await assertRawResponse(transportRequest);
    });
    it("resolves Theme aliases and renders a custom serialized loader value", async () => {
      await assertAdvancedLoader(transportRequest);
    });
    it("executes the Theme server entry and custom stream renderer", async () => {
      await assertCustomServerEntry(transportRequest);
    });
    it("honors disabled and data-only route SSR", async () => {
      await assertSelectiveRendering(transportRequest);
    });
    it("streams the loader shell before its deferred value is released", async () => {
      await assertDeferredLoader(transportRequest);
    });
    it("supports dynamic and splat routes with route and method middleware", async () => {
      await assertNativeRoutes(transportRequest);
    });
    it("supports optional locale params, route groups, search, lazy routes, notFound and CSS modules", async () => {
      await assertNativeSyntax(transportRequest);
    });
    it("delivers a server function's first stream bytes before the gated remainder", async () => {
      await assertByteStreaming(transportRequest);
    });
    it("accepts multipart fields, duplicate fields and a binary file through a POST server function", async () => {
      await assertMultipart(transportRequest);
    });

    it("server-renders a page whose loader calls a GET server function through function middleware", async () => {
      const response = await request("/compat");
      expect(response.status).toBe(200);
      const html = await response.text();
      const loaded = JSON.parse(
        /data-compat="loader">([^<]*)</.exec(html)![1]!.replace(/&quot;/g, '"'),
      );
      expect(loaded).toEqual({
        greeting: "hello loader",
        middleware: "fn-mw-ok",
        ranOnServer: true,
        method: "GET",
      });
      // A conditional branch and a list, rendered on the server.
      expect(visibleText(html)).toContain("server-rendered-branch");
      expect(visibleText(html)).toContain("alpha beta");
    });

    it("runs global request middleware from src/start.ts on pages and server routes", async () => {
      for (const path of ["/compat", "/api/compat"]) {
        const response = await request(path);
        expect(response.headers.get("x-compat-request-mw"), path).toBe("1");
      }
    });

    it("answers server routes: JSON GET and POST, a redirect, and plain text", async () => {
      const get = await request("/api/compat?q=hi");
      expect(get.status).toBe(200);
      expect(await get.json()).toEqual({ ok: true, method: "GET", q: "hi" });

      const post = await request("/api/compat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hello: "world" }),
      });
      expect(await post.json()).toEqual({
        ok: true,
        method: "POST",
        body: { hello: "world" },
      });

      const moved = await request("/api/compat-redirect");
      expect(moved.status).toBe(302);
      expect(moved.headers.get("location")).toBe("/compat-other");

      const robots = await request("/robots.txt");
      expect(robots.status).toBe(200);
      expect(robots.headers.get("content-type")).toMatch(/^text\/plain/);
      expect(await robots.text()).toBe("User-agent: *\nAllow: /\n");
    });

    it("redirects from beforeLoad during SSR", async () => {
      const response = await request("/compat-redirect");
      expect(response.status).toBeGreaterThanOrEqual(300);
      expect(response.status).toBeLessThan(400);
      expect(response.headers.get("location")).toContain("/compat-other");
    });

    it("renders a loader error through the route's errorComponent, with Start's 500", async () => {
      const response = await request("/compat-error");
      expect(response.status).toBe(500);
      expect(visibleText(await response.text())).toContain(
        "caught compat-loader-error",
      );
    });
  },
);

describe(
  "a Theme using Start's cookie helpers",
  { timeout: BUILD_BUDGET_MS + 60_000 },
  () => {
    let dir = "";
    let worker: Awaited<ReturnType<typeof unstable_startWorker>> | null = null;
    let core: CorePublicEntry | null = null;

    beforeAll(async () => {
      // Every Theme build also runs a client-only preview build, whose stand-in
      // for `@tanstack/react-start/server` once lacked these names and failed
      // the whole build. The stub now exports every name the real module has.
      const result = await heldThemeBuildResult(new LocalViteThemeBuildRunner({
        maxDurationMs: BUILD_BUDGET_MS,
      }).run(
        input(
          [...THEME_FILES, ...NATIVE_COMPAT_COOKIE_HELPER_FILES] as never,
          "native-compat-cookies",
        ),
      ));
      if (!result.success) throw new Error(result.errorMessage);
      dir = mkdtempSync(join(tmpdir(), "native-compat-cookies-"));
      for (const artifact of result.artifacts) {
        const path = join(dir, artifact.path);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, artifact.content as Uint8Array | string);
      }
      worker = await unstable_startWorker({
        config: join(dir, "runtime/server/wrangler.json"),
        dev: { server: { port: 0 }, inspector: false, logLevel: "error" },
      });
      await worker.ready;
      core = await startCoreFor(worker);
    }, BUILD_BUDGET_MS + 60_000);

    afterAll(async () => {
      core?.close();
      await worker?.dispose();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    it("builds, and getCookie, setCookie and deleteCookie work in the Worker", async () => {
      const set = await fetch(core!.origin + "/api/compat-cookie");
      expect(await set.json()).toEqual({ before: null });
      expect(set.headers.get("set-cookie")).toMatch(
        /compat_helper=set; Path=\/; HttpOnly/i,
      );

      const read = await fetch(core!.origin + "/api/compat-cookie", {
        headers: { cookie: "compat_helper=set" },
      });
      expect(await read.json()).toEqual({ before: "set" });

      const cleared = await fetch(core!.origin + "/api/compat-cookie?clear", {
        headers: { cookie: "compat_helper=set" },
      });
      expect(cleared.headers.get("set-cookie")).toMatch(
        /compat_helper=;.*(Max-Age=0|Expires=Thu, 01 Jan 1970)/i,
      );
    });

    it("reads a cookie in a server function during SSR", async () => {
      const response = await fetch(core!.origin + "/compat-cookies", {
        headers: { cookie: "compat_helper=from-header" },
      });
      expect(await response.text()).toContain("from-header");
    });
  },
);
