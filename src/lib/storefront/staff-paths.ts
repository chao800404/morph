import { canonicalStorefrontPath, isPlatformPath } from "./storefront-path";

function parsePaths(input: unknown): string[] {
  if (
    !Array.isArray(input) ||
    input.length > 32 ||
    input.some(
      (path) =>
        typeof path !== "string" ||
        path.length > 256 ||
        !/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(path) ||
        isPlatformPath(path) ||
        /^\/api(?:\/|$)/i.test(path),
    )
  )
    throw Error(
      "INVALID_STAFF_PATHS: use absolute path prefixes in src/morph.staff.json.",
    );
  return [...new Set<string>(input)].sort();
}

export function staffPathsForRelease(metadata: unknown): string[] {
  return metadata && typeof metadata === "object" && "staffPaths" in metadata
    ? parsePaths(metadata.staffPaths)
    : [];
}

export function protectedPath(path: string, paths: readonly string[]) {
  const canonical = canonicalStorefrontPath(path);
  if (!canonical) return paths.length > 0;
  const lower = canonical.toLowerCase();
  return paths.some((prefix) => {
    const root = prefix.toLowerCase();
    return (
      lower === root ||
      lower.startsWith(root + "/") ||
      lower.startsWith(root + ".")
    );
  });
}

export function sealStaffPaths(
  files: readonly { path: string; content: string | null }[],
  manifest: unknown,
) {
  const declarations = files.filter(
    (file) => file.path === "src/morph.staff.json",
  );
  if (!declarations.length) return [];
  const text = declarations[0]?.content;
  if (!text || declarations.length !== 1 || text.length > 16384)
    throw Error("INVALID_STAFF_PATHS");
  const parsed: unknown = JSON.parse(text);
  const paths = parsePaths(
    parsed && typeof parsed === "object" && "paths" in parsed
      ? parsed.paths
      : null,
  );
  if (!paths.length) return paths;
  const runtime =
    manifest && typeof manifest === "object" && "runtime" in manifest
      ? manifest.runtime
      : null;
  if (
    !runtime ||
    typeof runtime !== "object" ||
    !("kind" in runtime) ||
    runtime.kind !== "cloudflare-worker"
  )
    throw Error("STAFF_PATH_STATIC: staff pages require SSR.");
  if ("staticPages" in runtime) {
    if (!Array.isArray(runtime.staticPages)) throw Error("STAFF_PATH_STATIC");
    for (const page of runtime.staticPages) {
      const routes: unknown[] = [page?.path, ...(page?.spaRoutes ?? [])];
      if (routes.some((p) => typeof p !== "string" || protectedPath(p, paths)))
        throw Error("STAFF_PATH_STATIC: staff pages require SSR.");
    }
  }
  return paths;
}
