// @vitest-environment node
import { servingHostDeps } from "@/lib/test-utils/serving-host";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getPlatformProxy } from "wrangler";
import { refuseSameSiteAdminRequest } from "./admin-fetch-metadata";
import { isPublicStoreReadPath } from "@/lib/storefront/service/storefront-request-routing";

/**
 * A storefront and the CMS on one site (`stg.showtrue.com.tw` and
 * `admin-stg.showtrue.com.tw`): SameSite cookies protect nothing between
 * them, so these hold the other defences — through the real route handlers,
 * the real Better Auth configuration (`createAuth`, production mode, HTTPS
 * `PUBLIC_URL`), on a real local D1 (Miniflare) with every migration.
 *
 * - `/api/admin/*` and the Theme binary upload refuse a cookie-authenticated
 *   write from any origin but the CMS's own, before anything is read or
 *   written; a Basic secret-key request is exempt; a non-JSON body is 415.
 * - the session cookie is `__Host-`, with no Domain, and a duplicate of it
 *   fails safe.
 * - a staff account cannot sign in on a storefront host; a customer can.
 * - a `/api/store` write that carries the session cookie must be same-origin.
 *
 * The only things replaced are the `cloudflare:workers` env (carrying the real
 * local D1) and the mailer.
 */

const state = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  activeRequest: undefined as Request | undefined,
}));
vi.mock("cloudflare:workers", () => ({ env: state.env, waitUntil: () => {} }));
vi.mock("@/server/build-sandbox", () => ({ Sandbox: class {} }));
vi.mock("@/server/preview-sandbox", () => ({ PreviewSandbox: class {} }));
vi.mock("@/server/preview-container", () => ({
  PreviewContainer: class {},
  PreviewContainerEgress: class {},
}));
vi.mock("@/server/build-preview-sandbox", () => ({ BuildPreviewSandbox: class {} }));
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
vi.mock("@tanstack/react-start/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-start/server")>();
  return {
    ...actual,
    getRequest: () => state.activeRequest,
    createStartHandler: () => async (request: Request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname.startsWith("/api/store/") && request.method === "GET") {
        return storeRoute.options.server.handlers.GET!({ request });
      }
      return new Response("not-handled", { status: 404 });
    },
  };
});
vi.mock("@/lib/email", () => ({
  sendAuthVerificationEmail: async () => {},
  sendPasswordResetEmail: async () => {},
}));

const ADMIN_ORIGIN = "https://admin-stg.showtrue.com.tw";
const STOREFRONT_HOST = "stg.showtrue.com.tw";
const STOREFRONT_ORIGIN = `https://${STOREFRONT_HOST}`;
const SECRET = "same-site-hardening-test-secret-0123456789abcdef";
const PASSWORD = "correct horse battery staple";
const SESSION_COOKIE = "__Host-better-auth.session_token";

const accounts = {
  admin: { email: "admin@same-site.invalid", id: "" },
  editor: { email: "editor@same-site.invalid", id: "" },
  customer: { email: "customer@same-site.invalid", id: "" },
};

let proxy: Awaited<ReturnType<typeof getPlatformProxy>> | null = null;
let dir = "";
let d1: D1Database;

type RouteHandler = (args: { request: Request }) => Promise<Response>;
type ServerRoute = {
  options: { server: { handlers: Record<string, RouteHandler> } };
};
let adminRoute: ServerRoute;
let themeBinaryRoute: ServerRoute;
let storeRoute: ServerRoute;
let adminSessionCookie = "";

async function count(table: string): Promise<number> {
  const row = await d1
    .prepare(`SELECT COUNT(*) AS n FROM ${table}`)
    .first<{ n: number }>();
  return row!.n;
}

/** The `name=value` of the session cookie a Set-Cookie list carries. */
function sessionCookieOf(headers: Headers): string {
  const line = headers
    .getSetCookie()
    .find((value) => value.startsWith(`${SESSION_COOKIE}=`));
  expect(line, "no __Host- session cookie was set").toBeTruthy();
  return line!.split(";")[0]!;
}

async function signInOnCms(email: string): Promise<Headers> {
  const { createAuth } = await import("@/auth");
  const auth = createAuth(state.env as never, `${ADMIN_ORIGIN}/`);
  const { headers } = await auth.api.signInEmail({
    body: { email, password: PASSWORD },
    returnHeaders: true,
  });
  return headers;
}

function adminPost(
  path: string,
  headers: Record<string, string>,
  body = JSON.stringify({ title: "From the test", type: "secret" }),
): Request {
  return new Request(`${ADMIN_ORIGIN}/api/admin/${path}`, {
    method: "POST",
    headers: {
      cookie: adminSessionCookie,
      "content-type": "application/json",
      ...headers,
    },
    body,
  });
}

const sameSiteStorefront = {
  "sec-fetch-site": "same-site",
  origin: STOREFRONT_ORIGIN,
};
const sameOriginCms = { "sec-fetch-site": "same-origin", origin: ADMIN_ORIGIN };

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "same-site-hardening-"));
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({
      name: "same-site-hardening-test",
      compatibility_date: "2025-09-02",
      d1_databases: [
        {
          binding: "DATABASE",
          database_name: "same-site",
          database_id: "00000000-0000-0000-0000-000000000000",
        },
      ],
      r2_buckets: [{ binding: "R2_BUCKET", bucket_name: "same-site" }],
    }),
  );
  proxy = await getPlatformProxy({
    configPath: join(dir, "wrangler.json"),
    persist: { path: join(dir, "state") },
  });
  d1 = (proxy.env as { DATABASE: D1Database }).DATABASE;
  const migrations = join(process.cwd(), "drizzle");
  for (const file of readdirSync(migrations)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    for (const statement of readFileSync(join(migrations, file), "utf8").split(
      "--> statement-breakpoint",
    )) {
      if (statement.trim()) await d1.prepare(statement.trim()).run();
    }
  }
  state.env.DATABASE = d1;
  state.env.R2_BUCKET = (proxy.env as { R2_BUCKET: unknown }).R2_BUCKET;
  state.env.BETTER_AUTH_SECRET = SECRET;
  // A deployed CMS: its origin is configuration, not the request's Host.
  state.env.ENVIRONMENT = "production";
  state.env.PUBLIC_URL = ADMIN_ORIGIN;

  const { createAuth } = await import("@/auth");
  const auth = createAuth(state.env as never, `${ADMIN_ORIGIN}/`);
  for (const [key, account] of Object.entries(accounts)) {
    const created = await auth.api.signUpEmail({
      body: { email: account.email, password: PASSWORD, name: key },
    });
    account.id = created.user.id;
  }
  const setRole = (id: string, role: string) =>
    d1.prepare("UPDATE users SET role = ? WHERE id = ?").bind(role, id).run();
  await setRole(accounts.admin.id, "admin");
  await setRole(accounts.editor.id, "user");
  await setRole(accounts.customer.id, "guest");

  adminSessionCookie = sessionCookieOf(await signInOnCms(accounts.admin.email));

  adminRoute = (await import("@/routes/_backend/api/admin/$"))
    .Route as unknown as ServerRoute;
  themeBinaryRoute = (
    await import("@/routes/_backend/api/storefront/theme-binary-file")
  ).Route as unknown as ServerRoute;
  storeRoute = (await import("@/routes/_backend/api/store/$"))
    .Route as unknown as ServerRoute;
}, 180_000);

afterAll(async () => {
  await proxy?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("/api/admin/* writes", () => {
  const post = (request: Request) =>
    adminRoute.options.server.handlers.POST!({ request });

  it("refuses a same-site storefront origin, and nothing is written", async () => {
    const before = await count("api_keys");
    const response = await post(adminPost("api-keys", sameSiteStorefront));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: "CROSS_ORIGIN_REQUEST",
    });
    expect(await count("api_keys")).toBe(before);
  });

  it("refuses an Origin that only starts with the CMS origin", async () => {
    const before = await count("api_keys");
    const response = await post(
      adminPost("api-keys", { origin: `${ADMIN_ORIGIN}.evil.com` }),
    );
    expect(response.status).toBe(403);
    expect(await count("api_keys")).toBe(before);
  });

  it("refuses a request with neither Sec-Fetch-Site nor Origin", async () => {
    const before = await count("api_keys");
    const response = await post(adminPost("api-keys", {}));
    expect(response.status).toBe(403);
    expect(await count("api_keys")).toBe(before);
  });

  it("refuses a text/plain body with 415, and nothing is written", async () => {
    const before = await count("api_keys");
    const response = await post(
      adminPost("api-keys", {
        ...sameOriginCms,
        "content-type": "text/plain;charset=UTF-8",
      }),
    );
    expect(response.status).toBe(415);
    expect(await count("api_keys")).toBe(before);
  });

  it("control: the CMS's own origin writes exactly one row", async () => {
    const before = await count("api_keys");
    const response = await post(adminPost("api-keys", sameOriginCms));
    expect(response.status).toBe(201);
    expect(await count("api_keys")).toBe(before + 1);
  });

  it("control: Origin alone, when it is the CMS's, writes", async () => {
    const before = await count("api_keys");
    const response = await post(adminPost("api-keys", { origin: ADMIN_ORIGIN }));
    expect(response.status).toBe(201);
    expect(await count("api_keys")).toBe(before + 1);
  });

  it("lets a Basic secret-key request through with no Origin", async () => {
    const created = await post(adminPost("api-keys", sameOriginCms));
    const { api_key } = (await created.json()) as {
      api_key: { token: string };
    };
    const before = await count("api_keys");
    const response = await post(
      new Request(`${ADMIN_ORIGIN}/api/admin/api-keys`, {
        method: "POST",
        headers: {
          authorization: `Basic ${api_key.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "From a server", type: "publishable" }),
      }),
    );
    expect(response.status).toBe(201);
    expect(await count("api_keys")).toBe(before + 1);
  });

  // The check runs before routing, so every resource behind the dispatcher
  // is refused the same way; each is asked here so a route added in front of
  // the check would show up.
  it.each([
    "api-keys",
    "campaigns",
    "collections",
    "currencies",
    "customer-groups",
    "customers",
    "draft-orders/x/edit",
    "gift-cards",
    "inventory-items",
    "orders/x/cancel",
    "price-lists",
    "product-categories",
    "product-tags",
    "product-types",
    "products",
    "products/import",
    "promotions",
    "regions",
    "reservations",
    "returns",
    "sales-channels",
    "shipping-option-types",
    "shipping-profiles",
    "stock-locations",
    "store-credit-accounts",
    "stores/x",
    "tax-rates",
    "tax-regions",
  ])("refuses a same-site write to %s", async (path) => {
    for (const method of ["POST", "PATCH", "DELETE"] as const) {
      const handler = adminRoute.options.server.handlers[method]!;
      const response = await handler({
        request: new Request(`${ADMIN_ORIGIN}/api/admin/${path}`, {
          method,
          headers: { cookie: adminSessionCookie, ...sameSiteStorefront },
          body: "{}",
        }),
      });
      expect(response.status, `${method} ${path}`).toBe(403);
    }
  });
});

describe("the Theme binary upload", () => {
  const upload = (headers: Record<string, string>) =>
    themeBinaryRoute.options.server.handlers.POST!({
      request: new Request(
        `${ADMIN_ORIGIN}/api/storefront/theme-binary-file?storefrontId=s&themeId=t&path=public/a.png&expectedSourceGeneration=0&expectMissing=1`,
        {
          method: "POST",
          headers: {
            cookie: adminSessionCookie,
            "content-type": "application/octet-stream",
            ...headers,
          },
          body: new Uint8Array([1, 2, 3]),
        },
      ),
    });

  it("refuses a same-site storefront origin, and nothing is written", async () => {
    const before = await count("storefront_theme_files");
    const response = await upload(sameSiteStorefront);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: "CROSS_ORIGIN_REQUEST",
    });
    expect(await count("storefront_theme_files")).toBe(before);
  });

  it("refuses a request with neither header", async () => {
    expect((await upload({})).status).toBe(403);
  });

  it("control: the CMS's own origin reaches the upload itself", async () => {
    const response = await upload(sameOriginCms);
    // The upload's own answer (no such Theme), not the origin check's.
    expect(response.status).not.toBe(403);
    expect(await response.json()).not.toMatchObject({
      error: "CROSS_ORIGIN_REQUEST",
    });
  });
});

describe("the session cookie", () => {
  it("is a __Host- cookie: Secure, HttpOnly, Path=/, no Domain", async () => {
    const headers = await signInOnCms(accounts.admin.email);
    const line = headers
      .getSetCookie()
      .find((value) => value.startsWith(`${SESSION_COOKIE}=`))!;
    const attributes = line
      .split(";")
      .slice(1)
      .map((attribute) => attribute.trim().toLowerCase());
    expect(attributes).toContain("secure");
    expect(attributes).toContain("httponly");
    expect(attributes).toContain("path=/");
    expect(attributes.some((attribute) => attribute.startsWith("domain"))).toBe(
      false,
    );
    for (const value of headers.getSetCookie()) {
      expect(value.startsWith("__Secure-")).toBe(false);
    }
  });

  // Two cookies of one name: Better Auth (better-call 1.3.7 `parseCookies`)
  // reads the first and ignores the rest. A `__Host-` cookie cannot be set by
  // a sibling host, so a second copy cannot be tossed in from a storefront;
  // if one is there anyway, an invalid copy is either ignored or answers as
  // no session. It never answers as another account.
  it("with a second, invalid copy after it, still resolves the first", async () => {
    const { createAuth } = await import("@/auth");
    const auth = createAuth(state.env as never, `${ADMIN_ORIGIN}/`);
    const valid = adminSessionCookie;
    const invalid = `${SESSION_COOKIE}=tossed.invalid-signature`;
    const lastInvalid = await auth.api.getSession({
      headers: new Headers({ cookie: `${valid}; ${invalid}` }),
    });
    expect(lastInvalid?.user.id).toBe(accounts.admin.id);
  });

  // Better Auth decodes `session_data` before it checks whether the cookie
  // cache is on, and a value that fails to decode is a 500. Under the names a
  // sibling host can set (bare, or `__Secure-` with a site-wide Domain) it is
  // not the configured name, so it is never read.
  it("ignores a garbage session_data under the names a sibling host can set", async () => {
    const { createAuth } = await import("@/auth");
    const auth = createAuth(state.env as never, `${ADMIN_ORIGIN}/`);
    for (const garbage of [
      "better-auth.session_data=%%%not-base64%%%",
      "__Secure-better-auth.session_data=%%%not-base64%%%",
      "better-auth.session_data.0=%%%not-base64%%%",
      "better-auth.account_data=%%%not-base64%%%",
    ]) {
      const session = await auth.api.getSession({
        headers: new Headers({ cookie: `${adminSessionCookie}; ${garbage}` }),
      });
      expect(session?.user.id, garbage).toBe(accounts.admin.id);

      // And through the HTTP handler, as the browser reaches it.
      const response = await auth.handler(
        new Request(`${ADMIN_ORIGIN}/api/auth/get-session`, {
          headers: { cookie: `${garbage}; ${adminSessionCookie}` },
        }),
      );
      expect(response.status, garbage).toBe(200);
      expect(
        ((await response.json()) as { user?: { id: string } } | null)?.user
          ?.id,
        garbage,
      ).toBe(accounts.admin.id);
    }
  });

  it("with an invalid copy first, resolves to no session (fails safe)", async () => {
    const { createAuth } = await import("@/auth");
    const auth = createAuth(state.env as never, `${ADMIN_ORIGIN}/`);
    const invalid = `${SESSION_COOKIE}=tossed.invalid-signature`;
    const firstInvalid = await auth.api.getSession({
      headers: new Headers({ cookie: `${invalid}; ${adminSessionCookie}` }),
    });
    expect(firstInvalid).toBeNull();
  });
});

describe("sign-in on a storefront host", () => {
  async function storefrontSignIn(email: string) {
    const { createStorefrontAuth } = await import("@/auth");
    const url = `${STOREFRONT_ORIGIN}/api/auth/sign-in/email`;
    const auth = createStorefrontAuth(state.env as never, url, STOREFRONT_HOST);
    return auth.handler(
      new Request(url, {
        method: "POST",
        headers: {
          origin: STOREFRONT_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ email, password: PASSWORD }),
      }),
    );
  }

  const sessionsOf = async (userId: string) =>
    (await d1
      .prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?")
      .bind(userId)
      .first<{ n: number }>())!.n;

  it.each(["admin", "editor"] as const)(
    "refuses the %s staff account, and creates no session",
    async (key) => {
      const before = await sessionsOf(accounts[key].id);
      const response = await storefrontSignIn(accounts[key].email);
      expect(response.status).toBe(403);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await sessionsOf(accounts[key].id)).toBe(before);
    },
  );

  it("signs a customer in, with a __Host- session cookie", async () => {
    const before = await sessionsOf(accounts.customer.id);
    const response = await storefrontSignIn(accounts.customer.email);
    expect(response.status).toBe(200);
    expect(sessionCookieOf(response.headers)).toMatch(
      new RegExp(`^${SESSION_COOKIE}=`),
    );
    expect(await sessionsOf(accounts.customer.id)).toBe(before + 1);
  });

  it("still signs staff in on the CMS host", async () => {
    expect(
      sessionCookieOf(await signInOnCms(accounts.editor.email)),
    ).toBeTruthy();
  });
});

describe("customer writes on the production storefront host", () => {
  // The storefront host never reaches Start: StorefrontProductionService
  // dispatches customer writes itself. This wires it as src/server.ts does
  // for `customers/me` (the real handleStoreCustomerRequest on the real D1),
  // with only the host resolution stubbed to an active storefront.
  let customerCookie = "";

  async function storefrontService() {
    const [{ StorefrontProductionService }, { handleStoreCustomerRequest }] =
      await Promise.all([
        import("@/lib/storefront/service/storefront-production.service"),
        import("@/lib/storefront/service/store-customer-request"),
      ]);
    const transferHandler = vi.fn(async () => new Response("transfer"));
    const service = new StorefrontProductionService({
      runtime: { kind: "local-direct", handle: vi.fn() } as never,
      resolverDeps: servingHostDeps({
        domainDal: {
          findByHostname: async () => ({
            id: "dom_1",
            storefrontId: "sf_1",
            hostname: STOREFRONT_HOST,
            status: "active",
          }),
        },
        storefrontDalRef: {
          findActive: async () => ({ id: "sf_1", status: "published" }),
        },
        releaseDal: {
          getActive: async () => ({
            id: "rel_1",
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
            artifactPrefix: "themes/th_1/builds/bld_1",
            manifestJson: { artifactEntry: "preview/index.html" },
          }),
        },
      }) as never,
      storefrontCustomerApiHandler: async (method, path, request) =>
        path.startsWith("customers/me")
          ? handleStoreCustomerRequest(method, path, request, {
              salesChannelId: "sales-channel-test",
            })
          : transferHandler(),
    });
    return { service, transferHandler };
  }

  const patchProfile = (firstName: string, headers: Record<string, string>) =>
    new Request(`${STOREFRONT_ORIGIN}/api/store/customers/me`, {
      method: "PATCH",
      headers: {
        cookie: customerCookie,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify({ firstName }),
    });

  const customerRows = async (firstName: string) =>
    (await d1
      .prepare("SELECT COUNT(*) AS n FROM customers WHERE first_name = ?")
      .bind(firstName)
      .first<{ n: number }>())!.n;

  beforeAll(async () => {
    // A verified customer, signed in on the storefront host.
    await d1
      .prepare("UPDATE users SET email_verified = 1 WHERE id = ?")
      .bind(accounts.customer.id)
      .run();
    const { createStorefrontAuth } = await import("@/auth");
    const url = `${STOREFRONT_ORIGIN}/api/auth/sign-in/email`;
    const response = await createStorefrontAuth(
      state.env as never,
      url,
      STOREFRONT_HOST,
    ).handler(
      new Request(url, {
        method: "POST",
        headers: { origin: STOREFRONT_ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({
          email: accounts.customer.email,
          password: PASSWORD,
        }),
      }),
    );
    customerCookie = sessionCookieOf(response.headers);
  });

  it("refuses a same-site sibling origin, and the customer is unchanged", async () => {
    const { service } = await storefrontService();
    const before = await count("customers");
    const response = await service.handleRequest(
      patchProfile("Tossed", {
        "sec-fetch-site": "same-site",
        origin: ADMIN_ORIGIN,
      }),
    );
    expect(response.status).toBe(403);
    expect(await count("customers")).toBe(before);
    expect(await customerRows("Tossed")).toBe(0);
  });

  it("refuses a request with neither header", async () => {
    const { service } = await storefrontService();
    const before = await count("customers");
    const response = await service.handleRequest(patchProfile("Bare", {}));
    expect(response.status).toBe(403);
    expect(await count("customers")).toBe(before);
    expect(await customerRows("Bare")).toBe(0);
  });

  it.each([false, true])("refuses sibling order transfers with staff credentials (%s)", async (staff) => {
    const { service, transferHandler } = await storefrontService();
    const response = await service.handleRequest(
      new Request(
        `${STOREFRONT_ORIGIN}/api/store/orders/ord_1/transfer/request`,
        {
          method: "POST",
          headers: {
            cookie: staff ? "__Host-morph-staff=grant" : customerCookie,
            "sec-fetch-site": "same-site",
            origin: ADMIN_ORIGIN,
          },
        },
      ),
    );
    expect(response.status).toBe(403);
    expect(transferHandler).not.toHaveBeenCalled();
  });

  it("control: the storefront's own origin updates the customer", async () => {
    const { service } = await storefrontService();
    const response = await service.handleRequest(
      patchProfile("Mine", {
        "sec-fetch-site": "same-origin",
        origin: STOREFRONT_ORIGIN,
      }),
    );
    expect(response.status).toBe(200);
    expect(await customerRows("Mine")).toBe(1);
  });
});

describe("/api/store/* writes that carry the session cookie", () => {
  const claim = (headers: Record<string, string>) =>
    storeRoute.options.server.handlers.POST!({
      request: new Request(
        `${ADMIN_ORIGIN}/api/store/store-credit-accounts/claim`,
        {
          method: "POST",
          headers: { "content-type": "text/plain", ...headers },
          body: JSON.stringify({ code: "x" }),
        },
      ),
    });

  it("refuses one from a same-site storefront origin, and nothing is written", async () => {
    const before = await count("customers");
    const response = await claim({
      cookie: adminSessionCookie,
      ...sameSiteStorefront,
    });
    expect(response.status).toBe(403);
    expect(await count("customers")).toBe(before);
  });

  it("checks the origin of a staff grant on the platform Store API", async () => {
    const response = await claim({
      ...sameSiteStorefront,
      cookie: "__Host-morph-staff=grant",
    });
    expect(response.status).toBe(403);
  });

  it("does not check a write that carries no platform cookie", async () => {
    const response = await claim(sameSiteStorefront);
    expect(response.status).not.toBe(403);
  });

  it("answers a preflight for reads only", async () => {
    const response = await storeRoute.options.server.handlers.OPTIONS!({
      request: new Request(`${ADMIN_ORIGIN}/api/store/carts`, {
        method: "OPTIONS",
      }),
    });
    expect(response.headers.get("access-control-allow-methods")).toBe(
      "GET, OPTIONS",
    );
  });
});

describe("/api/auth/* writes", () => {
  // A Live Preview on the CMS's own site: `pv-<id>.<zone>` beside
  // `admin-stg.<zone>`. Better Auth checks `Origin` only for a request that
  // carries a cookie, so the route checks every write itself, first.
  const PREVIEW_ORIGIN = `https://pv-${"0123456789abcdef".repeat(2)}.showtrue.com.tw`;
  const sameSitePreview = { "sec-fetch-site": "same-site", origin: PREVIEW_ORIGIN };

  let authRoute: ServerRoute;
  beforeAll(async () => {
    authRoute = (await import("@/routes/_backend/api/auth/$"))
      .Route as unknown as ServerRoute;
  });

  const post = (
    path: string,
    headers: Record<string, string>,
    body: unknown = {},
  ) =>
    authRoute.options.server.handlers.POST!({
      request: new Request(`${ADMIN_ORIGIN}/api/auth/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    });

  const refused = async (response: Response) => {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: "CROSS_ORIGIN_REQUEST",
    });
  };

  it("refuses a cookie-less sign-up from a same-site preview (credentials: omit), and no user is created", async () => {
    const before = await count("users");
    await refused(
      await post("sign-up/email", sameSitePreview, {
        email: "planted@same-site.invalid",
        password: PASSWORD,
        name: "planted",
      }),
    );
    expect(await count("users")).toBe(before);
  });

  it.each([
    ["email-otp/send-verification-otp", { email: "admin@same-site.invalid", type: "forget-password" }],
    ["email-otp/reset-password", { email: "admin@same-site.invalid", otp: "000000", password: PASSWORD }],
    ["sign-in/email", { email: "admin@same-site.invalid", password: PASSWORD }],
  ])("refuses a cookie-less %s from a same-site preview", async (path, body) => {
    const verifications = await count("verifications");
    const sessions = await count("sessions");
    await refused(await post(path, sameSitePreview, body));
    expect(await count("verifications")).toBe(verifications);
    expect(await count("sessions")).toBe(sessions);
  });

  it("refuses a cookie-carrying sign-out and revoke-other-sessions from a same-site preview, and the session stays", async () => {
    const before = await count("sessions");
    for (const path of ["sign-out", "revoke-other-sessions"]) {
      await refused(
        await post(path, { ...sameSitePreview, cookie: adminSessionCookie }),
      );
    }
    expect(await count("sessions")).toBe(before);
  });

  it("refuses a write that states only a same-site Sec-Fetch-Site, whatever Origin it also claims", async () => {
    await refused(
      await post(
        "sign-in/email",
        { "sec-fetch-site": "same-site", origin: ADMIN_ORIGIN },
        { email: accounts.admin.email, password: PASSWORD },
      ),
    );
  });

  it("refuses a write with neither Sec-Fetch-Site nor Origin", async () => {
    const before = await count("sessions");
    await refused(
      await post(
        "sign-in/email",
        {},
        { email: accounts.admin.email, password: PASSWORD },
      ),
    );
    expect(await count("sessions")).toBe(before);
  });

  it("control: the CMS's own origin signs in", async () => {
    const before = await count("sessions");
    const response = await post("sign-in/email", sameOriginCms, {
      email: accounts.editor.email,
      password: PASSWORD,
    });
    expect(response.status).toBe(200);
    expect(await count("sessions")).toBe(before + 1);
  });

  it("control: Origin alone, when it is the CMS's, signs in (a script, an end-to-end helper)", async () => {
    const response = await post(
      "sign-in/email",
      { origin: ADMIN_ORIGIN },
      { email: accounts.editor.email, password: PASSWORD },
    );
    // Better Auth's own answer (a session, or its sign-in rate limit after
    // the control above), not the origin check's.
    expect(response.status).not.toBe(403);
    expect([200, 429]).toContain(response.status);
  });

  it("leaves reads alone: get-session is not a write", async () => {
    const response = await authRoute.options.server.handlers.GET!({
      request: new Request(`${ADMIN_ORIGIN}/api/auth/get-session`, {
        headers: { cookie: adminSessionCookie },
      }),
    });
    expect(response.status).toBe(200);
  });
});

describe("/api/store/* same-site GET allowlist through the real Store handler", () => {
  const PV_ORIGIN = "https://pv-0123456789abcdef0123456789abcdef.showtrue.com.tw";

  it("returns 200 for public catalog GET /api/store/products through the real Store handler on both CMS and pv- hosts", async () => {
    // Create a real publishable API key via the admin route on D1.
    const keyRes = await adminRoute.options.server.handlers.POST!({
      request: new Request(`${ADMIN_ORIGIN}/api/admin/api-keys`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ADMIN_ORIGIN,
          "sec-fetch-site": "same-origin",
          cookie: adminSessionCookie,
        },
        body: JSON.stringify({ title: "same-site catalog test", type: "publishable" }),
      }),
    });
    expect(keyRes.status).toBe(201);
    const keyBody = (await keyRes.json()) as { api_key?: { id?: string; token?: string } };
    const keyId = keyBody.api_key?.id;
    const publishableKey = keyBody.api_key?.token;
    expect(typeof keyId).toBe("string");
    expect(typeof publishableKey).toBe("string");

    // Create a sales channel and attach it to the publishable key so /api/store/products resolves a real catalog context.
    const scRes = await adminRoute.options.server.handlers.POST!({
      request: new Request(`${ADMIN_ORIGIN}/api/admin/sales-channels`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ADMIN_ORIGIN,
          "sec-fetch-site": "same-origin",
          cookie: adminSessionCookie,
        },
        body: JSON.stringify({ name: "same-site test channel" }),
      }),
    });
    expect(scRes.status).toBe(201);
    const scBody = (await scRes.json()) as { sales_channel?: { id?: string } };
    const salesChannelId = scBody.sales_channel?.id;
    expect(typeof salesChannelId).toBe("string");

    const linkRes = await adminRoute.options.server.handlers.POST!({
      request: new Request(`${ADMIN_ORIGIN}/api/admin/api-keys/${encodeURIComponent(keyId!)}/sales-channels`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ADMIN_ORIGIN,
          "sec-fetch-site": "same-origin",
          cookie: adminSessionCookie,
        },
        body: JSON.stringify({ add: [salesChannelId!] }),
      }),
    });
    expect(linkRes.status).toBe(200);

    const worker = (await import("@/server")).default;
    state.env.THEME_PREVIEW_HOSTNAME = "showtrue.com.tw";

    for (const hostOrigin of [ADMIN_ORIGIN, PV_ORIGIN]) {
      const req = new Request(`${hostOrigin}/api/store/products?limit=1`, {
        method: "GET",
        headers: {
          "sec-fetch-site": "same-site",
          "sec-fetch-mode": "cors",
          "sec-fetch-dest": "empty",
          origin: STOREFRONT_ORIGIN,
          "x-publishable-api-key": publishableKey!,
          cookie: adminSessionCookie,
        },
      });
      // Dispatches through the real src/server.ts Worker entry (host routing +
      // Fetch Metadata / preview-host allowlist) into the real Store GET handler.
      const res = await worker.fetch(req);
      expect(res.status, hostOrigin).toBe(200);
      const body = (await res.json()) as { products?: unknown[] };
      expect(Array.isArray(body.products)).toBe(true);
    }
  });

  it("refuses stateful cart and customer GETs at both the CMS same-site gate and preview-host allowlist", async () => {
    for (const path of ["/api/store/carts/cart_1", "/api/store/customers/me"]) {
      const req = new Request(`${ADMIN_ORIGIN}${path}`, {
        method: "GET",
        headers: {
          "sec-fetch-site": "same-site",
          "sec-fetch-mode": "cors",
          "sec-fetch-dest": "empty",
          origin: STOREFRONT_ORIGIN,
          cookie: adminSessionCookie,
        },
      });
      const refused = refuseSameSiteAdminRequest(req);
      expect(refused?.status, path).toBe(403);
      expect(await refused!.json()).toMatchObject({ error: "SAME_SITE_REQUEST" });
      expect(isPublicStoreReadPath(path), path).toBe(false);
    }
  });

  it("refuses same-site and cross-site GET /api/admin/inventory-items before dispatch with zero inventory_items writes", async () => {
    const before = await count("inventory_items");
    for (const site of ["same-site", "cross-site"]) {
      const req = new Request(`${ADMIN_ORIGIN}/api/admin/inventory-items`, {
        method: "GET",
        headers: {
          "sec-fetch-site": site,
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          "sec-fetch-user": "?1",
          cookie: adminSessionCookie,
        },
      });
      expect(refuseSameSiteAdminRequest(req)?.status, site).toBe(403);
    }
    expect(await count("inventory_items")).toBe(before);
  });

  it("leaves real D1 state unchanged under same-site/cross-site for fixtures that genuinely write on same-origin", async () => {
    const [{ currencyDal }, { inventoryDal }, { storefrontDal }] = await Promise.all([
      import("@/lib/currency/dal/currency.dal"),
      import("@/lib/inventory/dal/inventory.dal"),
      import("@/lib/storefront/dal/storefront.dal"),
    ]);

    // Seed real fixtures that WOULD trigger writes if the DAL guards were missing:
    // 1. A managed product variant with no inventory_item row yet.
    const now = new Date().toISOString();
    await d1
      .prepare(
        "INSERT INTO products (id, title, handle, status, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind("prod_readonly", "Readonly Product", "readonly-product", "published", accounts.admin.id, accounts.admin.id, now, now)
      .run();
    await d1
      .prepare(
        "INSERT INTO product_variants (id, product_id, title, sku, manage_inventory, allow_backorder, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?, ?)",
      )
      .bind("var_readonly", "prod_readonly", "Default", "SKU-RO-1", accounts.admin.id, accounts.admin.id, now, now)
      .run();
    // 2. A sales channel + storefront + Starter theme with no storefront_theme_files yet.
    await d1
      .prepare(
        "INSERT INTO sales_channels (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
      )
      .bind("sc_readonly", "Readonly Channel", now, now)
      .run();
    await d1
      .prepare(
        "INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind("sf_readonly", "sc_readonly", "Readonly Storefront", "draft", now, now)
      .run();
    await d1
      .prepare(
        "INSERT INTO storefront_themes (id, storefront_id, name, status, preview_runtime, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind("th_readonly", "sf_readonly", "Starter Theme", "draft", "start", JSON.stringify({ starterTemplateVersion: 1 }), now, now)
      .run();

    await d1.prepare("DELETE FROM store_supported_currencies").run();
    await d1.prepare("DELETE FROM store_locales").run();
    await d1.prepare("DELETE FROM stores").run();
    await d1.prepare("DELETE FROM currencies").run();
    const storesBefore = await count("stores");
    const currenciesBefore = await count("currencies");
    const invBefore = await count("inventory_items");
    const filesBefore = await count("storefront_theme_files");

    try {
      for (const site of ["same-site", "cross-site"]) {
        state.activeRequest = new Request(`${ADMIN_ORIGIN}/dashboard/settings/store`, {
          method: "GET",
          headers: {
            "sec-fetch-site": site,
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
            "sec-fetch-user": "?1",
            cookie: adminSessionCookie,
          },
        });
        await currencyDal.getStoreSettings();
        expect(await inventoryDal.reconcileManagedVariants(), site).toBe(0);
        expect(
          await storefrontDal.ensureStoredStarterPreview({
            storefrontId: "sf_readonly",
            themeId: "th_readonly",
            createdBy: accounts.admin.id,
          }),
          site,
        ).toBe(false);
      }

      expect(await count("stores")).toBe(storesBefore);
      expect(await count("currencies")).toBe(currenciesBefore);
      expect(await count("inventory_items")).toBe(invBefore);
      expect(await count("storefront_theme_files")).toBe(filesBefore);

      // Control: the exact same fixtures DO trigger real D1 writes on same-origin.
      state.activeRequest = new Request(`${ADMIN_ORIGIN}/dashboard/settings/store`, {
        method: "GET",
        headers: {
          "sec-fetch-site": "same-origin",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          cookie: adminSessionCookie,
        },
      });
      await currencyDal.getStoreSettings();
      expect(await inventoryDal.reconcileManagedVariants()).toBeGreaterThanOrEqual(1);
      expect(
        await storefrontDal.ensureStoredStarterPreview({
          storefrontId: "sf_readonly",
          themeId: "th_readonly",
          createdBy: accounts.admin.id,
        }),
      ).toBe(true);

      expect(await count("stores")).toBeGreaterThan(storesBefore);
      expect(await count("currencies")).toBeGreaterThan(currenciesBefore);
      expect(await count("inventory_items")).toBeGreaterThan(invBefore);
      expect(await count("storefront_theme_files")).toBeGreaterThan(filesBefore);
    } finally {
      state.activeRequest = undefined;
    }
  });
});
it("binds the staff confirmation to the signed-in CMS session and revokes the grant on logout", async () => {
  const { serveStaffAuthorization } = await import("./staff-authorization");
  const { staffRequest } =
    await import("@/lib/storefront/service/staff-access");
  const host = "staff-shop.example.test";
  const site = "staff-real-session";
  const origin = "https://" + host;
  const now = new Date().toISOString();
  await d1.batch([
    d1
      .prepare(
        "INSERT INTO storefronts (id,sales_channel_id,name,status,created_at,updated_at) VALUES (?,?,?,'published',?,?)",
      )
      .bind(site, site, site, now, now),
    d1
      .prepare(
        "INSERT INTO storefront_domains (id,storefront_id,hostname,status,created_at,updated_at) VALUES (?,?,?,'active',?,?)",
      )
      .bind(site, site, host, now, now),
  ]);
  const begin = await staffRequest(
    new Request(origin + "/__morph/staff-auth/begin?return=/member", {
      headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
    }),
    site,
    ADMIN_ORIGIN,
  );
  const binder = begin.headers.getSetCookie()[0]!.split(";")[0]!;
  const url = begin.headers.get("location")!;
  const confirm = (cookie: string, proof?: string) =>
    serveStaffAuthorization(
      new Request(url, {
        method: proof ? "POST" : "GET",
        headers: { cookie, origin: ADMIN_ORIGIN },
        body: proof ? new URLSearchParams({ proof }) : undefined,
      }),
      state.env as never,
    );
  expect(new URL((await confirm("")).headers.get("location")!).pathname).toBe(
    "/sign-in",
  );
  const adminCookie = sessionCookieOf(await signInOnCms(accounts.admin.email));
  const editorCookie = sessionCookieOf(
    await signInOnCms(accounts.editor.email),
  );
  expect((await confirm(editorCookie)).status).toBe(403);
  const proof = (await (await confirm(adminCookie)).text()).match(
    /name="proof" value="([a-f0-9]+)"/,
  )?.[1];
  if (!proof) throw Error("missing confirmation");
  const other = sessionCookieOf(await signInOnCms(accounts.admin.email));
  expect((await confirm(other, proof)).status).toBe(403);
  const code = await confirm(adminCookie, proof);
  expect(code.status).toBe(303);
  const redeemed = await staffRequest(
    new Request(code.headers.get("location")!, { headers: { cookie: binder } }),
    site,
    ADMIN_ORIGIN,
  );
  const cookie = redeemed.headers
    .getSetCookie()
    .find((line) => line.startsWith("__Host-morph-staff="))!
    .split(";")[0]!;
  const viewer = () =>
    staffRequest(
      new Request(origin + "/__morph/api/v1/auth/viewer", {
        headers: { cookie, origin, "X-Morph-Request": "1" },
      }),
      site,
      ADMIN_ORIGIN,
    );
  expect(await (await viewer()).json()).toEqual({ id: accounts.admin.id });
  const { createAuth } = await import("@/auth");
  await createAuth(state.env as never, ADMIN_ORIGIN).api.signOut({
    headers: new Headers({ cookie: adminCookie }),
  });
  expect((await viewer()).status).toBe(401);
});
