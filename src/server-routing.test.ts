// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which plane the Worker entry (`src/server.ts`) hands a request to, decided
 * by hostname alone and in this order: a Build Preview host, a Live Preview
 * (sandbox) host, a storefront host, and only then Morph Core itself.
 *
 * These planes read different content: Build Preview a build's sealed
 * snapshot behind its capability, Live Preview a draft snapshot, a storefront
 * the active release's publication. So exactly one of them may answer a
 * request, and a merchant's domain may never be read as a preview host.
 *
 * The real entry and the real hostname rules run
 * (`storefront-request-routing.ts`, `preview-proxy-credentials.ts`,
 * `build-preview-capability.ts`); each plane's handler is a spy at the module
 * boundary the entry imports it through.
 */

const spies = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  buildPreview: vi.fn(),
  sandboxProxy: vi.fn(),
  previewAccess: vi.fn(),
  storefront: vi.fn(),
  core: vi.fn(),
  platformAsset: vi.fn(),
  previewMedia: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  env: spies.env,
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
  proxyToSandbox: spies.sandboxProxy,
  getSandbox: () => ({}),
}));
vi.mock("@/server/dev-preview-passthrough", () => ({
  restoreDevPreviewRequest: () => null,
}));
vi.mock("@/server/preview-access-request", () => ({
  servePreviewAccessRequest: spies.previewAccess,
}));
vi.mock("@/server/build-preview-request", () => ({
  serveBuildPreviewRequest: spies.buildPreview,
}));
vi.mock("@/lib/storefront/service/preview-sandbox-binding", () => ({
  previewProxyEnv: (bindings: unknown) => bindings,
  previewSandboxBinding: () => ({}),
}));
vi.mock("@/lib/storefront/service/preview-proxy-observation", () => ({
  previewResponseObservation: () => false,
  observePreviewProxyResponse: async () => {},
}));
vi.mock("@/lib/storefront/service/preview-proxy-response", () => ({
  proxyPreviewModuleRequest: (
    request: Request,
    proxy: (request: Request) => Promise<Response | null>,
  ) => proxy(request),
  finishPreviewResponse: (response: Response) => response,
}));
vi.mock("@/lib/storefront/service/storefront-production.service", () => ({
  StorefrontProductionService: class {
    handleRequest(request: Request) {
      return spies.storefront(request);
    }
  },
}));
vi.mock("@/lib/storefront/dal/storefront-content-publication.dal", () => ({
  storefrontContentPublicationDal: {},
}));
vi.mock("@/server/platform-assets", () => ({
  servePlatformAsset: spies.platformAsset,
}));
vi.mock("@/server/preview-media-request", () => ({
  handlePreviewMediaRequest: spies.previewMedia,
}));
vi.mock("@tanstack/react-start/server", () => ({
  createStartHandler: () => spies.core,
  defaultStreamHandler: {},
}));

const { buildPreviewTokenFromHost } =
  await import("@/lib/storefront/service/build-preview/build-preview-capability");
const entry = (await import("./server")).default;

const PREVIEW_HOSTNAME = "preview.morph.example";
const TOKEN = "a".repeat(40);
const PREVIEW_ID = "0123456789abcdef".repeat(2);
// The Sandbox SDK's own address, as it builds it: port, preview id, token.
const SDK_LABEL = `5173-${PREVIEW_ID}-tok_en`;

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(spies.env)) delete spies.env[key];
  Object.assign(spies.env, {
    THEME_PREVIEW_HOSTNAME: PREVIEW_HOSTNAME,
    PUBLIC_URL: "https://cms.morph.example",
  });
  // As the real composition root answers: a response for a Build Preview
  // host, null for anything else.
  spies.buildPreview.mockImplementation(async (request: Request) =>
    buildPreviewTokenFromHost(new URL(request.url).host, spies.env)
      ? new Response("build preview")
      : null,
  );
  spies.sandboxProxy.mockImplementation(async () => new Response("sandbox"));
  spies.previewAccess.mockImplementation(
    async () => new Response("preview-access"),
  );
  spies.storefront.mockImplementation(async () => new Response("storefront"));
  spies.core.mockImplementation(async () => new Response("core"));
  spies.platformAsset.mockImplementation(async () => null);
  spies.previewMedia.mockImplementation(
    async () => new Response("preview-media"),
  );
});

async function route(host: string, path = "/", init: RequestInit = {}) {
  // The Host header as well as the URL: a name with `_` is not one a URL
  // can spell, and the entry reads both.
  const url = /^[a-z0-9.-]+$/.test(host)
    ? `https://${host}${path}`
    : `https://placeholder.invalid${path}`;
  const headers = new Headers(init.headers);
  headers.set("host", host);
  const response = await entry.fetch(
    ...([new Request(url, { ...init, headers })] as unknown as Parameters<
      typeof entry.fetch
    >),
  );
  return {
    status: response.status,
    body: await response.text(),
    previewAccess: spies.previewAccess.mock.calls.length,
    answered: {
      buildPreview: (
        await Promise.all(spies.buildPreview.mock.results.map((r) => r.value))
      ).filter((value) => value !== null).length,
      sandbox: spies.sandboxProxy.mock.calls.length,
      storefront: spies.storefront.mock.calls.length,
      core: spies.core.mock.calls.length,
    },
  };
}

describe("the Worker entry's host routing", () => {
  it("hands a Build Preview host to Build Preview, and to nothing else", async () => {
    const { body, answered } = await route(`bp-${TOKEN}.${PREVIEW_HOSTNAME}`);
    expect(body).toBe("build preview");
    expect(answered).toEqual({
      buildPreview: 1,
      sandbox: 0,
      storefront: 0,
      core: 0,
    });
  });

  it("hands a Build Preview host's /_morph/content to Build Preview, never the published service", async () => {
    const { body, answered } = await route(
      `bp-${TOKEN}.${PREVIEW_HOSTNAME}`,
      "/_morph/content?path=/",
    );
    expect(body).toBe("build preview");
    expect(answered).toEqual({
      buildPreview: 1,
      sandbox: 0,
      storefront: 0,
      core: 0,
    });
  });

  it("refuses the Sandbox SDK's own preview host from outside, and hands it to nothing (#214 P2)", async () => {
    const { status, body, previewAccess, answered } = await route(
      `${SDK_LABEL}.${PREVIEW_HOSTNAME}`,
      "/_morph/content?path=/",
    );
    expect(status).toBe(404);
    expect(body).toBe("Not found.");
    expect(previewAccess).toBe(0);
    expect(answered).toEqual({
      buildPreview: 0,
      sandbox: 0,
      storefront: 0,
      core: 0,
    });
  });

  it("hands a pv- Live Preview host to the access check alone (#214 P2)", async () => {
    const host = `pv-${"0".repeat(32)}.${PREVIEW_HOSTNAME}`;
    const { body, previewAccess, answered } = await route(
      host,
      "/_morph/content?path=/",
    );
    expect(body).toBe("preview-access");
    expect(previewAccess).toBe(1);
    // The access check forwards a verified request itself; the entry hands
    // the host to no other plane.
    expect(answered).toEqual({
      buildPreview: 0,
      sandbox: 0,
      storefront: 0,
      core: 0,
    });
  });

  it("hands a pv- Live Preview host's page path to the access check alone, whatever a storefront maps to a subdomain", async () => {
    // Page subdomains are the published service's rule. A preview host never
    // reaches it, so a mapped page stays at its real path in a preview.
    const host = `pv-${"0".repeat(32)}.${PREVIEW_HOSTNAME}`;
    const { body, answered } = await route(host, "/member/profile?tab=1");
    expect(body).toBe("preview-access");
    expect(answered).toEqual({
      buildPreview: 0,
      sandbox: 0,
      storefront: 0,
      core: 0,
    });
    const [forwarded] = spies.previewAccess.mock.calls[0] as [Request];
    expect(new URL(forwarded.url).pathname + new URL(forwarded.url).search).toBe(
      "/member/profile?tab=1",
    );
  });

  it("hands a storefront host to the published service, and to nothing else", async () => {
    const { body, answered } = await route(
      "shop.example.com",
      "/_morph/content?path=/",
    );
    expect(body).toBe("storefront");
    expect(answered).toEqual({
      buildPreview: 0,
      sandbox: 0,
      storefront: 1,
      core: 0,
    });
  });

  it.each([
    // Shaped like a sandbox label, but on the merchant's own domain.
    "5173-sandbox-abc.shop.example.com",
    // Starts like a Build Preview label, on the merchant's own domain.
    `bp-${TOKEN}.shop.example.com`,
    "bp-shoes.example.com",
    // Ends like the preview hostname without being under it.
    `5173-sandbox-abc.not${PREVIEW_HOSTNAME}`,
    // Digit-led storefront names under the preview hostname itself, which a
    // loose `<digits>-…` rule used to claim as the SDK's host. With the
    // preview hostname at a zone apex these are ordinary campaign hosts.
    `2026-sale.${PREVIEW_HOSTNAME}`,
    `5173-sandbox-abc.${PREVIEW_HOSTNAME}`,
    `stg.${PREVIEW_HOSTNAME}`,
  ])("never treats the merchant domain %s as a preview", async (host) => {
    const { body, answered } = await route(host, "/_morph/content?path=/");
    expect(body).toBe("storefront");
    expect(answered).toEqual({
      buildPreview: 0,
      sandbox: 0,
      storefront: 1,
      core: 0,
    });
  });

  // #214 P2 closed the gap recorded here: the SDK host is refused above and a
  // pv- host reaches only the access check, whose per-request credential and
  // revocation rules are tested in preview-access.test.ts.

  it("leaves a platform host to Morph Core (control)", async () => {
    const { body, answered } = await route("cms.morph.example");
    expect(body).toBe("core");
    expect(answered).toEqual({
      buildPreview: 0,
      sandbox: 0,
      storefront: 0,
      core: 1,
    });
  });

  it("serves the CMS on no host but an exact platform hostname", async () => {
    // Under a wildcard Route the Worker receives every proxied name. One the
    // hostname rules cannot read is not a storefront, and must not be the
    // CMS for want of anything else.
    for (const host of [
      `foo_bar.${PREVIEW_HOSTNAME}`,
      `bp-bad_token.${PREVIEW_HOSTNAME}`,
      "foo_bar.morph.example",
      "cms_morph.example",
    ]) {
      for (const path of ["/", "/dashboard", "/sign-in", "/api/admin/products", "/favicon.ico"]) {
        const { status, body, answered } = await route(host, path);
        expect(status, `${host}${path}`).toBe(404);
        expect(body).toBe("Not found.");
        expect(answered).toMatchObject({ storefront: 0, core: 0 });
      }
    }
    expect(spies.platformAsset).not.toHaveBeenCalled();
  });

  it("never serves the CMS on a preview-shaped host its own handler declined", async () => {
    // A bp- label that is not a token, and a pv- host the access check hands
    // back: neither falls through to Morph Core.
    spies.previewAccess.mockImplementation(async () => null);
    for (const host of [
      `bp-short.${PREVIEW_HOSTNAME}`,
      `pv-${PREVIEW_ID}.${PREVIEW_HOSTNAME}`,
      `pv-short.${PREVIEW_HOSTNAME}`,
    ]) {
      const { answered } = await route(host, "/dashboard");
      expect(answered.core, host).toBe(0);
    }
    expect(spies.platformAsset).not.toHaveBeenCalled();
  });

  it("answers a Live Preview host's Store API reads from Morph's own app, past the access check", async () => {
    const host = `pv-${PREVIEW_ID}.${PREVIEW_HOSTNAME}`;
    for (const path of ["/api/store/products?limit=12", "/api/store/assets/abc"]) {
      const { body, previewAccess, answered } = await route(host, path);
      expect(body).toBe("core");
      expect(previewAccess).toBe(0);
      expect(answered).toMatchObject({ storefront: 0, sandbox: 0 });
    }
    expect(spies.core).toHaveBeenCalledTimes(2);
    expect(spies.platformAsset).not.toHaveBeenCalled();
  });

  it("leaves the rest of that prefix to the site's own server, behind the access check", async () => {
    // Never Morph's own app: a site with a route of its own there answers it.
    const host = `pv-${PREVIEW_ID}.${PREVIEW_HOSTNAME}`;
    for (const [path, method] of [
      ["/api/store/carts", "POST"],
      ["/api/store/products", "DELETE"],
      ["/api/store/locations", "GET"],
    ] as const) {
      spies.previewAccess.mockClear();
      const { previewAccess, answered } = await route(host, path, { method });
      expect(previewAccess, `${method} ${path}`).toBe(1);
      expect(answered).toMatchObject({ storefront: 0, core: 0 });
    }
  });

  it("refuses the carve-out on any other preview host", async () => {
    // The SDK's host is refused outright. A pv- label that names no preview
    // is not a preview host at all: it is left to the storefront plane,
    // which has no such domain (Settings refuses the label). Never the CMS.
    const sdk = await route(`${SDK_LABEL}.${PREVIEW_HOSTNAME}`, "/api/store/products");
    expect(sdk.status).toBe(404);
    expect(sdk.answered.core).toBe(0);
    const unnamed = await route(`pv-short.${PREVIEW_HOSTNAME}`, "/api/store/products");
    expect(unnamed.answered).toMatchObject({ core: 0, storefront: 1 });
  });

  describe("a sibling origin of the same site asking the CMS", () => {
    const sameSite = (mode: string, dest: string) => ({
      headers: {
        "sec-fetch-site": "same-site",
        "sec-fetch-mode": mode,
        "sec-fetch-dest": dest,
        cookie: "__Host-better-auth.session_token=staff",
      },
    });

    it("is refused a fetch() and an <img> before the app runs", async () => {
      for (const [path, init] of [
        ["/api/admin/inventory-items", sameSite("cors", "empty")],
        ["/api/admin/inventory-items", sameSite("no-cors", "image")],
        ["/store/sf/themes/th/editor", sameSite("no-cors", "image")],
        ["/store/sf/themes/th/editor", sameSite("navigate", "iframe")],
        ["/assets/abc.png", sameSite("no-cors", "image")],
      ] as const) {
        const { status, answered } = await route("cms.morph.example", path, init);
        expect(status, path).toBe(403);
        expect(answered.core).toBe(0);
      }
    });

    it("is refused a POST, form navigation included", async () => {
      const { status, answered } = await route("cms.morph.example", "/api/auth/sign-out", {
        method: "POST",
        ...sameSite("navigate", "document"),
      });
      expect(status).toBe(403);
      expect(answered.core).toBe(0);
    });

    it("may navigate to the CMS at the top level when user-activated", async () => {
      const { body, answered } = await route(
        "cms.morph.example",
        "/store/sf/themes/th/editor",
        {
          headers: {
            ...sameSite("navigate", "document").headers,
            "sec-fetch-user": "?1",
          },
        },
      );
      expect(body).toBe("core");
      expect(answered.core).toBe(1);
    });

    it("is refused a script-initiated top-level navigation (no Sec-Fetch-User: ?1)", async () => {
      const { status, answered } = await route(
        "cms.morph.example",
        "/store/sf/themes/th/editor",
        sameSite("navigate", "document"),
      );
      expect(status).toBe(403);
      expect(answered.core).toBe(0);
    });

    it("may read signed preview media and the public Store API, but not stateful Store routes", async () => {
      const media = await route(
        "cms.morph.example",
        "/_morph/preview-media/0b0e7f0a-1111-4222-8333-444455556666?e=1&s=x",
        sameSite("no-cors", "image"),
      );
      expect(media.body).toBe("preview-media");
      const catalog = await route(
        "cms.morph.example",
        "/api/store/products",
        sameSite("cors", "empty"),
      );
      expect(catalog.body).toBe("core");
      for (const path of ["/api/store/carts/c1", "/api/store/customers/me"]) {
        const refusedCms = await route(
          "cms.morph.example",
          path,
          sameSite("cors", "empty"),
        );
        expect(refusedCms.status, `cms ${path}`).toBe(403);
        expect(refusedCms.answered.core, `cms ${path}`).toBe(catalog.answered.core);
        const refusedPv = await route(
          "pv-0123456789abcdef0123456789abcdef.preview.morph.example",
          path,
          sameSite("cors", "empty"),
        );
        expect(refusedPv.answered.core, `pv ${path}`).toBe(catalog.answered.core);
      }
    });

    it("may load Morph's own static files, which read no cookie", async () => {
      spies.platformAsset.mockImplementation(async () => new Response("asset"));
      const { body } = await route("cms.morph.example", "/favicon.ico", sameSite("no-cors", "image"));
      expect(body).toBe("asset");
    });

    it("control: the CMS's own pages are not judged by this", async () => {
      const { body } = await route("cms.morph.example", "/api/admin/inventory-items", {
        headers: { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
      });
      expect(body).toBe("core");
    });
  });
});

describe("Core API preview reservation", () => {
  it.each([`bp-${TOKEN}`, `pv-${PREVIEW_ID}`])(
    "never forwards %s API requests",
    async (label) => {
      const result = await route(
        `${label}.${PREVIEW_HOSTNAME}`,
        "/__morph/api/v1/auth/viewer",
        {
          headers: { cookie: "morph-pv-fixture=fixture" },
        },
      );
      expect(result.status).toBe(403);
      expect(JSON.parse(result.body).code).toBe("preview_unavailable");
      expect(result.answered).toEqual({
        buildPreview: 0,
        sandbox: 0,
        storefront: 0,
        core: 0,
      });
    },
  );
});

describe("preview namespace isolation", () => {
  it.each(["/x%3Fy", "/a%2520b", "/100%25ab"])(
    "leaves %s with the normal preview handlers",
    async (path) => {
      expect(
        (await route(`pv-${PREVIEW_ID}.${PREVIEW_HOSTNAME}`, path)).body,
      ).toBe("preview-access");
      expect((await route(`bp-${TOKEN}.${PREVIEW_HOSTNAME}`, path)).body).toBe(
        "build preview",
      );
    },
  );
  it.each([`bp-${TOKEN}`, `pv-${PREVIEW_ID}`])(
    "keeps aliases and root worker scripts out of %s",
    async (label) => {
      for (const path of [
        "/%5f_morph/api/v1/x",
        "/%255f_morph/api/v1/x",
        "/__morph/%zz",
      ]) {
        const result = await route(`${label}.${PREVIEW_HOSTNAME}`, path);
        expect(result.status).toBe(403);
      }
      const sw = await route(`${label}.${PREVIEW_HOSTNAME}`, "/sw.js", {
        headers: { "Service-Worker": "script" },
      });
      expect(sw.status).toBe(200);
      expect(sw.body).toContain("registration.unregister()");
    },
  );
});
