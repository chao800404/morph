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
import * as rootRouter from "@tanstack/react-router";
import type { AnyRoute } from "@tanstack/react-router";
import {
  importToolchainModule,
  localThemeToolchainModules,
} from "../compiler/local-theme-toolchain";
import type {
  StartRouteManifest,
  StartRouteManifestConfig,
} from "./route-manifest";
import type {
  StartCrawlResult,
  StartRouterRuntime,
} from "./route-manifest-start-adapter";
import {
  PREPASS_ROUTE_TREE as COPY_ROUTE_TREE,
  runStartRoutePrepass,
} from "./route-manifest-start-capture";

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

type RouterModule = Pick<
  typeof rootRouter,
  "createRootRoute" | "createFileRoute" | "createRouter" | "createMemoryHistory"
>;

export type StartGeneratorPin = Readonly<{
  /** The exact `@tanstack/router-generator` version. */
  version: string;
  /**
   * Where exactly that version is installed: the managed toolchain's own
   * directory, or a test-only npm alias of the Morph app's.
   */
  source: string;
  load: () => Promise<GeneratorModule>;
  /** The generator's own package.json, as installed. */
  packageJson: () => string;
  /**
   * The `node_modules` holding the router this generator's route trees are
   * mounted in: the generator's own install, so the pair is the one a
   * workspace on that pin runs.
   */
  modules: () => string;
  /** That router: TanStack's own, with its default options. */
  router: () => Promise<RouterModule>;
}>;

const fromApp = () => createRequire(path.join(process.cwd(), "package.json"));

/** A historical pin the Morph app installs under a test-only alias. */
function aliasPin(version: string, alias: string): StartGeneratorPin {
  return {
    version,
    source: alias,
    load: async () =>
      (await import(/* @vite-ignore */ alias)) as unknown as GeneratorModule,
    packageJson: () => fromApp().resolve(`${alias}/package.json`),
    modules: () => path.join(process.cwd(), "node_modules"),
    router: async () => rootRouter,
  };
}

const TOOLCHAIN_GENERATOR = "@tanstack/router-generator";

/**
 * One entry per exact Start pin Morph supports. 1.169.0 is the managed
 * toolchain's, loaded from the toolchain's own install
 * (`sandbox/toolchains/tanstack-start-1.170`, `pnpm toolchain:start`) together
 * with the router it is paired with there. 1.167.41 is the generator of the
 * toolchain before it (manifests recorded there are still read), and 1.167.40
 * the `fixtures/tanstack/start-basic-cloudflare` project's; both are test-only
 * aliases of the Morph app, mounted in the app's router.
 */
export const START_GENERATOR_PINS: readonly StartGeneratorPin[] = [
  {
    version: "1.169.0",
    source: "sandbox/toolchains/tanstack-start-1.170",
    load: () =>
      importToolchainModule<GeneratorModule>(
        localThemeToolchainModules("tanstack-start"),
        TOOLCHAIN_GENERATOR,
      ),
    packageJson: () =>
      path.join(
        localThemeToolchainModules("tanstack-start"),
        TOOLCHAIN_GENERATOR,
        "package.json",
      ),
    modules: () => localThemeToolchainModules("tanstack-start"),
    router: () =>
      importToolchainModule<RouterModule>(
        localThemeToolchainModules("tanstack-start"),
        "@tanstack/react-router",
      ),
  },
  aliasPin("1.167.41", "router-generator-1-167-41"),
  aliasPin("1.167.40", "router-generator-1-167-40"),
];

/** The version actually installed for a pin, from its own package.json. */
export function installedPinVersion(pin: StartGeneratorPin): string {
  return (
    JSON.parse(fs.readFileSync(pin.packageJson(), "utf8")) as {
      version: string;
    }
  ).version;
}

/** A pin's router as the probe's runtime. */
export async function startRouterRuntime(
  pin: StartGeneratorPin,
): Promise<StartRouterRuntime> {
  const router = await pin.router();
  return {
    createRootRoute: router.createRootRoute,
    createFileRoute: router.createFileRoute,
    createRouter: router.createRouter,
    createMemoryHistory: router.createMemoryHistory,
  } as unknown as StartRouterRuntime;
}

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

/**
 * Runs a pinned generator on a temporary copy of the workspace's routes
 * directory and `tsr.config.json`, and adapts its crawl result: the build's
 * pre-pass itself (`runStartRoutePrepass`, route-manifest-start-capture.ts),
 * with the copy it leaves loaded as the oracle when asked.
 */
export async function captureStartRouteManifest(input: {
  pin: StartGeneratorPin;
  workspaceRoot: string;
  inlineConfig?: Readonly<Record<string, unknown>>;
  /** Load the emitted route tree module and mount it (`oracle`). */
  loadTree?: boolean;
}): Promise<StartRouteCapture> {
  const run = await runStartRoutePrepass({
    workspaceRoot: input.workspaceRoot,
    generator: await input.pin.load(),
    generatorVersion: input.pin.version,
    inlineConfig: input.inlineConfig,
    runtime: await startRouterRuntime(input.pin),
    inspectCopy: async (copy, config) =>
      input.loadTree && fs.existsSync(path.join(copy, COPY_ROUTE_TREE))
        ? loadedTreeOracle(copy, config, input.pin)
        : null,
  });
  return { manifest: run.manifest, text: run.text, oracle: run.inspected };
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
 * The copy gets a `node_modules` link to the pin's own install, so the
 * emitted code resolves `@tanstack/react-router` to the instance the pin's
 * router is. Everything is loaded before the copy is removed.
 */
async function loadedTreeOracle(
  copy: string,
  config: StartRouteManifestConfig,
  pin: StartGeneratorPin,
): Promise<GeneratedTreeOracle> {
  fs.symlinkSync(pin.modules(), path.join(copy, "node_modules"), "dir");
  const { createRouter, createMemoryHistory } = await pin.router();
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
        matches.some((match) => match._notFound)
      ) {
        return null;
      }
      return { routeId: leaf.routeId, file: routes.get(leaf.routeId)!.file };
    },
  };
}
