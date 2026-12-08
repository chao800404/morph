/**
 * The Astro producer: the code Morph's two Astro integrations run from
 * Astro's own `astro:routes:resolved` hook to record the route manifest
 * (design-route-manifest.md sections 1 and 2, corrections C2 and C4).
 *
 * Node only. It runs in a workspace, bundled
 * (scripts/generate-route-manifest-runtime.mjs) and laid out as
 * `.morph/route-manifest-astro.mjs`, which both integrations import:
 * `morphAstroPreview()` (astro-preview-workspace.ts) and `morphAstroBuild()`
 * (astro-native-prerender.ts).
 *
 * It never changes what Astro does: the hook only observes the routes Astro
 * resolved, and the manifest is written to `.morph/records/`, which is
 * Morph's. A capture that fails is reported, leaves no record, and never
 * fails the dev server or the build.
 *
 * The manifest is stamped with the digest of the pages directory and the
 * Theme's Astro config as they are read here, so Core, which computes the same digest from the files it laid
 * out, can tell a record of the current files from an older one.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { isAtomicWriteTempPath } from "../compiler/atomic-write-temp";
import type {
  AstroRouteManifest,
  AstroRouteManifestNode,
  RouteManifestPage,
} from "./route-manifest";
import {
  ASTRO_CONFIG_FILE,
  ASTRO_PAGES_DIRECTORY,
  ROUTE_MANIFEST_RECORD_PATH,
  ROUTE_MANIFEST_SCHEMA,
  routeManifestInputDigest,
  SUPPORTED_ROUTE_GENERATORS,
} from "./route-manifest-key";

/**
 * What the manifest reads of Astro's `IntegrationResolvedRoute`, as the hook
 * hands it over, in Astro's priority order.
 */
export type AstroResolvedRoute = Readonly<{
  /** The route's pattern, as `/blog/[slug]`. */
  pattern: string;
  /** The file that renders it, relative to the project root for its own. */
  entrypoint: string;
  /** `page`, `endpoint`, `redirect` or `fallback`. */
  type: string;
  /** `project`, `external` (an integration's) or `internal` (Astro's own). */
  origin: string;
  isPrerendered: boolean;
  /** Set for a static route only. */
  pathname?: string | null;
}>;

const posix = (value: string) => value.split(path.sep).join("/");

/** A file of the Theme's own pages: a normalized relative path under `src/pages/`. */
function isPagesFile(entrypoint: string): boolean {
  if (entrypoint.includes("\\") || entrypoint.includes("\0")) return false;
  const segments = entrypoint.split("/");
  return (
    entrypoint.startsWith(`${ASTRO_PAGES_DIRECTORY}/`) &&
    segments.every(
      (segment) => segment !== "" && segment !== "." && segment !== "..",
    )
  );
}

/**
 * The manifest of the routes Astro resolved, in Astro's order.
 *
 * - Each page or endpoint route is a node: `id` and `fullPath` are its
 *   pattern, `filePath` its entrypoint, no parent.
 * - A route Astro itself or an integration added (an origin other than
 *   `project`, or an entrypoint outside `src/pages/`) is kept, not editable.
 * - A redirect or an i18n fallback has no file of its own, and is no node.
 * - `pages` are the static page routes, by Astro's own `pathname`, in the
 *   same order: the first at a path is the one Astro serves.
 */
export function astroRouteManifest(input: {
  routes: readonly AstroResolvedRoute[];
  generatorVersion: string;
  inputDigest: string;
}): AstroRouteManifest {
  const nodes: AstroRouteManifestNode[] = [];
  const pages: RouteManifestPage[] = [];
  for (const route of input.routes) {
    if (route.type !== "page" && route.type !== "endpoint") continue;
    nodes.push({
      id: route.pattern,
      fullPath: route.pattern,
      filePath: route.entrypoint,
      parentId: null,
      kind: route.type,
      editable: route.origin === "project" && isPagesFile(route.entrypoint),
      isPrerendered: route.isPrerendered === true,
    });
    if (route.type === "page" && typeof route.pathname === "string") {
      pages.push({ path: route.pathname, routeId: route.pattern, dynamic: false });
    }
  }
  return {
    schema: ROUTE_MANIFEST_SCHEMA,
    framework: "astro",
    generator: {
      name: SUPPORTED_ROUTE_GENERATORS.astro.name,
      version: input.generatorVersion,
    },
    inputDigest: input.inputDigest,
    status: "ok",
    nodes,
    pages,
  };
}

/**
 * The key's inputs as they are on disk, by workspace-relative POSIX path:
 * every file under the pages directory, and the Theme's Astro config files
 * at the root (`isAstroRouteManifestInput`). Never a save's temporary file
 * (ATOMIC_WRITE_TEMP_PATTERN): live or left by a crash, it is none of the
 * files Core laid out and keys.
 */
function readKeyFiles(root: string): Array<{ path: string; content: string }> {
  const files: Array<{ path: string; content: string }> = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && ASTRO_CONFIG_FILE.test(entry.name)) {
      files.push({
        path: entry.name,
        content: fs.readFileSync(path.join(root, entry.name), "utf8"),
      });
    }
  }
  const walk = (directory: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile() && !isAtomicWriteTempPath(entry.name)) {
        files.push({
          path: posix(path.relative(root, absolute)),
          content: fs.readFileSync(absolute, "utf8"),
        });
      }
    }
  };
  walk(path.join(root, ASTRO_PAGES_DIRECTORY));
  return files;
}

/** The version of the `astro` package the workspace resolves: the one running. */
function workspaceAstroVersion(root: string): string {
  const file = createRequire(path.join(root, "package.json")).resolve(
    "astro/package.json",
  );
  const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as {
    name?: unknown;
    version?: unknown;
  };
  if (manifest.name !== "astro" || typeof manifest.version !== "string") {
    throw new Error(`${file} is not astro's package.json`);
  }
  return manifest.version;
}

function reportNotRecorded(error: unknown): void {
  const message = (error instanceof Error ? error.message : String(error))
    .split("\n")[0]!
    .slice(0, 300);
  try {
    process.stderr.write(
      `[morph:route-manifest] not recorded (ROUTE_MANIFEST_CAPTURE_FAILED): ${message}\n`,
    );
  } catch {
    /* Nothing to report to. */
  }
}

/**
 * Records the manifest of the routes Astro resolved in the workspace at
 * `root`, replacing the record whole (a temporary file, then a rename). Each
 * run of the hook replaces it: `astro dev` runs it again on every change
 * under `src/`. Never throws: a capture that fails removes the record, so no
 * older one stands for these files, and says so on stderr.
 */
export function recordAstroRouteManifest(
  routes: readonly AstroResolvedRoute[],
  options: Readonly<{ root: string }>,
): void {
  const target = path.join(options.root, ROUTE_MANIFEST_RECORD_PATH);
  try {
    const generatorVersion = workspaceAstroVersion(options.root);
    const manifest = astroRouteManifest({
      routes,
      generatorVersion,
      inputDigest: routeManifestInputDigest({
        framework: "astro",
        generatorVersion,
        config: null,
        files: readKeyFiles(options.root),
      }),
    });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(manifest));
    try {
      fs.renameSync(temporary, target);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  } catch (error) {
    try {
      fs.rmSync(target, { force: true });
    } catch {
      /* Nothing more to undo. */
    }
    reportNotRecorded(error);
  }
}
