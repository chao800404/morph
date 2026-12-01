/**
 * Test support for the Start route manifest: the pinned generators, a capture
 * that runs one on a temporary copy of a workspace, and an oracle read from
 * the route tree the generator itself wrote.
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
  /** The route tree the generator wrote in the copy, or null when it threw first. */
  generatedTree: string | null;
}>;

/**
 * Runs a pinned generator on a temporary copy of the workspace's routes
 * directory and `tsr.config.json`, and adapts its crawl result.
 *
 * The config is resolved twice with the same inline options: against the
 * workspace, to name the effective config and the evidence key, and against
 * the copy, to run. Everything the generator writes (scaffolded and rewritten
 * route files, the route tree, its temp files) lands in the copy.
 */
export async function captureStartRouteManifest(input: {
  pin: StartGeneratorPin;
  workspaceRoot: string;
  inlineConfig?: Readonly<Record<string, unknown>>;
}): Promise<StartRouteCapture> {
  const generator = await input.pin.load();
  const inline = { ...input.inlineConfig, disableLogging: true };
  const config = startRouteManifestConfig(
    generator.getConfig(inline, input.workspaceRoot),
    input.workspaceRoot,
  );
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
      { ...inline, tmpDir: path.join(copy, ".tanstack/tmp") },
      copy,
    );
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
    const treePath = path.join(copy, "src/routeTree.gen.ts");
    return {
      manifest,
      text: JSON.stringify(manifest),
      generatedTree: fs.existsSync(treePath)
        ? fs.readFileSync(treePath, "utf8")
        : null,
    };
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

export type GeneratedTreeOracle = Readonly<{
  /** Route id -> its source file and its parent's id, as the generated tree mounts it. */
  routes: ReadonlyMap<string, Readonly<{ file: string; parentId: string }>>;
  /** The ids the generated tree declares in `FileRoutesById`, root excluded. */
  declaredIds: readonly string[];
  /** The route a URL ends on, or null: only the root matched, or nothing did. */
  match: (url: string) => Readonly<{ routeId: string; file: string }> | null;
}>;

const ROOT_FILE = "src/routes/__root.tsx";

/**
 * Mounts the route tree the generator wrote, statement by statement, in a
 * real router (the oracle of 88332bc's `theme-route-pages-tanstack.test.ts`).
 * It reads `routeTree.gen.ts` only: nothing here comes from the adapter.
 */
export function generatedTreeOracle(
  tree: string,
  routeFiles: readonly string[],
): GeneratedTreeOracle {
  const sourceOf = (imported: string) => {
    const source = routeFiles.find(
      (candidate) => candidate.replace(/\.tsx$/, "") === imported,
    );
    if (!source) throw new Error(`No route file for import ${imported}`);
    return `src/routes/${source}`;
  };
  const fileOfImport = new Map<string, string>();
  for (const [, name, file] of tree.matchAll(
    /import \{ Route as (\w+) \} from '\.\/routes\/(.+)'/g,
  )) {
    if (name !== "rootRouteImport") fileOfImport.set(name!, sourceOf(file!));
  }

  const root = createRootRoute({});
  const routeOfVariable = new Map<string, AnyRoute>([
    ["rootRouteImport", root],
  ]);
  const fileOfRoute = new Map<AnyRoute, string>([[root, ROOT_FILE]]);
  const children = new Map<AnyRoute, AnyRoute[]>();
  for (const [, variable, imported, body, lazyImport] of tree.matchAll(
    /const (\w+) = (\w+)\.update\(\{\n((?: {2}.*\n)*?)\} as any\)(?:\.lazy\(\(\) =>\s*import\('\.\/routes\/([^']+)'\))?/g,
  )) {
    const id = /id: '([^']*)'/.exec(body!)?.[1];
    const routePath = /path: '([^']*)'/.exec(body!)?.[1];
    const parentVariable = /getParentRoute: \(\) => (\w+)/.exec(body!)![1]!;
    const parent = routeOfVariable.get(parentVariable)!;
    // A route with no file of its own is the lazy file's.
    const file =
      fileOfImport.get(imported!) ??
      (lazyImport ? sourceOf(lazyImport) : undefined);
    if (!file) throw new Error(`No source file for ${variable}`);
    // Exactly what the generated tree does with each route file.
    const route = (
      createFileRoute(id as never)({}) as unknown as {
        update: (options: Record<string, unknown>) => AnyRoute;
      }
    ).update({
      ...(id === undefined ? {} : { id }),
      ...(routePath === undefined ? {} : { path: routePath }),
      getParentRoute: () => parent,
    });
    routeOfVariable.set(variable!, route);
    fileOfRoute.set(route, file);
    children.set(parent, [...(children.get(parent) ?? []), route]);
  }
  const attach = (route: AnyRoute) => {
    const own = children.get(route);
    if (!own) return;
    own.forEach(attach);
    route.addChildren(own);
  };
  attach(root);

  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const routes = new Map<string, { file: string; parentId: string }>();
  for (const [route, file] of fileOfRoute) {
    if (route === root) continue;
    routes.set(route.id, { file, parentId: route.parentRoute.id });
  }
  const byId = /export interface FileRoutesById \{\n([\s\S]*?)\n\}/.exec(
    tree,
  )![1]!;
  const declaredIds = [...byId.matchAll(/^ {2}'([^']+)': typeof /gm)].map(
    (match) => match[1]!,
  );

  return {
    routes,
    declaredIds,
    match: (url) => {
      const matches = router.matchRoutes(url);
      const leaf = matches.at(-1)!;
      if (
        leaf.routeId === root.id ||
        matches.some((match) => match.globalNotFound)
      ) {
        return null;
      }
      const route = (router.routesById as Record<string, AnyRoute>)[
        leaf.routeId
      ]!;
      return { routeId: leaf.routeId, file: fileOfRoute.get(route)! };
    },
  };
}
