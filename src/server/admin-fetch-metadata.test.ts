// @vitest-environment node
import { describe, expect, it } from "vitest";
import { refuseSameSiteAdminRequest } from "./admin-fetch-metadata";

/**
 * The CMS at `admin-stg.<zone>`, with previews and the storefront as sibling
 * origins of the same site. What a browser on one of those origins sends the
 * CMS is `Sec-Fetch-Site: same-site`, with the session cookie attached.
 */
const ADMIN = "https://admin-stg.showtrue.example";

const request = (
  path: string,
  headers: Record<string, string>,
  method = "GET",
) => new Request(`${ADMIN}${path}`, { method, headers });

const sameSite = (mode: string, dest: string) => ({
  "sec-fetch-site": "same-site",
  "sec-fetch-mode": mode,
  "sec-fetch-dest": dest,
  cookie: "__Host-better-auth.session_token=staff",
});

describe("same-site requests to the CMS that are refused", () => {
  it.each([
    ["a fetch() of the Admin API", "/api/admin/inventory-items", sameSite("cors", "empty")],
    ["a no-cors fetch() of a CMS page", "/dashboard", sameSite("no-cors", "empty")],
    ["an <img> pointed at the Admin API", "/api/admin/inventory-items", sameSite("no-cors", "image")],
    ["an <img> pointed at the editor route", "/store/sf/themes/th/editor", sameSite("no-cors", "image")],
    ["a <script> pointed at a download", "/api/asset/download?id=1", sameSite("no-cors", "script")],
    ["a library asset read", "/assets/abc.png", sameSite("no-cors", "image")],
    ["a release screenshot read", "/release-preview/r1/desktop", sameSite("no-cors", "image")],
    ["a session read", "/api/auth/get-session", sameSite("cors", "empty")],
    ["a server function GET", "/_serverFn/abc", sameSite("cors", "empty")],
    ["an <iframe> of the editor", "/store/sf/themes/th/editor", sameSite("navigate", "iframe")],
    ["a <frame>, <embed> or <object> navigation", "/dashboard", sameSite("navigate", "embed")],
    ["a navigation with no destination stated", "/dashboard", { "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate" }],
    ["a request that states only the site", "/dashboard", { "sec-fetch-site": "same-site" }],
    ["the header in another case", "/dashboard", { "sec-fetch-site": "Same-Site", "sec-fetch-mode": "cors" }],
  ])("%s", async (_label, path, headers) => {
    const response = refuseSameSiteAdminRequest(request(path, headers));
    expect(response?.status).toBe(403);
    expect(await response!.json()).toMatchObject({ error: "SAME_SITE_REQUEST" });
    expect(response!.headers.get("cache-control")).toBe("private, no-store");
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])(
    "a %s, top-level form navigation included",
    (method) => {
      for (const path of ["/dashboard", "/api/auth/sign-out", "/api/admin/products", "/api/store/carts", "/_morph/preview-media/x"]) {
        expect(
          refuseSameSiteAdminRequest(request(path, sameSite("navigate", "document"), method))?.status,
          `${method} ${path}`,
        ).toBe(403);
        expect(
          refuseSameSiteAdminRequest(request(path, sameSite("cors", "empty"), method))?.status,
        ).toBe(403);
      }
    },
  );

  it("a preflight for anything but the public Store API", () => {
    expect(
      refuseSameSiteAdminRequest(request("/api/admin/products", sameSite("cors", "empty"), "OPTIONS"))?.status,
    ).toBe(403);
  });

  it("a path that only resembles an allowlisted one", () => {
    for (const path of ["/api/storefront/theme-binary-file", "/api/store", "/_morph/preview-media", "/x/api/store/products", "/api/store/../admin/products"]) {
      expect(
        refuseSameSiteAdminRequest(request(path, sameSite("cors", "empty")))?.status,
        path,
      ).toBe(403);
    }
  });

  it("script-initiated top-level navigation (missing Sec-Fetch-User: ?1)", () => {
    for (const path of ["/", "/dashboard", "/store/sf/themes/th/editor"]) {
      const res = refuseSameSiteAdminRequest(request(path, sameSite("navigate", "document"), "GET"));
      expect(res?.status, path).toBe(403);
      expect(res?.headers.get("vary")).toContain("Sec-Fetch-User");
    }
  });

  it("top-level navigation to /api/* or /_serverFn/* even with Sec-Fetch-User: ?1", () => {
    for (const path of ["/api/admin/inventory-items", "/api/auth/get-session", "/_serverFn/abc", "/api/store/carts/c1"]) {
      expect(
        refuseSameSiteAdminRequest(
          request(path, { ...sameSite("navigate", "document"), "sec-fetch-user": "?1" }, "GET"),
        )?.status,
        path,
      ).toBe(403);
    }
  });

  it("stateful or session-backed Store API paths (carts, customers, orders)", () => {
    for (const path of ["/api/store/carts/c1", "/api/store/customers/me", "/api/store/orders/o1", "/api/store/products-extra"]) {
      expect(
        refuseSameSiteAdminRequest(request(path, sameSite("cors", "empty"), "GET"))?.status,
        `GET ${path}`,
      ).toBe(403);
      expect(
        refuseSameSiteAdminRequest(request(path, sameSite("cors", "empty"), "OPTIONS"))?.status,
        `OPTIONS ${path}`,
      ).toBe(403);
    }
  });
});

describe("same-site requests to the CMS that pass", () => {
  it("a user-activated top-level navigation: clicking a link into the CMS", () => {
    for (const method of ["GET", "HEAD"]) {
      for (const path of ["/", "/dashboard", "/sign-in?callbackURL=/dashboard", "/store/sf/themes/th/editor"]) {
        expect(
          refuseSameSiteAdminRequest(
            request(path, { ...sameSite("navigate", "document"), "sec-fetch-user": "?1" }, method),
          ),
        ).toBeNull();
      }
    }
  });

  it("signed preview media, which a Live Preview page shows as an image", () => {
    for (const method of ["GET", "HEAD"]) {
      expect(
        refuseSameSiteAdminRequest(request("/_morph/preview-media/0b0e7f0a-1111-4222-8333-444455556666?e=1&s=x", sameSite("no-cors", "image"), method)),
      ).toBeNull();
    }
  });

  it("public Store API reads and their preflight", () => {
    expect(refuseSameSiteAdminRequest(request("/api/store/products?limit=12", sameSite("cors", "empty")))).toBeNull();
    expect(refuseSameSiteAdminRequest(request("/api/store/assets/abc", sameSite("no-cors", "image")))).toBeNull();
    expect(refuseSameSiteAdminRequest(request("/api/store/products", sameSite("cors", "empty"), "OPTIONS"))).toBeNull();
  });
});

describe("requests that are not this gate's to judge", () => {
  it.each([
    ["the CMS's own pages", { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" }],
    ["a typed address or bookmark", { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }],
    ["a client that sends no Fetch Metadata: an API key, the sync CLI, a container", {}],
  ])("passes %s through to the route's own checks", (_label, headers) => {
    for (const method of ["GET", "POST", "DELETE"]) {
      expect(refuseSameSiteAdminRequest(request("/api/admin/products", headers, method))).toBeNull();
    }
  });

  it("passes cross-site document navigations and public Store reads, but refuses cross-site /api/* and /_serverFn/*", () => {
    expect(
      refuseSameSiteAdminRequest(
        request("/dashboard", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }),
      ),
    ).toBeNull();
    expect(
      refuseSameSiteAdminRequest(
        request("/api/store/products", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" }),
      ),
    ).toBeNull();
    for (const path of ["/api/admin/inventory-items", "/_serverFn/abc", "/api/store/carts/c1"]) {
      expect(
        refuseSameSiteAdminRequest(
          request(path, { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-user": "?1" }),
        )?.status,
        path,
      ).toBe(403);
    }
  });
});
