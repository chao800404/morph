import { describe, expect, it, vi } from "vitest";
import { isPlatformCredentialCookieName } from "@/lib/auth/platform-cookies";
import { withoutClearSiteData } from "./preview-proxy-credentials";
import { checkThemePublicPath } from "../theme-public-files";
import { assertNoPlatformRoutes } from "../storefront-path";
import {
  apiRoutes,
  dispatchApi,
  type ApiRoute,
  type StaffPrincipal,
} from "./storefront-api";

const origin = "https://member.example.com";
const endpoint = "/__morph/api/v1/auth/viewer";
const viewer: StaffPrincipal = {
  kind: "cookie",
  subject: "one",
  storefrontId: "store",
  scopes: ["auth:viewer"],
  credentialId: "grant",
  expiresAt: Date.now() + 60000,
};
function fixture() {
  const audit = vi.fn();
  const verify = vi.fn(async () => viewer);
  function call(
    headers: Record<string, string> = {},
    method = "GET",
    routes: readonly ApiRoute[] = apiRoutes,
  ) {
    return dispatchApi(
      new Request(origin + endpoint + "?storefrontId=other", {
        method,
        headers: { cookie: "__Host-morph-staff=fixture", ...headers },
      }),
      { storefrontId: "store", verify, audit },
      routes,
    );
  }
  return { call, verify, audit };
}
const same = { origin, "X-Morph-Request": "1" };
describe("storefront principals", () => {
  it("requires an explicit endpoint policy", () => {
    expect(apiRoutes.length).toBeGreaterThan(0);
    for (const route of apiRoutes)
      expect(route.access).toMatch(/^(public|cookie:.+)$/);
    // @ts-expect-error a route cannot omit access
    const invalid: ApiRoute = {
      method: "GET",
      path: endpoint,
      handle: async () => new Response(),
    };
    expect(invalid).not.toHaveProperty("access");
  });
  it.each(["", "Basic ignored", "Bearer ignored"])(
    "does not fall back from Authorization %s",
    async (authorization) => {
      const { call, verify, audit } = fixture();
      const res = await call({ ...same, authorization });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: "unsupported_principal" });
      expect(verify).not.toHaveBeenCalled();
      expect(audit).toHaveBeenCalledOnce();
    },
  );
  it.each(["GET", "HEAD", "POST"])(
    "requires origin evidence and header for %s",
    async (method) => {
      const { call } = fixture();
      const handle = vi.fn(async () => new Response("ok"));
      const routes: ApiRoute[] = [
        {
          method,
          path: endpoint,
          access: "cookie:auth:viewer",
          handle,
        } as ApiRoute,
      ];
      const denied: Record<string, string>[] = [
        { origin },
        { "X-Morph-Request": "1", "sec-fetch-site": "same-site" },
        {
          ...same,
          origin: "https://example.com",
          "sec-fetch-site": "same-origin",
        },
        { ...same, origin: "null" },
        { ...same, origin: origin + ":8080" },
        { ...same, "sec-fetch-site": "cross-site" },
      ];
      for (const headers of denied) {
        expect((await call(headers, method, routes)).status).toBe(403);
      }
      expect(handle).not.toHaveBeenCalled();
      const res = await call(
        { "X-Morph-Request": "1", "sec-fetch-site": "same-origin" },
        method,
        routes,
      );
      expect(res.status).toBe(method === "POST" ? 403 : 200);
    },
  );
  it("uses a host-bound scoped grant and always audits without sharing private responses", async () => {
    const { call, verify, audit } = fixture();
    const res = await call(same);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("vary")).toBe("Cookie, Authorization");
    expect(res.headers.has("access-control-allow-credentials")).toBe(false);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        credentialId: "grant",
        storefrontId: "store",
        origin,
      }),
    );
    for (const principal of [
      { ...viewer, scopes: [] },
      { ...viewer, expiresAt: 0 },
      { ...viewer, storefrontId: "other" },
    ]) {
      verify.mockResolvedValueOnce(principal);
      expect((await call(same)).ok).toBe(false);
    }
  });
  it("never grants preview or forged identity headers staff access", async () => {
    const { call, verify } = fixture();
    expect(
      (
        await call({
          ...same,
          cookie: "morph-pv-foo=bar",
          "x-morph-viewer": "admin",
        })
      ).status,
    ).toBe(401);
    expect(verify).not.toHaveBeenCalled();
    expect(isPlatformCredentialCookieName("__Host-morph-staff")).toBe(true);
    expect(isPlatformCredentialCookieName("__Host-morph-staffb-fixture")).toBe(
      true,
    );
  });
});
it("refuses reserved source, output and captured routes", () => {
  expect(checkThemePublicPath("public/__morph/api/v1/x.png").ok).toBe(false);
  for (const path of [
    "src/pages/__morph/index.astro",
    "src/routes/[__morph]/x.ts",
    "src/routes/[_]_morph/x.ts",
    "src/routes/[__morph].api.tsx",
    "src/routes/__morph.lazy.tsx",
    "public/__morph/api/v1/x",
    "runtime/client/__morph/x.html",
  ])
    expect(() => assertNoPlatformRoutes({ files: [{ path }] })).toThrow(
      /RESERVED/,
    );
  for (const json of [
    { nodes: [{ fullPath: "/__morph/x" }] },
    { pages: [{ path: "/__morph" }] },
  ])
    expect(() =>
      assertNoPlatformRoutes({ routeManifest: JSON.stringify(json) }),
    ).toThrow(/RESERVED/);
  expect(() =>
    assertNoPlatformRoutes({
      runtime: { staticPages: [{ path: "/__morph/y" }] },
    }),
  ).toThrow(/RESERVED/);
});

it("denies a write until a verifier, an explicit grant and quota all agree", async () => {
  const api = new Request(origin + endpoint, {
    method: "POST",
    headers: { ...same, cookie: "__Host-morph-staff=fixture" },
  });
  const handle = vi.fn(async () => new Response("ok"));
  const routes: ApiRoute[] = [
    { method: "POST", path: endpoint, access: "cookie:storage:write", handle },
  ];
  const reserve = vi.fn(async () => false);
  const options = { storefrontId: "store", reserve, audit: vi.fn() };
  expect((await dispatchApi(api, options, routes)).status).toBe(401);
  const verify = vi.fn(async (): Promise<StaffPrincipal> => viewer);
  expect((await dispatchApi(api, { ...options, verify }, routes)).status).toBe(
    403,
  );
  expect(reserve).not.toHaveBeenCalled();
  verify.mockResolvedValue({ ...viewer, scopes: ["storage:write"] });
  expect((await dispatchApi(api, { ...options, verify }, routes)).status).toBe(
    429,
  );
  expect(handle).not.toHaveBeenCalled();
  reserve.mockResolvedValueOnce(true);
  expect((await dispatchApi(api, { ...options, verify }, routes)).status).toBe(
    200,
  );
  expect(handle).toHaveBeenCalledOnce();
});

it("never passes credentials to a public read or spends on GET", async () => {
  const { call, verify } = fixture();
  const handle = vi.fn(async () => new Response("published"));
  const res = await call({}, "GET", [
    { path: endpoint, method: "GET", access: "public", handle },
  ]);
  expect(await res.text()).toBe("published");
  expect(handle).toHaveBeenCalledWith({
    kind: "anonymous",
    storefrontId: "store",
    subject: null,
    credentialId: null,
    expiresAt: null,
    scopes: [],
  });
  expect(verify).not.toHaveBeenCalled();
  verify.mockResolvedValueOnce({ ...viewer, scopes: ["ai:invoke"] });
  expect(
    (
      await call(same, "GET", [
        { path: endpoint, method: "GET", access: "cookie:ai:invoke", handle },
      ])
    ).status,
  ).toBe(403);
  expect(handle).toHaveBeenCalledOnce();
});

it("denies script registration and ambiguous grants before verification", async () => {
  const { call, verify } = fixture();
  for (const headers of [
    { "Service-Worker": "script" },
    { "Sec-Fetch-Dest": "serviceworker" },
  ] as Record<string, string>[]) {
    expect((await call({ ...same, ...headers })).status).toBe(403);
  }
  expect(
    (
      await call({
        ...same,
        cookie: "__Host-morph-staff=a; __Host-morph-staff=b",
      })
    ).status,
  ).toBe(401);
  expect(verify).not.toHaveBeenCalled();
});

it("strips permission to broaden a Theme service worker scope", () => {
  const response = withoutClearSiteData(
    new Response("script", { headers: { "Service-Worker-Allowed": "/" } }),
  );
  expect(response.headers.has("service-worker-allowed")).toBe(false);
});
it("keeps even error responses private and does not audit raw inputs", async () => {
  const { call, audit } = fixture();
  const res = await call({
    origin: origin + "/private-marker",
    cookie: "__Host-morph-staff=private-marker",
  });
  expect(res.status).toBe(403);
  expect(JSON.stringify(audit.mock.calls)).not.toContain("private-marker");
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.headers.get("vary")).toBe("Cookie, Authorization");
});

it("checks the viewer policy on HEAD and returns no body", async () => {
  const { call, verify } = fixture();
  const blocked = await call(
    { ...same, origin: "https://other.example.com" },
    "HEAD",
  );
  expect(blocked.status).toBe(403);
  expect(verify).not.toHaveBeenCalled();
  const response = await call(same, "HEAD");
  expect(response.status).toBe(200);
  expect(response.body).toBeNull();
  expect(verify).toHaveBeenCalledOnce();
});

it.each(["throw", "reject"])(
  "keeps audit failures private (%s)",
  async (mode) => {
    const { call, audit } = fixture();
    audit.mockImplementation(() => {
      const error = new Error("sensitive audit detail");
      if (mode === "throw") throw error;
      return Promise.reject(error);
    });
    const res = await call(same);
    expect(res.status).toBe(500);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("vary")).toBe("Cookie, Authorization");
    expect(await res.json()).toEqual({
      code: "internal_error",
      message: "Request failed.",
    });
  },
);

it("suppresses anonymous 404 console noise but preserves explicit audit events", async () => {
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    const req = new Request(origin + "/__morph/unknown");
    const audit = vi.fn();
    await dispatchApi(req, { storefrontId: "store" });
    expect(log).not.toHaveBeenCalled();
    await dispatchApi(req, { storefrontId: "store", audit });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ status: 404 }),
    );
    await dispatchApi(new Request(origin + endpoint), {
      storefrontId: "store",
    });
    expect(log).toHaveBeenCalledOnce();
  } finally {
    log.mockRestore();
  }
});

it("allows Start pathless layouts and unrelated flat routes", () => {
  expect(() =>
    assertNoPlatformRoutes({
      files: [
        { path: "src/routes/__morph/api/v1/x.ts" },
        { path: "src/routes/[__morphology].tsx" },
      ],
    }),
  ).not.toThrow();
});

it("logs wrong methods and matched 404s", async () => {
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    const options = { storefrontId: "store" };
    await dispatchApi(
      new Request(origin + endpoint, {
        method: "POST",
        headers: { origin: "https://other.example.com" },
      }),
      options,
    );
    await dispatchApi(new Request(origin + endpoint), options, [
      {
        method: "GET",
        path: endpoint,
        access: "public",
        handle: async () => new Response(null, { status: 404 }),
      },
    ]);
    expect(log).toHaveBeenCalledTimes(2);
  } finally {
    log.mockRestore();
  }
});

it("does not invite retries after a committed write if audit fails", async () => {
  const { verify, audit } = fixture();
  verify.mockResolvedValueOnce({ ...viewer, scopes: ["storage:write"] });
  audit.mockRejectedValueOnce(new Error("audit offline"));
  const result = await dispatchApi(
    new Request(origin + endpoint, {
      method: "POST",
      headers: { ...same, cookie: "__Host-morph-staff=fixture" },
    }),
    { verify, audit, storefrontId: "store", reserve: async () => true },
    [
      {
        path: endpoint,
        method: "POST",
        access: "cookie:storage:write",
        handle: async () => new Response(null, { status: 201 }),
      },
    ],
  );
  expect(result.status).toBe(201);
});
