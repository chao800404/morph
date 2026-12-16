// Reserve aliases too, but never turn an ambiguous spelling into a privileged
// operation. Callers only dispatch an API when the original spelling matches.
export function canonicalStorefrontPath(path: string): string | null {
  if (!path.startsWith("/")) return null;
  let value: string;
  try {
    value = decodeURIComponent(path);
  } catch {
    return null;
  }
  if (/[\u0000-\u001f\u007f\\?#]/.test(value) || /%[a-f0-9]{2}/i.test(value))
    return null;
  const parts = value.split("/");
  if (parts.some((part) => part === "." || part === "..")) return null;
  return value.replace(/\/{2,}/g, "/");
}

export function isPlatformPath(path: string) {
  // Decode ASCII escapes for namespace reservation only. A malformed
  // suffix must neither hide Core routes nor invalidate unrelated URLs.
  const decoded = path.includes("%")
    ? path.replace(/%(?:25)*([a-f0-9]{2})/gi, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      )
    : path;
  return /^[/\\]+__morph(?:[/\\?#]|$)/i.test(decoded);
}

export function isServiceWorkerRequest(request: Request) {
  return (
    request.headers.has("Service-Worker") ||
    request.headers.get("Sec-Fetch-Dest") === "serviceworker"
  );
}

export function isRootServiceWorkerRequest(request: Request, path: string) {
  return (
    request.method === "GET" &&
    path.lastIndexOf("/") === 0 &&
    (request.headers.get("service-worker")?.toLowerCase() === "script" ||
      request.headers.get("sec-fetch-dest") === "serviceworker")
  );
}

// A failed update leaves an installed worker in control. Replace it with
// a network-only worker, take over existing clients, then retire the scope.
// This happens at browser update time, not on each API request.
export function retireRootServiceWorker() {
  return new Response(
    `self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(
  self.clients.claim().finally(() => self.registration.unregister())
));`,
    {
      headers: {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}

function reserved(path: unknown) {
  if (typeof path === "string" && isPlatformPath("/" + path))
    throw Error("RESERVED_PLATFORM_PATH: /__morph belongs to Core.");
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}
function rows(value: unknown) {
  return Array.isArray(value) ? value.map(record) : [];
}

// Recheck persisted evidence at publish, including builds made before this
// namespace was reserved. The route registry omits underscore-prefixed pages.
export function hasPlatformSourceRoute(files: readonly { path: string }[]) {
  return files.some(({ path }) => {
    if (path.startsWith("src/routes/")) {
      // Directory layouts starting with _ have no URL segment. Escaping
      // the underscore instead gives Start a literal path segment.
      const route = path
        .slice("src/routes/".length)
        .replace(/\.[cm]?[jt]sx?$/i, "");
      const dirs = route.split("/");
      const leaf = dirs.pop()!;
      const first = [...dirs.filter((part) => !part.startsWith("_")), leaf]
        .flatMap((part) => part.split("."))
        .find((part) => !/^\(.*\)$/.test(part));
      return (
        !!first && isPlatformPath("/" + first.replace(/\[([^\]]+)\]/g, "$1"))
      );
    }
    const file = path.replace(
      /^(?:public|runtime\/client|dist\/client|src\/pages)\//,
      "/",
    );
    return (
      file !== path &&
      isPlatformPath(file.replace(/\.(?:astro|html?|mdx?|[cm]?[jt]sx?)$/i, ""))
    );
  });
}

export function assertNoPlatformRoutes(input: {
  files?: readonly { path: string }[];
  routeManifest?: string | null;
  runtime?: unknown;
}) {
  if (hasPlatformSourceRoute(input.files ?? []))
    throw Error("RESERVED_PLATFORM_PATH: /__morph belongs to Core.");
  if (input.routeManifest) {
    const manifest = record(JSON.parse(input.routeManifest));
    for (const node of rows(manifest.nodes)) reserved(node.fullPath);
    for (const page of rows(manifest.pages)) reserved(page.path);
  }
  for (const page of rows(record(input.runtime).staticPages)) {
    reserved(page.path);
    if (Array.isArray(page.spaRoutes))
      for (const path of page.spaRoutes) reserved(path);
  }
}

export function assertNoPersistedPlatformRoutes(manifest: unknown) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
    throw Error("INVALID_BUILD_MANIFEST: Expected a build manifest object.");
  const { files, runtime } = record(manifest);
  assertNoPlatformRoutes({
    runtime,
    files: rows(files).flatMap(({ path }) =>
      typeof path === "string" ? [{ path }] : [],
    ),
  });
}
