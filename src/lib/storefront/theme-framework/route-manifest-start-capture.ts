/**
 * The Start producer: the code that runs beside `@tanstack/router-generator`
 * and records the route manifest (design-route-manifest.md section 1,
 * corrections C1 and C2).
 *
 * Node only. It runs in these places, from this one source:
 * - in a container, bundled (scripts/generate-route-manifest-runtime.mjs) and
 *   laid out as `.morph/route-manifest-runtime.mjs`, where the module hook
 *   hands the router plugin `containerRouteManifestGenerator(Generator)` in
 *   place of the generator's own class (route-manifest-container.ts);
 * - in the local preview's Start child process, through the same hook and
 *   the same bundle (local-vite-preview-server.ts);
 * - as the build's pre-pass (`prepassMain`), on a temporary copy.
 *
 * It never changes what the generator does: `run` is the generator's own,
 * with its result and its error passed through, and the manifest is written
 * to `.morph/records/`, which is Morph's.
 *
 * The manifest is stamped with the digest of the route files as they were
 * read here, so Core, which computes the same digest from the files it laid
 * out, can tell a record of the current files from an older one.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isAtomicWriteTempPath } from "../compiler/atomic-write-temp";
import type {
  StartRouteManifest,
  StartRouteManifestConfig,
} from "./route-manifest";
import {
  ROUTE_MANIFEST_RECORD_PATH,
  routeManifestInputDigest,
  RouteManifestVirtualRoutesError,
} from "./route-manifest-key";
import {
  RouteManifestShapeError,
  startRouteManifestConfig,
  startRouteManifestFromCrawl,
  type StartCrawlResult,
  type StartRouterRuntime,
} from "./route-manifest-start-adapter";

/**
 * `build`: one Vite build, nothing else writing. The first record is kept
 * (Start resolves its config again to prerender, on files the generator may
 * have filled in by then).
 * `dev`: a dev server whose files change under it. Each run replaces the
 * record, unless the route files changed while it ran.
 */
export type RouteManifestCaptureMode = "build" | "dev";

type GeneratorOptions = Readonly<{
  config: Readonly<Record<string, unknown>>;
  root: string;
}>;
type GeneratorInstance = {
  run(event?: unknown): Promise<void>;
  getCrawlingResult(): Promise<StartCrawlResult | undefined>;
};
type GeneratorClass = new (options: never) => GeneratorInstance;

/** What the adapter and the pre-pass use of `@tanstack/router-generator`. */
export type RouteGeneratorModule = {
  Generator: GeneratorClass;
  getConfig: (
    inlineConfig: Record<string, unknown>,
    configDirectory: string,
  ) => Record<string, unknown>;
};

export type RouteManifestCaptureOptions = Readonly<{
  /** The generator's own version, from its package.json. */
  generatorVersion: string;
  mode: RouteManifestCaptureMode;
  /** The router the probe mounts in; the workspace's own when omitted. */
  runtime?: StartRouterRuntime;
}>;

const posix = (value: string) => value.split(path.sep).join("/");

/**
 * Every file under the routes directory, by workspace-relative POSIX path,
 * but a save's temporary file (ATOMIC_WRITE_TEMP_PATTERN): live or left by a
 * crash, it is none of the files Core laid out and keys, and the generator,
 * which skips dotfiles, never crawls it.
 */
function readRouteFiles(
  root: string,
  routesDirectory: string,
): Array<{ path: string; content: string }> {
  const files: Array<{ path: string; content: string }> = [];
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
  walk(path.join(root, routesDirectory));
  return files;
}

type RouteFilesSnapshot = Readonly<{
  config: StartRouteManifestConfig;
  inputDigest: string;
}>;

/**
 * The effective config and the evidence key of the route files as they are
 * now. Throws `RouteManifestShapeError` for a config no manifest stands for
 * and `RouteManifestVirtualRoutesError` for a `__virtual` route config.
 */
function snapshotRouteFiles(
  effectiveConfig: Readonly<Record<string, unknown>>,
  root: string,
  generatorVersion: string,
): RouteFilesSnapshot {
  const config = startRouteManifestConfig(effectiveConfig, root);
  return {
    config,
    inputDigest: routeManifestInputDigest({
      framework: "tanstack-start",
      generatorVersion,
      config,
      files: readRouteFiles(root, config.routesDirectory),
    }),
  };
}

/** The nearest installed `name` seen from `fromDirectory`, as Node finds it. */
function findPackageDirectory(fromDirectory: string, name: string): string {
  let directory = fs.realpathSync(fromDirectory);
  for (;;) {
    const candidate = path.join(directory, "node_modules", name);
    if (fs.existsSync(path.join(candidate, "package.json"))) {
      return fs.realpathSync(candidate);
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      throw new RouteManifestShapeError(
        `${name} is not installed for ${fromDirectory}`,
      );
    }
    directory = parent;
  }
}

/** The workspace's own TanStack router, with its default options. */
export function loadWorkspaceRouterRuntime(root: string): StartRouterRuntime {
  const directory = findPackageDirectory(root, "@tanstack/react-router");
  const router = createRequire(path.join(directory, "package.json"))(
    directory,
  ) as Record<string, unknown>;
  for (const name of [
    "createRootRoute",
    "createFileRoute",
    "createRouter",
    "createMemoryHistory",
  ]) {
    if (typeof router[name] !== "function") {
      throw new RouteManifestShapeError(
        `@tanstack/react-router has no ${name}`,
      );
    }
  }
  return router as unknown as StartRouterRuntime;
}

function packageVersion(directory: string, name: string): string {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(directory, "package.json"), "utf8"),
  ) as { name?: unknown; version?: unknown };
  if (manifest.name !== name || typeof manifest.version !== "string") {
    throw new RouteManifestShapeError(`${directory} is not ${name}`);
  }
  return manifest.version;
}

const GENERATOR_PACKAGE = "@tanstack/router-generator";

/**
 * The generator a workspace's Start plugin runs: found the way Node resolves
 * it for the plugin, hop by hop from the workspace's own `@tanstack/react-start`
 * (Start's plugin core, the router plugin, the generator), then imported from
 * that location, so it is the instance and the version the plugin gets.
 */
export async function resolveWorkspaceRouteGenerator(root: string): Promise<{
  module: RouteGeneratorModule;
  version: string;
  url: string;
}> {
  let directory = root;
  for (const name of [
    "@tanstack/react-start",
    "@tanstack/start-plugin-core",
    "@tanstack/router-plugin",
    GENERATOR_PACKAGE,
  ]) {
    directory = findPackageDirectory(directory, name);
  }
  const manifest = JSON.parse(
    fs.readFileSync(path.join(directory, "package.json"), "utf8"),
  ) as {
    module?: string;
    exports?: { "."?: { import?: string | { default?: string } } };
  };
  const entry = manifest.exports?.["."]?.import;
  const file =
    (typeof entry === "string" ? entry : entry?.default) ?? manifest.module;
  if (typeof file !== "string") {
    throw new RouteManifestShapeError(`${GENERATOR_PACKAGE} has no ESM entry`);
  }
  const url = pathToFileURL(path.join(directory, file)).href;
  return {
    module: (await import(/* @vite-ignore */ url)) as RouteGeneratorModule,
    version: packageVersion(directory, GENERATOR_PACKAGE),
    url,
  };
}

/** The version of the generator package a module URL belongs to. */
function generatorVersionAt(generatorUrl: string): string {
  let directory = path.dirname(fileURLToPath(generatorUrl));
  for (;;) {
    if (fs.existsSync(path.join(directory, "package.json"))) {
      return packageVersion(directory, GENERATOR_PACKAGE);
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      throw new RouteManifestShapeError(
        `no package.json above ${generatorUrl}`,
      );
    }
    directory = parent;
  }
}

function writeRecord(
  target: string,
  text: string,
  mode: RouteManifestCaptureMode,
): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (mode === "dev") {
    // Unchanged routes are not rewritten: nothing watches for a no-op.
    try {
      if (fs.readFileSync(target, "utf8") === text) return;
    } catch {
      /* No record yet. */
    }
  }
  const temporary = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(temporary, text);
  try {
    if (mode === "dev") {
      fs.renameSync(temporary, target);
      return;
    }
    // A link fails where a record already is: the first one is kept whole.
    try {
      fs.linkSync(temporary, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function reportNotRecorded(error: unknown): void {
  const code =
    typeof (error as { code?: unknown })?.code === "string"
      ? (error as { code: string }).code
      : "ROUTE_MANIFEST_CAPTURE_FAILED";
  const message = (error instanceof Error ? error.message : String(error))
    .split("\n")[0]!
    .slice(0, 300);
  try {
    process.stderr.write(
      `[morph:route-manifest] not recorded (${code}): ${message}\n`,
    );
  } catch {
    /* Nothing to report to. */
  }
}

/**
 * The generator class, with each run recorded. What the module hook gives
 * the router plugin in place of the generator's own class.
 *
 * A manifest names a crawl by the digest of the files that crawl read, so
 * the digest is taken around the crawl itself (`generatorInternal`, the one
 * place the generator reads the route files), never around `run`: `run`
 * returns without crawling for a file event that is not a route's, and a
 * digest of the files as they are then would be stamped on an older crawl.
 *
 * Both methods are the generator's own, awaited and passed through: a
 * capture that fails is reported, leaves no record, and never fails the run.
 */
export function routeManifestGenerator<T extends GeneratorClass>(
  Base: T,
  capture: RouteManifestCaptureOptions,
): T {
  const Generator = Base as unknown as new (
    options: never,
  ) => GeneratorInstance & {
    generatorInternal?(): Promise<void>;
    crawlingResult?: StartCrawlResult;
  };
  type Crawled =
    | Readonly<{
        files: RouteFilesSnapshot;
        crawl: StartCrawlResult | undefined;
      }>
    /** No manifest stands for the source the crawl read. */
    | Readonly<{ refused: unknown }>;

  class MorphRouteManifestGenerator extends Generator {
    readonly #options: GeneratorOptions;
    /** The files the crawl in progress, or the last one, started from. */
    #attempt: RouteFilesSnapshot | null = null;
    /** The last finished crawl, with the digest of the files it read. */
    #crawled: Crawled | null = null;

    constructor(options: never) {
      super(options);
      this.#options = options as GeneratorOptions;
    }

    #snapshot(): RouteFilesSnapshot {
      return snapshotRouteFiles(
        this.#options.config,
        path.resolve(this.#options.root),
        capture.generatorVersion,
      );
    }

    override async generatorInternal(): Promise<void> {
      const crawl = super.generatorInternal;
      if (typeof crawl !== "function") {
        throw new RouteManifestShapeError(
          "the generator has no generatorInternal",
        );
      }
      // Before the crawl: the generator fills in an empty route file itself,
      // and the files Core laid out are the ones before that.
      let before: RouteFilesSnapshot | null = null;
      let refused: unknown = null;
      try {
        before = this.#snapshot();
      } catch (error) {
        refused = error ?? new Error("unknown");
      }
      this.#attempt = before;
      this.#crawled = null;
      await crawl.call(this);
      if (!before) {
        this.#crawled = { refused };
        return;
      }
      // A dev server's files change under it. A crawl whose files are not
      // the ones it started from is followed by another, and is not named.
      let held = capture.mode === "build";
      if (!held) {
        try {
          held = this.#snapshot().inputDigest === before.inputDigest;
        } catch {
          held = false;
        }
      }
      if (held) this.#crawled = { files: before, crawl: this.crawlingResult };
    }

    override async run(event?: unknown): Promise<void> {
      let failed = false;
      let thrown: unknown;
      try {
        await super.run(event);
      } catch (error) {
        failed = true;
        thrown = error;
      }
      try {
        await this.#record(failed ? { thrown } : null);
      } catch (error) {
        reportNotRecorded(error);
      }
      if (failed) throw thrown;
    }

    async #record(failure: { thrown: unknown } | null): Promise<void> {
      const root = path.resolve(this.#options.root);
      const target = path.join(root, ROUTE_MANIFEST_RECORD_PATH);
      // One Vite build: the first record is the build's.
      if (capture.mode === "build" && fs.existsSync(target)) return;

      let files: RouteFilesSnapshot;
      let crawl: StartCrawlResult | undefined;
      if (failure) {
        // The generator's own error, for the files the failed crawl started
        // from (or, when it threw before crawling, the files as they are).
        try {
          files = this.#attempt ?? this.#snapshot();
        } catch (error) {
          fs.rmSync(target, { force: true });
          throw error;
        }
      } else {
        const crawled = this.#crawled;
        // No crawl this record can name: the older record stands.
        if (!crawled) return;
        if ("refused" in crawled) {
          // No manifest stands for this source; an older record would.
          fs.rmSync(target, { force: true });
          throw crawled.refused;
        }
        if (crawled.crawl !== (await this.getCrawlingResult())) return;
        ({ files, crawl } = crawled);
      }
      const manifest: StartRouteManifest = startRouteManifestFromCrawl({
        generatorVersion: capture.generatorVersion,
        config: files.config,
        inputDigest: files.inputDigest,
        crawl,
        // The generator names files by absolute path; the workspace's is no
        // fact about the routes.
        error: failure
          ? (failure.thrown instanceof Error
              ? failure.thrown.message
              : String(failure.thrown)
            )
              .split(`${root}${path.sep}`)
              .join("")
          : null,
        runtime: capture.runtime ?? loadWorkspaceRouterRuntime(root),
      });
      writeRecord(target, JSON.stringify(manifest), capture.mode);
    }
  }
  return MorphRouteManifestGenerator as unknown as T;
}

/** `routeManifestGenerator` for a container: the version from the module's own package. */
export function containerRouteManifestGenerator<T extends GeneratorClass>(
  Base: T,
  options: Readonly<{ generatorUrl: string; mode: RouteManifestCaptureMode }>,
): T {
  let generatorVersion: string;
  try {
    generatorVersion = generatorVersionAt(options.generatorUrl);
  } catch (error) {
    reportNotRecorded(error);
    return Base;
  }
  return routeManifestGenerator(Base, { generatorVersion, mode: options.mode });
}

/** Where a pre-pass run's route tree goes: in the copy, whatever the config says. */
export const PREPASS_ROUTE_TREE = "routeTree.gen.ts";

/**
 * The build pre-pass: the generator run on a temporary copy of the routes
 * directory and `tsr.config.json`, and its crawl adapted.
 *
 * The generator fills in route files and writes a route tree whatever
 * `writeRouteFiles` says, so it never runs on the workspace. The config is
 * resolved twice with the same inline options: against the workspace, to
 * name the effective config and the evidence key, and against the copy, to
 * run. Every path the generator writes to is then forced into the copy (the
 * routes directory, its temp directory and the route tree, which a config
 * may point anywhere), and a run whose resolved paths are still outside it
 * is refused before the generator is constructed, since the constructor
 * already creates the tree's directory.
 *
 * A source with a `__virtual.*` route config is refused before any of this
 * (`RouteManifestVirtualRoutesError`): the crawl would execute it.
 */
export async function runStartRoutePrepass<Inspected = null>(input: {
  workspaceRoot: string;
  generator: RouteGeneratorModule;
  generatorVersion: string;
  inlineConfig?: Readonly<Record<string, unknown>>;
  runtime?: StartRouterRuntime;
  /** Reads the copy the run left, before it is removed (the contract test's oracle). */
  inspectCopy?: (
    copy: string,
    config: StartRouteManifestConfig,
  ) => Promise<Inspected>;
}): Promise<{
  manifest: StartRouteManifest;
  text: string;
  inspected: Inspected | null;
}> {
  const { generator, workspaceRoot } = input;
  const inline = { ...input.inlineConfig, disableLogging: true };
  // Throws on a `__virtual.*` file, before anything is copied or run.
  const { config, inputDigest } = snapshotRouteFiles(
    generator.getConfig(inline, workspaceRoot),
    workspaceRoot,
    input.generatorVersion,
  );

  const copy = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "morph-route-prepass-")),
  );
  try {
    fs.cpSync(
      path.join(workspaceRoot, config.routesDirectory),
      path.join(copy, config.routesDirectory),
      { recursive: true },
    );
    const tsrConfig = path.join(workspaceRoot, "tsr.config.json");
    if (fs.existsSync(tsrConfig)) {
      fs.copyFileSync(tsrConfig, path.join(copy, "tsr.config.json"));
    }
    const copyConfig = generator.getConfig(
      {
        ...inline,
        // Inline options win over the copied tsr.config.json.
        routesDirectory: path.join(copy, config.routesDirectory),
        generatedRouteTree: path.join(copy, PREPASS_ROUTE_TREE),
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
      config: copyConfig,
      root: copy,
    } as never);
    let error: string | null = null;
    try {
      await instance.run();
    } catch (thrown) {
      // The copy's path is no fact about the workspace and differs every run.
      error = (thrown instanceof Error ? thrown.message : String(thrown))
        .split(`${copy}${path.sep}`)
        .join("");
    }
    const manifest = startRouteManifestFromCrawl({
      generatorVersion: input.generatorVersion,
      config,
      inputDigest,
      crawl: error === null ? await instance.getCrawlingResult() : undefined,
      error,
      runtime: input.runtime ?? loadWorkspaceRouterRuntime(workspaceRoot),
    });
    return {
      manifest,
      text: JSON.stringify(manifest),
      inspected: input.inspectCopy
        ? await input.inspectCopy(copy, config)
        : null,
    };
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

/**
 * `node .morph/route-manifest.mjs --out <file>`, run in the workspace: the
 * pre-pass with the generator the workspace's Start plugin will run, its
 * manifest written to `<file>`, which must be outside the workspace.
 *
 * Exit 0 with the file written; 3 for a source no manifest stands for (its
 * code on stderr, no file); 1 for anything else.
 */
export async function prepassMain(
  argv: readonly string[],
  inlineConfig: Readonly<Record<string, unknown>>,
): Promise<number> {
  const out = argv[argv.indexOf("--out") + 1];
  const root = fs.realpathSync(process.cwd());
  if (!argv.includes("--out") || !out) {
    process.stderr.write("usage: route-manifest.mjs --out <file>\n");
    return 1;
  }
  const target = path.resolve(out);
  if (target === root || target.startsWith(`${root}${path.sep}`)) {
    process.stderr.write(
      "ROUTE_MANIFEST_PREPASS: the pre-pass writes nothing into the workspace\n",
    );
    return 1;
  }
  try {
    const found = await resolveWorkspaceRouteGenerator(root);
    const routesDirectory = inlineConfig.routesDirectory;
    const { text } = await runStartRoutePrepass({
      workspaceRoot: root,
      generator: found.module,
      generatorVersion: found.version,
      inlineConfig: {
        ...inlineConfig,
        ...(typeof routesDirectory === "string"
          ? { routesDirectory: path.resolve(root, routesDirectory) }
          : {}),
      },
    });
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, text);
    fs.renameSync(temporary, target);
    return 0;
  } catch (error) {
    if (
      error instanceof RouteManifestVirtualRoutesError ||
      error instanceof RouteManifestShapeError
    ) {
      process.stderr.write(`${error.code}\n`);
      return 3;
    }
    process.stderr.write(
      `ROUTE_MANIFEST_PREPASS: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}
