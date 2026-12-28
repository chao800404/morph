// Cloudflare's positive, literal directory rules for native Start builds.
// Other routing forms stay refused for Start until Core and preview paths
// adopt them.
export function isWorkerFirstList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 100 &&
    value.every(
      (path) =>
        typeof path === "string" &&
        path.startsWith("/") &&
        path.endsWith("/*") &&
        path
          .slice(1, -2)
          .split("/")
          .every(
            (part) =>
              /^[a-zA-Z0-9_.~-]+$/.test(part) && part !== "." && part !== "..",
          ),
    )
  );
}

const VALID_SEGMENT = /^[a-zA-Z0-9_.~%+-]+$/;

function isValidPagesRouteRule(rule: unknown): rule is string {
  if (typeof rule !== "string" || rule.length === 0 || rule.length > 256) {
    return false;
  }
  const body = rule.startsWith("!") ? rule.slice(1) : rule;
  if (!body.startsWith("/") || body.includes("//") || body.includes("\\")) {
    return false;
  }
  if (body === "/*") return true;
  if (body === "/") return true;
  if (body.includes("?") || body.includes("#")) return false;
  const isWildcard = body.endsWith("/*");
  const trimmed = isWildcard ? body.slice(1, -2) : body.slice(1);
  if (trimmed.includes("*")) return false;
  const segments = trimmed.endsWith("/") ? trimmed.slice(0, -1).split("/") : trimmed.split("/");
  if (segments.some((part) => part === "" || part === "." || part === ".." || !VALID_SEGMENT.test(part))) {
    return false;
  }
  if (/%2f|%5c|%00/i.test(trimmed)) return false;
  return true;
}

/**
 * Cloudflare Pages `_routes.json` / Workers `run_worker_first` rule list:
 * positive exact paths (`/api/plays`), positive prefix wildcards (`/*`,
 * `/api/*`), and negative exclusions (`!/_astro/*`, `!/favicon.svg`).
 * At most 100 rules, matching Cloudflare's documented limit.
 */
export function isPagesRunWorkerFirstList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 100 &&
    value.every(isValidPagesRouteRule)
  );
}

function matchesWorkerFirstRule(rule: string, pathname: string): boolean {
  if (rule === "/*") return pathname.startsWith("/");
  if (rule.endsWith("/*")) {
    return pathname.startsWith(rule.slice(0, -1));
  }
  return pathname === rule;
}

export function workerFirst(
  rules: readonly string[] | undefined,
  pathname: string,
): boolean {
  if (!rules || rules.length === 0) return false;
  // Fail closed (route to Worker) on backslashes, NUL bytes, encoded
  // separators, double-encoding, or traversal segments so adversarial paths
  // cannot skip middleware via negative (`!`) exclusions.
  if (
    pathname.includes("\\") ||
    pathname.includes("\0") ||
    /%00|%2f|%5c/i.test(pathname)
  ) {
    return true;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return true;
  }
  if (decoded.includes("\\") || decoded.includes("\0")) return true;
  if (decoded.includes("%")) {
    try {
      if (decodeURIComponent(decoded) !== decoded) return true;
    } catch {
      return true;
    }
  }
  if (decoded.split("/").some((part) => part === "..")) return true;
  // Exact Cloudflare semantics: negative (`!`) exclusions take precedence over
  // positive includes regardless of order.
  for (const rule of rules) {
    if (rule.startsWith("!") && matchesWorkerFirstRule(rule.slice(1), decoded)) {
      return false;
    }
  }
  for (const rule of rules) {
    if (!rule.startsWith("!") && matchesWorkerFirstRule(rule, decoded)) {
      return true;
    }
  }
  return false;
}
