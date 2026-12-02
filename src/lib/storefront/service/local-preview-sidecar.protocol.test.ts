// @vitest-environment node
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  LOCAL_PREVIEW_SIDECAR_PATHS,
  LOCAL_PREVIEW_SIDECAR_TOKEN_HEADER,
  generateLocalPreviewSidecarToken,
  localPreviewSidecarPath,
  localPreviewTokenMatches,
  readLocalPreviewSidecarToken,
  type LocalPreviewSidecarOperation,
  type LocalPreviewSidecarOperations,
} from "./local-preview-sidecar.protocol";
import {
  pickPlatformHostnameEnv,
  type PlatformHostnameEnv,
} from "./storefront-request-routing";
import { readLocalPreviewOrigin } from "@/lib/storefront/compiler/local-preview-host";

describe("the local preview sidecar protocol", () => {
  it("has one endpoint per contract member, plus file application", () => {
    // Two contracts. `ThemePreviewServer`: start, isServing, stop, plus file
    // application — the capability a container let its caller do without a
    // transport, because the Worker holding the binding writes into it
    // directly. `applyFiles` applies source; `stageBinary` is the same
    // capability for bytes, which cannot travel inside JSON without being
    // held whole and re-encoded. And `BuildPreviewServer`: start, fetch,
    // stop of one build's isolated instance. `writeContent` is file
    // application for the draft content snapshot (docs/astro-theme-plan.md
    // 6.5): written by ticket and confirmed through the preview's Worker.
    // Anything else would mean a contract is missing something, not that
    // the sidecar needs more.
    expect(Object.keys(LOCAL_PREVIEW_SIDECAR_PATHS).sort()).toEqual([
      "applyFiles",
      "buildPreviewFetch",
      "buildPreviewStart",
      "buildPreviewStop",
      "isServing",
      "stageBinary",
      "start",
      "stop",
      "writeContent",
      // ...and its confirmation alone, for a sync whose answer was lost.
      "confirmContent",
      // The route manifest record of the workspace, read as text: the
      // container's is read through its binding (route-manifest-container.ts).
      "routeManifest",
    ].sort());
    // And the member names are the paths, so neither side can quietly address a
    // different endpoint for the same operation.
    for (const operation of Object.keys(
      LOCAL_PREVIEW_SIDECAR_PATHS,
    ) as LocalPreviewSidecarOperation[]) {
      expect(localPreviewSidecarPath(operation)).toBe(
        LOCAL_PREVIEW_SIDECAR_PATHS[operation],
      );
      expect(LOCAL_PREVIEW_SIDECAR_PATHS[operation]).toBe(`/${operation}`);
    }
  });

  it("accepts only the token it was started with", () => {
    const token = "a".repeat(32);
    expect(localPreviewTokenMatches(token, token)).toBe(true);
    expect(localPreviewTokenMatches(token, "a".repeat(31))).toBe(false);
    expect(localPreviewTokenMatches(token, `${"a".repeat(31)}b`)).toBe(false);
    expect(localPreviewTokenMatches(token, "")).toBe(false);
    expect(localPreviewTokenMatches(token, null)).toBe(false);
    expect(localPreviewTokenMatches(token, undefined)).toBe(false);
    // A prefix is not a match, which is the case a length-insensitive compare
    // would get wrong.
    expect(localPreviewTokenMatches(token, token.slice(0, 32))).toBe(true);
    expect(localPreviewTokenMatches(`${token}extra`, token)).toBe(false);
  });

  it("refuses to run on a token that is absent or guessable", () => {
    expect(readLocalPreviewSidecarToken(undefined)).toMatchObject({
      ok: false,
    });
    expect(readLocalPreviewSidecarToken("   ")).toMatchObject({ ok: false });
    const weak = readLocalPreviewSidecarToken("short");
    expect(weak.ok).toBe(false);
    if (weak.ok) return;
    expect(weak.reason).toContain("WEAK_LOCAL_PREVIEW_TOKEN");

    const strong = "f".repeat(32);
    expect(readLocalPreviewSidecarToken(` ${strong} `)).toEqual({
      ok: true,
      token: strong,
    });
  });

  it("mints a token that is long enough and not the same twice", () => {
    const first = generateLocalPreviewSidecarToken();
    const second = generateLocalPreviewSidecarToken();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(first).not.toBe(second);
    expect(readLocalPreviewSidecarToken(first).ok).toBe(true);
  });

  it("carries the platform host vars in a start, never the Worker env", () => {
    // A start crosses to another process. Its one piece of Worker config is
    // the allowlist of hostname vars; a wider type here would let the env,
    // and every secret in it, back onto the wire.
    expectTypeOf<
      LocalPreviewSidecarOperations["start"]["request"]["platformHostEnv"]
    >().toEqualTypeOf<PlatformHostnameEnv | undefined>();
    expect(
      Object.keys(
        pickPlatformHostnameEnv({
          PUBLIC_URL: "https://admin.example.net",
          MORPH_PLATFORM_HOSTNAMES: "cms.example.net",
          MORPH_CMS_HOSTNAME: "cms.example.net",
          BETTER_AUTH_SECRET: "secret",
          THEME_PREVIEW_SECRET: "secret",
          DB: {},
        }),
      ).sort(),
    ).toEqual(["MORPH_CMS_HOSTNAME", "MORPH_PLATFORM_HOSTNAMES", "PUBLIC_URL"]);
    // A var that is not a string names no hostname, as the collector reads it.
    expect(pickPlatformHostnameEnv({ PUBLIC_URL: 1 })).toEqual({});
    expect(pickPlatformHostnameEnv(undefined)).toEqual({});
  });

  it("names the header the token travels in, and it is not a cookie", () => {
    expect(LOCAL_PREVIEW_SIDECAR_TOKEN_HEADER).toBe(
      "x-morph-local-preview-token",
    );
  });
});

describe("where a local preview may listen", () => {
  it("accepts loopback on an explicit port", () => {
    expect(readLocalPreviewOrigin("http://127.0.0.1:5199")).toEqual({
      ok: true,
      hostname: "127.0.0.1",
      port: 5199,
    });
    expect(readLocalPreviewOrigin("http://localhost:5199")).toMatchObject({
      ok: true,
      port: 5199,
    });
  });

  it("refuses anything a network could reach", () => {
    const refused = (origin: string) => {
      const result = readLocalPreviewOrigin(origin);
      expect(result.ok).toBe(false);
      return result.ok ? "" : result.reason;
    };

    expect(refused("http://0.0.0.0:5199")).toContain(
      "LOCAL_PREVIEW_SIDECAR_NOT_LOOPBACK",
    );
    expect(refused("http://192.168.1.20:5199")).toContain(
      "LOCAL_PREVIEW_SIDECAR_NOT_LOOPBACK",
    );
    expect(refused("http://preview.example.com:5199")).toContain(
      "LOCAL_PREVIEW_SIDECAR_NOT_LOOPBACK",
    );
    // An https claim is refused rather than trusted: a loopback preview has no
    // certificate, so the scheme would only be a word.
    expect(refused("https://127.0.0.1:5199")).toContain(
      "INVALID_LOCAL_PREVIEW_ORIGIN",
    );
    // And a port has to be named, so both sides cannot disagree about it.
    expect(refused("http://127.0.0.1")).toContain(
      "INVALID_LOCAL_PREVIEW_ORIGIN",
    );
    expect(refused("not a url")).toContain("INVALID_LOCAL_PREVIEW_ORIGIN");
  });
});
