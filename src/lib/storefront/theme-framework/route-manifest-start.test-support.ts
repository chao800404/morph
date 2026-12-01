/**
 * Test support for the Start route manifest: the pinned generators, a capture
 * that runs one on a temporary copy of a workspace, and an oracle that loads
 * the route tree module the generator itself emitted.
 *
 * Node only, and imported by tests only. The capture is the shape the
 * container pre-pass takes later (design-route-manifest.md C1): the pinned
 * generator rewrites route files and writes a route tree whatever
 * `writeRouteFiles` says, so it never runs on the workspace.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import {
  createFileRoute,
  createMemoryHistory,
  createRootRoute,
  createRouter,
  type AnyRoute,
} from "@tanstack/react-router";
import {
  routeManifestInputDigest,
  type StartRouteManifest,
  type StartRouteManifestConfig,
} from "./route-manifest";
import {
  startRouteManifestConfig,
  startRouteManifestFromCrawl,
  type StartCrawlResult,
  type StartRouterRuntime,
} from "./route-manifest-start-adapter";

type GeneratorModule = {
  getConfig: (
    inlineConfig: Record<string, unknown>,
    configDirectory: string,
  ) => Record<string, unknown>;
  Generator: new (options: { config: never; root: string }) => {
    run: () => Promise<void>;
    getCrawlingResult: () => Promise<StartCrawlResult | undefined>;
  };
};

export type StartGeneratorPin = Readonly<{
  /** The exact `@tanstack/router-generator` version. */
  version: string;
  /** The test-only npm alias that installs exactly that version. */
  alias: string;
  load: () => Promise<GeneratorModule>;
}>;

/**
 * One entry per exact Start pin Morph supports: 1.167.21 is the managed
 * toolchain's (`sandbox/toolchains/tanstack-start-1.168`), 1.167.40 the
 * `fixtures/tanstack/start-basic-cloudflare` project's.
 */
export const START_GENERATOR_PINS: readonly StartGeneratorPin[] = [
  {
    version: "1.167.21",
    alias: "router-generator-1-167-21",
    load: async () =>
      (await import("router-generator-1-167-21")) as unknown as GeneratorModule,
  },
  {
    version: "1.167.40",
    alias: "router-generator-1-167-40",
    load: async () =>
      (await import("router-generator-1-167-40")) as unknown as GeneratorModule,
  },
];

/** The version the alias actually installed, from its own package.json. */
export function installedPinVersion(pin: StartGeneratorPin): string {
  const require = createRequire(path.join(process.cwd(), "package.json"));
  return (require(`${pin.alias}/package.json`) as { version: string }).version;
}

/** TanStack's own router, with its default options: what the probe mounts. */
export const START_ROUTER_RUNTIME = {
  createRootRoute,
  createFileRoute,
  createRouter,
  createMemoryHistory,
} as unknown as StartRouterRuntime;

export type WorkspaceFile = Readonly<{ path: string; content: string }>;

/** A workspace on disk: `files` are workspace-relative POSIX paths. */
export function writeWorkspace(
  files: Readonly<Record<string, string>>,
): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "morph-route-manifest-"));
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

export function removeWorkspace(root: string): void {
  fs.rmSync(root, { recursive: true, force: true });
}

/** Every file and directory under `root`, with each file's bytes. */
export function workspaceBytes(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (entry.isDirectory()) {
        entries[`${relative}/`] = "";
        walk(absolute);
      } else {
        entries[relative] = fs.readFileSync(absolute).toString("base64");
      }
    }
  };
  walk(root);
  return entries;
}

/** The workspace as Core holds a source snapshot: path and text. */
export function workspaceSource(root: string): WorkspaceFile[] {
  return Object.keys(workspaceBytes(root))
    .filter((file) => !file.endsWith("/"))
    .map((file) => ({
      path: file,
      content: fs.readFileSync(path.join(root, file), "utf8"),
    }));
}

export type StartRouteCapture = Readonly<{
  manifest: StartRouteManifest;
  /** The manifest as the file a run writes. */
  text: string;
  /**
   * The route tree module the run emitted, loaded and mounted. Null unless
   * `loadTree` was asked for, and when the generator threw before writing it.
   */
  oracle: GeneratedTreeOracle | null;
}>;

/** Where the run's route tree goes: in the copy, whatever the config says. */
const COPY_ROUTE_TREE = "routeTree.gen.ts";

/**
 * Runs a pinned generator on a temporary copy of the workspace's routes
 * directory and `tsr.config.json`, and adapts its crawl result.
 *
 * The config is resolved twice with the same inline options: against the
 * workspace, to name the effective config and the evidence key, and against
 * the copy, to run. Every path the generator writes to is then forced into
 * the copy: the routes directory, its temp directory, and the route tree,
 * which a config may point anywhere (`generatedRouteTree`, absolute or
 * `../`-relative). A run whose resolved paths are still outside the copy is
 * refused before the generator is constructed, since the constructor already
 * creates the tree's directory.
 *
 * A source with a `__virtual.*` route config is refused before any of this
 * (`RouteManifestVirtualRoutesError`): the crawl would execute it.
 */
export async function captureStartRouteManifest(input: {
  pin: StartGeneratorPin;
  workspaceRoot: string;
  inlineConfig?: Readonly<Record<string, unknown>>;
  /** Load the emitted route tree module and mount it (`oracle`). */
  loadTree?: boolean;
}): Promise<StartRouteCapture> {
  const generator = await input.pin.load();
  const inline = { ...input.inlineConfig, disableLogging: true };
  const config = startRouteManifestConfig(
    generator.getConfig(inline, input.workspaceRoot),
    input.workspaceRoot,
  );
  // Throws on a `__virtual.*` file, before anything is copied or run.
  const inputDigest = routeManifestInputDigest({
    framework: "tanstack-start",
    generatorVersion: input.pin.version,
    config,
    files: workspaceSource(input.workspaceRoot),
  });

  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "morph-route-prepass-"));
  try {
    fs.cpSync(
      path.join(input.workspaceRoot, config.routesDirectory),
      path.join(copy, config.routesDirectory),
      { recursive: true },
    );
    const tsrConfig = path.join(input.workspaceRoot, "tsr.config.json");
    if (fs.existsSync(tsrConfig)) {
      fs.copyFileSync(tsrConfig, path.join(copy, "tsr.config.json"));
    }
    const copyConfig = generator.getConfig(
      {
        ...inline,
        // Inline options win over the copied tsr.config.json.
        routesDirectory: path.join(copy, config.routesDirectory),
        generatedRouteTree: path.join(copy, COPY_ROUTE_TREE),
        tmpDir: path.join(copy, ".tanstack/tmp"),
      },
      copy,
    );
    for (const option of ["routesDirectory", "generatedRouteTree", "tmpDir"]) {
      const resolved = copyConfig[option];
      if (
        typeof resolved !== "string" ||
        !path.resolve(resolved).startsWith(`${copy}${path.sep}`)
      ) {
        throw new Error(
          `The pre-pass would write outside its copy: ${option} resolved to ${String(resolved)}`,
        );
      }
    }
    const instance = new generator.Generator({
      config: copyConfig as never,
      root: copy,
    });
    let error: string | null = null;
    try {
      await instance.run();
    } catch (thrown) {
      // The generator names files by absolute path; the copy's is no fact
      // about the workspace and differs every run.
      error = (thrown instanceof Error ? thrown.message : String(thrown))
        .split(`${copy}${path.sep}`)
        .join("");
    }
    const manifest = startRouteManifestFromCrawl({
      generatorVersion: input.pin.version,
      config,
      inputDigest,
      crawl: await instance.getCrawlingResult(),
      error,
      runtime: START_ROUTER_RUNTIME,
    });
    return {
      manifest,
      text: JSON.stringify(manifest),
      oracle:
        input.loadTree && fs.existsSync(path.join(copy, COPY_ROUTE_TREE))
          ? await loadedTreeOracle(copy, config)
          : null,
    };
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

export type GeneratedTreeOracle = Readonly<{
  /** The file whose `Route` export the emitted tree's root is. */
  rootFile: string;
  /** Route id -> its source file and its parent's id, as the emitted tree mounts it. */
  routes: ReadonlyMap<string, Readonly<{ file: string; parentId: string }>>;
  /** Route id -> the file its `.lazy()` import resolves to. */
  lazyFiles: ReadonlyMap<string, string>;
  /** The route a URL ends on, or null: only the root matched, or nothing did. */
  match: (url: string) => Readonly<{ routeId: string; file: string }> | null;
}>;

/**
 * The route tree the generator emitted, as a module: imported, with the
 * route files the same run left beside it, and its exported `routeTree`
 * mounted in a real router. Nothing is parsed and nothing comes from the
 * adapter: ids, parents and children are what the emitted code builds.
 *
 * A route's file is found by identity. The tree imports each route file's
 * `Route` and mounts that very object, so the file whose module exports the
 * mounted route is its file. A route with no file of its own (lazy-only) is
 * created by the tree; its file is the one its `.lazy()` import resolves to.
 *
 * The copy gets a `node_modules` link to the repository's, so the emitted
 * code resolves `@tanstack/react-router` to the instance this file uses.
 * Everything is loaded before the copy is removed.
 */
async function loadedTreeOracle(
  copy: string,
  config: StartRouteManifestConfig,
): Promise<GeneratedTreeOracle> {
  fs.symlinkSync(
    path.join(process.cwd(), "node_modules"),
    path.join(copy, "node_modules"),
    "dir",
  );
  const load = (file: string) =>
    import(/* @vite-ignore */ path.join(copy, file)) as Promise<{
      Route?: unknown;
      routeTree?: AnyRoute;
    }>;

  const routesRoot = path.join(copy, config.routesDirectory);
  const fileOfExport = new Map<unknown, string>();
  for (const file of Object.keys(workspaceBytes(routesRoot))) {
    if (!/\.(tsx|ts|jsx|js)$/.test(file)) continue;
    const sourceFile = `${config.routesDirectory}/${file}`;
    const exported = (await load(sourceFile)).Route;
    if (exported !== undefined) fileOfExport.set(exported, sourceFile);
  }

  const root = (await load(COPY_ROUTE_TREE)).routeTree;
  if (!root) throw new Error("The emitted route tree exports no routeTree");
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const rootFile = fileOfExport.get(root);
  if (!rootFile) throw new Error("The emitted root is no route file's Route");

  const routes = new Map<string, { file: string; parentId: string }>();
  const lazyFiles = new Map<string, string>();
  const mounted = router.routesById as Record<string, AnyRoute>;
  for (const [id, route] of Object.entries(mounted)) {
    if (route === root) continue;
    const lazyFn = (route as { lazyFn?: () => Promise<unknown> }).lazyFn;
    const lazyFile = lazyFn ? fileOfExport.get(await lazyFn()) : undefined;
    if (lazyFn && !lazyFile) {
      throw new Error(`Route ${id} lazy-loads no route file's Route`);
    }
    if (lazyFile) lazyFiles.set(id, lazyFile);
    const file = fileOfExport.get(route) ?? lazyFile;
    if (!file) throw new Error(`Route ${id} is no route file's Route`);
    routes.set(id, { file, parentId: route.parentRoute.id });
  }

  return {
    rootFile,
    routes,
    lazyFiles,
    match: (url) => {
      const matches = router.matchRoutes(url);
      const leaf = matches.at(-1)!;
      if (
        leaf.routeId === root.id ||
        matches.some((match) => match.globalNotFound)
      ) {
        return null;
      }
      return { routeId: leaf.routeId, file: routes.get(leaf.routeId)!.file };
    },
  };
}
