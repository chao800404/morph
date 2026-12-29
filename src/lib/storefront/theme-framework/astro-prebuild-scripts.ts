import { refuseNativeBuild, type NativeBuildRefusal } from "./cloudflare-native-build";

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
 * `scripts.predev` is reported strictly as diagnostic metadata — Morph does
 * NOT auto-run full asset generation scripts inside Live Preview on every
 * save or restart.
 */

export const ASTRO_PREBUILD_OFFLINE_PRELOAD_PATH =
  ".morph/prebuild-offline-preload.mjs";

const MAX_PREBUILD_STEPS = 8;
const SAFE_NODE_SCRIPT_STEP_RE = /^node (scripts\/[\w.-]+\.(?:mjs|cjs|js))$/;
const FORBIDDEN_SHELL_META_RE = /[|;`"'\n\r<>\\$()]|(?<!&)&(?!&)/;

export type AstroPrebuildPlan =
  | Readonly<{
      kind: "none";
      hasPredev: boolean;
      predevScript?: string;
    }>
  | Readonly<{
      kind: "scripts";
      scripts: readonly string[];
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
  const validated: string[] = [];
  const unsupported: string[] = [];

  for (const part of parts) {
    const check = validateSingleStep(part, filePaths);
    if (check.ok) {
      validated.push(check.scriptPath);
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

  return {
    kind: "scripts",
    scripts: validated,
    ...predevMeta,
  };
}

/**
 * Node `--import` preload source that blocks outbound network access (`fetch`,
 * `http`, `https`, `net.connect`, `tls.connect`, `dgram.createSocket`) and
 * child-process spawning (`child_process`: `exec`, `execSync`, `execFile`,
 * `execFileSync`, `spawn`, `spawnSync`, `fork`) during controlled offline
 * prebuild script execution.
 *
 * Defense-in-depth only — never rely on this preload alone without container
 * or OS-level isolation.
 */
export function prebuildOfflinePreloadSource(): string {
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
};
syncBuiltinESMExports();
`;
}
