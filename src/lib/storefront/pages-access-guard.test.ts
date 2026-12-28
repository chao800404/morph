import { describe, expect, it } from "vitest";
import {
  canonicalizeProtectedPath,
  derivePagesAccessHandoffKey,
  enforcePagesProtectedRoute,
  extractCloudflareAccessJwt,
  signPagesAccessProof,
  verifyCloudflareAccessJwt,
  verifyPagesAccessProof,
  wrapPagesWorkerWithAccessGuard,
  type CloudflareAccessPolicy,
  type PagesProtectedRoute,
} from "./pages-access-guard";

const ADMIN_ROUTES: readonly PagesProtectedRoute[] = [
  {
    path: "/admin/stats",
    sourceFile: "functions/admin/stats.js",
    reason: "unprotected-admin-function",
  },
];

function b64url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function signTestJwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "RSASSA-PKCS1-v1_5" },
      privateKey,
      new TextEncoder().encode(input),
    ),
  );
  return `${input}.${b64url(sig)}`;
}

describe("pages-access-guard", () => {
  it("fails closed with 403 when no Access policy or staff verification is present", async () => {
    const req = new Request("https://cocktail.example/admin/stats");
    const blocked = await enforcePagesProtectedRoute(req, "/admin/stats", ADMIN_ROUTES);
    expect(blocked?.status).toBe(403);
    expect(blocked?.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await blocked?.text()).toContain("ACCESS_POLICY_REQUIRED");

    // Encoded spelling, double-encoding, traversal, and trailing slash are also blocked
    expect(
      (await enforcePagesProtectedRoute(req, "/%61dmin/stats/", ADMIN_ROUTES))?.status,
    ).toBe(403);
    expect(
      (await enforcePagesProtectedRoute(req, "/%2561dmin/stats", ADMIN_ROUTES))?.status,
    ).toBe(403);
    expect(
      (await enforcePagesProtectedRoute(req, "/a/../admin/stats", ADMIN_ROUTES))?.status,
    ).toBe(403);
    expect(canonicalizeProtectedPath("/%2561dmin/stats")).toEqual({ ok: false });
    expect(canonicalizeProtectedPath("/admin%2fstats")).toEqual({ ok: false });
    expect(canonicalizeProtectedPath("/a\\b")).toEqual({ ok: false });
    expect(canonicalizeProtectedPath("/../admin")).toEqual({ ok: false });
    expect(canonicalizeProtectedPath("/a/../ADMIN/stats")).toEqual({ ok: true, path: "/admin/stats" });

    // Non-admin route passes through
    expect(await enforcePagesProtectedRoute(req, "/health", ADMIN_ROUTES)).toBeNull();
    // Staff-verified request passes through
    expect(
      await enforcePagesProtectedRoute(req, "/admin/stats", ADMIN_ROUTES, {
        staffVerified: true,
      }),
    ).toBeNull();
  });

  it("verifies real RS256 Cloudflare Access JWTs and rejects forged/expired/wrong-aud tokens", async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const otherPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const pubJwk = {
      ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
      kid: "test-key-1",
      alg: "RS256",
      use: "sig",
    };
    const policy: CloudflareAccessPolicy = {
      teamDomain: "morph-test.cloudflareaccess.com",
      aud: "aud-123",
      paths: ["/admin"],
      jwks: { keys: [pubJwk] },
    };
    const now = Date.parse("2026-12-28T00:00:00Z");
    const basePayload = {
      iss: "https://morph-test.cloudflareaccess.com",
      aud: ["aud-123"],
      exp: Math.floor(now / 1000) + 300,
      nbf: Math.floor(now / 1000) - 10,
      email: "owner@example.com",
    };

    const validJwt = await signTestJwt(
      pair.privateKey,
      { alg: "RS256", kid: "test-key-1", typ: "JWT" },
      basePayload,
    );
    expect((await verifyCloudflareAccessJwt(validJwt, policy, now)).ok).toBe(true);

    const allowedHeader = await enforcePagesProtectedRoute(
      new Request("https://cocktail.example/admin/stats", {
        headers: { "Cf-Access-Jwt-Assertion": validJwt },
      }),
      "/admin/stats",
      ADMIN_ROUTES,
      { accessPolicy: policy, nowMs: now },
    );
    expect(allowedHeader).toBeNull();

    const allowedCookie = await enforcePagesProtectedRoute(
      new Request("https://cocktail.example/admin/stats", {
        headers: { Cookie: `CF_Authorization=${validJwt}` },
      }),
      "/admin/stats",
      ADMIN_ROUTES,
      { accessPolicy: policy, nowMs: now },
    );
    expect(allowedCookie).toBeNull();

    // Missing JWT with policy returns 401
    expect(
      (
        await enforcePagesProtectedRoute(
          new Request("https://cocktail.example/admin/stats"),
          "/admin/stats",
          ADMIN_ROUTES,
          { accessPolicy: policy, nowMs: now },
        )
      )?.status,
    ).toBe(401);

    // Wrong signature
    const forgedJwt = await signTestJwt(
      otherPair.privateKey,
      { alg: "RS256", kid: "test-key-1" },
      basePayload,
    );
    expect((await verifyCloudflareAccessJwt(forgedJwt, policy, now)).ok).toBe(false);

    // Wrong aud
    const wrongAud = await signTestJwt(
      pair.privateKey,
      { alg: "RS256", kid: "test-key-1" },
      { ...basePayload, aud: ["other"] },
    );
    expect((await verifyCloudflareAccessJwt(wrongAud, policy, now)).ok).toBe(false);

    // Expired
    const expired = await signTestJwt(
      pair.privateKey,
      { alg: "RS256", kid: "test-key-1" },
      { ...basePayload, exp: Math.floor(now / 1000) - 1 },
    );
    expect((await verifyCloudflareAccessJwt(expired, policy, now)).ok).toBe(false);

    // alg: none
    const noneJwt = `${b64url('{"alg":"none"}')}.${b64url(JSON.stringify(basePayload))}.sig`;
    expect((await verifyCloudflareAccessJwt(noneJwt, policy, now)).ok).toBe(false);

    // Wrong typ header
    const badTyp = await signTestJwt(
      pair.privateKey,
      { alg: "RS256", kid: "test-key-1", typ: "at+jwt" },
      basePayload,
    );
    expect((await verifyCloudflareAccessJwt(badTyp, policy, now)).ok).toBe(false);

    // Header takes exclusive precedence over cookie (no silent fallback)
    expect(
      extractCloudflareAccessJwt(
        new Request("https://cocktail.example/admin/stats", {
          headers: {
            "Cf-Access-Jwt-Assertion": "bad-header",
            Cookie: `CF_Authorization=${validJwt}`,
          },
        }),
      ),
    ).toBe("bad-header");
  });

  it("derives per-build HMAC handoff keys and validates short-lived method+path proofs", async () => {
    const keyA = await derivePagesAccessHandoffKey("master-secret", "sf-1", "bld-1");
    const keyB = await derivePagesAccessHandoffKey("master-secret", "sf-1", "bld-2");
    expect(keyA).not.toBe(keyB);
    const now = Date.parse("2026-12-28T00:00:00Z");
    const proof = await signPagesAccessProof(keyA, {
      method: "GET",
      pathname: "/ADMIN/./stats",
      nowMs: now,
    });
    expect(
      await verifyPagesAccessProof(keyA, proof, {
        method: "GET",
        pathname: "/admin/stats",
        nowMs: now + 10_000,
      }),
    ).toBe(true);
    expect(
      await verifyPagesAccessProof(keyB, proof, {
        method: "GET",
        pathname: "/admin/stats",
        nowMs: now,
      }),
    ).toBe(false);
    expect(
      await verifyPagesAccessProof(keyA, proof, {
        method: "POST",
        pathname: "/admin/stats",
        nowMs: now,
      }),
    ).toBe(false);
    expect(
      await verifyPagesAccessProof(keyA, proof, {
        method: "GET",
        pathname: "/admin/other",
        nowMs: now,
      }),
    ).toBe(false);
    expect(
      await verifyPagesAccessProof(keyA, proof, {
        method: "GET",
        pathname: "/admin/stats",
        nowMs: now + 61_000,
      }),
    ).toBe(false);
  });

  it("wraps Pages Functions Worker entry with cryptographic proof verification and hides the handoff secret", () => {
    const source = wrapPagesWorkerWithAccessGuard("pages-functions-entry.mjs", ADMIN_ROUTES);
    expect(source).toContain('import inner from "./pages-functions-entry.mjs"');
    expect(source).toContain('"/admin/stats"');
    expect(source).toContain("MORPH_ACCESS_HANDOFF_KEY");
    expect(source).toContain("x-morph-access-proof");
    expect(source).toContain("hideHandoffKey");
    expect(source).toContain("status: 403");
  });
});
