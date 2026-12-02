import {
  readRouteManifest,
  ROUTE_MANIFEST_MAX_BYTES,
  routeManifestInputDigest,
  RouteManifestVirtualRoutesError,
  type RouteManifestRefusalCode,
  type StartRouteManifestConfig,
} from "./route-manifest";
import {
  ROUTE_MANIFEST_RECORD_PATH,
  START_OWN_GENERATOR_PLUGINS,
} from "./route-manifest-key";
import { ROUTE_MANIFEST_RUNTIME_SOURCE } from "./route-manifest-runtime.generated";

/**
 * The route manifest between Core and a workspace (design-route-manifest.md
 * sections 1, 4 and 5, corrections C1 and C2): the files Morph lays out in
 * `.morph/` so a Start workspace's own generator run records its manifest,
 * how each launch names them, and how Core judges the record it reads back.
 *
 * Pure and Worker-safe: sources as strings, no filesystem. The code that
 * runs in the workspace is route-manifest-start-capture.ts, bundled.
 *
 * Capture is wired into each launch explicitly, never assumed from a global
 * `NODE_OPTIONS` (C1):
 * - the managed build's runtime `vite build` and the container preview's
 *   `vite` are started with `routeManifestNodeOption`;
 * - the local preview creates its Vite server in its own process and
 *   installs the capture there (local-vite-preview-server.ts).
 */

export { ROUTE_MANIFEST_RECORD_PATH, START_OWN_GENERATOR_PLUGINS };

/** The module the Node process imports first; it registers the loader. */
export const ROUTE_MANIFEST_HOOKS_PATH = ".morph/route-manifest-hooks.mjs";
export const ROUTE_MANIFEST_LOADER_PATH = ".morph/route-manifest-loader.mjs";
/** route-manifest-start-capture.ts, bundled. */
export const ROUTE_MANIFEST_RUNTIME_PATH = ".morph/route-manifest-runtime.mjs";
/** The build pre-pass: `node .morph/route-manifest.mjs --out <file>`. */
export const ROUTE_MANIFEST_PREPASS_PATH = ".morph/route-manifest.mjs";

/** A build whose two generator runs disagree about its routes. */
export const ROUTE_MANIFEST_UNSTABLE = "ROUTE_MANIFEST_UNSTABLE";

export type RouteManifestCaptureMode = "build" | "dev";

/**
 * The effective generator config of a managed Start workspace, as Core
 * states it: Morph writes the workspace's Vite config itself, passes the
 * Start plugin no router option that reaches the generator, and leaves the
 * Theme's `tsr.config.json` out of the workspace (`isThemeSourceOnlyPath`).
 * So these are the generator's defaults under Start's `src/` directory. A
 * manifest is judged against this and never against the config it declares.
 */
export const MANAGED_START_ROUTE_CONFIG: StartRouteManifestConfig = {
  routesDirectory: "src/routes",
  routeFilePrefix: null,
  routeFileIgnorePrefix: "-",
  routeFileIgnorePattern: null,
  routeToken: "route",
  indexToken: "index",
  target: "react",
  customScaffoldingDigest: null,
};

/**
 * The route generator of the managed Start toolchain, from Core's own record
 * of it: `sandbox/toolchains/tanstack-start-1.168/package-lock.json`, which
 * the Sandbox image installs with `npm ci`, and this repository's lockfile
 * for the local preview. route-manifest-runtime-freshness.test.ts holds this
 * constant to both. A manifest's own report of its generator is a claim,
 * checked against this.
 */
export const MANAGED_START_ROUTE_GENERATOR_VERSION = "1.167.21";

/**
 * What the pre-pass passes the generator inline, which is what Start's
 * plugin passes for a managed workspace: the routes directory under `src/`
 * and the framework. Relative to the workspace root.
 */
const MANAGED_START_PREPASS_INLINE_CONFIG = {
  routesDirectory: MANAGED_START_ROUTE_CONFIG.routesDirectory,
  target: MANAGED_START_ROUTE_CONFIG.target,
} as const;

const fileName = (workspacePath: string) => workspacePath.split("/").pop()!;

function hooksSource(): string {
  return `// Written by Morph (route-manifest-container.ts).
import { register } from "node:module";

register(${JSON.stringify(`./${fileName(ROUTE_MANIFEST_LOADER_PATH)}`)}, import.meta.url);
`;
}

/**
 * The module hook. The router plugin's import of `@tanstack/router-generator`
 * gets the generator's own module with one export replaced: `Generator`, by a
 * subclass that records the route manifest after each run. Every other
 * importer, and every other export, gets the generator as it is.
 */
function loaderSource(mode: RouteManifestCaptureMode): string {
  return `// Written by Morph (route-manifest-container.ts).
const GENERATOR = "/node_modules/@tanstack/router-generator/";
const PLUGIN = "/node_modules/@tanstack/router-plugin/";
const RUNTIME = new URL(${JSON.stringify(`./${fileName(ROUTE_MANIFEST_RUNTIME_PATH)}`)}, import.meta.url).href;
const MODE = ${JSON.stringify(mode)};
const isFileIn = (url, directory) =>
  typeof url === "string" && url.startsWith("file:") && url.includes(directory);

export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  if (
    specifier !== "@tanstack/router-generator" ||
    !isFileIn(context.parentURL, PLUGIN) ||
    !isFileIn(resolved.url, GENERATOR)
  ) {
    return resolved;
  }
  const generator = JSON.stringify(resolved.url);
  const shim = [
    "import { Generator as MorphBaseGenerator } from " + generator + ";",
    "import { containerRouteManifestGenerator } from " + JSON.stringify(RUNTIME) + ";",
    "export * from " + generator + ";",
    "export const Generator = containerRouteManifestGenerator(MorphBaseGenerator, { generatorUrl: " + generator + ", mode: " + JSON.stringify(MODE) + " });",
  ].join("\\n");
  return {
    shortCircuit: true,
    url: "data:text/javascript," + encodeURIComponent(shim),
  };
}
`;
}

function prepassSource(): string {
  return `// Written by Morph (route-manifest-container.ts). The build's pre-pass:
// the workspace's own route generator, run on a temporary copy.
import { prepassMain } from ${JSON.stringify(`./${fileName(ROUTE_MANIFEST_RUNTIME_PATH)}`)};

process.exitCode = await prepassMain(process.argv.slice(2), ${JSON.stringify(MANAGED_START_PREPASS_INLINE_CONFIG)});
`;
}

/**
 * The files a Start workspace is laid out with so its generator run is
 * recorded, by workspace-relative path. The pre-pass is a build's only.
 */
export function routeManifestWorkspaceFiles(
  mode: RouteManifestCaptureMode,
): Array<{ path: string; content: string }> {
  return [
    { path: ROUTE_MANIFEST_HOOKS_PATH, content: hooksSource() },
    { path: ROUTE_MANIFEST_LOADER_PATH, content: loaderSource(mode) },
    {
      path: ROUTE_MANIFEST_RUNTIME_PATH,
      content: ROUTE_MANIFEST_RUNTIME_SOURCE,
    },
    ...(mode === "build"
      ? [{ path: ROUTE_MANIFEST_PREPASS_PATH, content: prepassSource() }]
      : []),
  ];
}

/** Whether a plan laid the capture out: its hook file is among the files. */
export function plansRouteManifestCapture(
  workspaceFiles: readonly Readonly<{ path: string }>[],
  workspaceRoot = "/workspace",
): boolean {
  const hooks = `${workspaceRoot}/${ROUTE_MANIFEST_HOOKS_PATH}`;
  return workspaceFiles.some((file) => file.path === hooks);
}

/**
 * The `NODE_OPTIONS` entry that loads the hook, by absolute path so it does
 * not depend on the process's working directory.
 */
export function routeManifestNodeOption(workspaceRoot: string): string {
  return `--import=${workspaceRoot}/${ROUTE_MANIFEST_HOOKS_PATH}`;
}

/** The pre-pass command, to run with the workspace as working directory. */
export function routeManifestPrepassCommand(
  workspaceRoot: string,
  outPath: string,
): string {
  return `node ${workspaceRoot}/${ROUTE_MANIFEST_PREPASS_PATH} --out ${outPath}`;
}

/** A workspace file as Core laid it out: text, or a binary file named only. */
export type RouteSourceFile =
  | Readonly<{ path: string; content: string }>
  | Readonly<{ path: string; binary: unknown }>;

/** A plan's files by workspace-relative path, for `judgeStartRouteManifest`. */
export function workspaceRouteSource(
  workspaceFiles: readonly (
    | Readonly<{ path: string; content: string }>
    | Readonly<{ path: string; binary: unknown }>
  )[],
  workspaceRoot = "/workspace",
): RouteSourceFile[] {
  return workspaceFiles.flatMap((file): RouteSourceFile[] => {
    if (!file.path.startsWith(`${workspaceRoot}/`)) return [];
    const path = file.path.slice(workspaceRoot.length + 1);
    return "content" in file
      ? [{ path, content: file.content }]
      : [{ path, binary: true }];
  });
}

/**
 * What Core makes of the record it read from a workspace. Only `ok` carries
 * a manifest, and only that one is ever stored.
 */
export type RouteManifestCapture =
  | Readonly<{
      status: "ok";
      /** Core's own digest of the route files it laid out. */
      inputDigest: string;
      generatorVersion: string;
      /** The record's text, exactly as read. */
      manifestJson: string;
      /** Its static pages' paths, sorted: what shadow mode compares. */
      pages: readonly string[];
    }>
  | Readonly<{
      status: "refused";
      code:
        | RouteManifestRefusalCode
        | "ROUTE_MANIFEST_MISSING"
        /** What is at the record's path is not a file the Host reads. */
        | "ROUTE_MANIFEST_RECORD_SYMLINK"
        | "ROUTE_MANIFEST_RECORD_NOT_REGULAR";
      reason: string;
    }>
  /** There is nothing to judge: no generator ran, or the source has no key. */
  | Readonly<{ status: "unavailable"; reason: string }>;

/**
 * What reading a workspace's record gave, before anything is parsed. The
 * record is the Theme's to write, so the Host bounds the read itself: the
 * size is checked before the body is loaded, and the read has a time limit.
 */
export type RouteRecordRead =
  | Readonly<{ kind: "text"; text: string }>
  /** No file there. */
  | Readonly<{ kind: "absent" }>
  /** Larger than `ROUTE_MANIFEST_MAX_BYTES` by its size; the body was not read. */
  | Readonly<{ kind: "too-large" }>
  /** A symbolic link is at the path. It is not followed. */
  | Readonly<{ kind: "symlink" }>
  /** Something that is no regular file: a directory, a FIFO, a device. */
  | Readonly<{ kind: "not-regular" }>
  /** The read did not finish within its time limit. */
  | Readonly<{ kind: "timeout" }>
  /** The size or the body could not be read. */
  | Readonly<{ kind: "failed" }>;

/**
 * The one command a sandbox reads a record with. Check and read are one
 * step in the container, so nothing the Host is told can go stale between
 * them, and the Host is handed at most one byte past the cap whatever is at
 * the path:
 * - a symbolic link is named and not followed; anything else that is not a
 *   regular file (a directory, a FIFO, a device) is named and not opened, so
 *   a FIFO with no writer cannot hold the read;
 * - a regular file is read with `head -c`, at most the cap and one byte,
 *   under `timeout` where the image has it, in case the file is swapped for
 *   something that blocks after the check;
 * - the bytes travel as base64 on stdout, after one line saying what was
 *   found (`parseRouteRecordRead`).
 *
 * The path is Morph's own (the record's, or the pre-pass's temp file) and
 * is refused unless it needs no quoting.
 */
export function routeRecordReadCommand(file: string): string {
  if (!/^\/[A-Za-z0-9._/-]+$/.test(file)) {
    throw new Error(
      "ROUTE_MANIFEST_RECORD_PATH_UNSAFE: a record is read at an absolute path of plain characters only.",
    );
  }
  const path = `'${file}'`;
  return [
    `if [ -L ${path} ]; then echo symlink;`,
    `elif [ ! -e ${path} ]; then echo absent;`,
    `elif [ ! -f ${path} ]; then echo not-regular;`,
    `else echo file; t=''; command -v timeout >/dev/null 2>&1 && t='timeout 5';`,
    `$t head -c ${ROUTE_MANIFEST_MAX_BYTES + 1} ${path} | base64 | tr -d '\\n'; echo; fi`,
  ].join(" ");
}

/** What `routeRecordReadCommand` printed, as a read. Anything else is `failed`. */
export function parseRouteRecordRead(stdout: string): RouteRecordRead {
  const newline = stdout.indexOf("\n");
  if (newline < 0) return { kind: "failed" };
  const found = stdout.slice(0, newline);
  const rest = stdout.slice(newline + 1).trim();
  if (found === "absent" || found === "symlink" || found === "not-regular") {
    return rest === "" ? { kind: found } : { kind: "failed" };
  }
  if (found !== "file" || !/^[A-Za-z0-9+/]*={0,2}$/.test(rest)) {
    return { kind: "failed" };
  }
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(rest), (character) => character.charCodeAt(0));
  } catch {
    return { kind: "failed" };
  }
  if (bytes.length > ROUTE_MANIFEST_MAX_BYTES) return { kind: "too-large" };
  return { kind: "text", text: new TextDecoder().decode(bytes) };
}

/** How long a preview start waits for its workspace's record. */
export const ROUTE_MANIFEST_READ_TIMEOUT_MS = 3_000;
/** How long a build waits for one of its two records. */
export const ROUTE_MANIFEST_BUILD_READ_TIMEOUT_MS = 15_000;

/**
 * A record read held to a time limit, and never rejecting: a read that
 * stalls is `timeout`, one that throws is `failed`. The read itself is not
 * cancelled; its late answer is dropped.
 */
export function boundRouteRecordRead(
  read: Promise<RouteRecordRead>,
  timeoutMs: number = ROUTE_MANIFEST_READ_TIMEOUT_MS,
): Promise<RouteRecordRead> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
    read.then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      () => {
        clearTimeout(timer);
        resolve({ kind: "failed" });
      },
    );
  });
}

/**
 * `judgeStartRouteManifest` for a bounded read. An oversized record is
 * refused as the validator refuses one, without its body; a read that
 * failed or timed out is nothing to judge, named by a fixed label.
 */
export function judgeRouteRecordRead(
  read: RouteRecordRead,
  files: readonly RouteSourceFile[],
): RouteManifestCapture {
  switch (read.kind) {
    case "text":
      return judgeStartRouteManifest({ text: read.text, files });
    case "absent":
      return judgeStartRouteManifest({ text: null, files });
    case "too-large":
      return {
        status: "refused",
        code: "ROUTE_MANIFEST_INVALID",
        reason: `the route manifest is larger than ${ROUTE_MANIFEST_MAX_BYTES} bytes`,
      };
    case "symlink":
      return {
        status: "refused",
        code: "ROUTE_MANIFEST_RECORD_SYMLINK",
        reason: "a symbolic link is where the route manifest record should be",
      };
    case "not-regular":
      return {
        status: "refused",
        code: "ROUTE_MANIFEST_RECORD_NOT_REGULAR",
        reason: "the route manifest record is not a regular file",
      };
    case "timeout":
      return { status: "unavailable", reason: "record-read-timeout" };
    case "failed":
      return { status: "unavailable", reason: "record-read-failed" };
  }
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Judges the record a managed Start workspace wrote against the files Core
 * laid out in it. The config, the generator version and the digest are
 * Core's; the manifest's own are claims (`readRouteManifest`).
 *
 * `files` are the workspace's files as the generator read them, which is
 * what the record's digest covers: the workspace Core planned, after the
 * passes it was laid out with, not the Theme's stored source.
 */
export function judgeStartRouteManifest(input: {
  text: string | null;
  files: readonly RouteSourceFile[];
}): RouteManifestCapture {
  const config = MANAGED_START_ROUTE_CONFIG;
  const generatorVersion = MANAGED_START_ROUTE_GENERATOR_VERSION;
  const inRoutes = (file: RouteSourceFile) =>
    file.path.startsWith(`${config.routesDirectory}/`);
  // The digest is of text; a binary file under the routes directory has
  // none Core can compute, so such a source has no key.
  if (input.files.some((file) => !("content" in file) && inRoutes(file))) {
    return { status: "unavailable", reason: "binary-route-file" };
  }
  let inputDigest: string;
  try {
    inputDigest = routeManifestInputDigest({
      framework: "tanstack-start",
      generatorVersion,
      config,
      files: input.files.flatMap((file) =>
        "content" in file ? [{ path: file.path, content: file.content }] : [],
      ),
    });
  } catch (error) {
    if (error instanceof RouteManifestVirtualRoutesError) {
      return { status: "refused", code: error.code, reason: error.message };
    }
    throw error;
  }
  if (input.text === null) {
    return {
      status: "refused",
      code: "ROUTE_MANIFEST_MISSING",
      reason: "the workspace has recorded no route manifest",
    };
  }
  const read = readRouteManifest(input.text, {
    framework: "tanstack-start",
    generatorVersion,
    inputDigest,
    config,
    sourcePaths: new Set(input.files.map((file) => file.path)),
  });
  if (!read.ok) {
    return { status: "refused", code: read.code, reason: read.reason };
  }
  return {
    status: "ok",
    inputDigest,
    generatorVersion,
    manifestJson: input.text,
    pages: [
      ...new Set(
        read.manifest.pages
          .filter((page) => !page.dynamic)
          .map((page) => page.path),
      ),
    ].sort(compareText),
  };
}
