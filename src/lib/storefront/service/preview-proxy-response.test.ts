// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { THEME_DEPENDENCY_ROOT } from "../compiler/theme-dependency-install";
import {
  finishPreviewResponse,
  proxyPreviewModuleRequest,
  uncacheablePreviewError,
} from "./preview-proxy-response";
import { readPreviewErrorCode } from "./preview-proxy-observation";
import {
  PREVIEW_RUNTIME_INTERRUPTED_CODE,
  PREVIEW_RUNTIME_INTERRUPTED_STATUS,
} from "./preview-runtime-interruption";

describe("bounded recovery of SDK module routing failures", () => {
  const interrupted = () =>
    new Response("Proxy routing error", { status: 500 });
  const request = (path = "/src/components/Hero.tsx", method = "GET") =>
    new Request(`https://preview.example${path}`, { method });

  it("retries an interrupted module, keeping the original credentials and URL", async () => {
    const input = request();
    const success = new Response("export default {}", {
      headers: { ETag: "v1" },
    });
    const proxy = vi
      .fn()
      .mockResolvedValueOnce(interrupted())
      .mockResolvedValueOnce(success);
    const pause = vi.fn().mockResolvedValue(undefined);
    expect(await proxyPreviewModuleRequest(input, proxy, pause)).toBe(success);
    expect(proxy.mock.calls).toEqual([[input], [input]]);
    expect(pause.mock.calls).toEqual([[100]]);
  });

  it("stops after two retries and answers with the interruption status", async () => {
    const proxy = vi.fn().mockImplementation(async () => interrupted());
    const pause = vi.fn().mockResolvedValue(undefined);
    const response = await proxyPreviewModuleRequest(request(), proxy, pause);
    expect(proxy).toHaveBeenCalledTimes(3);
    expect(pause.mock.calls).toEqual([[100], [250]]);
    const finished = finishPreviewResponse(response!);
    // Not the SDK's 500, which a Theme's compile error shares: the editor
    // reloads a page broken by this status and leaves a Theme's 500 alone.
    expect(finished.status).toBe(PREVIEW_RUNTIME_INTERRUPTED_STATUS);
    expect(finished.headers.get("cache-control")).toBe("no-store");
    expect(await readPreviewErrorCode(finished)).toBe(
      PREVIEW_RUNTIME_INTERRUPTED_CODE,
    );
  });

  it("passes the container's own 500 through on the last attempt", async () => {
    const compileError = new Response("Proxy routing error", {
      status: 500,
      headers: { "content-type": "text/html" },
    });
    const proxy = vi
      .fn()
      .mockResolvedValueOnce(interrupted())
      .mockResolvedValueOnce(interrupted())
      .mockResolvedValueOnce(compileError);
    expect(await proxyPreviewModuleRequest(request(), proxy, vi.fn())).toBe(
      compileError,
    );
    expect(proxy).toHaveBeenCalledTimes(3);
  });

  it("leaves the SDK's 500 alone for a request it never retries", async () => {
    const refused = interrupted();
    const proxy = vi.fn().mockResolvedValue(refused);
    expect(
      await proxyPreviewModuleRequest(request("/", "GET"), proxy, vi.fn()),
    ).toBe(refused);
  });

  it.each([
    "/@react-refresh",
    "/@vite/client",
    "/@vite/env",
    "/@id/virtual:tanstack-start-dev-client-entry",
    "/@tanstack-start/styles.css?routes=__root__,/compat-ssr-data",
    "/__morph_preview_client.ts",
    "/__morph-theme-preview__/@react-refresh",
    "/__morph-theme-preview__/src/index.tsx",
    "/__morph-theme-preview__/__entry.tsx",
    "/__morph-theme-preview__/@id/__x00__morph-theme-start-server-stub",
    "/__morph-theme-preview__/@id/__x00__morph-theme-preview-async-hooks-stub",
    "/__morph-theme-preview__/@id/__x00__morph-theme-start-fn-stubs",
  ])("also recovers Vite's extensionless module %s", async (path) => {
    const success = new Response("export {}");
    const proxy = vi
      .fn()
      .mockResolvedValueOnce(interrupted())
      .mockResolvedValueOnce(success);
    expect(await proxyPreviewModuleRequest(request(path), proxy, vi.fn())).toBe(
      success,
    );
    expect(proxy).toHaveBeenCalledTimes(2);
  });

  it("answers a Morph stub interrupted past the retries with the interruption status", async () => {
    // Observed in a local container run: the SDK's 500 for this module went
    // to the browser as it was, the page's entry failed with it, and the
    // editor could not tell it from a Theme's compile error, so it never
    // reconnected the frame.
    const proxy = vi.fn().mockImplementation(async () => interrupted());
    const response = await proxyPreviewModuleRequest(
      request(
        "/__morph-theme-preview__/@id/__x00__morph-theme-start-server-stub",
      ),
      proxy,
      vi.fn().mockResolvedValue(undefined),
    );
    expect(proxy).toHaveBeenCalledTimes(3);
    expect(response?.status).toBe(PREVIEW_RUNTIME_INTERRUPTED_STATUS);
  });

  it("does not turn an unreadable error body into a routing exception", async () => {
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("stream lost"));
        },
      }),
      { status: 500, headers: { "content-type": "text/plain" } },
    );
    const proxy = vi.fn().mockResolvedValue(response);
    expect(await proxyPreviewModuleRequest(request(), proxy, vi.fn())).toBe(
      response,
    );
    expect(proxy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["/", "GET"],
    ["/api/example", "GET"],
    ["/_serverFn/example", "GET"],
    ["/src/example.ts", "POST"],
    ["/src/example.ts", "HEAD"],
    ["/src/example.svg", "GET"],
    ["/@id/virtual:tanstack-start-validate-server-fn-id?id=example", "GET"],
    ["/@id/virtual:unknown", "GET"],
    ["/@id/__x00__theme-own-virtual-module", "GET"],
    [
      "/__morph-theme-preview__/@id/__x00__morph-theme-start-server-stub",
      "POST",
    ],
    ["/@tanstack-start/unknown", "GET"],
    ["/@id/virtual:tanstack-start-dev-client-entry", "POST"],
    ["/@tanstack-start/styles.css", "POST"],
  ])("never replays %s %s", async (path, method) => {
    const proxy = vi.fn().mockResolvedValue(interrupted());
    const pause = vi.fn();
    await proxyPreviewModuleRequest(request(path, method), proxy, pause);
    expect(proxy).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();
  });

  // SDK 0.12.12+ (cloudflare/sandbox-sdk#996): a failed container-port fetch
  // is answered inside the Sandbox with this 502 instead of escaping it as
  // the 500 above. The same failure, so the same bounded recovery.
  const portUnreachable = () =>
    new Response("Could not reach port 5173 in the container", { status: 502 });

  it("retries a module the SDK could not carry to the container port", async () => {
    const success = new Response("export default {}");
    const proxy = vi
      .fn()
      .mockResolvedValueOnce(portUnreachable())
      .mockResolvedValueOnce(success);
    const pause = vi.fn().mockResolvedValue(undefined);
    expect(await proxyPreviewModuleRequest(request(), proxy, pause)).toBe(
      success,
    );
    expect(pause.mock.calls).toEqual([[100]]);
  });

  it("answers a port failure past the retries with the interruption status", async () => {
    const proxy = vi.fn().mockImplementation(async () => portUnreachable());
    const response = await proxyPreviewModuleRequest(
      request(),
      proxy,
      vi.fn().mockResolvedValue(undefined),
    );
    expect(proxy).toHaveBeenCalledTimes(3);
    expect(response?.status).toBe(PREVIEW_RUNTIME_INTERRUPTED_STATUS);
  });

  it("never replays a page the SDK could not carry to the container port", async () => {
    const refused = portUnreachable();
    const proxy = vi.fn().mockResolvedValue(refused);
    expect(
      await proxyPreviewModuleRequest(request("/", "GET"), proxy, vi.fn()),
    ).toBe(refused);
    expect(proxy).toHaveBeenCalledTimes(1);
  });

  // SDK 0.12.14 fetchPreviewIfRunning: a container-port fetch that fails with
  // "Network connection lost." is answered with this 500 inside the Sandbox.
  // Staging 12-03: a cold Start preview's burst of module reads all got a 500
  // with no JSON code at the same instant, the readiness probe included.
  const disconnected = () =>
    new Response("Container suddenly disconnected, try again", {
      status: 500,
    });

  it("retries a module the container disconnected from", async () => {
    const success = new Response("export default {}");
    const proxy = vi
      .fn()
      .mockResolvedValueOnce(disconnected())
      .mockResolvedValueOnce(success);
    const pause = vi.fn().mockResolvedValue(undefined);
    expect(await proxyPreviewModuleRequest(request(), proxy, pause)).toBe(
      success,
    );
    expect(pause.mock.calls).toEqual([[100]]);
  });

  it("answers a disconnection past the retries with the interruption status", async () => {
    const proxy = vi.fn().mockImplementation(async () => disconnected());
    const response = await proxyPreviewModuleRequest(
      request(),
      proxy,
      vi.fn().mockResolvedValue(undefined),
    );
    expect(proxy).toHaveBeenCalledTimes(3);
    expect(response?.status).toBe(PREVIEW_RUNTIME_INTERRUPTED_STATUS);
  });

  it("never replays a page the container disconnected from", async () => {
    const refused = disconnected();
    const proxy = vi.fn().mockResolvedValue(refused);
    expect(
      await proxyPreviewModuleRequest(request("/", "GET"), proxy, vi.fn()),
    ).toBe(refused);
    expect(proxy).toHaveBeenCalledTimes(1);
  });

  it.each([
    new Response("Container suddenly disconnected, try again", {
      status: 502,
    }),
    new Response("Container suddenly disconnected, try again.", {
      status: 500,
    }),
    new Response("compiler failed", { status: 500 }),
    new Response("Could not reach port 5173 in the container", { status: 500 }),
    new Response("Proxy routing error", { status: 502 }),
    new Response("Bad gateway", { status: 502 }),
    new Response("Could not reach port 5173 in the container", {
      status: 502,
      headers: { "content-type": "text/html" },
    }),
    new Response("Could not reach port 5173 in the container.", {
      status: 502,
    }),
    new Response("Proxy routing error", { status: 401 }),
    new Response("Proxy routing error", { status: 403 }),
    new Response("Proxy routing error", {
      status: 500,
      headers: { "content-type": "text/html" },
    }),
    new Response("Proxy routing error".repeat(100), { status: 500 }),
  ])("passes other refusals through untouched", async (response) => {
    const proxy = vi.fn().mockResolvedValue(response);
    expect(await proxyPreviewModuleRequest(request(), proxy, vi.fn())).toBe(
      response,
    );
    expect(proxy).toHaveBeenCalledTimes(1);
    expect(response.bodyUsed).toBe(false);
  });
});

describe("what a retried module read reports", () => {
  const request = (path = "/src/components/Hero.tsx", method = "GET") =>
    new Request(`https://preview.example${path}`, { method });
  const routingError = () =>
    new Response("Proxy routing error", { status: 500 });
  const portUnreachable = () =>
    new Response("Could not reach port 5173 in the container", { status: 502 });
  const disconnected = () =>
    new Response("Container suddenly disconnected, try again", {
      status: 500,
    });
  const pause = () => vi.fn().mockResolvedValue(undefined);

  it("reports each refusal it matched and that the read recovered", async () => {
    const proxy = vi
      .fn()
      .mockResolvedValueOnce(disconnected())
      .mockResolvedValueOnce(routingError())
      .mockResolvedValueOnce(new Response("export default {}"));
    const onRetry = vi.fn();
    await proxyPreviewModuleRequest(request(), proxy, pause(), onRetry);
    expect(onRetry.mock.calls).toEqual([
      [
        {
          reasons: ["container-disconnected", "proxy-routing-error"],
          attempts: 3,
          recovered: true,
          status: 200,
        },
      ],
    ]);
  });

  it("reports a read whose refusals outlasted the retries", async () => {
    const proxy = vi.fn().mockImplementation(async () => portUnreachable());
    const onRetry = vi.fn();
    await proxyPreviewModuleRequest(request(), proxy, pause(), onRetry);
    expect(onRetry.mock.calls).toEqual([
      [
        {
          reasons: ["port-unreachable", "port-unreachable", "port-unreachable"],
          attempts: 3,
          recovered: false,
          status: PREVIEW_RUNTIME_INTERRUPTED_STATUS,
        },
      ],
    ]);
  });

  it("reports nothing for a read that was never refused or never retried", async () => {
    const onRetry = vi.fn();
    await proxyPreviewModuleRequest(
      request(),
      vi.fn().mockResolvedValue(new Response("export default {}")),
      pause(),
      onRetry,
    );
    await proxyPreviewModuleRequest(
      request("/", "GET"),
      vi.fn().mockResolvedValue(routingError()),
      pause(),
      onRetry,
    );
    await proxyPreviewModuleRequest(
      request(),
      vi
        .fn()
        .mockResolvedValue(new Response("compiler failed", { status: 500 })),
      pause(),
      onRetry,
    );
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("answers the read even when reporting it throws", async () => {
    const success = new Response("export default {}");
    const proxy = vi
      .fn()
      .mockResolvedValueOnce(routingError())
      .mockResolvedValueOnce(success);
    const response = await proxyPreviewModuleRequest(
      request(),
      proxy,
      pause(),
      () => {
        throw new Error("observer failed");
      },
    );
    expect(response).toBe(success);
  });
});

describe("revalidation headers toward the container", () => {
  // A 304 has no body, and a bodiless first response on a fresh pooled
  // container-port tunnel gets the next request on it closed
  // (cloudflare/workerd#7597). Vite answers a module read without these
  // with 200.
  const revalidation = {
    "If-None-Match": '"v1"',
    "If-Modified-Since": "Sat, 31 Oct 2026 00:00:00 GMT",
  };
  // Not a cache shortcut: never removed, on any request.
  const preconditions = {
    "If-Match": '"v1"',
    "If-Unmodified-Since": "Sat, 31 Oct 2026 00:00:00 GMT",
    "If-Range": '"v1"',
    Range: "bytes=0-99",
  };
  const kept = {
    Accept: "text/javascript",
    "Accept-Encoding": "gzip",
    "Cache-Control": "max-age=0",
    Referer: "https://preview.example/",
    "X-Theme-Header": "kept",
  };

  it.each([
    "/src/components/Hero.tsx",
    "/@vite/client",
    "/__morph-theme-preview__/src/styles/global.css",
    "/node_modules/.vite/deps/react.js",
    // A local Start dev server's own cache (localPreviewViteCacheDir).
    "/.morph/vite-cache/node_modules/.vite/deps/react.js",
  ])(
    "drops only If-None-Match and If-Modified-Since from the module read %s",
    async (path) => {
      const input = new Request(`https://preview.example${path}?t=1`, {
        headers: { ...revalidation, ...preconditions, ...kept },
      });
      const success = new Response("body");
      const proxy = vi.fn().mockResolvedValue(success);
      expect(await proxyPreviewModuleRequest(input, proxy, vi.fn())).toBe(
        success,
      );
      expect(proxy).toHaveBeenCalledTimes(1);
      const sent = proxy.mock.calls[0]![0] as Request;
      expect(sent.url).toBe(input.url);
      expect(sent.method).toBe("GET");
      for (const name of Object.keys(revalidation)) {
        expect(sent.headers.has(name)).toBe(false);
      }
      // If-Range stays with Range: dropping one without the other would
      // change what a partial read returns.
      for (const [name, value] of Object.entries({
        ...preconditions,
        ...kept,
      })) {
        expect(sent.headers.get(name)).toBe(value);
      }
      // The caller's request is not altered.
      expect(input.headers.get("If-None-Match")).toBe('"v1"');
    },
  );

  it("drops them from every retry of an interrupted module", async () => {
    const proxy = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("Proxy routing error", { status: 500 }),
      )
      .mockResolvedValueOnce(new Response("export default {}"));
    await proxyPreviewModuleRequest(
      new Request("https://preview.example/src/components/Hero.tsx", {
        headers: { ...revalidation, ...kept },
      }),
      proxy,
      vi.fn().mockResolvedValue(undefined),
    );
    expect(proxy).toHaveBeenCalledTimes(2);
    for (const [sent] of proxy.mock.calls as [Request][]) {
      expect(sent.headers.has("If-None-Match")).toBe(false);
      expect(sent.headers.get("Accept")).toBe(kept.Accept);
    }
  });

  it.each([
    ["/", "GET"],
    ["/products/hat", "GET"],
    ["/public/logo.png", "GET"],
    ["/api/item", "GET"],
    // The cache path round 1 used: a root `.vite` is a Theme's own path.
    ["/.vite/node_modules/.vite/deps/react.js", "GET"],
    ["/src/components/Hero.tsx", "HEAD"],
    ["/src/Header.vue", "GET"],
    ["/src/index.astro", "GET"],
  ])("revalidates %s %s at Core without replaying it", async (path, method) => {
    const request = new Request("https://preview.example" + path, {
      method,
      headers: { ...revalidation, ...preconditions, ...kept },
    });
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), {
      headers: {
        ETag: 'W/"v1"',
        "Content-Length": "10",
        "Content-Type": "text/plain",
        Vary: "Origin",
      },
    });
    const proxy = vi.fn().mockResolvedValue(response);
    const result = await proxyPreviewModuleRequest(request, proxy);
    expect(proxy).toHaveBeenCalledTimes(1);
    const [sent] = proxy.mock.calls[0] as [Request];
    expect(sent.method).toBe(method);
    for (const key of Object.keys(revalidation))
      expect(sent.headers.has(key)).toBe(false);
    for (const [key, value] of Object.entries({ ...preconditions, ...kept }))
      expect(sent.headers.get(key)).toBe(value);
    expect(request.headers.get("if-none-match")).toBe('"v1"');
    expect(result?.status).toBe(304);
    expect(result?.body).toBeNull();
    expect(result?.headers.get("vary")).toBe("Origin");
    expect(result?.headers.has("content-length")).toBe(false);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([204, 205, 304])("keeps upstream %i bodiless", async (status) => {
    const response = new Response(null, { status });
    const result = await proxyPreviewModuleRequest(
      new Request("https://preview.example/logo.png", {
        headers: revalidation,
      }),
      async () => response,
    );
    expect(result?.status).toBe(status);
    expect(result?.body).toBeNull();
  });

  it("keeps the representation length but discards any body on HEAD", async () => {
    const result = await proxyPreviewModuleRequest(
      new Request("https://preview.example/logo.png", { method: "HEAD" }),
      async () => new Response("data", { headers: { "Content-Length": "4" } }),
    );
    expect(result?.headers.get("content-length")).toBe("4");
    expect(result?.body).toBeNull();
  });

  it("uses dates only if no entity tag condition was supplied", async () => {
    const proxy = async () =>
      new Response("ok", {
        headers: { "Last-Modified": revalidation["If-Modified-Since"] },
      });
    for (const [headers, status] of [
      [revalidation, 200],
      [{ "If-Modified-Since": revalidation["If-Modified-Since"] }, 304],
      [{ "If-None-Match": "*" }, 304],
    ] as const) {
      const request = new Request("https://preview.example/public/logo.png", {
        headers,
      });
      expect((await proxyPreviewModuleRequest(request, proxy))?.status).toBe(
        status,
      );
    }
  });

  it.each([
    ["/api/item", "POST"],
    ["/api/item", "PUT"],
    ["/api/item", "DELETE"],
  ])(
    "sends %s %s on exactly as it came, every condition included",
    async (path, method) => {
      const input = new Request(`https://preview.example${path}`, {
        method,
        headers: { ...revalidation, ...preconditions, ...kept },
        body: method === "POST" || method === "PUT" ? "{}" : undefined,
      });
      const proxy = vi
        .fn()
        .mockResolvedValue(new Response(method === "HEAD" ? null : "done"));
      await proxyPreviewModuleRequest(input, proxy, vi.fn());
      expect(proxy.mock.calls).toEqual([[input]]);
    },
  );

  it("sends a module read with no revalidation header on as it is", async () => {
    const input = new Request("https://preview.example/src/main.tsx", {
      headers: { ...preconditions, ...kept },
    });
    const proxy = vi.fn().mockResolvedValue(new Response("body"));
    await proxyPreviewModuleRequest(input, proxy, vi.fn());
    expect(proxy.mock.calls).toEqual([[input]]);
  });
});

describe("uncacheablePreviewError", () => {
  it("forbids storing a refusal, keeping everything else about it", async () => {
    const refused = new Response(
      JSON.stringify({ code: "STALE_PREVIEW_URL" }),
      {
        status: 410,
        statusText: "Gone",
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "max-age=3600",
        },
      },
    );

    const response = uncacheablePreviewError(refused);

    expect(response.status).toBe(410);
    expect(response.statusText).toBe("Gone");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(await response.json()).toEqual({ code: "STALE_PREVIEW_URL" });
  });

  it("covers every error status, not only 410", () => {
    for (const status of [404, 500, 502]) {
      expect(
        uncacheablePreviewError(new Response(null, { status })).headers.get(
          "Cache-Control",
        ),
      ).toBe("no-store");
    }
  });

  it("returns a successful response untouched", () => {
    const ok = new Response("export {}", {
      headers: { "Cache-Control": "no-cache", ETag: 'W/"1"' },
    });
    expect(uncacheablePreviewError(ok)).toBe(ok);
  });
});

describe("finishPreviewResponse", () => {
  it("isolates an SVG the container sent, and passes a page through", () => {
    const svg = finishPreviewResponse(
      new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } }),
    );
    expect(svg.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(svg.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const page = finishPreviewResponse(
      new Response("<p>", { headers: { "Content-Type": "text/html" } }),
    );
    expect(page.headers.get("Content-Security-Policy")).toBeNull();
  });
});

describe("Core's sandbox filesystem boundary", () => {
  it("names the same Theme dependency root as the installer", () => {
    expect(THEME_DEPENDENCY_ROOT).toBe("/opt/morph-deps");
  });
  it.each([
    "/@fs/outside/file.txt",
    "/@fs//workspace-sibling/file.txt",
    "/__morph-theme-preview__/@fs/other/file",
    "/%40fs%2Foutside/file",
    "/@fs/workspace/%2e%2e%2foutside/file",
    "/@fs/workspace/%252e%252e%252foutside/file",
    "/@fs/workspace/%5c..%5coutside/file",
    "/@fs/workspace/src/file.server.ts?raw",
    "/@fs/workspace/%zz",
    "/%2540%2566%2573%252foutside/file",
    "/%252540fs%25252Foutside/file",
    "/@fs/opt/morph-toolchain/other/node_modules/file.js",
    // A Theme dependency root is only Morph's own 64-hex install directory,
    // and only its node_modules.
    "/@fs/opt/morph-deps/937a716eeaf6932dceb8436b58a0038629a2adde9cde991b85c56b31b03c7e65/package.json",
    "/@fs/opt/morph-deps/937a716eeaf6932dceb8436b58a0038629a2adde9cde991b85c56b31b03c7e65/.npmrc",
    "/@fs/opt/morph-deps/abc/node_modules/vite/dist/client/env.mjs",
    "/@fs/opt/morph-deps/937A716EEAF6932DCEB8436B58A0038629A2ADDE9CDE991B85C56B31B03C7E65/node_modules/vite/dist/client/env.mjs",
    "/@fs/opt/morph-deps/937a716eeaf6932dceb8436b58a0038629a2adde9cde991b85c56b31b03c7e650/node_modules/vite/dist/client/env.mjs",
    "/@fs/opt/morph-deps/937a716eeaf6932dceb8436b58a0038629a2adde9cde991b85c56b31b03c7e65/node_modules/%2e%2e/%2e%2e/.npmrc",
    "/@fs/opt/morph-deps/937a716eeaf6932dceb8436b58a0038629a2adde9cde991b85c56b31b03c7e65/node_modules/pkg/src/db.server.ts",
    // Vite also serves an absolute file id under /@id/.
    "/@id//etc/passwd?import",
    "/__morph-theme-preview__/@id//outside/file",
    "/@id/%2Fetc%2Fpasswd",
    "/%40id//etc/passwd",
    "/@ID//etc/passwd",
    "/@id//workspace/%2e%2e/outside/file",
  ])("refuses %s before invoking the sandbox", async (path) => {
    const proxy = vi.fn().mockResolvedValue(new Response("unreachable"));
    const result = await proxyPreviewModuleRequest(
      new Request("https://preview.example" + path),
      proxy,
    );
    expect(result?.status).toBe(403);
    expect(result?.headers.get("cache-control")).toBe("no-store");
    expect(proxy).not.toHaveBeenCalled();
  });
  it.each([
    "/@fs/workspace/src/app.tsx",
    "/@fs//workspace/src/component%20name.vue",
    "/__morph-theme-preview__/@fs/opt/morph-toolchain/tanstack-start-1.170/node_modules/vite/dist/client/client.mjs",
    "/@fs/opt/morph-toolchain/astro-7.4/node_modules/astro/client.js",
    // A Theme that installs its own packages (theme-dependency-install.ts):
    // the dev server's client comes from that install.
    "/@fs/opt/morph-deps/937a716eeaf6932dceb8436b58a0038629a2adde9cde991b85c56b31b03c7e65/node_modules/vite/dist/client/env.mjs",
    "/__morph-theme-preview__/@fs/opt/morph-deps/937a716eeaf6932dceb8436b58a0038629a2adde9cde991b85c56b31b03c7e65/node_modules/astro/dist/runtime/client/dev-toolbar/entrypoint.js",
    "/about?path=/@fs/outside/file",
    // Virtual and bare ids under /@id/ are not file paths.
    "/@id/virtual:tanstack-start-dev-client-entry",
    "/@id/__x00__theme-own-virtual-module",
    "/@id/react",
    "/@id//workspace/src/app.tsx",
  ])("still forwards %s", async (path) => {
    const proxy = vi.fn().mockResolvedValue(new Response("ok"));
    const request = new Request("https://preview.example" + path);
    expect((await proxyPreviewModuleRequest(request, proxy))?.status).toBe(200);
    expect(proxy).toHaveBeenCalledWith(request);
  });
});
