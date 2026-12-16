import { sha256 } from "../compiler/theme-compiler-hasher";
import type { StartRouteManifestConfig } from "./route-manifest";
import type { ThemeFrameworkId } from "./theme-framework.types";

/**
 * The route manifest's evidence key and the constants its producer shares
 * with Core (design-route-manifest.md, correction C2).
 *
 * Apart from route-manifest.ts so the capture runtime that runs beside the
 * generator, in a container that holds no Morph code, can be bundled from it
 * without the validator's schema library. route-manifest.ts re-exports all of
 * it; Core code imports from there.
 *
 * Pure and client-safe.
 */

export const ROUTE_MANIFEST_SCHEMA = "morph.route-manifest/1";

/** TanStack's id for the root route, as `FileRoutesById` spells it. */
export const START_ROOT_ROUTE_ID = "__root__";
/** Astro's pages directory: fixed, not an option Morph reads. */
export const ASTRO_PAGES_DIRECTORY = "src/pages";

/**
 * The exact route generator versions Morph has a contract test for
 * (route-manifest-start-contract.test.ts): 1.169.0 is the managed
 * toolchain's (`sandbox/toolchains/tanstack-start-1.170`), 1.167.41 the
 * toolchain's before it (tanstack-start-1.168; a manifest recorded there is
 * still read), 1.167.40 the `fixtures/tanstack/start-basic-cloudflare`
 * project's. Anything else fails
 * closed. Adding a version is its contract test passing plus one entry here;
 * route-manifest-toolchain-gate.test.ts holds the toolchain lockfiles to this
 * list.
 */
export const SUPPORTED_ROUTE_GENERATORS = {
  "tanstack-start": {
    name: "@tanstack/router-generator",
    versions: ["1.169.0", "1.167.41", "1.167.40"],
  },
  // One per registered Astro toolchain (astro-7.5, astro-7.4), and the
  // toolchain's before them.
  astro: { name: "astro", versions: ["7.5.2", "7.4.4", "7.3.5"] },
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

export const virtualRoutesReason = (files: readonly string[]) =>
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
export function canonicalStartConfig(config: StartRouteManifestConfig) {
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

/** The config file names Astro reads at a project's root. */
export const ASTRO_CONFIG_FILE = /^astro\.config\.(mjs|js|ts|mts|cjs|cts)$/;

/**
 * Whether a workspace-relative file is an input of an Astro manifest's key
 * (C2): a file under `src/pages/`, or the Theme's Astro config at the root,
 * which is Astro's effective route config (an integration it adds can
 * inject routes). Morph's own wrapper config only imports it and adds
 * Morph's integration, which injects no route.
 */
export function isAstroRouteManifestInput(path: string): boolean {
  return (
    path.startsWith(`${ASTRO_PAGES_DIRECTORY}/`) || ASTRO_CONFIG_FILE.test(path)
  );
}

/**
 * The evidence key a manifest is bound to (C2): the generator, its effective
 * config, and the path and content of every file under the routes directory.
 * For Astro, whose effective config is the Theme's config file itself, the
 * path and content of that file too (`isAstroRouteManifestInput`).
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
    .filter((file) =>
      input.framework === "astro"
        ? isAstroRouteManifestInput(file.path)
        : file.path.startsWith(`${directory}/`),
    )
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

/** Where a run records its manifest, relative to the workspace root. */
export const ROUTE_MANIFEST_RECORD_PATH = ".morph/records/route-manifest.json";

/**
 * The generator plugins TanStack Start itself adds to the generator it runs
 * (`@tanstack/start-plugin-core`, start-router-plugin). Start sets the whole
 * list, so an author's own never reaches the generator through Start. None
 * of the three changes which files are routes or what their ids are: they
 * observe the run. Any other plugin is still refused.
 */
export const START_OWN_GENERATOR_PLUGINS: readonly string[] = [
  "start-client-tree-plugin",
  "routes-manifest-plugin",
  "prerender-routes-plugin",
];
