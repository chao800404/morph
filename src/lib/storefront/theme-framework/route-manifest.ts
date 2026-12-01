import { z } from "zod";
import { sha256 } from "../compiler/theme-compiler-hasher";
import type { ThemeFrameworkId } from "./theme-framework.types";

/**
 * The route manifest: which file renders which URL, as the framework's own
 * router says, recorded by Morph-owned code beside the framework's generator
 * (docs: handoff/2026-12-01/design-route-manifest.md, corrections C1-C4).
 *
 * This module is the Core side: the schema, the refusals, the evidence key
 * and the lookups. Nothing reads it yet. `THEME_FRAMEWORK_ROUTES`
 * (theme-routes.ts) stays the authority until each consumer is switched, and
 * the publish page guard stays in force after that (C3).
 *
 * The manifest is author-controlled data: Theme code runs in the container
 * that writes it. So nothing here trusts a claim Core can make itself. The
 * generator version and the evidence key come from the caller, and a file a
 * node names must be one of the snapshot's own route files. A manifest can
 * therefore only choose among files the author can edit anyway, and it never
 * chooses a Document.
 *
 * Pure and client-safe.
 */

export const ROUTE_MANIFEST_SCHEMA = "morph.route-manifest/1";
/** Section 5.1: at most 256 KB of UTF-8 and 2,000 nodes. */
export const ROUTE_MANIFEST_MAX_BYTES = 256 * 1024;
export const ROUTE_MANIFEST_MAX_NODES = 2000;
/** TanStack's id for the root route, as `FileRoutesById` spells it. */
export const START_ROOT_ROUTE_ID = "__root__";
/** Astro's pages directory: fixed, not an option Morph reads. */
export const ASTRO_PAGES_DIRECTORY = "src/pages";

/**
 * The exact route generator versions Morph has a contract test for
 * (route-manifest-start-contract.test.ts): 1.167.21 is the managed
 * toolchain's (`sandbox/toolchains/tanstack-start-1.168`), 1.167.40 the
 * `fixtures/tanstack/start-basic-cloudflare` project's. Anything else fails
 * closed. Adding a version is its contract test passing plus one entry here;
 * route-manifest-toolchain-gate.test.ts holds the toolchain lockfiles to this
 * list.
 */
export const SUPPORTED_ROUTE_GENERATORS = {
  "tanstack-start": {
    name: "@tanstack/router-generator",
    versions: ["1.167.21", "1.167.40"],
  },
  astro: { name: "astro", versions: ["7.3.5"] },
} as const satisfies Record<
  ThemeFrameworkId,
  Readonly<{ name: string; versions: readonly string[] }>
>;

export function isSupportedRouteGenerator(
  framework: ThemeFrameworkId,
  version: string,
): boolean {
  return (
    SUPPORTED_ROUTE_GENERATORS[framework].versions as readonly string[]
  ).includes(version);
}

const text = (max: number) => z.string().min(1).max(max);
const filePathSchema = text(1024);
const routeIdSchema = text(1024);

const tokenSchema = z.union([
  text(200),
  z.strictObject({ regex: text(500), flags: z.string().max(16) }),
]);

/**
 * The generator options that decide which files are routes and what their
 * ids are, as the generator resolved them (C2). `routesDirectory` is relative
 * to the workspace root. Options that only shape the written route tree
 * (quotes, extensions, header, formatting) are not here.
 */
const startConfigSchema = z.strictObject({
  routesDirectory: filePathSchema,
  routeFilePrefix: text(200).nullable(),
  routeFileIgnorePrefix: z.string().max(200),
  routeFileIgnorePattern: text(500).nullable(),
  routeToken: tokenSchema,
  indexToken: tokenSchema,
  target: z.enum(["react", "solid", "vue"]),
  /** SHA-256 of the scaffolding templates an empty route file is filled from. */
  customScaffoldingDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
});

const statusSchema = z.union([
  z.literal("ok"),
  z.strictObject({ error: text(8000) }),
]);

const pageSchema = z.strictObject({
  path: text(1024),
  routeId: routeIdSchema,
  dynamic: z.boolean(),
});

const START_PIECES = [
  "lazy",
  "loader",
  "component",
  "pendingComponent",
  "errorComponent",
  "notFoundComponent",
] as const;

const startNodeSchema = z.strictObject({
  id: routeIdSchema,
  /** The URL path pattern the router gives the route; never a filesystem path. */
  fullPath: text(1024),
  filePath: filePathSchema,
  parentId: routeIdSchema.nullable(),
  /** Display only. No reader decides anything from it. */
  kind: z.enum(["root", "pathless", "index", "layout", "route"]),
  virtual: z.boolean(),
  pieces: z
    .strictObject(
      Object.fromEntries(
        START_PIECES.map((piece) => [piece, filePathSchema.optional()]),
      ) as Record<
        (typeof START_PIECES)[number],
        z.ZodOptional<typeof filePathSchema>
      >,
    )
    .optional(),
});

const astroNodeSchema = z.strictObject({
  /** The route's `pattern`. */
  id: routeIdSchema,
  fullPath: text(1024),
  /** The route's `entrypoint`. */
  filePath: filePathSchema,
  parentId: z.null(),
  kind: z.enum(["page", "endpoint"]),
  /** False for a route Astro or an integration injected: never an edit target. */
  editable: z.boolean(),
  isPrerendered: z.boolean(),
});

const common = {
  schema: z.literal(ROUTE_MANIFEST_SCHEMA),
  inputDigest: z.string().regex(/^[0-9a-f]{64}$/),
  status: statusSchema,
  pages: z.array(pageSchema).max(ROUTE_MANIFEST_MAX_NODES * 2),
};

const startManifestSchema = z.strictObject({
  ...common,
  framework: z.literal("tanstack-start"),
  generator: z.strictObject({
    name: z.literal(SUPPORTED_ROUTE_GENERATORS["tanstack-start"].name),
    version: text(64),
  }),
  config: startConfigSchema,
  nodes: z.array(startNodeSchema).max(ROUTE_MANIFEST_MAX_NODES),
});

const astroManifestSchema = z.strictObject({
  ...common,
  framework: z.literal("astro"),
  generator: z.strictObject({
    name: z.literal(SUPPORTED_ROUTE_GENERATORS.astro.name),
    version: text(64),
  }),
  /** Astro's routes in its own priority order. */
  nodes: z.array(astroNodeSchema).max(ROUTE_MANIFEST_MAX_NODES),
});

const manifestSchema = z.discriminatedUnion("framework", [
  startManifestSchema,
  astroManifestSchema,
]);

export type StartRouteManifestConfig = z.infer<typeof startConfigSchema>;
export type StartRouteManifestNode = z.infer<typeof startNodeSchema>;
export type AstroRouteManifestNode = z.infer<typeof astroNodeSchema>;
export type RouteManifestNode = StartRouteManifestNode | AstroRouteManifestNode;
export type RouteManifestPage = z.infer<typeof pageSchema>;
export type StartRouteManifest = z.infer<typeof startManifestSchema>;
export type AstroRouteManifest = z.infer<typeof astroManifestSchema>;
export type RouteManifest = StartRouteManifest | AstroRouteManifest;

declare const validated: unique symbol;
/**
 * A manifest `readRouteManifest` accepted, with status "ok". The lookups take
 * only this, so a manifest that was not judged against Core's own version,
 * evidence key and snapshot cannot be looked up by mistake.
 */
export type ValidatedRouteManifest = RouteManifest & {
  readonly [validated]: true;
};

/** A relative POSIX path with no empty, `.` or `..` segment and no backslash. */
function isNormalizedRelativePath(path: string): boolean {
  if (path.includes("\\") || path.includes("\0")) return false;
  return path
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The generator's own test for a directory-local virtual route config
 * (`isVirtualConfigFile` in both supported versions), applied to a file's
 * name: unanchored at the start, as theirs is.
 */
const START_VIRTUAL_ROUTE_CONFIG = /__virtual\.[mc]?[jt]s$/;

/**
 * The `__virtual.*` files under a Start routes directory. While it crawls,
 * the generator imports and executes such a file and takes the directory's
 * routes from what it returns. That is Theme code run by the crawl, and
 * routes that depend on anything the file can read, so neither the evidence
 * key nor a manifest can stand for them. A source that has one is refused
 * before a generator runs on it, like `virtualRouteConfig`.
 */
export function startVirtualRouteConfigFiles(
  paths: Iterable<string>,
  routesDirectory: string,
): string[] {
  const found: string[] = [];
  for (const path of paths) {
    if (
      path.startsWith(`${routesDirectory}/`) &&
      START_VIRTUAL_ROUTE_CONFIG.test(path.slice(path.lastIndexOf("/") + 1))
    ) {
      found.push(path);
    }
  }
  return found.sort(compareText);
}

const virtualRoutesReason = (files: readonly string[]) =>
  `virtual route configs are not supported: the routes must come from the route files themselves (${files.join(", ")})`;

/** Thrown where there is no result to refuse with: no evidence key, no generator run. */
export class RouteManifestVirtualRoutesError extends Error {
  readonly code = "ROUTE_MANIFEST_VIRTUAL_ROUTES";
  constructor(readonly files: readonly string[]) {
    super(`ROUTE_MANIFEST_VIRTUAL_ROUTES: ${virtualRoutesReason(files)}`);
    this.name = "RouteManifestVirtualRoutesError";
  }
}

/** Spelled out, so neither the key nor a comparison depends on key order. */
function canonicalStartConfig(config: StartRouteManifestConfig) {
  const token = (value: StartRouteManifestConfig["routeToken"]) =>
    typeof value === "string"
      ? value
      : { regex: value.regex, flags: value.flags };
  return {
    routesDirectory: config.routesDirectory,
    routeFilePrefix: config.routeFilePrefix,
    routeFileIgnorePrefix: config.routeFileIgnorePrefix,
    routeFileIgnorePattern: config.routeFileIgnorePattern,
    routeToken: token(config.routeToken),
    indexToken: token(config.indexToken),
    target: config.target,
    customScaffoldingDigest: config.customScaffoldingDigest,
  };
}

/**
 * The evidence key a manifest is bound to (C2): the generator, its effective
 * config, and the path and content of every file under the routes directory.
 *
 * Content, not only paths: the generator drops a file that stops exporting a
 * `Route` with its path unchanged. A file outside the routes directory is not
 * an input, since `virtualRouteConfig`, generator plugins and `__virtual.*`
 * files are refused: a Start source with a `__virtual.*` file has no key, and
 * this throws `RouteManifestVirtualRoutesError`.
 * Core computes this from the source it is judging and never takes it from a
 * manifest.
 */
export function routeManifestInputDigest(
  input:
    | Readonly<{
        framework: "tanstack-start";
        generatorVersion: string;
        config: StartRouteManifestConfig;
        files: readonly Readonly<{ path: string; content: string }>[];
      }>
    | Readonly<{
        framework: "astro";
        generatorVersion: string;
        config: null;
        files: readonly Readonly<{ path: string; content: string }>[];
      }>,
): string {
  const directory =
    input.framework === "astro"
      ? ASTRO_PAGES_DIRECTORY
      : input.config.routesDirectory;
  if (input.framework === "tanstack-start") {
    const virtual = startVirtualRouteConfigFiles(
      input.files.map((file) => file.path),
      directory,
    );
    if (virtual.length > 0) throw new RouteManifestVirtualRoutesError(virtual);
  }
  const files = input.files
    .filter((file) => file.path.startsWith(`${directory}/`))
    .map((file) => [file.path, sha256(file.content)] as const)
    .sort((a, b) => compareText(a[0], b[0]));
  return sha256(
    JSON.stringify({
      format: 1,
      generator: {
        name: SUPPORTED_ROUTE_GENERATORS[input.framework].name,
        version: input.generatorVersion,
      },
      config: input.config && canonicalStartConfig(input.config),
      files,
    }),
  );
}

/** What Core knows without the manifest, and judges it against. */
export type RouteManifestExpectation = Readonly<{
  framework: ThemeFrameworkId;
  /** From Core's own record: the toolchain, or the Theme's lockfile. */
  generatorVersion: string;
  /** `routeManifestInputDigest` of the source Core is judging. */
  inputDigest: string;
  /**
   * Start: the route config Core resolved itself for that source, the one
   * its `inputDigest` was computed with. The manifest's own `config` is a
   * claim, checked against this and never read for anything else. Astro has
   * none: null.
   */
  config: StartRouteManifestConfig | null;
  /** Every file path of that source snapshot. */
  sourcePaths: ReadonlySet<string>;
}>;

export type RouteManifestRefusalCode =
  /** Bad shape, a path that is no route file of the snapshot, a broken tree. */
  | "ROUTE_MANIFEST_INVALID"
  /** A generator version outside `SUPPORTED_ROUTE_GENERATORS`, or not Core's record. */
  | "ROUTE_MANIFEST_UNSUPPORTED_GENERATOR"
  /** Recorded for another source or config: "Updating page list…". */
  | "ROUTE_MANIFEST_STALE"
  /** The generator refused the routes; `reason` is its own error. */
  | "ROUTE_MANIFEST_GENERATOR_ERROR"
  /** The source has a `__virtual.*` route config: no manifest stands for it. */
  | "ROUTE_MANIFEST_VIRTUAL_ROUTES";

export type RouteManifestRead =
  | Readonly<{ ok: true; manifest: ValidatedRouteManifest }>
  | Readonly<{ ok: false; code: RouteManifestRefusalCode; reason: string }>;

const refuse = (
  code: RouteManifestRefusalCode,
  reason: string,
): RouteManifestRead => ({ ok: false, code, reason });
const invalid = (reason: string) => refuse("ROUTE_MANIFEST_INVALID", reason);

/**
 * Reads a manifest file's text, or refuses it. Every refusal fails closed:
 * the caller has no manifest, and binds no page from it.
 */
export function readRouteManifest(
  manifestText: string,
  expected: RouteManifestExpectation,
): RouteManifestRead {
  // UTF-8 is never shorter than the string, so the cheap check comes first.
  const bytes =
    manifestText.length > ROUTE_MANIFEST_MAX_BYTES
      ? manifestText.length
      : new TextEncoder().encode(manifestText).length;
  if (bytes > ROUTE_MANIFEST_MAX_BYTES) {
    return invalid(
      `the route manifest is larger than ${ROUTE_MANIFEST_MAX_BYTES} bytes`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(manifestText);
  } catch {
    return invalid("the route manifest is not JSON");
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return invalid(
      `the route manifest does not match ${ROUTE_MANIFEST_SCHEMA}` +
        (issue ? ` (${issue.path.join(".") || "root"}: ${issue.message})` : ""),
    );
  }
  const manifest = parsed.data;
  if (manifest.framework !== expected.framework) {
    return invalid(
      `the route manifest is ${manifest.framework}'s, and this Theme is ${expected.framework}'s`,
    );
  }
  if (manifest.framework === "tanstack-start") {
    if (!expected.config) {
      return invalid("Core has no route config to judge this manifest against");
    }
    const virtual = startVirtualRouteConfigFiles(
      expected.sourcePaths,
      expected.config.routesDirectory,
    );
    if (virtual.length > 0) {
      return refuse(
        "ROUTE_MANIFEST_VIRTUAL_ROUTES",
        virtualRoutesReason(virtual),
      );
    }
  }

  const supported = SUPPORTED_ROUTE_GENERATORS[expected.framework];
  if (
    !isSupportedRouteGenerator(expected.framework, expected.generatorVersion)
  ) {
    return refuse(
      "ROUTE_MANIFEST_UNSUPPORTED_GENERATOR",
      `route generator ${supported.name}@${expected.generatorVersion} is not yet supported by Morph (supported: ${supported.versions.join(", ")})`,
    );
  }
  if (manifest.generator.version !== expected.generatorVersion) {
    return refuse(
      "ROUTE_MANIFEST_UNSUPPORTED_GENERATOR",
      `the route manifest reports ${supported.name}@${manifest.generator.version}, and this Theme's toolchain is ${expected.generatorVersion}`,
    );
  }
  if (manifest.inputDigest !== expected.inputDigest) {
    return refuse(
      "ROUTE_MANIFEST_STALE",
      "the route manifest was recorded for another version of the route files or the route config",
    );
  }
  // The digest is Core's and already covers Core's config, so a manifest that
  // carries it and declares another config did not come from that run.
  if (
    manifest.framework === "tanstack-start" &&
    JSON.stringify(canonicalStartConfig(manifest.config)) !==
      JSON.stringify(canonicalStartConfig(expected.config!))
  ) {
    return invalid(
      "the route manifest declares another route config than this Theme's",
    );
  }
  if (manifest.status !== "ok") {
    if (manifest.pages.length > 0) {
      return invalid("a route manifest with an error lists pages");
    }
    return refuse("ROUTE_MANIFEST_GENERATOR_ERROR", manifest.status.error);
  }

  const broken =
    manifest.framework === "astro"
      ? astroManifestProblem(manifest, expected.sourcePaths)
      : startManifestProblem(
          manifest,
          expected.config!.routesDirectory,
          expected.sourcePaths,
        );
  if (broken) return invalid(broken);
  return { ok: true, manifest: manifest as ValidatedRouteManifest };
}

/**
 * Section 5.2 and the root chain: the first thing wrong with a Start
 * manifest, or null. `directory` is Core's routes directory, never the one
 * the manifest declares: a manifest must not choose where its files may be.
 */
function startManifestProblem(
  manifest: StartRouteManifest,
  directory: string,
  sourcePaths: ReadonlySet<string>,
): string | null {
  const segments = directory.split("/");
  if (
    !isNormalizedRelativePath(directory) ||
    segments[0] !== "src" ||
    segments.length < 2 ||
    segments.includes(".morph") ||
    segments.includes("node_modules")
  ) {
    return `the routes directory "${directory}" is not a directory under src/`;
  }
  const routeFileProblem = (filePath: string) => {
    if (!isNormalizedRelativePath(filePath)) {
      return `"${filePath}" is not a normalized relative path`;
    }
    if (!filePath.startsWith(`${directory}/`)) {
      return `"${filePath}" is outside the routes directory ${directory}/`;
    }
    if (!sourcePaths.has(filePath)) {
      return `"${filePath}" is not a file of this source`;
    }
    return null;
  };

  const byId = new Map<string, StartRouteManifestNode>();
  for (const node of manifest.nodes) {
    if (byId.has(node.id)) return `two route nodes have the id "${node.id}"`;
    byId.set(node.id, node);
    const isRoot = node.id === START_ROOT_ROUTE_ID;
    if (
      isRoot !== (node.parentId === null) ||
      isRoot !== (node.kind === "root")
    ) {
      return `only the root route "${START_ROOT_ROUTE_ID}" has no parent`;
    }
    const problem =
      routeFileProblem(node.filePath) ??
      Object.values(node.pieces ?? {})
        .map((piece) => (piece === undefined ? null : routeFileProblem(piece)))
        .find((found) => found !== null);
    if (problem) return `route "${node.id}": ${problem}`;
  }
  if (!byId.has(START_ROOT_ROUTE_ID))
    return "the route manifest has no root route";

  // Every node reaches the root. `settled` holds the ids already known to.
  const settled = new Set<string>([START_ROOT_ROUTE_ID]);
  for (const node of manifest.nodes) {
    const walked: string[] = [];
    let current: StartRouteManifestNode = node;
    while (!settled.has(current.id)) {
      if (walked.includes(current.id)) {
        return `route "${node.id}" is in a parent cycle`;
      }
      walked.push(current.id);
      const parent = byId.get(current.parentId!);
      if (!parent) {
        return `route "${current.id}" names a parent that is not a route ("${current.parentId}")`;
      }
      current = parent;
    }
    walked.forEach((id) => settled.add(id));
  }

  for (const page of manifest.pages) {
    if (!page.path.startsWith("/")) {
      return `the page path "${page.path}" is not a URL path`;
    }
    if (page.routeId === START_ROOT_ROUTE_ID || !byId.has(page.routeId)) {
      return `the page at "${page.path}" names a route that is not a page ("${page.routeId}")`;
    }
  }
  return null;
}

/**
 * C4: Astro's nodes are a flat list in Astro's priority order, with no root
 * and no parents. Two routes may share a pattern (an integration's route and
 * a project file); the earlier one is the one Astro serves, so ids need not
 * be unique and every lookup takes the first.
 */
function astroManifestProblem(
  manifest: AstroRouteManifest,
  sourcePaths: ReadonlySet<string>,
): string | null {
  for (const node of manifest.nodes) {
    if (!node.editable) continue;
    // An injected route's entrypoint is whatever its integration says, and
    // is never read. An editable one is a file of the Theme's pages.
    if (
      !isNormalizedRelativePath(node.filePath) ||
      !node.filePath.startsWith(`${ASTRO_PAGES_DIRECTORY}/`) ||
      !sourcePaths.has(node.filePath)
    ) {
      return `route "${node.id}": "${node.filePath}" is not a file of this source under ${ASTRO_PAGES_DIRECTORY}/`;
    }
  }
  for (const page of manifest.pages) {
    if (!page.path.startsWith("/")) {
      return `the page path "${page.path}" is not a URL path`;
    }
    const node = manifest.nodes.find(
      (candidate) => candidate.id === page.routeId,
    );
    if (!node || node.kind !== "page") {
      return `the page at "${page.path}" names a route that is not a page ("${page.routeId}")`;
    }
  }
  return null;
}

/** The node with this id; for Astro, the first in priority order. */
export function nodeById(
  manifest: ValidatedRouteManifest,
  id: string,
): RouteManifestNode | null {
  const nodes: readonly RouteManifestNode[] = manifest.nodes;
  return nodes.find((node) => node.id === id) ?? null;
}

export type RoutePageLookup =
  | Readonly<{ kind: "page"; page: RouteManifestPage; node: RouteManifestNode }>
  /** The path is not in `pages`: it is not a page. */
  | Readonly<{ kind: "none" }>
  /** Start: more than one entry at the path. Every reader refuses; none is picked. */
  | Readonly<{ kind: "ambiguous"; routeIds: readonly string[] }>
  /** Astro: the route served at the path was injected. It satisfies no page claim. */
  | Readonly<{ kind: "not-editable"; node: AstroRouteManifestNode }>;

/**
 * The page at a stored route path. The path is compared exactly: no case
 * folding, no trailing-slash rule and no pattern matching, since which route
 * a URL ends on was already decided by the framework's router when the
 * manifest was written. Only `kind: "page"` is a page.
 */
export function pageAt(
  manifest: ValidatedRouteManifest,
  path: string,
): RoutePageLookup {
  const found = manifest.pages.filter((page) => page.path === path);
  const first = found[0];
  if (!first) return { kind: "none" };
  if (manifest.framework === "astro") {
    // Astro's order is its priority: the first route at the path is served.
    const node = manifest.nodes.find(
      (candidate) => candidate.id === first.routeId,
    )!;
    return node.editable
      ? { kind: "page", page: first, node }
      : { kind: "not-editable", node };
  }
  if (found.length > 1) {
    return { kind: "ambiguous", routeIds: found.map((page) => page.routeId) };
  }
  return {
    kind: "page",
    page: first,
    node: nodeById(manifest, first.routeId)!,
  };
}
