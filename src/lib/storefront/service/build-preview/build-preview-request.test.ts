import { describe, expect, it, vi } from "vitest";
import type { StorefrontBuildPreviewCapabilityDAL } from "../../dal/storefront-build-preview-capability.dal";
import { fixtureBuild } from "./build-preview-artifact.fixture";
import { hashBuildPreviewToken } from "./build-preview-capability";
import {
  BUILD_PREVIEW_STARTING_RETRY_SECONDS,
  BUILD_PREVIEW_START_ATTEMPT_PARAM,
  BUILD_PREVIEW_START_MAX_ATTEMPTS,
  handleBuildPreviewRequest,
  type BuildPreviewRequestDeps,
} from "./build-preview-request";
import {
  BuildPreviewInstanceUnavailableError,
  type BuildPreviewServer,
} from "./build-preview-server.types";

vi.mock("cloudflare:workers", () => ({ env: {} }));

const TOKEN = "0123456789abcdef0123456789abcdef01234567";
const HOST = `bp-${TOKEN}.preview.example.test`;

function record(overrides: Record<string, unknown> = {}) {
  return {
    id: "cap-1",
    storefrontId: "sf-1",
    themeId: "th-1",
    buildId: "build-1",
    userId: "admin-1",
    expiresAt: "2026-10-07T01:00:00.000Z",
    revokedAt: null,
    build: {
      storefrontId: "sf-1",
      themeId: "th-1",
      status: "succeeded",
      artifactPrefix: "builds/1/",
      contentPublicationId: "pub-1",
    },
    themeLive: true,
    user: { role: "admin", banned: false },
    ...overrides,
  };
}

function setup(
  options: {
    record?: ReturnType<typeof record> | null;
    server?: Partial<BuildPreviewServer> | null;
    build?: ReturnType<typeof fixtureBuild>["build"] | null;
  } = {},
) {
  const server = {
    kind: "local-sidecar" as const,
    fetch: vi.fn(async () => new Response("from-instance")),
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    ...options.server,
  };
  const fixture = fixtureBuild();
  const getPublishedDocument = vi.fn(async () => ({ sections: [] }));
  const deps: BuildPreviewRequestDeps = {
    env: { THEME_PREVIEW_HOSTNAME: "preview.example.test" },
    capabilityDal: {
      findByTokenHash: async (hash: string) =>
        hash === (await hashBuildPreviewToken(TOKEN))
          ? options.record === undefined
            ? record()
            : options.record
          : null,
    } as unknown as StorefrontBuildPreviewCapabilityDAL,
    readBuild: async () =>
      options.build === undefined ? fixture.build : options.build,
    r2Bucket: fixture.r2Bucket,
    contentPorts: { getPublishedDocument } as never,
    server: () =>
      options.server === null
        ? {
            enabled: false,
            reason: "BUILD_PREVIEW_UNCONFIGURED",
            message: "off",
          }
        : { enabled: true, server },
    now: new Date("2026-10-07T00:00:00.000Z"),
  };
  return { deps, server, getPublishedDocument };
}

const request = (path: string, init: RequestInit & { host?: string } = {}) =>
  new Request(`https://${init.host ?? HOST}${path}`, init);

describe("a request on a Build Preview host", () => {
  it("is not handled on any other host", async () => {
    const { deps } = setup();
    expect(
      await handleBuildPreviewRequest(
        request("/", { host: "preview.example.test" }),
        deps,
      ),
    ).toBeNull();
    expect(
      await handleBuildPreviewRequest(
        request("/", { host: `5173-abc.preview.example.test` }),
        deps,
      ),
    ).toBeNull();
  });

  it.each([
    [null, 404, "CAPABILITY_UNKNOWN"],
    [
      record({ revokedAt: "2026-10-06T00:00:00.000Z" }),
      410,
      "CAPABILITY_REVOKED",
    ],
    [
      record({ expiresAt: "2026-10-06T00:00:00.000Z" }),
      410,
      "CAPABILITY_EXPIRED",
    ],
    [
      record({ user: { role: "guest", banned: false } }),
      403,
      "USER_NOT_AUTHORIZED",
    ],
    [
      record({ build: { ...record().build, status: "failed" } }),
      409,
      "BUILD_NOT_PREVIEWABLE",
    ],
  ])(
    "is refused, without reaching an instance, for %#",
    async (stored, status, reason) => {
      const { deps, server } = setup({ record: stored });
      const response = await handleBuildPreviewRequest(
        request("/app.js"),
        deps,
      );
      expect(response?.status).toBe(status);
      expect(await response?.text()).toContain(reason);
      expect(response?.headers.get("cache-control")).toBe("no-store");
      expect(server.fetch).not.toHaveBeenCalled();
    },
  );

  it("answers /_morph/content itself, from the build's snapshot", async () => {
    const { deps, server, getPublishedDocument } = setup();
    const response = await handleBuildPreviewRequest(
      request("/_morph/content?path=/"),
      deps,
    );
    expect(response?.status).toBe(200);
    expect(getPublishedDocument).toHaveBeenCalledWith(
      expect.objectContaining({ publicationId: "pub-1" }),
    );
    expect(server.fetch).not.toHaveBeenCalled();
  });

  it("forwards to the capability's own instance", async () => {
    const { deps, server } = setup();
    const response = await handleBuildPreviewRequest(
      request("/products"),
      deps,
    );
    expect(await response?.text()).toBe("from-instance");
    expect(server.fetch).toHaveBeenCalledWith("cap-1", expect.any(Request));
    expect(server.start).not.toHaveBeenCalled();
  });

  it("forwards a page load's address untouched and answers it directly", async () => {
    const { deps, server } = setup();
    const response = await handleBuildPreviewRequest(
      request("/products?q=a+b&x=%2F&x=2", {
        headers: { "sec-fetch-dest": "iframe" },
      }),
      deps,
    );
    expect(response?.status).toBe(200);
    expect(await response?.text()).toBe("from-instance");
    const forwarded = vi.mocked(server.fetch).mock.calls[0]?.[1];
    expect(forwarded?.url).toBe(`https://${HOST}/products?q=a+b&x=%2F&x=2`);
  });

  it("forwards a Theme's Authorization but not a Morph secret API key", async () => {
    const morphKey = `sk_123e4567-e89b-12d3-a456-426614174000_${"a".repeat(48)}`;
    const { deps, server } = setup();
    await handleBuildPreviewRequest(
      request("/account", { headers: { authorization: "Bearer theme-token" } }),
      deps,
    );
    await handleBuildPreviewRequest(
      request("/account", { headers: { authorization: `Basic ${morphKey}` } }),
      deps,
    );
    const sent = vi.mocked(server.fetch).mock.calls.map((call) => call[1]);
    expect(sent[0]?.headers.get("authorization")).toBe("Bearer theme-token");
    expect(sent[1]?.headers.has("authorization")).toBe(false);
  });

  it("starts the instance from the verified artifact when there is none", async () => {
    let running = false;
    const { deps, server } = setup({
      server: {
        fetch: vi.fn(async () => (running ? new Response("started") : null)),
        start: vi.fn(async () => {
          running = true;
        }),
      },
    });
    const siteSecrets = vi.fn(async () => ({ API_KEY: "placeholder" }));
    const response = await handleBuildPreviewRequest(request("/"), {
      ...deps,
      siteSecrets,
    });
    expect(await response?.text()).toBe("started");
    expect(server.start).toHaveBeenCalledWith(
      expect.objectContaining({
        siteEnv: { API_KEY: "placeholder" },
        instanceId: "cap-1",
        contentOrigin: `https://${HOST}`,
        contentUpstream: "https://localhost:443",
        artifact: expect.objectContaining({ buildId: "build-1" }),
      }),
    );
  });

  describe("a static file of the build", () => {
    const page = "<!doctype html><p>prerendered</p>";
    const built = () =>
      fixtureBuild({
        files: {
          "runtime/client/index.html": page,
          "runtime/client/about/index.html": page,
          "runtime/client/intro.webm": "0123456789",
        },
      });
    const withBuild = () => {
      const fixture = built();
      const made = setup({ build: fixture.build });
      return { ...made, deps: { ...made.deps, r2Bucket: fixture.r2Bucket } };
    };

    it("serves verified media ranges after capability and cache checks", async () => {
      const { deps, server } = withBuild();
      const get = (headers: Record<string, string>) =>
        handleBuildPreviewRequest(request("/intro.webm", { headers }), deps);
      const response = await get({ range: "bytes=2-5" });
      expect(response?.status).toBe(206);
      expect(response?.headers.get("content-range")).toBe("bytes 2-5/10");
      expect(await response?.text()).toBe("2345");
      const cached = await get({
        range: "bytes=2-5", "if-none-match": response!.headers.get("etag")!,
      });
      expect(cached?.status).toBe(304);
      expect(cached?.headers.has("content-range")).toBe(false);
      expect(server.fetch).not.toHaveBeenCalled();
      expect(server.start).not.toHaveBeenCalled();
    });

    it("is answered from storage, without an instance", async () => {
      const { deps, server } = withBuild();
      const response = await handleBuildPreviewRequest(request("/?a=1"), deps);
      expect(response?.status).toBe(200);
      expect(await response?.text()).toBe(page);
      expect(response?.headers.get("cache-control")).toBe(
        "public, max-age=0, must-revalidate",
      );
      expect(response?.headers.get("x-robots-tag")).toBe("noindex");
      expect(server.fetch).not.toHaveBeenCalled();
      expect(server.start).not.toHaveBeenCalled();
    });

    it("is not sent again to a browser that has it", async () => {
      const { deps } = withBuild();
      const first = await handleBuildPreviewRequest(request("/app.css"), deps);
      const etag = first!.headers.get("etag")!;
      expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
      const again = await handleBuildPreviewRequest(
        request("/app.css", { headers: { "if-none-match": etag } }),
        deps,
      );
      expect(again?.status).toBe(304);
    });

    it("sends a folder's page to its slash address, query kept", async () => {
      const { deps, server } = withBuild();
      const response = await handleBuildPreviewRequest(
        request("/about?a=1"),
        deps,
      );
      expect(response?.status).toBe(307);
      expect(response?.headers.get("location")).toBe("/about/?a=1");
      expect(server.fetch).not.toHaveBeenCalled();
    });

    it("leaves a write, and a path that is no file, to the instance", async () => {
      const { deps, server } = withBuild();
      await handleBuildPreviewRequest(
        request("/", { method: "POST", body: "x" }),
        deps,
      );
      await handleBuildPreviewRequest(request("/api/contact"), deps);
      expect(server.fetch).toHaveBeenCalledTimes(2);
    });

    it("never answers a file the platform does not deploy", async () => {
      const { deps, server } = withBuild();
      await handleBuildPreviewRequest(request("/.assetsignore"), deps);
      expect(server.fetch).toHaveBeenCalledOnce();
    });

    it("does not send bytes that are not the manifest's", async () => {
      const fixture = built();
      const made = setup({
        build: fixture.build,
        server: { fetch: vi.fn(async () => null) },
      });
      const deps = {
        ...made.deps,
        r2Bucket: {
          get: async (key: string) => {
            const object = await fixture.r2Bucket.get(key);
            if (!object || !key.endsWith("/app.css")) return object;
            const bytes = new TextEncoder().encode("body{color:blu}");
            return { ...object, arrayBuffer: async () => bytes.buffer };
          },
        } as never,
      };
      const response = await handleBuildPreviewRequest(
        request("/app.css"),
        deps,
      );
      expect(response?.status).toBe(409);
      expect(await response?.text()).toContain("ARTIFACT_INTEGRITY");
    });

    it("still verifies the capability first", async () => {
      const fixture = built();
      const made = setup({
        build: fixture.build,
        record: record({ revokedAt: "2026-10-06T00:00:00.000Z" }),
      });
      const response = await handleBuildPreviewRequest(request("/app.css"), {
        ...made.deps,
        r2Bucket: fixture.r2Bucket,
      });
      expect(response?.status).toBe(410);
    });
  });

  it("tells a container Theme its content origin on a port its egress policy sees", async () => {
    let running = false;
    const fetches: Request[] = [];
    const { deps, server } = setup({
      server: {
        kind: "cloudflare-sandbox",
        fetch: vi.fn(async (_id: string, forwarded: Request) => {
          fetches.push(forwarded);
          return running ? new Response("started") : null;
        }),
        start: vi.fn(async () => {
          running = true;
        }),
      },
    });
    await handleBuildPreviewRequest(new Request(`http://${HOST}:3300/`), deps);
    expect(server.start).toHaveBeenCalledWith(
      expect.objectContaining({ contentOrigin: `http://${HOST}` }),
    );
    expect(server.start).not.toHaveBeenCalledWith(
      expect.objectContaining({ contentUpstream: expect.anything() }),
    );
    expect(fetches.at(-1)?.headers.get("x-morph-content-origin")).toBe(
      `http://${HOST}`,
    );
  });

  it("does not start an instance from an artifact that fails verification", async () => {
    const tampered = fixtureBuild({
      manifest: { files: [] } as never,
    }).build;
    const { deps, server } = setup({
      server: { fetch: vi.fn(async () => null) },
      build: tampered,
    });
    const response = await handleBuildPreviewRequest(request("/"), deps);
    expect(response?.status).toBe(409);
    expect(server.start).not.toHaveBeenCalled();
  });

  describe("when the instance's container could not be started", () => {
    const unavailable = () =>
      setup({
        server: {
          kind: "cloudflare-sandbox",
          fetch: vi.fn(async () => {
            throw new BuildPreviewInstanceUnavailableError(
              "BUILD_PREVIEW_CONTAINER_UNAVAILABLE: Container failed to start",
            );
          }),
        },
      });

    it("gives the frame a page that loads the address again, not an error it stays on", async () => {
      const { deps, server } = unavailable();
      const response = await handleBuildPreviewRequest(
        request("/products?q=a%20b", {
          headers: { "sec-fetch-dest": "iframe" },
        }),
        deps,
      );
      expect(response?.status).toBe(503);
      expect(response?.headers.get("retry-after")).toBe(
        String(BUILD_PREVIEW_STARTING_RETRY_SECONDS),
      );
      expect(response?.headers.get("cache-control")).toBe("no-store");
      expect(response?.headers.get("content-type")).toContain("text/html");
      expect(response?.headers.get("content-security-policy")).toBe(
        "default-src 'none'",
      );
      const html = await response?.text();
      expect(html).toContain(
        `<meta http-equiv="refresh" content="${BUILD_PREVIEW_STARTING_RETRY_SECONDS}; url=/products?q=a%20b&amp;${BUILD_PREVIEW_START_ATTEMPT_PARAM}=2">`,
      );
      expect(html).not.toContain("<script");
      expect(server.start).not.toHaveBeenCalled();
    });

    it("counts each reload on the address it reloads", async () => {
      const { deps } = unavailable();
      const response = await handleBuildPreviewRequest(
        request(`/?${BUILD_PREVIEW_START_ATTEMPT_PARAM}=3`, {
          headers: { "sec-fetch-dest": "iframe" },
        }),
        deps,
      );
      expect(await response?.text()).toContain(
        `url=/?${BUILD_PREVIEW_START_ATTEMPT_PARAM}=4">`,
      );
    });

    it("stops reloading at the bound and names the failure by its code", async () => {
      const { deps, server } = unavailable();
      const response = await handleBuildPreviewRequest(
        request(
          `/products?q=1&${BUILD_PREVIEW_START_ATTEMPT_PARAM}=${BUILD_PREVIEW_START_MAX_ATTEMPTS}`,
          { headers: { "sec-fetch-dest": "iframe" } },
        ),
        deps,
      );
      expect(server.fetch).toHaveBeenCalled();
      expect(response?.status).toBe(503);
      expect(response?.headers.get("retry-after")).toBeNull();
      expect(response?.headers.get("content-security-policy")).toBe(
        "default-src 'none'",
      );
      const html = await response!.text();
      expect(html).not.toContain("http-equiv");
      expect(html).not.toContain("<script");
      expect(html).toContain("BUILD_PREVIEW_CONTAINER_UNAVAILABLE");
      // Only the code: nothing of the platform's own message.
      expect(html).not.toContain("Container failed to start");
      expect(html).toContain('<a href="/products?q=1">Try again</a>');
    });

    it("never forwards the counter, and leaves the address once started", async () => {
      const forwarded: Request[] = [];
      const { deps } = setup({
        server: {
          fetch: vi.fn(async (_id: string, sent: Request) => {
            forwarded.push(sent);
            return new Response("theme page");
          }),
        },
      });
      const response = await handleBuildPreviewRequest(
        request(`/products?q=1&${BUILD_PREVIEW_START_ATTEMPT_PARAM}=2&b=2`, {
          headers: { "sec-fetch-dest": "iframe" },
        }),
        deps,
      );
      expect(forwarded.at(-1)?.url).toBe(`https://${HOST}/products?q=1&b=2`);
      expect(response?.status).toBe(302);
      expect(response?.headers.get("location")).toBe("/products?q=1&b=2");
    });

    describe("sends the browser only to this same origin", () => {
      const unescape = (value: string) => value.replaceAll("&amp;", "&");
      const resolvesHere = (target: string) =>
        new URL(target, `https://${HOST}/`).host === HOST;

      it.each(["//evil.example/x", "/\\evil.example/x", "///evil.example/x"])(
        "redirects %s, once started, to a path here",
        async (path) => {
          const { deps } = setup();
          const response = await handleBuildPreviewRequest(
            request(`${path}?${BUILD_PREVIEW_START_ATTEMPT_PARAM}=2`, {
              headers: { "sec-fetch-dest": "iframe" },
            }),
            deps,
          );
          expect(response?.status).toBe(302);
          const location = response!.headers.get("location")!;
          expect(location).toBe("/evil.example/x");
          expect(resolvesHere(location)).toBe(true);
        },
      );

      it.each(["//evil.example/x", "/\\evil.example/x"])(
        "reloads %s, and offers to try again, on a path here",
        async (path) => {
          const { deps } = unavailable();
          const reload = await handleBuildPreviewRequest(
            request(path, { headers: { "sec-fetch-dest": "iframe" } }),
            deps,
          );
          const refresh = /url=([^"]+)">/.exec(await reload!.text())?.[1];
          expect(unescape(refresh!)).toBe(
            `/evil.example/x?${BUILD_PREVIEW_START_ATTEMPT_PARAM}=2`,
          );
          expect(resolvesHere(unescape(refresh!))).toBe(true);

          const bounded = await handleBuildPreviewRequest(
            request(
              `${path}?${BUILD_PREVIEW_START_ATTEMPT_PARAM}=${BUILD_PREVIEW_START_MAX_ATTEMPTS}`,
              { headers: { "sec-fetch-dest": "iframe" } },
            ),
            deps,
          );
          const href = /<a href="([^"]+)">/.exec(await bounded!.text())?.[1];
          expect(unescape(href!)).toBe("/evil.example/x");
          expect(resolvesHere(unescape(href!))).toBe(true);
        },
      );
    });

    it("still verifies the capability first for a counted reload", async () => {
      const { deps, server } = setup({
        record: record({ revokedAt: "2026-10-06T00:00:00.000Z" }),
      });
      const response = await handleBuildPreviewRequest(
        request(`/?${BUILD_PREVIEW_START_ATTEMPT_PARAM}=2`, {
          headers: { "sec-fetch-dest": "iframe" },
        }),
        deps,
      );
      expect(response?.status).toBe(410);
      expect(server.fetch).not.toHaveBeenCalled();
    });

    it("tells a sub-resource to retry, in plain text", async () => {
      const { deps } = unavailable();
      const response = await handleBuildPreviewRequest(
        request("/assets/app.js", { headers: { "sec-fetch-dest": "script" } }),
        deps,
      );
      expect(response?.status).toBe(503);
      expect(response?.headers.get("retry-after")).toBe(
        String(BUILD_PREVIEW_STARTING_RETRY_SECONDS),
      );
      expect(response?.headers.get("content-type")).toContain("text/plain");
      expect(await response?.text()).toContain("BUILD_PREVIEW_STARTING");
    });

    it("still verifies the capability first", async () => {
      const { deps, server } = setup({
        record: record({ revokedAt: "2026-10-06T00:00:00.000Z" }),
        server: {
          fetch: vi.fn(async () => {
            throw new BuildPreviewInstanceUnavailableError("unavailable");
          }),
        },
      });
      const response = await handleBuildPreviewRequest(request("/"), deps);
      expect(response?.status).toBe(410);
      expect(server.fetch).not.toHaveBeenCalled();
    });

    it("does not hide any other failure behind a retry", async () => {
      const { deps } = setup({
        server: {
          fetch: vi.fn(async () => null),
          start: vi.fn(async () => {
            throw new Error("BUILD_PREVIEW_CONTAINER_EXITED: 1");
          }),
        },
      });
      await expect(
        handleBuildPreviewRequest(request("/"), deps),
      ).rejects.toThrow("BUILD_PREVIEW_CONTAINER_EXITED");
    });
  });

  it("says so when this environment cannot run one", async () => {
    const { deps } = setup({ server: null });
    const response = await handleBuildPreviewRequest(request("/"), deps);
    expect(response?.status).toBe(503);
    expect(await response?.text()).toContain("BUILD_PREVIEW_UNCONFIGURED");
  });

  describe("a conditional request (cloudflare/workerd#7597)", () => {
    const ETAG = 'W/"2117-abc"';
    const LAST_MODIFIED = "Wed, 09 Dec 2026 10:00:00 GMT";

    /** An instance that answers with a body it records the cancel of. */
    function instance(
      init: { status?: number; headers?: Record<string, string> } = {},
    ) {
      const cancelled = vi.fn();
      const fetch = vi.fn(
        async (_id: string, _request: Request) =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("export {}"));
                controller.close();
              },
              cancel: cancelled,
            }),
            {
              status: init.status ?? 200,
              headers: init.headers ?? {
                "content-type": "text/javascript",
                "content-length": "9",
                etag: ETAG,
                "last-modified": LAST_MODIFIED,
                "cache-control": "no-cache",
                vary: "Origin",
              },
            },
          ),
      );
      return { fetch, cancelled };
    }

    const sentHeaders = (fetch: ReturnType<typeof instance>["fetch"]) =>
      fetch.mock.calls[0]![1].headers;

    it("requests an uncompressed upstream shell and forwards it before EOF", async () => {
      const { readable, writable } = new TransformStream<
        Uint8Array,
        Uint8Array
      >();
      const writer = writable.getWriter();
      const fetch = vi.fn(
        async (_id: string, _request: Request) =>
          new Response(readable, { headers: { "content-type": "text/html" } }),
      );
      const { deps } = setup({ server: { fetch } });
      const incoming = request("/deferred", {
        headers: { "accept-encoding": "gzip, br", accept: "text/html" },
      });
      const result = await handleBuildPreviewRequest(incoming, deps);
      expect(fetch.mock.calls[0]![1].headers.get("accept-encoding")).toBe(
        "identity",
      );
      expect(incoming.headers.get("accept-encoding")).toBe("gzip, br");
      const reader = result!.body!.getReader();
      const shell = new TextEncoder().encode("<main>");
      const sent = writer.write(shell);
      expect(await reader.read()).toEqual({ done: false, value: shell });
      await sent;
      await reader.cancel("navigation");
      await expect(writer.closed).rejects.toBe("navigation");
    });

    it("never carries a cache condition to the instance", async () => {
      const { fetch } = instance();
      const { deps } = setup({ server: { fetch } });
      await handleBuildPreviewRequest(
        request("/assets/index.js", {
          headers: {
            "if-none-match": ETAG,
            "if-modified-since": LAST_MODIFIED,
          },
        }),
        deps,
      );
      const sent = sentHeaders(fetch);
      expect(sent.has("if-none-match")).toBe(false);
      expect(sent.has("if-modified-since")).toBe(false);
    });

    it.each([
      ["the same tag", ETAG],
      ["the strong form of a weak tag", '"2117-abc"'],
      ["a list holding it", `"other", ${ETAG} , "third"`],
      ["*", "*"],
    ])(
      "answers 304 for If-None-Match with %s, without the instance's body",
      async (_label, ifNoneMatch) => {
        const { fetch } = instance();
        const { deps } = setup({ server: { fetch } });
        const response = await handleBuildPreviewRequest(
          request("/assets/index.js", {
            headers: { "if-none-match": ifNoneMatch },
          }),
          deps,
        );
        expect(response?.status).toBe(304);
        expect(response?.body).toBeNull();
        expect(response?.headers.get("etag")).toBe(ETAG);
        expect(response?.headers.get("last-modified")).toBe(LAST_MODIFIED);
        expect(response?.headers.get("cache-control")).toBe("no-cache");
        expect(response?.headers.get("vary")).toBe("Origin");
        expect(response?.headers.get("x-robots-tag")).toBe("noindex");
        expect(response?.headers.has("content-type")).toBe(false);
        expect(response?.headers.has("content-length")).toBe(false);
      },
    );

    it("does not leave the instance's body unread", async () => {
      const cancelled = vi.fn();
      const fetch = vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              pull() {},
              cancel: cancelled,
            }),
            { headers: { etag: ETAG } },
          ),
      );
      const { deps } = setup({ server: { fetch } });
      const response = await handleBuildPreviewRequest(
        request("/assets/index.js", { headers: { "if-none-match": ETAG } }),
        deps,
      );
      expect(response?.status).toBe(304);
      expect(cancelled).toHaveBeenCalled();
    });

    it("answers a HEAD's matching condition with 304 too", async () => {
      const { fetch } = instance();
      const { deps } = setup({ server: { fetch } });
      const response = await handleBuildPreviewRequest(
        request("/assets/index.js", {
          method: "HEAD",
          headers: { "if-none-match": ETAG },
        }),
        deps,
      );
      expect(response?.status).toBe(304);
    });

    it("passes the instance's 200 through when no tag matches", async () => {
      const { fetch } = instance();
      const { deps } = setup({ server: { fetch } });
      const response = await handleBuildPreviewRequest(
        request("/assets/index.js", {
          headers: {
            "if-none-match": '"other", W/"2117-abd"',
            // If-None-Match decides; this one is not looked at.
            "if-modified-since": LAST_MODIFIED,
          },
        }),
        deps,
      );
      expect(response?.status).toBe(200);
      expect(await response?.text()).toBe("export {}");
      expect(response?.headers.get("etag")).toBe(ETAG);
      expect(response?.headers.get("content-type")).toBe("text/javascript");
    });

    it("passes the 200 through when the instance sent no tag", async () => {
      const { fetch } = instance({
        headers: { "content-type": "text/javascript" },
      });
      const { deps } = setup({ server: { fetch } });
      const response = await handleBuildPreviewRequest(
        request("/assets/index.js", { headers: { "if-none-match": ETAG } }),
        deps,
      );
      expect(response?.status).toBe(200);
      expect(await response?.text()).toBe("export {}");
    });

    it.each([
      ["the same date", LAST_MODIFIED, 304],
      ["a later date", "Thu, 10 Dec 2026 10:00:00 GMT", 304],
      ["an earlier date", "Tue, 08 Dec 2026 10:00:00 GMT", 200],
      ["an invalid date", "yesterday", 200],
    ])(
      "answers If-Modified-Since with %s by the instance's Last-Modified",
      async (_label, since, status) => {
        const { fetch } = instance();
        const { deps } = setup({ server: { fetch } });
        const response = await handleBuildPreviewRequest(
          request("/assets/index.js", {
            headers: { "if-modified-since": since },
          }),
          deps,
        );
        expect(response?.status).toBe(status);
        if (status === 200) {
          expect(await response?.text()).toBe("export {}");
        } else {
          expect(response?.body).toBeNull();
          expect(response?.headers.get("last-modified")).toBe(LAST_MODIFIED);
        }
      },
    );

    it("passes the 200 through for If-Modified-Since without a Last-Modified", async () => {
      const { fetch } = instance({ headers: { etag: ETAG } });
      const { deps } = setup({ server: { fetch } });
      const response = await handleBuildPreviewRequest(
        request("/assets/index.js", {
          headers: { "if-modified-since": LAST_MODIFIED },
        }),
        deps,
      );
      expect(response?.status).toBe(200);
    });

    it("leaves a request that is not a GET or HEAD as it was sent", async () => {
      const { fetch } = instance();
      const { deps } = setup({ server: { fetch } });
      const response = await handleBuildPreviewRequest(
        request("/api/cart", {
          method: "PUT",
          body: "{}",
          headers: { "if-none-match": ETAG, "if-match": '"v1"' },
        }),
        deps,
      );
      const sent = sentHeaders(fetch);
      expect(sent.get("if-none-match")).toBe(ETAG);
      expect(sent.get("if-match")).toBe('"v1"');
      expect(response?.status).toBe(200);
      expect(await response?.text()).toBe("export {}");
    });

    it("keeps the conditions that never make an empty answer", async () => {
      const { fetch } = instance();
      const { deps } = setup({ server: { fetch } });
      await handleBuildPreviewRequest(
        request("/video.mp4", {
          headers: {
            range: "bytes=0-1",
            "if-range": ETAG,
            "if-match": ETAG,
            "if-unmodified-since": LAST_MODIFIED,
          },
        }),
        deps,
      );
      const sent = sentHeaders(fetch);
      expect(sent.get("if-range")).toBe(ETAG);
      expect(sent.get("if-match")).toBe(ETAG);
      expect(sent.get("if-unmodified-since")).toBe(LAST_MODIFIED);
    });

    it.each([404, 206, 302])(
      "passes the instance's %i through untouched",
      async (status) => {
        const { fetch } = instance({
          status,
          headers: { etag: ETAG, "last-modified": LAST_MODIFIED },
        });
        const { deps } = setup({ server: { fetch } });
        const response = await handleBuildPreviewRequest(
          request("/assets/index.js", {
            headers: {
              "if-none-match": ETAG,
              "if-modified-since": LAST_MODIFIED,
            },
          }),
          deps,
        );
        expect(response?.status).toBe(status);
        expect(await response?.text()).toBe("export {}");
      },
    );
  });
});

describe("static Astro preview on the capability host", () => {
  const path = "runtime/client/index.html";
  const sha256 =
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const manifestJson = {
    buildId: "build-1",
    storefrontId: "sf-1",
    themeId: "th-1",
    sourceRevisionId: "rev",
    compilerId: "astro-native",
    artifactEntry: path,
    files: [
      { path, sha256, sizeBytes: 3, contentType: "text/html" },
      {
        path: "runtime/client/other.js",
        sha256,
        sizeBytes: 3,
        contentType: "text/javascript",
      },
    ],
    runtime: {
      kind: "static",
      clientAssetsDirectory: "runtime/client",
      staticPages: [{ path: "/", artifactPath: path, sha256 }],
    },
  };
  async function preview(
    storefrontId: string,
    text: string,
    revoked = false,
    reads: string[] = [],
  ) {
    const original = record();
    const { deps } = setup({
      server: null,
      record: record({
        build: { ...original.build!, compilerId: "astro-native" },
        revokedAt: revoked ? "2026-10-06T00:00:00Z" : null,
      }),
    });
    const readBuild = vi.fn(async () => ({
      id: "build-1",
      storefrontId,
      themeId: "th-1",
      compilerId: "astro-native",
      contentPublicationId: "pub-1",
      contentDependency: "dependent",
      sourceRevisionId: "rev",
      artifactPrefix: "storefronts/sf-1/themes/th-1/builds/build-1",
      status: "succeeded",
      manifestJson,
    }));
    const response = await handleBuildPreviewRequest(request("/"), {
      ...deps,
      readBuild,
      env: { ...deps.env, MORPH_ASTRO_THEMES: "1" },
      r2Bucket: {
        get: async (key: string) => {
          reads.push(key);
          return {
            text: async () => JSON.stringify(manifestJson, null, 2),
            size: 3,
            arrayBuffer: async () => new TextEncoder().encode(text).buffer,
          };
        },
      } as never,
    });
    if (revoked) expect(readBuild).not.toHaveBeenCalled();
    return response!;
  }
  it("reads only the requested object after preview issuance", async () => {
    const reads: string[] = [];
    const result = await preview("sf-1", "abc", false, reads);
    expect(result.status).toBe(200);
    expect(reads).toEqual([
      "storefronts/sf-1/themes/th-1/builds/build-1/" + path,
    ]);
  });
  it("serves only the verified build without a preview executor", async () => {
    const response = await preview("sf-1", "abc");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.text()).toBe("abc");
    expect((await preview("sf-2", "abc")).status).toBe(409);
    expect((await preview("sf-1", "abd")).status).toBe(503);
    expect((await preview("sf-1", "abc", true)).status).toBe(410);
  });
});
