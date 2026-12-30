import {
  refuseNativeBuild,
  type NativeBuildRefusal,
  type NativeBuildWarning,
} from "./cloudflare-native-build";
import {
  AUTHOR_FILE_COMMANDS,
  type AuthorStep,
  type AuthorSteps,
  type NativePrebuildStep,
} from "./native-prebuild-step";

/**
 * Controlled Astro `prebuild` script recognizer.
 *
 * Only recognizes literal `&&`-chained invocations of project scripts matching
 * `node scripts/<safe-name>.{mjs,cjs,js}` where every referenced script file is
 * present in the project's sources. Never passes raw shell strings to a shell,
 * never permits flags, quotes, environment overrides, pipes, redirections,
 * subshells, arbitrary binaries, or path escapes.
 *
 * Morph invokes `astro build --config .morph/astro.build.config.mjs` directly
 * (not `npm run build`), so package managers do NOT auto-run `prebuild`.
 * Executing the validated list once before `astro build` guarantees zero
 * duplicate execution.
 *
 * Besides scripts it reads four fixed forms, kept in the author's order,
 * because a later step may read what an earlier one wrote or cleared:
 * - `rm -rf dist` / `.astro` (or `rimraf`): that one directory is removed;
 * - `astro sync`: run when a later step can read its types, otherwise left
 *   to `astro build`, which syncs first itself;
 * - `astro check`, `tsc --noEmit`: the site's own publish gate. A build runs
 *   them and stops on their errors; a preview does not (`astro dev` runs no
 *   `prebuild` at all).
 *
 * `scripts.predev` is reported strictly as diagnostic metadata — Morph does
 * NOT auto-run full asset generation scripts inside Live Preview on every
 * save or restart.
 */

export const ASTRO_PREBUILD_OFFLINE_PRELOAD_PATH =
  ".morph/prebuild-offline-preload.mjs";

const MAX_PREBUILD_STEPS = 8;
const SAFE_NODE_SCRIPT_STEP_RE = /^node (scripts\/[\w.-]+\.(?:mjs|cjs|js))$/;
/** Whole-step matches only, so a step that does anything more never fits. */
const CLEAN_STEP_RE = /^(?:rm -rf|rimraf) (?:\.\/)?(dist|\.astro)\/?$/;
export type AstroPrebuildStep = NativePrebuildStep;

/** The step in the author's words, for logs and messages. */
export function astroPrebuildStepLabel(step: AstroPrebuildStep): string {
  switch (step.kind) {
    case "script":
      return `node ${step.path}`;
    case "clean":
      return `rm -rf ${step.path}`;
    case "sync":
      return "astro sync";
    case "check":
      return step.tool === "astro" ? "astro check" : "tsc --noEmit";
  }
}

function fixedStep(step: string): AstroPrebuildStep | null {
  const clean = CLEAN_STEP_RE.exec(step);
  if (clean) return { kind: "clean", path: clean[1] as "dist" | ".astro" };
  if (step === "astro sync") return { kind: "sync" };
  if (step === "astro check") return { kind: "check", tool: "astro" };
  if (step === "tsc --noEmit") return { kind: "check", tool: "tsc" };
  return null;
}

/** Drops each `astro sync` that no later step can read the result of. */
function withoutTrailingSync(
  steps: readonly AstroPrebuildStep[],
): AstroPrebuildStep[] {
  return steps.filter(
    (step, index) =>
      step.kind !== "sync" ||
      steps
        .slice(index + 1)
        .some((later) => later.kind === "script" || later.kind === "check"),
  );
}

/**
 * What a preview runs of a plan: enough to generate the files the scripts
 * write, without the checks that only decide whether a site is published.
 */
export function previewPrebuildSteps(
  steps: readonly AstroPrebuildStep[],
): AstroPrebuildStep[] {
  const kept = withoutTrailingSync(
    steps.filter((step) => step.kind !== "check"),
  );
  return kept.some((step) => step.kind === "script") ? kept : [];
}

/** `NAME=value` before a command, whose value Morph's own build sets anyway. */
const PLATFORM_ASSIGNMENT_RE = /^(?:NODE_ENV=production|NODE_OPTIONS=\S*|CLOUDFLARE_ENV=[\w-]+)$/;

/**
 * Resolves `scripts.build` and its aliases to literal argv: what the author
 * runs before and after the framework's own build, never through a shell.
 *
 * A script Morph cannot read whole is not run in part, and does not stop a
 * site that builds without it: the framework's build runs alone, as it does
 * for a site with no such script, and the warning names the step that is
 * missing. A step that does run and fails stops the build.
 */
export function planAuthorSteps(
  files: readonly Readonly<{ path: string; content: string }>[],
  framework: "astro" | "vite",
): NativeBuildRefusal | {
  ok: true;
  authorSteps?: AuthorSteps;
  warning?: NativeBuildWarning;
} {
  const pkg = files.find(f => f.path === "package.json");
  if (!pkg) return { ok: true };
  let scripts: Record<string, unknown>;
  const notRun = (detail: string) => {
    // Astro's own prebuild plan runs or refuses `prebuild` by itself.
    const steps = [framework === "vite" ? scripts.prebuild : undefined, scripts.build, scripts.postbuild]
      .flatMap((text) => (typeof text === "string" ? text.split("&&") : []))
      .map((step) => step.trim())
      .filter((step) => step && step !== `${framework} build`)
      .map((step) => `\`${step.length > 120 ? `${step.slice(0, 120)}…` : step}\``);
    return {
      ok: true as const,
      warning: {
        code: "NATIVE_BUILD_STEPS_NOT_RUN",
        path: "package.json",
        message: `${detail}. Morph ran only \`${framework} build\`. Not run: ${steps.slice(0, 8).join(", ")}${steps.length > 8 ? `, and ${steps.length - 8} more` : ""}. Files they write or checks they make are missing from this build.`,
      },
    };
  };
  try {
    scripts = JSON.parse(pkg.content)?.scripts ?? {};
  } catch {
    return refuseNativeBuild("NATIVE_COMMAND", "Cannot read package.json scripts.");
  }
  const main = framework + " build";
  const build = scripts.build === undefined ? main : scripts.build;
  const pre = framework === "vite" ? scripts.prebuild : undefined;
  if (build === main && pre === undefined && scripts.postbuild === undefined) return { ok: true };
  const before: AuthorStep[] = [], after: AuthorStep[] = [];
  let found = false, budget = 32;
  const paths = new Set(files.map(f => f.path));
  function visit(text: unknown, scope: string, extra: string[] = []): void {
    if (typeof text !== "string" || text.length > 4096 || /[\n\r]/.test(text))
      throw new Error("Invalid scripts." + scope);
    const chain = text.split("&&");
    if (extra.length && chain.length !== 1) throw new Error("Ambiguous alias arguments in " + scope);
    for (const raw of chain) {
      const label = raw.trim();
      if (--budget < 0) throw new Error("Too many steps or recursive script: " + scope);
      const words = label.split(/[ \t]+/);
      if (words[0] === "cross-env") words.shift();
      while (PLATFORM_ASSIGNMENT_RE.test(words[0] ?? "")) words.shift();
      // A package runner naming an installed tool is that tool: the runner
      // itself is never started, so nothing can be fetched through it.
      if (/^(?:np|bun)x$/.test(words[0] ?? "")) words.shift();
      else if (/^(?:pnpm|yarn|npm)$/.test(words[0] ?? "") && words[1] === "exec")
        words.splice(0, words[2] === "--" ? 3 : 2);
      const [name, ...args] = words;
      args.push(...extra);
      if (!name || !/^[\w][\w.-]*$/.test(name) || args.some(a =>
        !/^[\w.-][\w./:-]*$/.test(a) || a.includes("..") || a.includes(":/") || a.includes("//")))
        throw new Error("Unsupported syntax in scripts." + scope + ": " + label);
      if (name === framework && args[0] === "build") {
        if (found || args.length !== 1 || scope === "postbuild" || scope === "prebuild")
          throw new Error("Expected one literal " + main);
        found = true;
        continue;
      }
      const alias = ["pnpm","npm","bun","yarn"].includes(name)
        ? (args[0] === "run" ? args[1] : name !== "npm" ? args[0] : undefined)
        : undefined;
      if (alias && Object.hasOwn(scripts, alias)) {
        visit(scripts[alias], alias, args.slice(args[0] === "run" ? 2 : 1));
        continue;
      }
      if (name === "node" || name === "bun") {
        if (name === "bun" && args[0] === "run") args.shift();
        const file = args[0]?.replace(/^\.\//, "");
        if (!file || file.startsWith("-") || !/\.[cm]?[jt]s$/.test(file) || !paths.has(file))
          throw new Error("Expected an existing project script: " + label);
      } else if (/^(?:np|bun|pnpm|yarn)x$/.test(name) || ["npm","pnpm","yarn","sh","bash","curl","wget","wrangler","sudo","eval"].includes(name) ||
        (AUTHOR_FILE_COMMANDS.has(name) && args.length === 0) ||
        (name === "astro" && !["check","sync"].includes(args[0] ?? "")) || name === "vite") {
        throw new Error("Unsupported build step: " + label);
      }
      (found ? after : before).push([name,...args]);
    }
  }
  try {
    if (pre !== undefined) visit(pre,"prebuild");
    if (found) return notRun("Framework command in prebuild");
    visit(build,"build");
    if (!found) return notRun("Missing " + main + " in scripts.build");
    if (scripts.postbuild !== undefined) visit(scripts.postbuild,"postbuild");
    return { ok:true, authorSteps:{before,after} };
  } catch (error) {
    return notRun(error instanceof Error ? error.message : "Unsupported build steps");
  }
}

const FORBIDDEN_SHELL_META_RE = /[|;`"'\n\r<>\\$()]|(?<!&)&(?!&)/;

export type AstroPrebuildPlan =
  | Readonly<{
      kind: "none";
      hasPredev: boolean;
      predevScript?: string;
    }>
  | Readonly<{
      kind: "steps";
      steps: readonly AstroPrebuildStep[];
      hasPredev: boolean;
      predevScript?: string;
    }>
  | Readonly<{
      kind: "refused";
      refusal: NativeBuildRefusal;
    }>;

function validateSingleStep(
  rawStep: string,
  filePaths: ReadonlySet<string>,
): { ok: true; scriptPath: string } | { ok: false; reason: string } {
  const step = rawStep.trim();
  if (!step) {
    return { ok: false, reason: "empty command step" };
  }
  if (FORBIDDEN_SHELL_META_RE.test(step)) {
    return {
      ok: false,
      reason: "contains unsupported shell syntax, quotes, or metacharacters",
    };
  }
  const match = SAFE_NODE_SCRIPT_STEP_RE.exec(step);
  if (!match) {
    return {
      ok: false,
      reason:
        "only literal `node scripts/<name>.{mjs,cjs,js}` invocations without flags or arguments are supported",
    };
  }
  const scriptPath = match[1]!;
  if (scriptPath.includes("..") || scriptPath.startsWith("/")) {
    return { ok: false, reason: "path escape is not allowed" };
  }
  if (!filePaths.has(scriptPath)) {
    return {
      ok: false,
      reason: `referenced script "${scriptPath}" does not exist in the project`,
    };
  }
  return { ok: true, scriptPath };
}

export function planAstroPrebuildScripts(
  files: readonly Readonly<{ path: string; content: string }>[],
): AstroPrebuildPlan {
  const pkgFile = files.find((file) => file.path === "package.json");
  if (!pkgFile) {
    return { kind: "none", hasPredev: false };
  }
  let manifest: { scripts?: Record<string, unknown> } | null = null;
  try {
    manifest = JSON.parse(pkgFile.content) as {
      scripts?: Record<string, unknown>;
    };
  } catch {
    return { kind: "none", hasPredev: false };
  }
  const scripts = manifest?.scripts;
  if (!scripts || typeof scripts !== "object") {
    return { kind: "none", hasPredev: false };
  }
  const rawPredev =
    Object.hasOwn(scripts, "predev") && typeof scripts.predev === "string"
      ? scripts.predev.trim()
      : "";
  const predevMeta = rawPredev
    ? { hasPredev: true, predevScript: rawPredev }
    : { hasPredev: false };

  if (!Object.hasOwn(scripts, "prebuild") || scripts.prebuild === undefined) {
    return { kind: "none", ...predevMeta };
  }
  if (typeof scripts.prebuild !== "string") {
    return {
      kind: "refused",
      refusal: refuseNativeBuild(
        "NATIVE_PREBUILD_UNSUPPORTED",
        'package.json "scripts.prebuild" must be a string.',
      ),
    };
  }
  const rawPrebuild = scripts.prebuild.trim();
  if (!rawPrebuild) {
    return { kind: "none", ...predevMeta };
  }

  // Reject single `&` (background execution) and other forbidden shell syntax
  // across the whole string before splitting on literal `&&`.
  if (FORBIDDEN_SHELL_META_RE.test(rawPrebuild)) {
    return {
      kind: "refused",
      refusal: refuseNativeBuild(
        "NATIVE_PREBUILD_UNSUPPORTED",
        `Unsupported scripts.prebuild step "${rawPrebuild}": contains unsupported shell syntax, quotes, or metacharacters. No project scripts were executed.`,
      ),
    };
  }

  const parts = rawPrebuild.split("&&");
  if (parts.length > MAX_PREBUILD_STEPS) {
    return {
      kind: "refused",
      refusal: refuseNativeBuild(
        "NATIVE_PREBUILD_UNSUPPORTED",
        `scripts.prebuild has ${parts.length} steps, exceeding the limit of ${MAX_PREBUILD_STEPS}. No project scripts were executed.`,
      ),
    };
  }

  const filePaths = new Set(files.map((file) => file.path));
  const validated: AstroPrebuildStep[] = [];
  const unsupported: string[] = [];

  for (const part of parts) {
    const fixed = fixedStep(part.trim());
    if (fixed) {
      validated.push(fixed);
      continue;
    }
    const check = validateSingleStep(part, filePaths);
    if (check.ok) {
      validated.push({ kind: "script", path: check.scriptPath });
    } else {
      unsupported.push(`"${part.trim() || "(empty)"}" (${check.reason})`);
    }
  }

  if (unsupported.length > 0) {
    return {
      kind: "refused",
      refusal: refuseNativeBuild(
        "NATIVE_PREBUILD_UNSUPPORTED",
        `Unsupported scripts.prebuild step(s): ${unsupported.join("; ")}. No project scripts were executed.`,
      ),
    };
  }

  const steps = withoutTrailingSync(validated);
  return steps.length === 0
    ? { kind: "none", ...predevMeta }
    : { kind: "steps", steps, ...predevMeta };
}

/**
 * Node `--import` preload source that blocks outbound network access (`fetch`,
 * `http`, `https`, `net.connect`, `tls.connect`, `dgram.createSocket`) and
 * child-process spawning (`child_process`: `exec`, `execSync`, `execFile`,
 * `execFileSync`, `spawn`, `spawnSync`, `fork`) during controlled offline
 * prebuild script execution.
 *
 * When `workspaceRoot` and `traceFile` are supplied, also records read/inspect
 * filesystem accesses (files and directories, including `recursive` flag) as
 * workspace-relative JSONL so per-step caching can compute exact input keys
 * without penalizing unrelated `src/` or CSS edits.
 *
 * Defense-in-depth only — never rely on this preload alone without container
 * or OS-level isolation.
 */
export function prebuildOfflinePreloadSource(
  options?: Readonly<{
    workspaceRoot?: string;
    traceFile?: string;
  }>,
): string {
  const traceBlock =
    options?.workspaceRoot && options?.traceFile
      ? `
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

const TRACE_ROOT = fs.realpathSync(${JSON.stringify(options.workspaceRoot)});
const TRACE_FILE = ${JSON.stringify(options.traceFile)};
const ORIG_APPEND = fs.appendFileSync.bind(fs);
const ORIG_MKDIR = fs.mkdirSync.bind(fs);
const TRACE_SEEN = new Set();
const TRACE_IGNORED_TOP = new Set(["node_modules", ".git", ".morph", ".astro", "dist"]);
let traceDirReady = false;

function toWorkspaceRelative(rawPath) {
  let str;
  if (typeof rawPath === "string") str = rawPath;
  else if (rawPath instanceof URL) {
    try { str = fileURLToPath(rawPath); } catch { return null; }
  } else if (Buffer.isBuffer(rawPath)) str = rawPath.toString("utf8");
  else return null;
  if (!str || str.includes("\\0")) return null;
  const resolved = nodePath.resolve(process.cwd(), str);
  let rel = nodePath.relative(TRACE_ROOT, resolved);
  if (!rel || rel === "." || rel === "..") return rel === "." ? "." : null;
  if (rel.startsWith(".." + nodePath.sep) || nodePath.isAbsolute(rel)) return null;
  rel = rel.split(nodePath.sep).join("/");
  const first = rel.split("/")[0];
  if (TRACE_IGNORED_TOP.has(first)) return null;
  return rel;
}

function recordTrace(kind, rawPath, recursive) {
  try {
    const rel = toWorkspaceRelative(rawPath);
    if (rel === null) return;
    if (rel === "." && kind !== "dir") return;
    const rec = Boolean(recursive);
    const key = kind + "\\0" + (rec ? "1" : "0") + "\\0" + rel;
    if (TRACE_SEEN.has(key)) return;
    TRACE_SEEN.add(key);
    if (!traceDirReady) {
      ORIG_MKDIR(nodePath.dirname(TRACE_FILE), { recursive: true });
      traceDirReady = true;
    }
    const entry = rec ? { kind, path: rel, recursive: true } : { kind, path: rel };
    ORIG_APPEND(TRACE_FILE, JSON.stringify(entry) + "\\n", "utf8");
  } catch {
    // Tracing must never break legitimate script execution.
  }
}

function isReadOpenFlags(flags) {
  if (flags === undefined || flags === null) return true;
  if (typeof flags === "string") return flags.includes("r") || flags.includes("+");
  if (typeof flags === "number") {
    const O_WRONLY = fs.constants.O_WRONLY ?? 1;
    const O_RDWR = fs.constants.O_RDWR ?? 2;
    return (flags & O_RDWR) !== 0 || (flags & O_WRONLY) === 0;
  }
  return true;
}

for (const name of ["readFile", "readFileSync", "createReadStream"]) {
  const orig = fs[name];
  if (typeof orig === "function") {
    fs[name] = function tracedFsFile(p, ...rest) {
      recordTrace("file", p, false);
      return orig.call(this, p, ...rest);
    };
  }
}
for (const name of ["readdir", "readdirSync", "opendir", "opendirSync"]) {
  const orig = fs[name];
  if (typeof orig === "function") {
    fs[name] = function tracedFsDir(p, ...rest) {
      const opts = rest[0];
      const recursive = Boolean(opts && typeof opts === "object" && opts.recursive === true);
      recordTrace("dir", p, recursive);
      return orig.call(this, p, ...rest);
    };
  }
}
for (const name of ["stat", "statSync", "lstat", "lstatSync", "access", "accessSync", "existsSync"]) {
  const orig = fs[name];
  if (typeof orig === "function") {
    fs[name] = function tracedFsStat(p, ...rest) {
      recordTrace("file", p, false);
      return orig.call(this, p, ...rest);
    };
  }
}
for (const name of ["open", "openSync"]) {
  const orig = fs[name];
  if (typeof orig === "function") {
    fs[name] = function tracedFsOpen(p, flags, ...rest) {
      if (isReadOpenFlags(flags)) recordTrace("file", p, false);
      return orig.call(this, p, flags, ...rest);
    };
  }
}
for (const name of ["readFile", "stat", "lstat", "access"]) {
  const orig = fsPromises[name];
  if (typeof orig === "function") {
    fsPromises[name] = function tracedFsPromisesFile(p, ...rest) {
      recordTrace("file", p, false);
      return orig.call(this, p, ...rest);
    };
  }
}
for (const name of ["readdir", "opendir"]) {
  const orig = fsPromises[name];
  if (typeof orig === "function") {
    fsPromises[name] = function tracedFsPromisesDir(p, ...rest) {
      const opts = rest[0];
      const recursive = Boolean(opts && typeof opts === "object" && opts.recursive === true);
      recordTrace("dir", p, recursive);
      return orig.call(this, p, ...rest);
    };
  }
}
const origFpOpen = fsPromises.open;
if (typeof origFpOpen === "function") {
  fsPromises.open = function tracedFsPromisesOpen(p, flags, ...rest) {
    if (isReadOpenFlags(flags)) recordTrace("file", p, false);
    return origFpOpen.call(this, p, flags, ...rest);
  };
}
`
      : "";
  return `import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import dgram from "node:dgram";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

function blockNetwork(api) {
  throw new Error(\`NATIVE_PREBUILD_NETWORK_BLOCKED: outbound network access (\${api}) is disabled during controlled prebuild execution.\`);
}

function blockChildProcess(api) {
  throw new Error(\`NATIVE_PREBUILD_SUBPROCESS_BLOCKED: child process spawning (\${api}) is disabled during controlled prebuild execution.\`);
}

globalThis.fetch = async function blockedFetch() {
  blockNetwork("fetch");
};
http.request = function blockedHttpRequest() {
  blockNetwork("http.request");
};
http.get = function blockedHttpGet() {
  blockNetwork("http.get");
};
https.request = function blockedHttpsRequest() {
  blockNetwork("https.request");
};
https.get = function blockedHttpsGet() {
  blockNetwork("https.get");
};
net.connect = function blockedNetConnect() {
  blockNetwork("net.connect");
};
net.createConnection = function blockedNetCreateConnection() {
  blockNetwork("net.createConnection");
};
tls.connect = function blockedTlsConnect() {
  blockNetwork("tls.connect");
};
dgram.createSocket = function blockedDgramCreateSocket() {
  blockNetwork("dgram.createSocket");
};
childProcess.exec = function blockedExec() {
  blockChildProcess("exec");
};
childProcess.execSync = function blockedExecSync() {
  blockChildProcess("execSync");
};
childProcess.execFile = function blockedExecFile() {
  blockChildProcess("execFile");
};
childProcess.execFileSync = function blockedExecFileSync() {
  blockChildProcess("execFileSync");
};
childProcess.spawn = function blockedSpawn() {
  blockChildProcess("spawn");
};
childProcess.spawnSync = function blockedSpawnSync() {
  blockChildProcess("spawnSync");
};
childProcess.fork = function blockedFork() {
  blockChildProcess("fork");
};${traceBlock}
syncBuiltinESMExports();
`;
}
