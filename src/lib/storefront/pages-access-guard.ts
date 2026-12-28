/**
 * Fail-closed Cloudflare Access protection and cryptographic Core→Worker
 * authorization handoff for Pages Functions routes that lack in-code auth
 * (e.g. `functions/admin/stats.js`).
 *
 * Security invariants:
 * - Unprotected admin/internal routes MUST NOT be served publicly even if
 *   their runtime secrets (`CF_ACCOUNT_ID`, `CF_ANALYTICS_TOKEN`, etc.) are
 *   present in the Worker env.
 * - Cloudflare Access JWT verification uses WebCrypto (`RSASSA-PKCS1-v1_5` /
 *   `ECDSA`), checking `typ`, `alg`, `iss`, `aud`, `exp`, `nbf`, and signature
 *   against the configured team JWKS (never unverified decode).
 * - Core→Worker handoff uses a per-(storefront, themeBuild) HMAC-SHA256 subkey
 *   (`MORPH_ACCESS_HANDOFF_KEY`, injected ONLY as a Worker secret) and a
 *   short-lived proof (`x-morph-access-proof`) bound to HTTP method, canonical
 *   path, and expiration. Even if a Worker were somehow reached directly, a
 *   static header or forged/expired/wrong-path/wrong-method proof fails closed
 *   with 403. Customer code never sees the proof header or handoff secret.
 */

export const MORPH_ACCESS_HANDOFF_KEY_VAR = "MORPH_ACCESS_HANDOFF_KEY";
export const MORPH_ACCESS_PROOF_HEADER = "x-morph-access-proof";
export const PAGES_ACCESS_PROOF_TTL_MS = 60_000;
const PAGES_ACCESS_PROOF_MAX_FUTURE_MS = 120_000;
const HANDOFF_KEY_CONTEXT = "morph-pages-access-key:v1";
const PROOF_CONTEXT = "morph-pages-access-proof:v1";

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
const utf8 = new TextEncoder();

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

/**
 * Strictly canonicalizes a request pathname before any Access prefix matching
 * or HMAC proof binding. Fails closed (`{ ok: false }`) on backslashes, NUL
 * bytes, encoded separators (`%2f`, `%5c`, `%00`), malformed `%` escapes,
 * double-encoding, or traversal escaping above `/`.
 */
export function canonicalizeProtectedPath(
  pathname: string,
): { ok: true; path: string } | { ok: false } {
  if (typeof pathname !== "string" || !pathname.startsWith("/")) {
    return { ok: false };
  }
  if (
    pathname.includes("\\") ||
    pathname.includes("\0") ||
    /%00|%2f|%5c/i.test(pathname)
  ) {
    return { ok: false };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return { ok: false };
  }
  if (decoded.includes("\\") || decoded.includes("\0")) {
    return { ok: false };
  }
  // Reject double-encoding tricks such as `/%2561dmin/stats`.
  if (decoded.includes("%")) {
    try {
      if (decodeURIComponent(decoded) !== decoded) {
        return { ok: false };
      }
    } catch {
      return { ok: false };
    }
  }
  const rawSegments = decoded.replace(/\/+/g, "/").split("/");
  const stack: string[] = [];
  for (const seg of rawSegments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return { ok: false };
      stack.pop();
      continue;
    }
    stack.push(seg.toLowerCase());
  }
  return { ok: true, path: `/${stack.join("/")}` };
}

export function matchesProtectedRoute(
  pathname: string,
  routes: readonly PagesProtectedRoute[],
): PagesProtectedRoute | null {
  if (routes.length === 0) return null;
  const canonical = canonicalizeProtectedPath(pathname);
  if (!canonical.ok) {
    // Ambiguous / adversarial path encoding always fails closed when any protected route exists.
    return routes[0] ?? null;
  }
  const normalized = canonical.path;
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

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> | null {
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

/**
 * Extracts a Cloudflare Access JWT. If the `Cf-Access-Jwt-Assertion` header is
 * present on the request (even if blank or invalid), it takes exclusive
 * precedence — never falling back to `CF_Authorization` cookie.
 */
export function extractCloudflareAccessJwt(request: Request): string | null {
  if (request.headers.has("cf-access-jwt-assertion")) {
    const headerJwt = request.headers.get("cf-access-jwt-assertion")?.trim();
    return headerJwt || null;
  }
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
 * Never trusts unverified claims; rejects `none`, HS*, unexpected `typ`,
 * expired, not-yet-valid, mismatched `iss`/`aud`, or invalid signatures.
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

  if (
    header.typ !== undefined &&
    (typeof header.typ !== "string" || header.typ.toLowerCase() !== "jwt")
  ) {
    return { ok: false, reason: "invalid-typ" };
  }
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
    const jwksUrl = policy.jwksUrl ?? `${expectedIssuer}/cdn-cgi/access/certs`;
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
  const signingInput = utf8.encode(`${headerB64}.${payloadB64}`);
  for (const jwk of candidates) {
    if (jwk.alg && jwk.alg !== header.alg) continue;
    try {
      const key = await crypto.subtle.importKey("jwk", jwk, algSpec.importAlg, false, ["verify"]);
      const valid = await crypto.subtle.verify(algSpec.verifyAlg, key, signature, signingInput);
      if (valid) return { ok: true, claims: payload };
    } catch {
      continue;
    }
  }
  return { ok: false, reason: "signature-invalid" };
}

// ---------------------------------------------------------------------------
// Core → Worker cryptographic Access handoff
// ---------------------------------------------------------------------------

async function importHmacKey(bytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    bytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

/**
 * Derives a per-(storefront, themeBuild) 32-byte HMAC-SHA256 handoff subkey
 * from Core's master secret. Core's master secret never leaves Core; each
 * deployed Theme Worker receives only its own derived subkey as a secret.
 */
export async function derivePagesAccessHandoffKey(
  masterSecret: string,
  storefrontId: string,
  themeBuildId: string,
): Promise<string> {
  const key = await importHmacKey(utf8.encode(masterSecret));
  const msg = utf8.encode(
    `${HANDOFF_KEY_CONTEXT}\n${storefrontId.length}:${storefrontId}\n${themeBuildId.length}:${themeBuildId}`,
  );
  const derived = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  return bytesToBase64Url(derived);
}

/**
 * Signs a short-lived Core→Worker proof bound to HTTP method, strictly
 * canonicalized pathname, and expiration timestamp (ms).
 */
export async function signPagesAccessProof(
  subkeyBase64Url: string,
  input: Readonly<{ method: string; pathname: string; nowMs?: number }>,
): Promise<string> {
  const subkeyBytes = base64UrlToBytes(subkeyBase64Url);
  if (!subkeyBytes || subkeyBytes.byteLength < 16) {
    throw new Error("INVALID_ACCESS_HANDOFF_KEY: subkey is invalid.");
  }
  const canonical = canonicalizeProtectedPath(input.pathname);
  if (!canonical.ok) {
    throw new Error("INVALID_PROTECTED_PATH: pathname cannot be canonicalized.");
  }
  const expMs = (input.nowMs ?? Date.now()) + PAGES_ACCESS_PROOF_TTL_MS;
  const method = input.method.toUpperCase();
  const key = await importHmacKey(subkeyBytes);
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      utf8.encode(`${PROOF_CONTEXT}\n${method}\n${canonical.path}\n${expMs}`),
    ),
  );
  return `v1.${expMs}.${bytesToBase64Url(sig)}`;
}

/**
 * Verifies a Core→Worker Access proof for the exact method and canonical path.
 */
export async function verifyPagesAccessProof(
  subkeyBase64Url: string,
  token: string,
  input: Readonly<{ method: string; pathname: string; nowMs?: number }>,
): Promise<boolean> {
  if (typeof subkeyBase64Url !== "string" || typeof token !== "string") return false;
  const subkeyBytes = base64UrlToBytes(subkeyBase64Url);
  if (!subkeyBytes || subkeyBytes.byteLength < 16) return false;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || !/^\d{10,16}$/.test(parts[1]!)) {
    return false;
  }
  const expMs = Number(parts[1]);
  const nowMs = input.nowMs ?? Date.now();
  if (!Number.isSafeInteger(expMs) || nowMs > expMs || expMs > nowMs + PAGES_ACCESS_PROOF_MAX_FUTURE_MS) {
    return false;
  }
  const sig = base64UrlToBytes(parts[2]!);
  if (!sig) return false;
  const canonical = canonicalizeProtectedPath(input.pathname);
  if (!canonical.ok) return false;
  const method = input.method.toUpperCase();
  try {
    const key = await importHmacKey(subkeyBytes);
    return await crypto.subtle.verify(
      "HMAC",
      key,
      sig,
      utf8.encode(`${PROOF_CONTEXT}\n${method}\n${canonical.path}\n${expMs}`),
    );
  } catch {
    return false;
  }
}

function policyCoversPath(policy: CloudflareAccessPolicy, pathname: string): boolean {
  const canonical = canonicalizeProtectedPath(pathname);
  if (!canonical.ok) return false;
  const lower = canonical.path;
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

  // Reject ambiguous / double-encoded / traversal paths unconditionally.
  const canonical = canonicalizeProtectedPath(pathname);
  if (!canonical.ok) {
    return blockedResponse(
      403,
      "ACCESS_DENIED: Request path encoding is ambiguous and was blocked.",
    );
  }

  if (options.staffVerified) return null;

  const policy = options.accessPolicy;
  if (policy && policyCoversPath(policy, canonical.path)) {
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

/**
 * Generates a self-contained Worker wrapper around a compiled Pages Functions
 * Worker (`./pages-functions-entry.mjs`) that:
 * 1. Strictly canonicalizes request paths (blocking double-encoding, `%2f`,
 *    `%5c`, `%00`, backslashes, and traversal).
 * 2. Requires a valid HMAC-SHA256 `x-morph-access-proof` signed with the
 *    per-build secret `env.MORPH_ACCESS_HANDOFF_KEY` (bound to method,
 *    canonical path, and expiry) for any protected route — BEFORE `inner.fetch`
 *    (so `_middleware.js` cannot run on unauthenticated protected routes).
 * 3. Strips `x-morph-access-proof` from forwarded headers and hides
 *    `MORPH_ACCESS_HANDOFF_KEY` behind a `Proxy` so customer code never sees
 *    either credential.
 */
export function wrapPagesWorkerWithAccessGuard(
  targetModule: string,
  protectedRoutes: readonly PagesProtectedRoute[],
): string {
  const prefixes = [...new Set(protectedRoutes.map((route) => route.path))];
  return `// Generated by Morph (pages-access-guard.ts). Fail-closed cryptographic Access gate.
import inner from "./${targetModule}";

const PROTECTED_PREFIXES = ${JSON.stringify(prefixes)};
const HANDOFF_KEY_VAR = ${JSON.stringify(MORPH_ACCESS_HANDOFF_KEY_VAR)};
const PROOF_HEADER = ${JSON.stringify(MORPH_ACCESS_PROOF_HEADER)};
const PROOF_CONTEXT = ${JSON.stringify(PROOF_CONTEXT)};
const MAX_FUTURE_MS = ${PAGES_ACCESS_PROOF_MAX_FUTURE_MS};

function canonicalizePath(pathname) {
  if (typeof pathname !== "string" || !pathname.startsWith("/")) return null;
  if (pathname.includes("\\\\") || pathname.includes("\\0") || /%00|%2f|%5c/i.test(pathname)) return null;
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (decoded.includes("\\\\") || decoded.includes("\\0")) return null;
  if (decoded.includes("%")) {
    try { if (decodeURIComponent(decoded) !== decoded) return null; } catch { return null; }
  }
  const stack = [];
  for (const seg of decoded.replace(/\\/+/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(seg.toLowerCase());
  }
  return "/" + stack.join("/");
}

function matchesProtected(canonical) {
  if (canonical === null) return true;
  return PROTECTED_PREFIXES.some((prefix) => {
    const root = prefix.toLowerCase().replace(/\\/+$/, "") || "/";
    return root === "/" || canonical === root || canonical.startsWith(root + "/") || canonical.startsWith(root + ".");
  });
}

function b64uToBytes(input) {
  if (typeof input !== "string" || !/^[A-Za-z0-9\\-_]+$/.test(input)) return null;
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const mod = padded.length % 4;
  const base64 = mod === 0 ? padded : padded + "=".repeat(4 - mod);
  try {
    const bin = atob(base64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return null; }
}

async function verifyProof(subkey, token, method, canonicalPath) {
  if (typeof subkey !== "string" || typeof token !== "string") return false;
  const keyBytes = b64uToBytes(subkey);
  if (!keyBytes || keyBytes.byteLength < 16) return false;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || !/^\\d{10,16}$/.test(parts[1])) return false;
  const expMs = Number(parts[1]);
  const nowMs = Date.now();
  if (!Number.isSafeInteger(expMs) || nowMs > expMs || expMs > nowMs + MAX_FUTURE_MS) return false;
  const sig = b64uToBytes(parts[2]);
  if (!sig) return false;
  try {
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const msg = new TextEncoder().encode(PROOF_CONTEXT + "\\n" + method.toUpperCase() + "\\n" + canonicalPath + "\\n" + expMs);
    return await crypto.subtle.verify("HMAC", key, sig, msg);
  } catch { return false; }
}

function hideHandoffKey(env) {
  if (!env || typeof env !== "object") return env;
  return new Proxy(env, {
    get(target, prop, receiver) {
      if (prop === HANDOFF_KEY_VAR) return undefined;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
    has(target, prop) {
      return prop === HANDOFF_KEY_VAR ? false : Reflect.has(target, prop);
    },
    ownKeys(target) {
      return Reflect.ownKeys(target).filter((key) => key !== HANDOFF_KEY_VAR);
    },
    getOwnPropertyDescriptor(target, prop) {
      return prop === HANDOFF_KEY_VAR ? undefined : Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

function denied() {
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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const canonical = canonicalizePath(url.pathname);
    if (matchesProtected(canonical)) {
      if (canonical === null) return denied();
      const ok = await verifyProof(
        env?.[HANDOFF_KEY_VAR],
        request.headers.get(PROOF_HEADER),
        request.method,
        canonical,
      );
      if (!ok) return denied();
    }
    const sanitized = request.headers.has(PROOF_HEADER)
      ? (() => {
          const headers = new Headers(request.headers);
          headers.delete(PROOF_HEADER);
          return new Request(request, { headers });
        })()
      : request;
    return inner.fetch(sanitized, hideHandoffKey(env), ctx);
  },
};
`;
}
