// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  resolveThemePreviewServerHost,
  validateFramedPreviewOrigin,
  validateSdkPreviewAddress,
} from "./theme-preview-server-origin";

const ENV = {
  PUBLIC_URL: "https://admin.example.com",
  MORPH_PLATFORM_HOSTNAMES: "staging.example.com",
};

const resolve = (configuredPreviewHostname: string | undefined) =>
  resolveThemePreviewServerHost({ configuredPreviewHostname, env: ENV });

const ID = "0123456789abcdef".repeat(2);
const OTHER_ID = "f".repeat(32);
const TOKEN = "a".repeat(40);
const PORT = 5173;

const sdk = (url: string, hostname = "preview.example.com") =>
  validateSdkPreviewAddress({ url, hostname, port: PORT, env: ENV });
const framed = (url: string, hostname = "preview.example.com", previewId?: string) =>
  validateFramedPreviewOrigin({ url, hostname, env: ENV, previewId });

describe("resolving the host a preview server may run Theme code on", () => {
  it("accepts a host on a site that is nobody else's", () => {
    expect(resolve("preview.example.net")).toEqual({
      enabled: true,
      hostname: "preview.example.net",
    });
  });

  it("accepts a host on the same site as a platform host (the one-domain layout)", () => {
    // `admin.example.com` and `pv-….example.com` are different origins of one
    // site. What keeps them apart is the origin, not the site: `__Host-`
    // cookies, exact-origin write checks and the admin Fetch Metadata gate.
    for (const host of ["preview.example.com", "a.b.example.com", "example.com"]) {
      expect(resolve(host)).toEqual({ enabled: true, hostname: host });
    }
  });

  it("accepts a namespace beside a CMS on a private suffix too", () => {
    const env = { PUBLIC_URL: "https://morph.acme.workers.dev" };
    const resolveOn = (host: string) =>
      resolveThemePreviewServerHost({ configuredPreviewHostname: host, env });
    for (const host of ["preview.other.workers.dev", "preview.acme.workers.dev"]) {
      expect(resolveOn(host)).toEqual({ enabled: true, hostname: host });
    }
  });

  it("excepts loopback names only, not every private address", () => {
    const env = { PUBLIC_URL: "http://localhost:3000" };
    const resolveOn = (host: string) =>
      resolveThemePreviewServerHost({ configuredPreviewHostname: host, env });
    expect(resolveOn("preview.localhost")).toEqual({
      enabled: true,
      hostname: "preview.localhost",
    });
    // No registrable name, and not a development loopback name either.
    for (const host of ["10.0.0.5", "192.168.1.10"]) {
      expect(resolveOn(host)).toEqual({
        enabled: false,
        reason: "INVALID_PREVIEW_HOST",
      });
    }
  });

  it("fails closed when no host is configured", () => {
    for (const value of [undefined, "", "   "]) {
      expect(resolve(value)).toEqual({
        enabled: false,
        reason: "MISSING_PREVIEW_HOST",
      });
    }
  });

  it("refuses a namespace that is itself a platform host, whichever one", () => {
    // PUBLIC_URL's host, a MORPH_PLATFORM_HOSTNAMES entry, MORPH_CMS_HOSTNAME.
    for (const host of ["admin.example.com", "staging.example.com"]) {
      expect(resolve(host)).toEqual({
        enabled: false,
        reason: "PLATFORM_PREVIEW_HOST",
      });
    }
    expect(
      resolveThemePreviewServerHost({
        configuredPreviewHostname: "cms.example.com",
        env: { ...ENV, MORPH_CMS_HOSTNAME: "cms.example.com" },
      }),
    ).toEqual({ enabled: false, reason: "PLATFORM_PREVIEW_HOST" });
  });

  it("refuses localhost, which is platform surface and not a routable host", () => {
    // Refused one step earlier, by the hostname rules. Which refusal it is
    // matters less than that it is one.
    expect(resolve("localhost").enabled).toBe(false);
  });

  it("sees through the ways one host can be written down", () => {
    for (const host of [
      "ADMIN.example.com",
      "admin.example.com.",
      "admin.example.com:443",
    ]) {
      expect(resolve(host)).toEqual({
        enabled: false,
        reason: "PLATFORM_PREVIEW_HOST",
      });
    }
  });

  it("refuses a host that is not a hostname", () => {
    for (const host of ["https://preview.example.com", "not a host", "a..b"]) {
      expect(resolve(host)).toEqual({
        enabled: false,
        reason: "INVALID_PREVIEW_HOST",
      });
    }
  });
});

describe("validating the SDK address a container hands back", () => {
  it("accepts the SDK's port host on the configured host", () => {
    const url = `https://5173-${ID}-abc123.preview.example.com/`;
    expect(sdk(url)).toEqual({
      ok: true,
      url,
      origin: `https://5173-${ID}-abc123.preview.example.com`,
    });
  });

  it("allows an underscore in the SDK token, which a storefront host may not have", () => {
    expect(sdk(`https://5173-${ID}-my_tok_en.preview.example.com/`).ok).toBe(true);
  });

  it("refuses anything under the host that is not the SDK's shape", () => {
    for (const url of [
      // A storefront, a campaign host that starts with digits.
      "https://stg.preview.example.com/",
      "https://2026-sale.preview.example.com/",
      "https://5173-shop-now.preview.example.com/",
      // Another port, a sandbox id that is not a preview id, a deeper name.
      `https://8080-${ID}-token.preview.example.com/`,
      "https://5173-sbx1-abc123.preview.example.com/",
      `https://a.5173-${ID}-token.preview.example.com/`,
      // A browser-facing preview host is not the SDK's address.
      `https://pv-${ID}.preview.example.com/`,
      `https://bp-${TOKEN}.preview.example.com/`,
    ]) {
      expect(sdk(url)).toEqual({ ok: false, reason: "PREVIEW_URL_OFF_HOST" });
    }
  });

  it("refuses the bare configured host, which is the Worker and not a sandbox", () => {
    expect(sdk("https://preview.example.com/")).toEqual({
      ok: false,
      reason: "PREVIEW_URL_OFF_HOST",
    });
  });

  it("refuses a host that only looks like the configured one", () => {
    for (const url of [
      `https://5173-${ID}-token.evil-preview.example.com/`,
      `https://5173-${ID}-token.preview.example.com.evil.test/`,
    ]) {
      expect(sdk(url)).toEqual({ ok: false, reason: "PREVIEW_URL_OFF_HOST" });
    }
  });

  it("refuses a downgrade to http, and any port but the default", () => {
    expect(sdk(`http://5173-${ID}-abc.preview.example.com/`)).toEqual({
      ok: false,
      reason: "INSECURE_PREVIEW_URL",
    });
    expect(sdk(`https://5173-${ID}-abc.preview.example.com:8443/`)).toEqual({
      ok: false,
      reason: "PREVIEW_URL_OFF_HOST",
    });
  });

  it("refuses credentials smuggled into the URL", () => {
    expect(sdk(`https://user:pass@5173-${ID}-abc.preview.example.com/`)).toEqual({
      ok: false,
      reason: "INVALID_PREVIEW_URL",
    });
  });

  it("refuses something that is not a URL at all", () => {
    for (const url of ["", "not-a-url", "javascript:alert(1)"]) {
      expect(sdk(url).ok).toBe(false);
    }
  });

  it("accepts preview.localhost only when it is the configured host", () => {
    const url = `https://5173-${ID}-token.preview.localhost/`;
    expect(sdk(url, "preview.localhost").ok).toBe(true);
    expect(sdk(url, "example.com")).toEqual({
      ok: false,
      reason: "PREVIEW_URL_OFF_HOST",
    });
  });
});

describe("validating the origin the editor frames, with the namespace at a zone apex", () => {
  const ZONE = "example.com";

  it("accepts this preview's pv- host and a Build Preview's bp- host", () => {
    expect(framed(`https://pv-${ID}.${ZONE}/`, ZONE, ID)).toEqual({
      ok: true,
      url: `https://pv-${ID}.${ZONE}/`,
      origin: `https://pv-${ID}.${ZONE}`,
    });
    expect(framed(`https://pv-${ID}.${ZONE}/products?x=1`, ZONE).ok).toBe(true);
    expect(framed(`https://bp-${TOKEN}.${ZONE}/`, ZONE).ok).toBe(true);
  });

  it("refuses a pv- host that names another preview, and a bp- host where a preview is expected", () => {
    for (const url of [`https://pv-${OTHER_ID}.${ZONE}/`, `https://bp-${TOKEN}.${ZONE}/`]) {
      expect(framed(url, ZONE, ID)).toEqual({
        ok: false,
        reason: "PREVIEW_URL_OFF_HOST",
      });
    }
  });

  it("refuses the storefront, the apex and every other name under the zone", () => {
    for (const url of [
      `https://stg.${ZONE}/`,
      `https://www.${ZONE}/`,
      `https://${ZONE}/`,
      `https://2026-sale.${ZONE}/`,
      `https://pv-short.${ZONE}/`,
      `https://pv-${ID}x.${ZONE}/`,
      `https://bp-${"g".repeat(40)}.${ZONE}/`,
      `https://a.pv-${ID}.${ZONE}/`,
      `https://pv-${ID}.evil.test/`,
      `https://pv-${ID}.${ZONE}.evil.test/`,
    ]) {
      expect(framed(url, ZONE)).toEqual({
        ok: false,
        reason: "PREVIEW_URL_OFF_HOST",
      });
    }
  });

  it("refuses the SDK's own address, which carries a token no browser may be given", () => {
    for (const url of [
      `https://5173-${ID}-token.${ZONE}/`,
      `https://5173-${ID}-my_token.${ZONE}/`,
    ]) {
      expect(framed(url, ZONE)).toEqual({
        ok: false,
        reason: "PREVIEW_URL_OFF_HOST",
      });
    }
  });

  it("refuses the CMS and any platform host, by name", () => {
    for (const url of ["https://admin.example.com/", "https://staging.example.com/"]) {
      expect(framed(url, ZONE)).toEqual({
        ok: false,
        reason: "PLATFORM_PREVIEW_HOST",
      });
    }
  });

  it("refuses http, another port and userinfo", () => {
    expect(framed(`http://pv-${ID}.${ZONE}/`, ZONE)).toEqual({
      ok: false,
      reason: "INSECURE_PREVIEW_URL",
    });
    expect(framed(`https://pv-${ID}.${ZONE}:8443/`, ZONE)).toEqual({
      ok: false,
      reason: "PREVIEW_URL_OFF_HOST",
    });
    expect(framed(`https://u:p@pv-${ID}.${ZONE}/`, ZONE)).toEqual({
      ok: false,
      reason: "INVALID_PREVIEW_URL",
    });
  });

  it("accepts preview.localhost only when it is the configured host", () => {
    const url = `https://pv-${ID}.preview.localhost/`;
    expect(framed(url, "preview.localhost", ID).ok).toBe(true);
    expect(framed(url, ZONE, ID)).toEqual({
      ok: false,
      reason: "PREVIEW_URL_OFF_HOST",
    });
  });
});

describe("sandbox port-label canonicalization", () => {
  it("rejects leading-zero port labels like 05173-<id>", () => {
    expect(sdk(`https://05173-${ID}-abc123.preview.example.com/`)).toEqual({
      ok: false,
      reason: "PREVIEW_URL_OFF_HOST",
    });
    expect(sdk(`https://5173-${ID}-abc123.preview.example.com/`).ok).toBe(true);
  });
});
