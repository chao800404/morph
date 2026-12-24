// @vitest-environment node
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The G3 content pin through the real Worker entry (`src/server.ts`), with the
 * real StorefrontProductionService, routing, render-context signing and SDK.
 *
 * With `global_fetch_strictly_public` on the Theme Worker (same-zone fetch
 * design, revision 2), a Theme's content read leaves the Theme as a public
 * request to its storefront hostname and comes back into Core through the
 * zone's front door: the same entry a visitor's request takes. These tests
 * stand that hop in with a global `fetch` that hands the request to the entry
 * unchanged, and check what the entry does with what arrives:
 *
 * - an inbound `x-morph-render-context` reaches the content endpoint as sent,
 *   and is trusted by its HMAC only: a pinned read is served from the release
 *   it names while another is active, and a tampered, expired or other-host
 *   context is refused;
 * - a read without one is served from the active release;
 * - Core resolves the storefront from `Host`, the URL being the fallback, so
 *   a context is bound to the host Core resolved, not the URL's;
 * - with no secret, a deployed Theme is never invoked.
 *
 * Only what the entry reads from outside is controlled: `cloudflare:workers`
 * (the bindings), the storefront DALs (D1), and the module boundaries the
 * entry exports or never reaches for a storefront host (sandboxes, the Start
 * handler).
 */

const fixture = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  active: 0,
  reads: [] as string[],
  themeCalls: 0,
  core: vi.fn(),
  // Start's request-scoped `getRequest()`, for the SDK's Start thin entry.
  scope: null as null | { getStore(): Request | undefined },
}));

const HOST = "shop.example.com";
const ALIAS = "alias.example.com";

vi.mock("cloudflare:workers", () => ({
  env: fixture.env,
  waitUntil: () => {},
}));
vi.mock("@/server/build-sandbox", () => ({ Sandbox: class {} }));
vi.mock("@/server/preview-sandbox", () => ({ PreviewSandbox: class {} }));
vi.mock("@/server/preview-container", () => ({
  PreviewContainer: class {},
  PreviewContainerEgress: class {},
}));
vi.mock("@/server/build-preview-sandbox", () => ({
  BuildPreviewSandbox: class {},
}));
vi.mock("@/server/build-container", () => ({
  BuildContainer: class {},
  BuildContainerEgress: class {},
}));
vi.mock("@/server/build-preview-container", () => ({
  BuildPreviewContainer: class {},
  BuildPreviewContainerEgress: class {},
}));
vi.mock("@cloudflare/sandbox", () => ({
  ContainerProxy: class {},
  proxyToSandbox: async () => null,
  getSandbox: () => ({}),
}));
vi.mock("@tanstack/react-start/server", () => ({
  createStartHandler: () => fixture.core,
  defaultStreamHandler: {},
  getRequest: () => {
    const request = fixture.scope?.getStore();
    if (!request) throw new Error("No Start request in scope.");
    return request;
  },
}));
vi.mock("@/lib/storefront/dal/storefront-domain.dal", () => ({
  storefrontDomainDal: {
    findServingHost: async (hostname: string) =>
      hostname === "shop.example.com" || hostname === "alias.example.com"
        ? {
            domain: { id: `dom_${hostname}`, storefrontId: "sf_1", hostname, status: "active" },
            storefront: { id: "sf_1", status: "published" },
            release: {
              themeId: "th_1",
              sourceRevisionId: "rev_1",
              themeBuildId: "bld_1",
              ...[
                { id: "rel_1", contentPublicationId: "pub_1" },
                { id: "rel_2", contentPublicationId: "pub_2" },
              ][fixture.active]!,
            },
            build: {
              id: "bld_1",
              storefrontId: "sf_1",
              themeId: "th_1",
              status: "succeeded",
              artifactPrefix: "themes/th_1/builds/bld_1",
              manifestJson: {
                artifactEntry: "preview/index.html",
                files: [],
                runtime: {
                  kind: "cloudflare-worker",
                  workerEntry: "runtime/server/index.js",
                  clientAssetsDirectory: "runtime/client",
                },
              },
            },
            routeMappings: [],
          }
        : null,
  },
}));
vi.mock("@/lib/storefront/dal/storefront-content-publication.dal", () => ({
  storefrontContentPublicationDal: {
    getPublishedTemplateDocument: async (input: { publicationId: string }) => {
      fixture.reads.push(input.publicationId);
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
    getPublishedPageDocument: async () => null,
    getPublishedRouteDocument: async () => null,
    listPublishedAssetKeys: async () => new Map(),
  },
}));

const { morph: startMorph } =
  await import("../packages/morph-sdk/start/index");
const entry = (await import("./server")).default;

const SECRET = "entry-render-context-secret";

/**
 * The Theme Worker behind THEME_WORKER: it renders "/" by reading its content
 * twice through the SDK, and a publish lands between the reads.
 */
const themeScope = new AsyncLocalStorage<Request>();
const themeWorker = {
  fetch: async (request: Request) =>
    themeScope.run(request, async () => {
      fixture.themeCalls += 1;
      const first = await startMorph.pages.get("/");
      fixture.active = 1;
      const second = await startMorph.pages.get("/");
      return Response.json({
        release: request.headers.get("x-morph-release-id"),
        headings: [first, second].map(
          (page) => (page["starter-hero"] as { heading: string }).heading,
        ),
      });
    }),
};

/** What the zone's front door does with a Theme's public fetch: the entry. */
async function viaEntry(request: Request): Promise<Response> {
  return entry.fetch(
    ...([request] as unknown as Parameters<typeof entry.fetch>),
  );
}

/** A render context Core issued for a page request on `host`. */
let issued: string | null = null;
async function contextFor(host = HOST): Promise<string> {
  issued = null;
  const capture = {
    fetch: async (request: Request) => {
      issued = request.headers.get("x-morph-render-context");
      return new Response("ok");
    },
  };
  fixture.env.THEME_WORKER = capture;
  await viaEntry(new Request(`https://${host}/`));
  fixture.env.THEME_WORKER = themeWorker;
  if (!issued) throw new Error("No render context was issued.");
  return issued;
}

function contentRead(
  context: string | null,
  options: { url?: string; host?: string } = {},
): Request {
  const headers = new Headers();
  if (context !== null) headers.set("x-morph-render-context", context);
  if (options.host) headers.set("host", options.host);
  return new Request(options.url ?? `https://${HOST}/_morph/content?path=/`, {
    headers,
  });
}

const HERO = (publicationId: string) => ({
  slots: { "starter-hero": { heading: publicationId } },
  hiddenSlots: [],
});

beforeEach(() => {
  for (const key of Object.keys(fixture.env)) delete fixture.env[key];
  Object.assign(fixture.env, {
    PUBLIC_URL: "https://cms.morph.example",
    THEME_PREVIEW_HOSTNAME: "preview.morph.example",
    THEME_WORKER: themeWorker,
    THEME_PREVIEW_SECRET: SECRET,
  });
  fixture.active = 0;
  fixture.reads.length = 0;
  fixture.themeCalls = 0;
  fixture.scope = themeScope;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      viaEntry(new Request(input, init)),
    ),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  fixture.scope = null;
});

describe("the render context through the real Worker entry", () => {
  it("keeps one render's content reads on its release while another goes live", async () => {
    const res = await viaEntry(new Request(`https://${HOST}/`));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      release: "rel_1",
      headings: ["pub_1", "pub_1"],
    });
    expect(new Set(fixture.reads)).toEqual(new Set(["pub_1"]));
    expect(core()).toBe(0);
  });

  it("serves the next page request from the release that is now active", async () => {
    await viaEntry(new Request(`https://${HOST}/`));
    fixture.reads.length = 0;

    const res = await viaEntry(new Request(`https://${HOST}/`));

    expect(await res.json()).toEqual({
      release: "rel_2",
      headings: ["pub_2", "pub_2"],
    });
  });

  it("passes an inbound render context to the content endpoint as sent, and pins by its HMAC alone", async () => {
    const context = await contextFor();
    fixture.active = 1;

    const res = await viaEntry(contentRead(context));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(HERO("pub_1"));
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
    expect(res.headers.get("ETag")).toContain("rel_1");
  });

  it("serves the active release to a read whose context was stripped", async () => {
    fixture.active = 1;

    const res = await viaEntry(contentRead(null));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(HERO("pub_2"));
    expect(res.headers.get("Cache-Control")).toBe(
      "public, max-age=60, must-revalidate",
    );
    expect(res.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
    expect(res.headers.get("CDN-Cache-Control")).toBe("no-store");
  });

  it("refuses a tampered context with 409, reading nothing", async () => {
    const context = await contextFor();
    const [version, body, signature] = context.split(".") as [
      string,
      string,
      string,
    ];
    // One bit of the decoded signature's first byte, re-encoded: changing a
    // base64url character could touch only padding bits and decode to the
    // same bytes.
    const signatureBytes = Buffer.from(signature, "base64url");
    signatureBytes[0] = signatureBytes[0]! ^ 0x01;
    const flipped = signatureBytes.toString("base64url");
    expect(flipped).not.toBe(signature);
    // The same payload naming the other release, with the old signature.
    const payload = JSON.parse(
      Buffer.from(body, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const repointed = Buffer.from(
      JSON.stringify({ ...payload, r: "rel_2", p: "pub_2" }),
    ).toString("base64url");
    fixture.reads.length = 0;

    for (const tampered of [
      `${version}.${body}.${flipped}`,
      `${version}.${repointed}.${signature}`,
      "not-a-context",
      "",
    ]) {
      const res = await viaEntry(contentRead(tampered));
      expect(res.status, tampered).toBe(409);
      expect(await res.text()).toContain("RENDER_CONTEXT_INVALID");
    }
    expect(fixture.reads).toEqual([]);
  });

  it("refuses an expired context with 409", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T12:00:00Z"));
    const context = await contextFor();
    vi.setSystemTime(new Date("2026-11-28T12:05:01Z"));
    fixture.reads.length = 0;

    const res = await viaEntry(contentRead(context));

    expect(res.status).toBe(409);
    expect(fixture.reads).toEqual([]);
  });

  it("refuses a context issued for another host of the same storefront", async () => {
    const context = await contextFor(ALIAS);

    const res = await viaEntry(contentRead(context));

    expect(res.status).toBe(409);
    // ...and serves it on the host it was issued for.
    const own = await viaEntry(
      contentRead(context, { url: `https://${ALIAS}/_morph/content?path=/` }),
    );
    expect(own.status).toBe(200);
  });

  it("binds the context to the host Core resolved from Host, not to the URL", async () => {
    // Issued for a page request whose Host was the alias, URL notwithstanding.
    issued = null;
    fixture.env.THEME_WORKER = {
      fetch: async (request: Request) => {
        issued = request.headers.get("x-morph-render-context");
        return new Response("ok");
      },
    };
    await viaEntry(
      new Request(`https://${HOST}/`, { headers: { host: ALIAS } }),
    );
    fixture.env.THEME_WORKER = themeWorker;
    const context = issued!;
    expect(context).toEqual(expect.any(String));

    // Same URL, Host the alias: the host Core resolves matches.
    const aliased = await viaEntry(contentRead(context, { host: ALIAS }));
    expect(aliased.status).toBe(200);
    // Same URL, Host the URL's own: another host, so refused.
    const mismatched = await viaEntry(contentRead(context, { host: HOST }));
    expect(mismatched.status).toBe(409);
  });

  it("falls back to BETTER_AUTH_SECRET, as the resolver does", async () => {
    delete fixture.env.THEME_PREVIEW_SECRET;
    fixture.env.BETTER_AUTH_SECRET = "auth-secret-fallback";

    const res = await viaEntry(new Request(`https://${HOST}/`));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      release: "rel_1",
      headings: ["pub_1", "pub_1"],
    });
  });

  it("with no secret at all, answers 503 RENDER_CONTEXT_UNCONFIGURED and never invokes the Theme", async () => {
    delete fixture.env.THEME_PREVIEW_SECRET;
    vi.stubEnv("THEME_PREVIEW_SECRET", "");
    vi.stubEnv("BETTER_AUTH_SECRET", "");
    vi.stubEnv("AUTH_SECRET", "");
    fixture.env.BETTER_AUTH_SECRET = "   ";
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await viaEntry(new Request(`https://${HOST}/`));

      expect(res.status).toBe(503);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.text()).toMatch(/^RENDER_CONTEXT_UNCONFIGURED: /);
      expect(fixture.themeCalls).toBe(0);
      expect(fixture.reads).toEqual([]);
      // Core's own content endpoint still answers.
      const content = await viaEntry(contentRead(null));
      expect(content.status).toBe(200);
    } finally {
      error.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

function core(): number {
  return fixture.core.mock.calls.length;
}
