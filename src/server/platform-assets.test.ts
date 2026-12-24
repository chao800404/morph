// @vitest-environment node
import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

// The repo's own JSONC reader for wrangler.jsonc; a plain .mjs with no types.
// @ts-expect-error TS7016
import { parseJsonc } from "../../scripts/theme-runtime-wiring-scan.mjs";

import { servePlatformAsset } from "./platform-assets";

describe("the Worker's static asset configuration", () => {
  // The hostname check below only runs if the Worker sees the request first.
  // Without run_worker_first, Cloudflare answers a matching path from the
  // assets before the Worker is invoked, on every hostname.
  it("runs the Worker before static assets, and binds them for it", () => {
    const parsed = parseJsonc(readFileSync("wrangler.jsonc", "utf8"));
    expect(parsed.ok).toBe(true);
    expect(parsed.value.assets.binding).toBe("ASSETS");
    expect(parsed.value.assets.run_worker_first).toBe(true);
  });

  // A path rule here is not a throughput tuning: it decides which requests the
  // Worker never sees. A Live Preview is served from its own `pv-` host through
  // this same Worker, and its Theme's modules are Vite URLs (`/src/...`,
  // `/@vite/client`, `/@id/...`, `/@fs/...`, `/@react-refresh`,
  // `/node_modules/...`). Excepted from run_worker_first, those requests are
  // answered by the asset layer — an empty 404, no Worker invocation — on every
  // hostname, so the preview's container is never asked for them and the page
  // cannot load. The local dev server keeps them off the Worker through its own
  // dev-only setting (vite.config.ts, dev-vite-module-routing.ts); a built
  // Worker must never inherit that.
  it("excepts no path from the deployed Worker", () => {
    const parsed = parseJsonc(readFileSync("wrangler.jsonc", "utf8"));
    const rules = parsed.value.assets.run_worker_first;
    expect(
      Array.isArray(rules)
        ? rules.filter((rule: string) => rule.startsWith("!"))
        : [],
    ).toEqual([]);
  });
});

const assets = (status = 200) => ({
  fetch: vi.fn(
    async () =>
      new Response(status === 404 ? "not found" : "platform-bytes", { status }),
  ),
});
const env = (binding: ReturnType<typeof assets>) => ({
  PUBLIC_URL: "https://admin.client.com",
  ASSETS: binding,
});

describe("servePlatformAsset", () => {
  it("serves a platform file on the platform hostname", async () => {
    const binding = assets();
    const response = await servePlatformAsset(
      new Request("https://admin.client.com/favicon.ico"),
      env(binding),
    );
    expect(await response?.text()).toBe("platform-bytes");
    expect(binding.fetch).toHaveBeenCalledOnce();
  });

  it("never asks the platform's files on a storefront hostname", async () => {
    const binding = assets();
    for (const path of ["/favicon.ico", "/robots.txt", "/assets/index.js"]) {
      expect(
        await servePlatformAsset(
          new Request(`https://client.com${path}`),
          env(binding),
        ),
        path,
      ).toBeNull();
    }
    expect(binding.fetch).not.toHaveBeenCalled();
  });

  it("hands a path that is not a platform file on to the application", async () => {
    expect(
      await servePlatformAsset(
        new Request("https://admin.client.com/dashboard"),
        env(assets(404)),
      ),
    ).toBeNull();
  });

  it("leaves writes to the application", async () => {
    const binding = assets();
    expect(
      await servePlatformAsset(
        new Request("https://admin.client.com/robots.txt", { method: "POST" }),
        env(binding),
      ),
    ).toBeNull();
    expect(binding.fetch).not.toHaveBeenCalled();
  });

  // Vite puts a content hash in every name under /assets/, so the bytes behind
  // one never change. Cloudflare's default (max-age=0, must-revalidate) makes
  // the editor ask again for each of them on every visit.
  const DEFAULT_CACHE = "public, max-age=0, must-revalidate";
  const answering = (status: number) => ({
    fetch: vi.fn(
      async () =>
        new Response(status === 304 ? null : "platform-bytes", {
          status,
          headers: { "cache-control": DEFAULT_CACHE, etag: '"abc"' },
        }),
    ),
  });

  it.each([200, 304])(
    "lets a browser keep a build asset without asking again (%i)",
    async (status) => {
      const response = await servePlatformAsset(
        new Request("https://admin.client.com/assets/index-BWunoh8q.js"),
        env(answering(status)),
      );
      expect(response?.status).toBe(status);
      expect(response?.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(response?.headers.get("etag")).toBe('"abc"');
    },
  );

  it("keeps the default for a file whose name carries no hash, and for a failed answer", async () => {
    for (const [path, status] of [
      ["/favicon.ico", 200],
      ["/static/logo.svg", 200],
      ["/assets/index-BWunoh8q.js", 500],
    ] as const) {
      const response = await servePlatformAsset(
        new Request(`https://admin.client.com${path}`),
        env(answering(status)),
      );
      expect(response?.headers.get("cache-control"), path).toBe(DEFAULT_CACHE);
    }
  });
});
