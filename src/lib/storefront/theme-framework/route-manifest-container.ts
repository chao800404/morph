import {
  readRouteManifest,
  ROUTE_MANIFEST_MAX_BYTES,
  routeManifestInputDigest,
  RouteManifestVirtualRoutesError,
  type RouteManifestRefusalCode,
  type StartRouteManifestConfig,
} from "./route-manifest";
import {
  ASTRO_PAGES_DIRECTORY,
  isAstroRouteManifestInput,
  ROUTE_MANIFEST_RECORD_PATH,
  START_OWN_GENERATOR_PLUGINS,
} from "./route-manifest-key";
import {
  ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE,
  ROUTE_MANIFEST_RUNTIME_SOURCE,
} from "./route-manifest-runtime.generated";
import type { ThemeFrameworkId } from "./theme-framework.types";
import { themeToolchainForFramework } from "./theme-toolchains";
import { selectThemeToolchain } from "./theme-toolchain-selection";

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
 * - the managed build's runtime `vite build`, a native Start build's
 *   `vite build` and the container preview's `vite` are started with
 *   `routeManifestNodeOption`;
 * - the local preview creates its Vite server in its own process and
 *   installs the capture there (local-vite-preview-server.ts).
 *
 * An Astro workspace records from Astro's own `astro:routes:resolved` hook,
 * which Morph's two integrations implement (`astroRouteManifestHookSource`):
 * no module hook and no pre-pass. Its plan lays out the Astro runtime
 * (`ROUTE_MANIFEST_ASTRO_RUNTIME_PATH`), and the record is judged the same
 * way, with Core's own Astro version (`judgeAstroRouteManifest`).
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
 * of it: `sandbox/toolchains/tanstack-start-1.170/package-lock.json`, which
 * the Sandbox image installs with `npm ci`, and `pnpm toolchain:start` for
 * the local preview. route-manifest-runtime-freshness.test.ts holds this
 * constant to the lockfile and to that install. A manifest's own report of its generator is a claim,
 * checked against this.
 */
export const MANAGED_START_ROUTE_GENERATOR_VERSION = "1.169.0";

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

export function routeManifestHooksSource(): string {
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
    { path: ROUTE_MANIFEST_HOOKS_PATH, content: routeManifestHooksSource() },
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

/**
 * Whether a plan laid the Start capture out: its hook file is among the
 * files. Only such a launch is started with `routeManifestNodeOption`.
 */
export function plansRouteManifestCapture(
  workspaceFiles: readonly Readonly<{ path: string }>[],
  workspaceRoot = "/workspace",
): boolean {
  const hooks = `${workspaceRoot}/${ROUTE_MANIFEST_HOOKS_PATH}`;
  return workspaceFiles.some((file) => file.path === hooks);
}

/** route-manifest-astro-capture.ts, bundled; both Astro integrations import it. */
export const ROUTE_MANIFEST_ASTRO_RUNTIME_PATH =
  ".morph/route-manifest-astro.mjs";

/** The files an Astro workspace is laid out with so its routes are recorded. */
export function astroRouteManifestWorkspaceFiles(): Array<{
  path: string;
  content: string;
}> {
  return [
    {
      path: ROUTE_MANIFEST_ASTRO_RUNTIME_PATH,
      content: ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE,
    },
  ];
}

/**
 * The `astro:routes:resolved` hook of a Morph integration, as source: it
 * hands Astro's routes to the Astro runtime laid out beside the integration
 * in `.morph/`, with `rootExpression` (an expression of the integration's
 * source) as the workspace root. Imported when the hook runs, inside the
 * same `try` as the capture: a runtime that is missing or fails is reported
 * and never fails the dev server or the build.
 */
export function astroRouteManifestHookSource(rootExpression: string): string {
  return `"astro:routes:resolved": async ({ routes }) => {
        // The route manifest (design-route-manifest.md, Astro): shadow
        // evidence for the Host, written to .morph/records/.
        try {
          const { recordAstroRouteManifest } = await import(new URL(${JSON.stringify(`./${fileName(ROUTE_MANIFEST_ASTRO_RUNTIME_PATH)}`)}, import.meta.url).href);
          recordAstroRouteManifest(routes, { root: ${rootExpression} });
        } catch (error) {
          try {
            process.stderr.write("[morph:route-manifest] not recorded (ROUTE_MANIFEST_CAPTURE_FAILED): " + String((error && error.message) || error).split("\\n")[0].slice(0, 300) + "\\n");
          } catch {}
        }
      }`;
}

/**
 * Which framework's capture a plan laid out, or null for none: the Start
 * hook (`plansRouteManifestCapture`) or the Astro runtime. What the record
 * a workspace holds is judged as, and whether its records are kept.
 */
export function plannedRouteManifestCapture(
  workspaceFiles: readonly Readonly<{ path: string }>[],
  workspaceRoot = "/workspace",
): ThemeFrameworkId | null {
  if (plansRouteManifestCapture(workspaceFiles, workspaceRoot)) {
    return "tanstack-start";
  }
  const astro = `${workspaceRoot}/${ROUTE_MANIFEST_ASTRO_RUNTIME_PATH}`;
  return workspaceFiles.some((file) => file.path === astro) ? "astro" : null;
}

/** The directory whose files are a framework's route inputs (C2). */
export function routeManifestSourceDirectory(
  framework: ThemeFrameworkId,
): string {
  return framework === "astro"
    ? ASTRO_PAGES_DIRECTORY
    : MANAGED_START_ROUTE_CONFIG.routesDirectory;
}

/**
 * The file a workspace launched with a framework's capture holds, exactly
 * as Morph lays it out: Start's hook, or the Astro runtime. A sync reads it
 * back to know the serving instance was launched that way.
 */
export function routeManifestCaptureMarker(
  framework: ThemeFrameworkId,
): Readonly<{ path: string; content: string }> {
  return framework === "astro"
    ? {
        path: ROUTE_MANIFEST_ASTRO_RUNTIME_PATH,
        content: ROUTE_MANIFEST_ASTRO_RUNTIME_SOURCE,
      }
    : { path: ROUTE_MANIFEST_HOOKS_PATH, content: routeManifestHooksSource() };
}

/**
 * The Astro of the managed Astro toolchain a Theme runs on, from Core's own
 * record of it: the toolchain registry (`sandbox/toolchains/astro-7.4`,
 * `astro-7.5`), whose lockfiles the Sandbox image installs and the local
 * preview links. Which of them is the one the Theme's own files choose
 * (`selectThemeToolchain`), as its build record and its Live Preview do;
 * with no files, the baseline. A manifest's own report of its Astro is a
 * claim, checked against this.
 */
export function managedAstroRouteGeneratorVersion(
  files?: readonly Readonly<{ path: string; content?: unknown }>[],
): string {
  const version = (
    files
      ? selectThemeToolchain("astro", files)
      : themeToolchainForFramework("astro")
  ).directDependencies.astro;
  if (!version) {
    throw new Error("ASTRO_TOOLCHAIN_INCOMPLETE: the Astro toolchain has no astro.");
  }
  return version;
}

/**
 * The `NODE_OPTIONS` entry that loads the hook, by absolute path so it does
 * not depend on the process's working directory.
 */
export function routeManifestNodeOption(workspaceRoot: string): string {
  return `--import=${workspaceRoot}/${ROUTE_MANIFEST_HOOKS_PATH}`;
}

/**
 * One `NODE_OPTIONS` value from every part a launch needs (the route
 * manifest's capture hook, a dev server's own module hook), each kept: a
 * later part never replaces an earlier one, as an object spread of two `env`
 * maps would. Undefined when no part has anything.
 */
export function composeNodeOptions(
  ...parts: ReadonlyArray<string | null | undefined>
): string | undefined {
  const kept = parts
    .map((part) => part?.trim() ?? "")
    .filter((part) => part !== "");
  return kept.length > 0 ? kept.join(" ") : undefined;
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
      /** The framework Core judged the record as, and stores it under. */
      framework: ThemeFrameworkId;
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

const ROUTE_RECORD_FRAME = "morph-route-record";
const ROUTE_RECORD_FRAME_END = "morph-route-record-end";
/** The script's exit for an answer that names something other than a record. */
const ROUTE_RECORD_EXIT_NOT_A_RECORD = 3;

/**
 * The script a sandbox reads a record with, for `node -e`. One open of the
 * path decides everything, so there is no second lookup for a swap to land
 * in:
 * - `O_NOFOLLOW`: a symbolic link is named, not followed;
 * - `O_NONBLOCK`: a FIFO or a device opens at once, and `fstat` on the
 *   descriptor then names anything that is no regular file;
 * - at most the cap and one byte are read from that descriptor.
 *
 * It prints one framed answer and nothing else: a first line with the kind
 * and the byte length, the bytes as base64, and an end marker. Only a record
 * read whole exits 0. An answer that names something else (absent, symlink,
 * not-regular, too-large) exits 3, and a read that failed (EACCES, an I/O
 * error) exits 4 as `failed`. No shell pipeline is involved, so no failure
 * is masked by a later command's success.
 *
 * Written without a single quote, so it can be passed inside one pair.
 */
const ROUTE_RECORD_READ_SCRIPT = [
  `const fs=require("fs"),c=fs.constants,M=${ROUTE_MANIFEST_MAX_BYTES};`,
  `const say=(k,b,x)=>{process.stdout.write("${ROUTE_RECORD_FRAME} "+k+" "+(b?b.length:0)+"\\n"+(b?b.toString("base64"):"")+"\\n${ROUTE_RECORD_FRAME_END}\\n");process.exitCode=x};`,
  `let fd;`,
  `try{fd=fs.openSync(process.argv[1],c.O_RDONLY|c.O_NOFOLLOW|c.O_NONBLOCK)}`,
  `catch(e){const k=e.code==="ENOENT"||e.code==="ENOTDIR"?"absent":e.code==="ELOOP"||e.code==="EMLINK"?"symlink":"failed";say(k,null,k==="failed"?4:${ROUTE_RECORD_EXIT_NOT_A_RECORD})}`,
  `if(fd!==undefined){try{`,
  `if(!fs.fstatSync(fd).isFile()){say("not-regular",null,${ROUTE_RECORD_EXIT_NOT_A_RECORD})}`,
  `else{const b=Buffer.alloc(M+1);let n=0;while(n<b.length){const r=fs.readSync(fd,b,n,b.length-n,n);if(r===0)break;n+=r}`,
  `if(n>M){say("too-large",null,${ROUTE_RECORD_EXIT_NOT_A_RECORD})}else{say("text",b.subarray(0,n),0)}}`,
  `}catch(e){say("failed",null,4)}}`,
].join("");

/**
 * The one command a sandbox reads a record with: `ROUTE_RECORD_READ_SCRIPT`
 * run by the image's own Node, with the path as its argument.
 *
 * The path is Morph's own (the record's, the capture hook's, or the
 * pre-pass's temp file) and is refused unless it needs no quoting.
 */
export function routeRecordReadCommand(file: string): string {
  if (!/^\/[A-Za-z0-9._/-]+$/.test(file)) {
    throw new Error(
      "ROUTE_MANIFEST_RECORD_PATH_UNSAFE: a record is read at an absolute path of plain characters only.",
    );
  }
  return `node -e '${ROUTE_RECORD_READ_SCRIPT}' '${file}'`;
}

const ROUTE_RECORD_ANSWER = new RegExp(
  `^${ROUTE_RECORD_FRAME} ([a-z-]+) (\\d+)\\n([A-Za-z0-9+/]*={0,2})\\n${ROUTE_RECORD_FRAME_END}\\n?$`,
);

/**
 * What `routeRecordReadCommand` answered, as a read.
 *
 * The newline after the end marker is optional, and only that: the Sandbox
 * SDK's `exec` returns a command's stdout as its lines joined again
 * (`@cloudflare/sandbox`, sandbox-container/src/session.ts, `parseLogFile`),
 * so the last line's own newline never arrives. The marker itself is what
 * says the answer is whole.
 *
 * `text` only from a complete answer: the whole frame with its end marker,
 * as many bytes as it says, and exit 0. An answer that is cut off, carries
 * anything else, or comes with another exit is `failed`, so a read that
 * broke part-way is never taken for a record, empty or otherwise. The kinds
 * that name something other than a record are accepted only with the
 * script's own exit for them.
 */
export function parseRouteRecordRead(answer: {
  stdout: string;
  exitCode: number;
}): RouteRecordRead {
  const match = ROUTE_RECORD_ANSWER.exec(answer.stdout);
  if (!match) return { kind: "failed" };
  const [, kind, stated, body] = match as unknown as [
    string,
    string,
    string,
    string,
  ];
  if (
    kind === "absent" ||
    kind === "symlink" ||
    kind === "not-regular" ||
    kind === "too-large"
  ) {
    return answer.exitCode === ROUTE_RECORD_EXIT_NOT_A_RECORD &&
      stated === "0" &&
      body === ""
      ? { kind }
      : { kind: "failed" };
  }
  if (kind !== "text" || answer.exitCode !== 0) return { kind: "failed" };
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(body), (character) => character.charCodeAt(0));
  } catch {
    return { kind: "failed" };
  }
  if (String(bytes.length) !== stated) return { kind: "failed" };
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
 * `judgeRouteManifest` for a bounded read. An oversized record is
 * refused as the validator refuses one, without its body; a read that
 * failed or timed out is nothing to judge, named by a fixed label.
 */
export function judgeRouteRecordRead(
  read: RouteRecordRead,
  files: readonly RouteSourceFile[],
  framework: ThemeFrameworkId = "tanstack-start",
): RouteManifestCapture {
  switch (read.kind) {
    case "text":
      return judgeRouteManifest({ framework, text: read.text, files });
    case "absent":
      return judgeRouteManifest({ framework, text: null, files });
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
 * Judges the record a workspace wrote against the files Core laid out in
 * it, as the framework whose capture the plan laid out. The config, the
 * generator version and the digest are Core's; the manifest's own are
 * claims (`readRouteManifest`).
 *
 * `files` are the workspace's files as the generator read them, which is
 * what the record's digest covers: the workspace Core planned, after the
 * passes it was laid out with, not the Theme's stored source.
 */
export function judgeRouteManifest(input: {
  framework: ThemeFrameworkId;
  text: string | null;
  files: readonly RouteSourceFile[];
}): RouteManifestCapture {
  const { framework } = input;
  const config = framework === "astro" ? null : MANAGED_START_ROUTE_CONFIG;
  const generatorVersion =
    framework === "astro"
      ? managedAstroRouteGeneratorVersion(input.files)
      : MANAGED_START_ROUTE_GENERATOR_VERSION;
  const directory = routeManifestSourceDirectory(framework);
  const inRoutes = (file: RouteSourceFile) =>
    framework === "astro"
      ? isAstroRouteManifestInput(file.path)
      : file.path.startsWith(`${directory}/`);
  // The digest is of text; a binary file among the key's inputs has none
  // Core can compute, so such a source has no key.
  if (input.files.some((file) => !("content" in file) && inRoutes(file))) {
    return { status: "unavailable", reason: "binary-route-file" };
  }
  const textFiles = input.files.flatMap((file) =>
    "content" in file ? [{ path: file.path, content: file.content }] : [],
  );
  let inputDigest: string;
  try {
    inputDigest =
      config === null
        ? routeManifestInputDigest({
            framework: "astro",
            generatorVersion,
            config: null,
            files: textFiles,
          })
        : routeManifestInputDigest({
            framework: "tanstack-start",
            generatorVersion,
            config,
            files: textFiles,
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
    framework,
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
    framework,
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

/** JSON with every object's keys in order, so equal values give equal text. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * How two Start records whose texts differ differ, by what each declares:
 *
 * - `uncomparable`: one is no manifest with a config to compare;
 * - `config`: they declare different generator configs. A native build runs
 *   the generator under the Theme's own config and the pre-pass under the
 *   managed one (`MANAGED_START_PREPASS_INLINE_CONFIG`), so this is no
 *   instability of the build;
 * - `generator`: the same config, another generator;
 * - `inputs`: the same config and generator, and different digests of the
 *   route files under it: the files one run read are not the other's;
 * - `routes`: all of those agree, and the routes do not. Nothing in the
 *   records says why.
 *
 * Only `inputs` shows route files changing between the two runs.
 */
export function startRouteRecordDifference(
  prepassText: string,
  recordedText: string,
): "uncomparable" | "config" | "generator" | "inputs" | "routes" {
  const declared = (text: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const { config, generator, inputDigest } = parsed as Record<string, unknown>;
    if (config === null || typeof config !== "object" || Array.isArray(config)) {
      return null;
    }
    return { config, generator, inputDigest };
  };
  const prepass = declared(prepassText);
  const recorded = declared(recordedText);
  if (!prepass || !recorded) return "uncomparable";
  if (canonicalJson(prepass.config) !== canonicalJson(recorded.config)) {
    return "config";
  }
  if (canonicalJson(prepass.generator) !== canonicalJson(recorded.generator)) {
    return "generator";
  }
  return typeof prepass.inputDigest === "string" &&
    typeof recorded.inputDigest === "string" &&
    prepass.inputDigest !== recorded.inputDigest
    ? "inputs"
    : "routes";
}

/** `judgeRouteManifest` of a managed Start workspace's record. */
export function judgeStartRouteManifest(input: {
  text: string | null;
  files: readonly RouteSourceFile[];
}): RouteManifestCapture {
  return judgeRouteManifest({ framework: "tanstack-start", ...input });
}

/**
 * `judgeRouteManifest` of an Astro workspace's record: the files under
 * `src/pages/` are its inputs, and Core's Astro is the managed toolchain's.
 */
export function judgeAstroRouteManifest(input: {
  text: string | null;
  files: readonly RouteSourceFile[];
}): RouteManifestCapture {
  return judgeRouteManifest({ framework: "astro", ...input });
}
