import { svgIsolationHeadersFile } from "../theme-svg-isolation";
import { THEME_PUBLIC_DOCUMENT_TYPES } from "../theme-public-files";
import { isPagesRunWorkerFirstList } from "./worker-first";

/**
 * Cloudflare Pages static routing, header, and redirect config parsing and
 * evaluation — shared across build collection, deployment planning, deployers,
 * Build Preview, and Core's storefront request path.
 *
 * Security invariants:
 * - Bounded file sizes and rule counts (aligned with Cloudflare Pages limits).
 * - Platform headers (Set-Cookie, Clear-Site-Data, X-Morph-*) cannot be authored.
 * - Morph's SVG, Markdown, and PDF isolation rules cannot be detached (`!`) and
 *   are always appended LAST so platform security headers always win.
 * - Redirects cannot hijack Morph platform prefixes (`/_morph`, `/__morph`, etc.)
 *   or use unsafe targets (`javascript:`, `data:`, protocol-relative `//`).
 */

export const MAX_PAGES_CONFIG_BYTES = 64 * 1024;
export const MAX_PAGES_ROUTES_RULES = 100;
export const MAX_STATIC_HEADERS_RULES = 100;
export const MAX_STATIC_REDIRECTS_STATIC = 2_000;
export const MAX_STATIC_REDIRECTS_DYNAMIC = 100;

export type PagesConfigResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; code: string; message: string }>;

// ---------------------------------------------------------------------------
// _routes.json
// ---------------------------------------------------------------------------

export type PagesRoutesConfig = Readonly<{
  version: 1;
  include: readonly string[];
  exclude: readonly string[];
}>;

function isValidRoutePattern(rule: unknown): rule is string {
  if (typeof rule !== "string" || !rule.startsWith("/") || rule.length > 256) {
    return false;
  }
  if (rule.includes("//") || rule.includes("\\") || rule.includes("?") || rule.includes("#")) {
    return false;
  }
  if (rule === "/" || rule === "/*") return true;
  const wildcard = rule.endsWith("/*");
  const body = wildcard ? rule.slice(1, -2) : rule.slice(1);
  if (body.includes("*")) return false;
  if (/%2f|%5c|%00/i.test(body)) return false;
  const parts = body.endsWith("/") ? body.slice(0, -1).split("/") : body.split("/");
  return parts.every(
    (part) =>
      part.length > 0 &&
      part !== "." &&
      part !== ".." &&
      /^[a-zA-Z0-9_.~%+-]+$/.test(part),
  );
}

export function parsePagesRoutesJson(raw: string): PagesConfigResult<PagesRoutesConfig> {
  if (new TextEncoder().encode(raw).byteLength > MAX_PAGES_CONFIG_BYTES) {
    return {
      ok: false,
      code: "PAGES_ROUTES_INVALID",
      message: `PAGES_ROUTES_INVALID: _routes.json exceeds ${MAX_PAGES_CONFIG_BYTES} bytes.`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      code: "PAGES_ROUTES_INVALID",
      message: `PAGES_ROUTES_INVALID: _routes.json is not valid JSON (${error instanceof Error ? error.message : String(error)}).`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      code: "PAGES_ROUTES_INVALID",
      message: "PAGES_ROUTES_INVALID: _routes.json must be a JSON object.",
    };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) {
    return {
      ok: false,
      code: "PAGES_ROUTES_INVALID",
      message: "PAGES_ROUTES_INVALID: _routes.json must declare version: 1.",
    };
  }
  const include = obj.include;
  const exclude = obj.exclude ?? [];
  if (!Array.isArray(include) || !Array.isArray(exclude)) {
    return {
      ok: false,
      code: "PAGES_ROUTES_INVALID",
      message: "PAGES_ROUTES_INVALID: _routes.json include and exclude must be arrays.",
    };
  }
  if (include.length === 0) {
    return {
      ok: false,
      code: "PAGES_ROUTES_INVALID",
      message: "PAGES_ROUTES_INVALID: _routes.json include must contain at least one rule.",
    };
  }
  if (include.length + exclude.length > MAX_PAGES_ROUTES_RULES) {
    return {
      ok: false,
      code: "PAGES_ROUTES_INVALID",
      message: `PAGES_ROUTES_INVALID: _routes.json exceeds ${MAX_PAGES_ROUTES_RULES} combined rules.`,
    };
  }
  for (const rule of [...include, ...exclude]) {
    if (!isValidRoutePattern(rule)) {
      return {
        ok: false,
        code: "PAGES_ROUTES_INVALID",
        message: `PAGES_ROUTES_INVALID: unsupported route rule ${JSON.stringify(rule)}.`,
      };
    }
  }
  return {
    ok: true,
    value: {
      version: 1,
      include: [...include],
      exclude: [...exclude],
    },
  };
}

export function pagesRoutesToRunWorkerFirst(routes: PagesRoutesConfig): string[] {
  const out = [...new Set([...routes.include, ...routes.exclude.map((rule) => `!${rule}`)])];
  if (!isPagesRunWorkerFirstList(out)) {
    throw new Error("PAGES_ROUTES_INVALID: converted run_worker_first rules failed validation.");
  }
  return out;
}

// ---------------------------------------------------------------------------
// _headers
// ---------------------------------------------------------------------------

export type StaticHeaderOperation =
  | Readonly<{ kind: "set"; name: string; value: string }>
  | Readonly<{ kind: "detach"; name: string }>;

export type StaticHeaderRule = Readonly<{
  pattern: string;
  operations: readonly StaticHeaderOperation[];
}>;

const FORBIDDEN_HEADER_NAMES = new Set([
  "set-cookie",
  "clear-site-data",
  "transfer-encoding",
  "content-length",
  "host",
  "connection",
  "upgrade",
]);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const ISOLATED_EXT_PATTERN = /\.(?:svg|md|pdf)(?:$|[^a-zA-Z0-9])/i;
const PROTECTED_ISOLATION_HEADERS = new Set([
  "content-security-policy",
  "x-content-type-options",
  "content-type",
]);

function isForbiddenHeaderName(lower: string): boolean {
  return FORBIDDEN_HEADER_NAMES.has(lower) || lower.startsWith("x-morph-");
}

function isValidHeaderPattern(pattern: string): boolean {
  if (!pattern.startsWith("/") || pattern.length > 512) return false;
  if (/[\r\n\0]/.test(pattern)) return false;
  return true;
}

export function parseStaticHeadersFile(raw: string): PagesConfigResult<readonly StaticHeaderRule[]> {
  if (new TextEncoder().encode(raw).byteLength > MAX_PAGES_CONFIG_BYTES) {
    return {
      ok: false,
      code: "STATIC_HEADERS_INVALID",
      message: `STATIC_HEADERS_INVALID: _headers exceeds ${MAX_PAGES_CONFIG_BYTES} bytes.`,
    };
  }
  const rules: StaticHeaderRule[] = [];
  let currentPattern: string | null = null;
  let currentOps: StaticHeaderOperation[] = [];

  const flush = () => {
    if (currentPattern !== null && currentOps.length > 0) {
      rules.push({ pattern: currentPattern, operations: currentOps });
    }
    currentPattern = null;
    currentOps = [];
  };

  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    if (/^[ \t]/.test(line)) {
      if (currentPattern === null) {
        return {
          ok: false,
          code: "STATIC_HEADERS_INVALID",
          message: `STATIC_HEADERS_INVALID: header line ${i + 1} appears before any path pattern.`,
        };
      }
      if (trimmed.startsWith("!")) {
        const name = trimmed.slice(1).trim();
        const lower = name.toLowerCase();
        if (!HEADER_NAME_RE.test(name)) {
          return {
            ok: false,
            code: "STATIC_HEADERS_INVALID",
            message: `STATIC_HEADERS_INVALID: invalid detached header name on line ${i + 1}.`,
          };
        }
        if (isForbiddenHeaderName(lower)) {
          return {
            ok: false,
            code: "STATIC_HEADERS_INVALID",
            message: `STATIC_HEADERS_INVALID: header "${name}" cannot be detached on line ${i + 1}.`,
          };
        }
        if (
          PROTECTED_ISOLATION_HEADERS.has(lower) &&
          (currentPattern === "/*" || ISOLATED_EXT_PATTERN.test(currentPattern))
        ) {
          return {
            ok: false,
            code: "STATIC_HEADERS_INVALID",
            message: `STATIC_HEADERS_INVALID: cannot detach "${name}" on "${currentPattern}" (platform isolation invariant).`,
          };
        }
        currentOps.push({ kind: "detach", name });
        continue;
      }
      const colon = trimmed.indexOf(":");
      if (colon <= 0) {
        return {
          ok: false,
          code: "STATIC_HEADERS_INVALID",
          message: `STATIC_HEADERS_INVALID: malformed header on line ${i + 1}.`,
        };
      }
      const name = trimmed.slice(0, colon).trim();
      const value = trimmed.slice(colon + 1).trim();
      const lower = name.toLowerCase();
      if (!HEADER_NAME_RE.test(name)) {
        return {
          ok: false,
          code: "STATIC_HEADERS_INVALID",
          message: `STATIC_HEADERS_INVALID: invalid header name "${name}" on line ${i + 1}.`,
        };
      }
      if (isForbiddenHeaderName(lower)) {
        return {
          ok: false,
          code: "STATIC_HEADERS_INVALID",
          message: `STATIC_HEADERS_INVALID: header "${name}" is reserved by the platform (line ${i + 1}).`,
        };
      }
      if (/[\r\n\0]/.test(value)) {
        return {
          ok: false,
          code: "STATIC_HEADERS_INVALID",
          message: `STATIC_HEADERS_INVALID: control character in header "${name}" value (line ${i + 1}).`,
        };
      }
      currentOps.push({ kind: "set", name, value });
      continue;
    }

    flush();
    if (!isValidHeaderPattern(trimmed)) {
      return {
        ok: false,
        code: "STATIC_HEADERS_INVALID",
        message: `STATIC_HEADERS_INVALID: invalid path pattern "${trimmed}" on line ${i + 1}.`,
      };
    }
    currentPattern = trimmed;
    if (rules.length >= MAX_STATIC_HEADERS_RULES) {
      return {
        ok: false,
        code: "STATIC_HEADERS_INVALID",
        message: `STATIC_HEADERS_INVALID: _headers exceeds ${MAX_STATIC_HEADERS_RULES} rules.`,
      };
    }
  }
  flush();
  return { ok: true, value: rules };
}

export function serializeStaticHeaders(rules: readonly StaticHeaderRule[]): string {
  return rules
    .map((rule) => {
      const ops = rule.operations.map((op) =>
        op.kind === "detach" ? `  ! ${op.name}` : `  ${op.name}: ${op.value}`,
      );
      return [rule.pattern, ...ops].join("\n");
    })
    .join("\n\n");
}

/**
 * Produces the final `_headers` file deployed beside static assets.
 * When `authored` is absent or empty, returns `svgIsolationHeadersFile()`
 * byte-for-byte unchanged. When present, places Morph's SVG/MD/PDF isolation
 * rules LAST so platform security invariants always override authored rules.
 */
export function composeStaticHeadersFile(authored?: string | null): string {
  const platform = svgIsolationHeadersFile();
  if (!authored || authored.trim() === "") return platform;
  const parsed = parseStaticHeadersFile(authored);
  if (!parsed.ok) {
    throw new Error(parsed.message);
  }
  if (parsed.value.length === 0) return platform;
  // Clear authored isolation headers right before Morph's platform rules so
  // Cloudflare Workers Static Assets does not concatenate duplicate values
  // (e.g. "nosniff, nosniff") when both `/*` and `/*.svg` match.
  const detachLines = [
    "/*.svg",
    "  ! Content-Security-Policy",
    "  ! X-Content-Type-Options",
    "/*.SVG",
    "  ! Content-Security-Policy",
    "  ! X-Content-Type-Options",
    ...Object.keys(THEME_PUBLIC_DOCUMENT_TYPES).flatMap((ext) => [
      `/*.${ext.toLowerCase()}`,
      "  ! Content-Type",
      "  ! X-Content-Type-Options",
      `/*.${ext.toUpperCase()}`,
      "  ! Content-Type",
      "  ! X-Content-Type-Options",
    ]),
  ].join("\n");
  return `${serializeStaticHeaders(parsed.value)}\n\n${detachLines}\n\n${platform}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileCloudflarePathPattern(pattern: string): RegExp {
  // Cloudflare _headers / _redirects matching: `*` matches any chars across `/`,
  // `:name` matches a single path segment. Case-sensitive.
  let re = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      re += "(.*)";
    } else if (ch === ":") {
      let j = i + 1;
      while (j < pattern.length && /[A-Za-z0-9_]/.test(pattern[j]!)) j += 1;
      if (j > i + 1) {
        re += "([^/]+)";
        i = j - 1;
      } else {
        re += ":";
      }
    } else {
      re += escapeRegExp(ch);
    }
  }
  re += "$";
  return new RegExp(re);
}

/**
 * Applies validated static `_headers` rules to a static asset/page response,
 * then re-enforces Morph's SVG and public document (MD/PDF) isolation headers
 * last. Never call this for Worker/Pages Function responses.
 */
export function applyStaticAssetHeaders(
  rules: readonly StaticHeaderRule[],
  pathname: string,
  response: Response,
  enforceIsolation?: (res: Response) => Response,
): Response {
  const headers = new Headers(response.headers);
  const authoredHeaders = new Set<string>();
  for (const rule of rules) {
    if (!compileCloudflarePathPattern(rule.pattern).test(pathname)) continue;
    for (const op of rule.operations) {
      const lower = op.name.toLowerCase();
      if (op.kind === "detach") {
        headers.delete(op.name);
        authoredHeaders.delete(lower);
        continue;
      }
      if (lower === "content-type" || !authoredHeaders.has(lower)) {
        headers.set(op.name, op.value);
        authoredHeaders.add(lower);
      } else {
        // Cloudflare Pages appends multiple matching values for non-singleton headers
        const existing = headers.get(op.name);
        headers.set(op.name, existing ? `${existing}, ${op.value}` : op.value);
      }
    }
  }
  // Re-enforce public document types (md/pdf) regardless of authored rules.
  const name = pathname.slice(pathname.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  const docType = Object.prototype.hasOwnProperty.call(THEME_PUBLIC_DOCUMENT_TYPES, ext)
    ? THEME_PUBLIC_DOCUMENT_TYPES[ext]
    : undefined;
  if (docType) {
    headers.set("Content-Type", docType);
    headers.set("X-Content-Type-Options", "nosniff");
  }
  const updated = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  return enforceIsolation ? enforceIsolation(updated) : updated;
}

// ---------------------------------------------------------------------------
// _redirects
// ---------------------------------------------------------------------------

export type StaticRedirectStatus = 200 | 301 | 302 | 303 | 307 | 308 | 404;

export type StaticRedirectRule = Readonly<{
  source: string;
  target: string;
  status: StaticRedirectStatus;
  dynamic: boolean;
}>;

const VALID_REDIRECT_STATUSES = new Set<number>([200, 301, 302, 303, 307, 308, 404]);
const RESERVED_REDIRECT_PREFIXES = [
  "/_morph",
  "/__morph",
  "/_serverfn",
  "/api/store",
  "/api/auth",
  "/_storefront-media",
  "/cdn-cgi",
];

function isReservedRedirectSource(source: string): boolean {
  const lower = source.toLowerCase();
  return RESERVED_REDIRECT_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`),
  );
}

function isSafeRedirectTarget(target: string): boolean {
  if (/[\r\n\0]/.test(target)) return false;
  if (target.startsWith("/")) {
    return !target.startsWith("//");
  }
  try {
    const parsed = new URL(target);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function parseStaticRedirectsFile(
  raw: string,
): PagesConfigResult<readonly StaticRedirectRule[]> {
  if (new TextEncoder().encode(raw).byteLength > MAX_PAGES_CONFIG_BYTES) {
    return {
      ok: false,
      code: "STATIC_REDIRECTS_INVALID",
      message: `STATIC_REDIRECTS_INVALID: _redirects exceeds ${MAX_PAGES_CONFIG_BYTES} bytes.`,
    };
  }
  const rules: StaticRedirectRule[] = [];
  let staticCount = 0;
  let dynamicCount = 0;
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2 || parts.length > 3) {
      return {
        ok: false,
        code: "STATIC_REDIRECTS_INVALID",
        message: `STATIC_REDIRECTS_INVALID: malformed redirect on line ${i + 1}.`,
      };
    }
    const source = parts[0]!;
    const target = parts[1]!;
    const statusRaw = parts[2] ?? "302";
    if (!source.startsWith("/") || source.startsWith("//") || /[\r\n\0]/.test(source)) {
      return {
        ok: false,
        code: "STATIC_REDIRECTS_INVALID",
        message: `STATIC_REDIRECTS_INVALID: invalid source path "${source}" on line ${i + 1}.`,
      };
    }
    if (isReservedRedirectSource(source)) {
      return {
        ok: false,
        code: "STATIC_REDIRECTS_INVALID",
        message: `STATIC_REDIRECTS_INVALID: redirect source "${source}" collides with a platform prefix (line ${i + 1}).`,
      };
    }
    if (!isSafeRedirectTarget(target)) {
      return {
        ok: false,
        code: "STATIC_REDIRECTS_INVALID",
        message: `STATIC_REDIRECTS_INVALID: unsafe redirect target "${target}" on line ${i + 1}.`,
      };
    }
    if (!/^\d{3}$/.test(statusRaw)) {
      return {
        ok: false,
        code: "STATIC_REDIRECTS_INVALID",
        message: `STATIC_REDIRECTS_INVALID: invalid redirect status "${statusRaw}" on line ${i + 1}.`,
      };
    }
    const status = Number.parseInt(statusRaw, 10);
    if (!VALID_REDIRECT_STATUSES.has(status)) {
      return {
        ok: false,
        code: "STATIC_REDIRECTS_INVALID",
        message: `STATIC_REDIRECTS_INVALID: unsupported redirect status ${status} on line ${i + 1}.`,
      };
    }
    const dynamic = source.includes("*") || /:[A-Za-z_][A-Za-z0-9_]*/.test(source);
    if (dynamic) {
      dynamicCount += 1;
      if (dynamicCount > MAX_STATIC_REDIRECTS_DYNAMIC) {
        return {
          ok: false,
          code: "STATIC_REDIRECTS_INVALID",
          message: `STATIC_REDIRECTS_INVALID: exceeds ${MAX_STATIC_REDIRECTS_DYNAMIC} dynamic redirects.`,
        };
      }
    } else {
      staticCount += 1;
      if (staticCount > MAX_STATIC_REDIRECTS_STATIC) {
        return {
          ok: false,
          code: "STATIC_REDIRECTS_INVALID",
          message: `STATIC_REDIRECTS_INVALID: exceeds ${MAX_STATIC_REDIRECTS_STATIC} static redirects.`,
        };
      }
    }
    rules.push({ source, target, status: status as StaticRedirectStatus, dynamic });
  }
  return { ok: true, value: rules };
}

function expandRedirectTarget(
  source: string,
  target: string,
  match: RegExpExecArray,
): string {
  const paramNames: string[] = [];
  const tokenRe = /(:[A-Za-z_][A-Za-z0-9_]*|\*)/g;
  let token: RegExpExecArray | null;
  while ((token = tokenRe.exec(source)) !== null) {
    paramNames.push(token[1]!);
  }
  let expanded = target;
  paramNames.forEach((name, index) => {
    const value = match[index + 1] ?? "";
    if (name === "*") {
      expanded = expanded.replaceAll(":splat", value);
    } else {
      expanded = expanded.replaceAll(name, value);
    }
  });
  return expanded;
}

export type StaticRedirectMatch = Readonly<{
  status: StaticRedirectStatus;
  location: string;
}>;

export type WorkerStaticRedirects = Readonly<{
  /** Clean `_redirects` rules supported by Workers Static Assets (no 404 rule). */
  workerRedirects: string | undefined;
  /** Native Workers Static Assets `assets.not_found_handling` setting. */
  notFoundHandling?: "404-page";
}>;

/**
 * Splits a validated Pages `_redirects` file into rules Cloudflare Workers
 * Static Assets supports directly (`200`, `301`, `302`, `303`, `307`, `308`)
 * plus native `not_found_handling: "404-page"` for the exact Pages catch-all
 * `/* /404.html 404`.
 *
 * Refuses any other `404` rule rather than silently dropping it.
 */
export function splitWorkerStaticRedirects(
  raw: string,
): PagesConfigResult<WorkerStaticRedirects> {
  const parsed = parseStaticRedirectsFile(raw);
  if (!parsed.ok) return parsed;
  const kept: string[] = [];
  let notFoundHandling: "404-page" | undefined;
  for (const rule of parsed.value) {
    if (rule.status === 404) {
      if (rule.source === "/*" && rule.target === "/404.html") {
        notFoundHandling = "404-page";
        continue;
      }
      return {
        ok: false,
        code: "STATIC_REDIRECTS_INVALID",
        message: `STATIC_REDIRECTS_INVALID: Workers Static Assets only supports status 404 as "/* /404.html 404" (got "${rule.source} ${rule.target} 404").`,
      };
    }
    kept.push(`${rule.source} ${rule.target} ${rule.status}`);
  }
  return {
    ok: true,
    value: {
      workerRedirects: kept.length > 0 ? `${kept.join("\n")}\n` : undefined,
      ...(notFoundHandling ? { notFoundHandling } : {}),
    },
  };
}

/**
 * Evaluates Cloudflare Pages `_redirects` rules: exact matches first, then
 * dynamic rules in declared order, preserving catch-all `/* /404.html 404` as
 * a fallback result.
 */
export function matchStaticRedirect(
  rules: readonly StaticRedirectRule[],
  pathname: string,
): StaticRedirectMatch | null {
  for (const rule of rules) {
    if (!rule.dynamic && rule.source === pathname) {
      return { status: rule.status, location: rule.target };
    }
  }
  for (const rule of rules) {
    if (!rule.dynamic) continue;
    const match = compileCloudflarePathPattern(rule.source).exec(pathname);
    if (match) {
      const location = expandRedirectTarget(rule.source, rule.target, match);
      if (!isSafeRedirectTarget(location)) return null;
      return { status: rule.status, location };
    }
  }
  return null;
}
