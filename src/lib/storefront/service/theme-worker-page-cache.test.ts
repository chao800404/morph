// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ResolvedStorefrontHost } from "./storefront-host-resolver";
import {
  DispatchNamespaceThemeRuntime,
  ServiceBindingThemeRuntime,
} from "./theme-runtimes";
import {
  themePageCacheModuleSource,
  workerConfigCachesPages,
} from "./theme-worker-page-cache";

const live = {
  hostname: "shop.example.com",
  storefrontId: "sf_1",
  releaseId: "rel_1",
  themeBuildId: "7f3c1a52-0000-4000-8000-000000000001",
  contentPublicationId: "pub_1",
} as unknown as ResolvedStorefrontHost;

type Init = RequestInit & { cf?: Record<string, unknown> };

/** What the Theme Worker's binding is called with, by each transport. */
async function call(
  transport: "service-binding" | "dispatch-namespace",
  request: Request,
  resolved: ResolvedStorefrontHost = live,
  options: { uncached?: true } = {},
): Promise<Init | undefined> {
  let init: Init | undefined;
  const binding = {
    async fetch(_request: Request, given?: RequestInit) {
      init = given as Init | undefined;
      return new Response("page");
    },
  };
  const runtime =
    transport === "service-binding"
      ? new ServiceBindingThemeRuntime(() => ({ ok: true, binding }))
      : new DispatchNamespaceThemeRuntime({ get: () => binding });
  const result = await runtime.handle({ request, resolved, ...options });
  expect(result.success).toBe(true);
  return init;
}

const get = (path = "/", headers: Record<string, string> = {}) =>
  new Request(`https://shop.example.com${path}`, { headers });

describe.each(["service-binding", "dispatch-namespace"] as const)(
  "Core's call to a Theme Worker's cache (%s)",
  (transport) => {
    const key = async (request: Request, resolved?: ResolvedStorefrontHost) =>
      (await call(transport, request, resolved))?.cf?.cacheKey;

    it("names one key per release, build, content and full address", async () => {
      const base = await key(get("/a?x=1"));
      expect(base).toEqual(expect.any(String));
      expect(await key(get("/a?x=1"))).toBe(base);
      const others = [
        await key(get("/b?x=1")),
        await key(get("/a?x=2")),
        await key(new Request("https://www.example.com/a?x=1")),
        await key(get("/a?x=1"), { ...live, releaseId: "rel_2" }),
        await key(get("/a?x=1"), {
          ...live,
          themeBuildId: "7f3c1a52-0000-4000-8000-000000000002",
        }),
        // A publish that changes content only.
        await key(get("/a?x=1"), { ...live, contentPublicationId: "pub_2" }),
        await key(get("/a?x=1"), {
          ...live,
          contentPublicationId: null,
        } as never),
      ];
      expect(new Set([base, ...others]).size).toBe(others.length + 1);
    });

    it.each([
      ["a cookie", { cookie: "cart=1" }],
      ["a credential", { authorization: "Bearer shopper" }],
      ["a range", { range: "bytes=0-1" }],
    ])("skips it for a request with %s", async (_name, headers) => {
      expect(await call(transport, get("/", headers))).toEqual({
        cache: "no-store",
      });
    });

    it("skips it when Core asks what the Worker does now", async () => {
      expect(await call(transport, get(), live, { uncached: true })).toEqual({
        cache: "no-store",
      });
    });

    it("counts a visitor who carries only Morph's own cookies as anonymous", async () => {
      expect(
        await key(get("/", { cookie: "__Host-morph-staff=grant" })),
      ).toEqual(expect.any(String));
    });

    it("keeps where the visitor is, which a Theme may read", async () => {
      const request = get();
      Object.defineProperty(request, "cf", { value: { country: "TW" } });
      expect((await call(transport, request))?.cf).toMatchObject({
        cacheKey: expect.any(String),
      });
    });

    it("leaves a write and an upgrade as they are, and skips it for HEAD", async () => {
      expect(
        await call(
          transport,
          new Request("https://shop.example.com/", {
            method: "POST",
            body: "a",
          }),
        ),
      ).toBeUndefined();
      expect(
        await call(transport, get("/", { upgrade: "websocket" })),
      ).toBeUndefined();
      expect(
        await call(
          transport,
          new Request("https://shop.example.com/", { method: "HEAD" }),
        ),
      ).toEqual({ cache: "no-store" });
    });
  },
);

describe("the module in front of a caching Theme's entry", () => {
  let directory = "";
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "morph-page-cache-"));
  });
  afterAll(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  async function load(name: string, entry: string) {
    const root = join(directory, name);
    await mkdir(join(root, "server"), { recursive: true });
    await writeFile(join(root, "server/index.mjs"), entry, "utf8");
    const path = join(root, "__morph_page_cache.mjs");
    await writeFile(
      path,
      themePageCacheModuleSource("server/index.mjs"),
      "utf8",
    );
    const loaded = (await import(
      /* @vite-ignore */ pathToFileURL(path).href
    )) as { default: { fetch(...args: unknown[]): Promise<Response> } };
    return (headers: Record<string, string>) =>
      loaded.default.fetch(
        new Request("https://shop.example.com/", { headers }),
        { ENV: "env" },
        { CTX: "ctx" },
      );
  }

  const ANSWER = `const answer = (request, env, ctx) => {
  const headers = new Headers({ "x-seen": env.ENV + ctx.CTX });
  const name = request.headers.get("x-name");
  if (name) headers.set(name, request.headers.get("x-value"));
  return new Response("page", { status: 203, headers });
};
`;
  it.each([
    ["an object", `${ANSWER}export default { fetch: answer };`],
    [
      "a class",
      `${ANSWER}export default class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } fetch(request) { return answer(request, this.env, this.ctx); } }`,
    ],
  ])(
    "marks an answer that says nothing about caching (%s)",
    async (name, entry) => {
      const fetch = await load(name.replace(" ", "-"), entry);
      const silent = await fetch({});
      expect(silent.headers.get("cache-control")).toBe("no-store");
      expect(silent.status).toBe(203);
      expect(silent.headers.get("x-seen")).toBe("envctx");
      expect(await silent.text()).toBe("page");

      for (const header of [
        "Cache-Control",
        "CDN-Cache-Control",
        "Cloudflare-CDN-Cache-Control",
      ]) {
        const declared = await fetch({
          "x-name": header,
          "x-value": "public, max-age=60, stale-while-revalidate=600",
        });
        expect(declared.headers.get(header)).toContain("max-age=60");
        expect(declared.headers.get("cache-control")).not.toBe("no-store");
      }
    },
  );
});

describe("workerConfigCachesPages", () => {
  it("is what the build's Worker config says, and only `true`", () => {
    expect(workerConfigCachesPages({ cache: { enabled: true } })).toBe(true);
    for (const cache of [
      undefined,
      null,
      true,
      {},
      { enabled: false },
      { enabled: "true" },
    ]) {
      expect(workerConfigCachesPages({ cache })).toBe(false);
    }
  });
});
