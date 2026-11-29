// @vitest-environment node
import { describe, expect, it } from "vitest";
import { THEME_PREVIEW_SERVER_PORT } from "@/lib/storefront/compiler/cloudflare-sandbox-vite-preview-server";
import {
  SANDBOX_PREVIEW_PORT,
  readPlatformBindingHostnames,
} from "./platform-hostnames";
import {
  collectPlatformHostnames,
  isConfiguredPlatformHostname,
  isPreviewHostname,
  isReservedPlatformHostname,
  mayServePlatformAssets,
  previewHostKind,
  resolveRequestPlane,
  shouldRouteToStorefront,
} from "./storefront-request-routing";

/**
 * One domain: `THEME_PREVIEW_HOSTNAME` is the client's zone apex, the CMS is
 * `admin-stg.<zone>`, the storefront is `stg.<zone>`, and previews are one
 * label under the apex. A wildcard Route sends every proxied host under the
 * zone to the Worker, so each of them has to be classified exactly.
 */
const ZONE = "showtrue.example";
const ADMIN = `admin-stg.${ZONE}`;
const ID = "0123456789abcdef".repeat(2);
const PV = `pv-${ID}.${ZONE}`;
const BP = `bp-${"0123456789".repeat(4)}.${ZONE}`;
const SDK = `5173-${ID}-tok_en0.${ZONE}`;
const env = {
  PUBLIC_URL: `https://${ADMIN}`,
  THEME_PREVIEW_HOSTNAME: ZONE,
};
const req = (url: string, init: RequestInit & { host?: string } = {}) =>
  new Request(url, {
    ...init,
    headers: init.host ? { host: init.host } : undefined,
  });
const plane = (host: string, path = "/", method = "GET") =>
  resolveRequestPlane(req(`https://${ADMIN}${path}`, { host, method }), env);

describe("preview hosts are exact pv-/bp-/SDK labels directly under the namespace", () => {
  it.each([
    [PV, "live"],
    [BP, "build"],
    [SDK, "sandbox-port"],
    [`${PV}.`, "live"],
    [PV.toUpperCase(), "live"],
    [`${PV}:443`, "live"],
  ])("%s is a %s preview host", (host, kind) => {
    expect(previewHostKind(host, env)).toBe(kind);
    expect(isPreviewHostname(host, env)).toBe(true);
  });

  it("reads the SDK host in the shape the SDK builds: its port, the preview id, a token that may hold _", () => {
    expect(SANDBOX_PREVIEW_PORT).toBe(THEME_PREVIEW_SERVER_PORT);
    expect(previewHostKind(`5173-${ID}-a_b_c.${ZONE}`, env)).toBe("sandbox-port");
  });

  it.each([
    ["the zone apex", ZONE],
    ["the storefront", `stg.${ZONE}`],
    ["the CMS", ADMIN],
    ["www", `www.${ZONE}`],
    ["a campaign storefront that starts with a year", `2026-sale.${ZONE}`],
    ["a storefront that starts with four digits and has two hyphens", `2026-summer-sale.${ZONE}`],
    ["a storefront that starts with the preview port", `5173-shop-now.${ZONE}`],
    ["the SDK shape on another port", `8080-${ID}-token.${ZONE}`],
    ["the SDK shape with a sandbox id that is not a preview id", `5173-sandbox-token.${ZONE}`],
    ["the SDK shape with a token the SDK never issues", `5173-${ID}-to.ken.${ZONE}`],
    ["a pv- label with a short id", `pv-abc.${ZONE}`],
    ["a pv- label with an underscore", `pv-${ID.slice(0, 31)}_.${ZONE}`],
    ["a bp- token that is not 40 hex", `bp-${"g".repeat(40)}.${ZONE}`],
    ["a preview label one level deeper", `a.${PV}`],
    ["a preview label under another zone", `pv-${"0".repeat(32)}.other.example`],
    ["a port label under another zone", `5173-${ID}-token.other.example`],
  ])("%s is not a preview host", (_label, host) => {
    expect(previewHostKind(host, env)).toBeNull();
    expect(isPreviewHostname(host, env)).toBe(false);
  });

  it("treats preview.localhost as a preview namespace only when it is the configured one", () => {
    const local = `pv-${ID}.preview.localhost`;
    expect(isPreviewHostname(local, env)).toBe(false);
    expect(isPreviewHostname("anything.preview.localhost", env)).toBe(false);
    expect(isPreviewHostname(local, { THEME_PREVIEW_HOSTNAME: "preview.localhost" })).toBe(true);
    expect(isPreviewHostname("anything.preview.localhost", { THEME_PREVIEW_HOSTNAME: "preview.localhost" })).toBe(false);
    expect(isPreviewHostname("preview.localhost", { THEME_PREVIEW_HOSTNAME: "preview.localhost" })).toBe(false);
    expect(isPreviewHostname(local, {})).toBe(false);
  });
});

describe("which plane answers a host under the wildcard Route", () => {
  it("serves the CMS only on the exact configured platform hostname", () => {
    for (const host of [ADMIN, `${ADMIN}:443`, `${ADMIN}.`, ADMIN.toUpperCase()]) {
      expect(plane(host, "/dashboard")).toBe("platform");
      expect(mayServePlatformAssets(req(`https://${ADMIN}/favicon.ico`, { host }), env)).toBe(true);
      expect(shouldRouteToStorefront(req(`https://${ADMIN}/`, { host }), env)).toBe(false);
    }
  });

  it("routes the storefront, www, the apex and digit-led campaign hosts to the storefront plane", () => {
    for (const host of [`stg.${ZONE}`, `www.${ZONE}`, ZONE, `2026-sale.${ZONE}`, `5173-shop-now.${ZONE}`]) {
      expect(plane(host)).toBe("storefront");
      expect(shouldRouteToStorefront(req(`https://${host}/`, { host }), env)).toBe(true);
      expect(mayServePlatformAssets(req(`https://${host}/favicon.ico`, { host }), env)).toBe(false);
    }
  });

  it.each([
    ["an underscore host", `foo_bar.${ZONE}`],
    ["a bp- label with an underscore", `bp-bad_token.${ZONE}`],
    ["a pv- label with an underscore", `pv-bad_id.${ZONE}`],
    ["a host with an empty label", `a..${ZONE}`],
    ["a host with a port that is not a number", `${ADMIN}:abc`],
    ["a bracketed address that is not loopback", "[2001:db8::1]"],
    ["a single-label name that is not configured", "intranet"],
  ])("answers %s with neither the CMS nor the storefront", (_label, host) => {
    for (const path of ["/", "/dashboard", "/sign-in", "/api/admin/products", "/_serverFn/x", "/favicon.ico"]) {
      expect(plane(host, path)).toBe("refused");
    }
    expect(mayServePlatformAssets(req(`https://${ADMIN}/favicon.ico`, { host }), env)).toBe(false);
    expect(shouldRouteToStorefront(req(`https://${ADMIN}/`, { host }), env)).toBe(false);
  });

  it("refuses a request with no host at all", () => {
    expect(isConfiguredPlatformHostname(null, collectPlatformHostnames(env))).toBe(false);
    expect(isConfiguredPlatformHostname("", collectPlatformHostnames(env))).toBe(false);
  });

  it("never hands a preview host to the storefront, the CMS or Morph's static files", () => {
    for (const host of [PV, BP, SDK]) {
      for (const path of ["/", "/dashboard", "/sign-in", "/api/admin/products", "/api/auth/sign-in/email", "/_serverFn/x"]) {
        expect(plane(host, path)).toBe("refused");
        expect(plane(host, path, "POST")).toBe("refused");
      }
      expect(shouldRouteToStorefront(req(`https://${host}/`, { host }), env)).toBe(false);
      expect(mayServePlatformAssets(req(`https://${host}/favicon.ico`, { host }), env)).toBe(false);
    }
  });

  it("keeps the Store API reads a Live Preview host shares with the app, and only those", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(plane(PV, "/api/store/products", method)).toBe("preview-store-api");
      expect(plane(PV, "/api/store/assets/abc", method)).toBe("preview-store-api");
    }
    // No write: a published storefront host serves only reads there too.
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      expect(plane(PV, "/api/store/carts", method)).toBe("refused");
    }
    // Only that prefix, and a path cannot climb out of it.
    expect(plane(PV, "/api/store")).toBe("refused");
    expect(plane(PV, "/api/storefront/theme-binary-file")).toBe("refused");
    expect(plane(PV, "/api/store/../admin/products")).toBe("refused");
    expect(plane(PV, "/api/store/%2e%2e/admin/products")).toBe("refused");
    // Only an exact Live Preview host: not a Build Preview, the SDK host, or
    // a pv- label that names no preview.
    for (const host of [BP, SDK, `pv-abc.${ZONE}`, `a.${PV}`]) {
      expect(plane(host, "/api/store/products")).not.toBe("preview-store-api");
    }
  });

  it("serves local development on loopback names, which no storefront rule accepts", () => {
    const local = { PUBLIC_URL: "http://localhost:3000", THEME_PREVIEW_HOSTNAME: "preview.localhost" };
    const on = (host: string) => resolveRequestPlane(req("http://localhost:3000/", { host }), local);
    for (const host of ["localhost", "localhost:3000", "127.0.0.1:3000", "[::1]:3000"]) {
      expect(on(host)).toBe("platform");
    }
    expect(on(`pv-${ID}.preview.localhost:3000`)).toBe("refused");
    expect(on("foo_bar.localhost:3000")).toBe("refused");
  });

  it("keeps a workers.dev address platform surface, as before", () => {
    const host = "morph-stg.acme.workers.dev";
    const workers = { PUBLIC_URL: `https://${host}`, THEME_PREVIEW_HOSTNAME: ZONE };
    expect(resolveRequestPlane(req(`https://${host}/`, { host }), workers)).toBe("platform");
  });
});

describe("Settings refuses preview-shaped storefront hostnames", () => {
  it.each([PV, BP, `pv-shop.${ZONE}`, `bp-x.${ZONE}`, ADMIN])("refuses %s", (host) => {
    expect(isReservedPlatformHostname(host, env)).toBe(true);
  });

  it.each([`stg.${ZONE}`, `www.${ZONE}`, ZONE, `shop-pv.${ZONE}`, `2026-sale.${ZONE}`])("admits %s", (host) => {
    expect(isReservedPlatformHostname(host, env)).toBe(false);
  });
});

describe("the deploy tooling's reading of the one-domain layout", () => {
  it("accepts the CMS under the preview namespace", () => {
    const read = readPlatformBindingHostnames({ ...env, CLOUDFLARE_ZONE_ID: "z" });
    expect(read.problems).toEqual([]);
    expect(read.customDomainHostnames).toEqual([ADMIN]);
    expect(read.previewHostname).toBe(ZONE);
  });

  it("refuses a CMS hostname that is the preview namespace itself", () => {
    const read = readPlatformBindingHostnames({ PUBLIC_URL: `https://${ZONE}`, THEME_PREVIEW_HOSTNAME: ZONE });
    expect(read.problems.join("\n")).toMatch(/also the preview namespace/);
  });

  it("refuses a platform hostname with a preview label", () => {
    for (const host of [PV, `pv-admin.${ZONE}`, `bp-ops.${ZONE}`]) {
      const read = readPlatformBindingHostnames({ ...env, MORPH_PLATFORM_HOSTNAMES: host });
      expect(read.problems.join("\n")).toMatch(/preview host's label/);
    }
  });
});
