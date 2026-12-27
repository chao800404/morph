/**
 * Fail-closed Cloudflare Access protection for Pages Functions routes that
 * assume edge Access authentication (e.g. `functions/admin/stats.js`).
 *
 * Security invariants:
 * - Unprotected admin/internal routes MUST NOT be served publicly even if
 *   their runtime secrets (`CF_ACCOUNT_ID`, `CF_ANALYTICS_TOKEN`, etc.) are
 *   present in the Worker env.
 * - Cloudflare Access JWT verification uses WebCrypto (`RSASSA-PKCS1-v1_5` /
 *   `ECDSA`), checking `iss`, `aud`, `exp`, `nbf`, and cryptographic signature
 *   against the configured team JWKS (never unverified decode).
 * - Any error, missing key, malformed JWT, or unconfigured policy fails closed.
 */

export type PagesProtectedRoute = Readonly<{
  /** Canonical URL prefix (e.g. `/admin/stats`). */
  path: string;
  /** Source file that declared the route (e.g. `functions/admin/stats.js`). */
  sourceFile: string;
  reason: "unprotected-admin-function" | "declared-access-route";
}>;

export type CloudflareAccessPolicy = Readonly<{
  /** Access team domain, e.g. `my-team.cloudflareaccess.com`. */
  teamDomain: string;
  /** Access Application Audience (AUD) tag. */
  aud: string;
  /** URL prefixes covered by this policy (e.g. `["/admin"]`). */
  paths: readonly string[];
  /** Optional JWKS endpoint override (defaults to `https://<teamDomain>/cdn-cgi/access/certs`). */
  jwksUrl?: string;
  /** Optional fetch implementation for tests or custom egress. */
  fetchImpl?: typeof fetch;
  /** Optional pre-supplied JWKS payload (tests / pinned keys). */
  jwks?: Readonly<{ keys: readonly JsonWebKeyWithMeta[] }>;
}>;

type JsonWebKeyWithMeta = JsonWebKey & {
  kid?: string;
  alg?: string;
  use?: string;
};

const MAX_PROTECTED_ROUTES = 64;
const SAFE_PATH_PREFIX = /^\/[A-Za-z0-9_.\-/]*$/;

export function isValidPagesProtectedRoutes(
  value: unknown,
): value is readonly PagesProtectedRoute[] {
  if (!Array.isArray(value) || value.length > MAX_PROTECTED_ROUTES) return false;
  return value.every(
    (entry) =>
      entry !== null &&
      typeof entry === "object" &&
      typeof (entry as PagesProtectedRoute).path === "string" &&
      SAFE_PATH_PREFIX.test((entry as PagesProtectedRoute).path) &&
      !(entry as PagesProtectedRoute).path.includes("..") &&
      typeof (entry as PagesProtectedRoute).sourceFile === "string" &&
      ((entry as PagesProtectedRoute).reason === "unprotected-admin-function" ||
        (entry as PagesProtectedRoute).reason === "declared-access-route"),
  );
}

export function matchesProtectedRoute(
  pathname: string,
  routes: readonly PagesProtectedRoute[],
): PagesProtectedRoute | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname).toLowerCase();
  } catch {
    // Malformed encoding fails closed when any protected route exists.
    return routes[0] ?? null;
  }
  const normalized = decoded.replace(/\/+/g, "/");
  for (const route of routes) {
    const prefix = route.path.toLowerCase().replace(/\/+$/, "") || "/";
    if (
      prefix === "/" ||
      normalized === prefix ||
      normalized.startsWith(`${prefix}/`) ||
      normalized.startsWith(`${prefix}.`)
    ) {
      return route;
    }
  }
  return null;
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9\-_]+$/.test(input)) return null;
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const mod = padded.length % 4;
  const base64 = mod === 0 ? padded : padded + "=".repeat(4 - mod);
  try {
    const binary = atob(base64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  const bytes = base64UrlToBytes(segment);
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readCookieValue(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      const value = part.slice(eq + 1).trim();
      return value || null;
    }
  }
  return null;
}

export function extractCloudflareAccessJwt(request: Request): string | null {
  const headerJwt = request.headers.get("cf-access-jwt-assertion")?.trim();
  if (headerJwt) return headerJwt;
  return readCookieValue(request.headers.get("cookie"), "CF_Authorization");
}

function verifyAlgorithm(alg: unknown):
  | { importAlg: RsaHashedImportParams | EcKeyImportParams; verifyAlg: AlgorithmIdentifier | EcdsaParams }
  | null {
  if (alg === "RS256") {
    return {
      importAlg: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      verifyAlg: { name: "RSASSA-PKCS1-v1_5" },
    };
  }
  if (alg === "ES256") {
    return {
      importAlg: { name: "ECDSA", namedCurve: "P-256" },
      verifyAlg: { name: "ECDSA", hash: "SHA-256" },
    };
  }
  return null;
}

/**
 * Verifies a Cloudflare Access JWT using WebCrypto against the policy's JWKS.
 * Never trusts unverified claims; rejects `none`, HS*, expired, not-yet-valid,
 * mismatched `iss`/`aud`, or invalid signatures.
 */
export async function verifyCloudflareAccessJwt(
  jwt: string,
  policy: CloudflareAccessPolicy,
  nowMs = Date.now(),
): Promise<{ ok: true; claims: Record<string, unknown> } | { ok: false; reason: string }> {
  const parts = jwt.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed-jwt" };
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  const header = decodeJsonSegment(headerB64);
  const payload = decodeJsonSegment(payloadB64);
  const signature = base64UrlToBytes(sigB64);
  if (!header || !payload || !signature) return { ok: false, reason: "invalid-encoding" };

  const algSpec = verifyAlgorithm(header.alg);
  if (!algSpec) return { ok: false, reason: "unsupported-alg" };

  const expectedIssuer = `https://${policy.teamDomain.toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;
  if (typeof payload.iss !== "string" || payload.iss.replace(/\/+$/, "").toLowerCase() !== expectedIssuer) {
    return { ok: false, reason: "issuer-mismatch" };
  }
  const aud = payload.aud;
  const audMatches =
    (typeof aud === "string" && aud === policy.aud) ||
    (Array.isArray(aud) && aud.includes(policy.aud));
  if (!audMatches) return { ok: false, reason: "audience-mismatch" };

  const nowSec = Math.floor(nowMs / 1000);
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || nowSec >= payload.exp) {
    return { ok: false, reason: "expired" };
  }
  if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || nowSec < payload.nbf)) {
    return { ok: false, reason: "not-yet-valid" };
  }

  let keys: readonly JsonWebKeyWithMeta[];
  if (policy.jwks) {
    keys = policy.jwks.keys;
  } else {
    const jwksUrl =
      policy.jwksUrl ?? `${expectedIssuer}/cdn-cgi/access/certs`;
    try {
      const doFetch = policy.fetchImpl ?? fetch;
      const res = await doFetch(jwksUrl, { headers: { Accept: "application/json" } });
      if (!res.ok) return { ok: false, reason: "jwks-fetch-failed" };
      const data = (await res.json()) as { keys?: unknown };
      if (!Array.isArray(data?.keys)) return { ok: false, reason: "jwks-invalid" };
      keys = data.keys as JsonWebKeyWithMeta[];
    } catch {
      return { ok: false, reason: "jwks-fetch-error" };
    }
  }

  const kid = typeof header.kid === "string" ? header.kid : undefined;
  const candidates = kid ? keys.filter((k) => k.kid === kid) : keys;
  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  for (const jwk of candidates) {
    if (jwk.alg && jwk.alg !== header.alg) continue;
    try {
      const key = await crypto.subtle.importKey("jwk", jwk, algSpec.importAlg, false, ["verify"]);
      const sigCopy = new Uint8Array(signature.byteLength);
      sigCopy.set(signature);
      const valid = await crypto.subtle.verify(algSpec.verifyAlg, key, sigCopy, signingInput);
      if (valid) return { ok: true, claims: payload };
    } catch {
      continue;
    }
  }
  return { ok: false, reason: "signature-invalid" };
}

function policyCoversPath(policy: CloudflareAccessPolicy, pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return policy.paths.some((prefix) => {
    const root = prefix.toLowerCase().replace(/\/+$/, "") || "/";
    return root === "/" || lower === root || lower.startsWith(`${root}/`) || lower.startsWith(`${root}.`);
  });
}

function blockedResponse(status: 401 | 403, message: string): Response {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "private, no-store",
      Vary: "Cookie, Authorization, Cf-Access-Jwt-Assertion",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * Enforces fail-closed protection on Pages Functions routes that lack in-code
 * authentication (e.g. `/admin/stats`).
 *
 * Returns `null` when allowed, or a `401`/`403` fail-closed Response.
 */
export async function enforcePagesProtectedRoute(
  request: Request,
  pathname: string,
  protectedRoutes: readonly PagesProtectedRoute[] | undefined,
  options: Readonly<{
    staffVerified?: boolean;
    accessPolicy?: CloudflareAccessPolicy | null;
    nowMs?: number;
  }> = {},
): Promise<Response | null> {
  if (!protectedRoutes || protectedRoutes.length === 0) return null;
  const matched = matchesProtectedRoute(pathname, protectedRoutes);
  if (!matched) return null;

  if (options.staffVerified) return null;

  const policy = options.accessPolicy;
  if (policy && policyCoversPath(policy, pathname)) {
    const jwt = extractCloudflareAccessJwt(request);
    if (!jwt) {
      return blockedResponse(
        401,
        "ACCESS_REQUIRED: Cloudflare Access authentication is required for this route.",
      );
    }
    const verified = await verifyCloudflareAccessJwt(jwt, policy, options.nowMs);
    if (verified.ok) return null;
    return blockedResponse(
      403,
      `ACCESS_DENIED: Cloudflare Access token rejected (${verified.reason}).`,
    );
  }

  return blockedResponse(
    403,
    `ACCESS_POLICY_REQUIRED: "${matched.path}" (${matched.sourceFile}) has no verified in-code authentication or configured Access policy, so Morph blocked public access.`,
  );
}

export const MORPH_ACCESS_GATED_BY_CORE_VAR = "MORPH_ACCESS_GATED_BY_CORE";
export const MORPH_ACCESS_VERIFIED_HEADER = "x-morph-access-verified";

/**
 * Generates a thin Worker wrapper around a compiled Pages Functions Worker
 * (`./pages-functions-entry.mjs`) so direct Worker invocations (including Build
 * Preview) also fail closed on unprotected admin routes unless Core both
 * deployed the Worker with `MORPH_ACCESS_GATED_BY_CORE="1"` and forwarded the
 * request with `x-morph-access-verified: 1` after authenticating it.
 *
 * The header is stripped before passing the request to customer code.
 */
export function wrapPagesWorkerWithAccessGuard(
  targetModule: string,
  protectedRoutes: readonly PagesProtectedRoute[],
): string {
  const prefixes = [...new Set(protectedRoutes.map((route) => route.path))];
  return `// Generated by Morph (pages-access-guard.ts). Fail-closed Access gate.
import inner from "./${targetModule}";

const PROTECTED_PREFIXES = ${JSON.stringify(prefixes)};
const ACCESS_GATED_VAR = ${JSON.stringify(MORPH_ACCESS_GATED_BY_CORE_VAR)};
const ACCESS_VERIFIED_HEADER = ${JSON.stringify(MORPH_ACCESS_VERIFIED_HEADER)};

function matchesProtected(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname).toLowerCase();
  } catch {
    return true;
  }
  const normalized = decoded.replace(/\\/+/g, "/");
  return PROTECTED_PREFIXES.some((prefix) => {
    const root = prefix.toLowerCase().replace(/\\/+$/, "") || "/";
    return root === "/" || normalized === root || normalized.startsWith(root + "/") || normalized.startsWith(root + ".");
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const verified =
      env?.[ACCESS_GATED_VAR] === "1" &&
      request.headers.get(ACCESS_VERIFIED_HEADER) === "1";
    const headers = new Headers(request.headers);
    headers.delete(ACCESS_VERIFIED_HEADER);
    const sanitized = request.headers.has(ACCESS_VERIFIED_HEADER)
      ? new Request(request, { headers })
      : request;
    if (matchesProtected(url.pathname) && !verified) {
      return new Response(
        "ACCESS_POLICY_REQUIRED: This Pages Function route is protected and blocked until an Access policy or staff route guard is configured.",
        {
          status: 403,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "private, no-store",
            Vary: "Cookie, Authorization, Cf-Access-Jwt-Assertion",
            "X-Content-Type-Options": "nosniff",
          },
        },
      );
    }
    return inner.fetch(sanitized, env, ctx);
  },
};
`;
}
