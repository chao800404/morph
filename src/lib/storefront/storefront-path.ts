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
  return /^\/__morph(?:\/|$)/i.test(path);
}

function reserved(path: unknown) {
  if (typeof path !== "string") return;
  const canonical = canonicalStorefrontPath("/" + path);
  if (canonical && isPlatformPath(canonical))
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
export function assertNoPlatformRoutes(input: {
  files?: readonly { path: string }[];
  routeManifest?: string | null;
  runtime?: unknown;
}) {
  for (const { path } of input.files ?? []) {
    const file = path.replace(
      /^(?:public|runtime\/client|dist\/client|src\/pages)\//,
      "/",
    );
    if (file !== path)
      reserved(file.replace(/\.(?:astro|html?|mdx?|[cm]?[jt]sx?)$/i, ""));
  }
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
