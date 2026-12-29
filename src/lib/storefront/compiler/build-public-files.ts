/**
 * Which `public/` files a build only copied.
 *
 * A static file that nothing in the build looked at cannot have changed
 * anything but its own copy, so a later build whose only difference is that
 * file's bytes needs no compiler (service/theme-build-public-files.ts). That
 * nobody looked is read from the files themselves, not from the source: a
 * page may read a public file through any code it likes.
 *
 * Every file under `public/` gets an access time no read leaves in place
 * (`UNREAD_SECONDS`; Linux moves it on the first read, whoever reads). The
 * framework's own copy is the one read that must not count, so a hook in the
 * build's Node processes copies such a file without moving the time and
 * gives the copy the same mark. After the build, a file whose source and
 * copy both still carry it was read by nothing but that copy, before or
 * after it was made. A size taken in JavaScript counts as a read as well.
 *
 * Everything the hook does not know (another way to copy, another process, a
 * filesystem without access times) moves the time or drops the mark, and the
 * file is then an ordinary input: the next build runs in full.
 */
import type { CloudflareSandboxSession } from "./cloudflare-sandbox-vite-theme-build-runner";
import { inOwnShell } from "./sandbox-toolchain";
import type { ThemeBuildArtifactFile } from "./theme-build-runner.types";

const UNREAD_SECONDS = 1;
const HOOK_PATH = "/tmp/morph-build-public-files.cjs";
const TIMEOUT_MS = 60_000;

/** For the build command's NODE_OPTIONS, once `markPublicFiles` answered true. */
export const BUILD_PUBLIC_FILES_NODE_OPTION = `--require=${HOOK_PATH}`;

/**
 * Astro 7.5's own step after the build (`copyTimestamps` in its core/fs): it
 * compares each public file with its copy to give the copy the file's times.
 * The two are equal whatever the file holds, so its reads say nothing.
 */
const FRAMEWORK_COPY_STEP = String.raw`[\\/]astro[\\/]dist[\\/]core[\\/]fs[\\/]index\.js`;

export const BUILD_PUBLIC_FILES_HOOK = `"use strict";
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const UNREAD = ${UNREAD_SECONDS};
const { statSync, openSync, readSync, writeSync, fchmodSync, futimesSync, utimesSync, closeSync } = fs;
const { O_RDONLY, O_NOATIME, COPYFILE_FICLONE } = fs.constants;
const unread = (stats) => Boolean(stats) && Number(stats.atimeMs) === UNREAD * 1000 && stats.isFile();
const isUnread = (path) => { try { return unread(statSync(path)); } catch { return false; } };
const copyStep = () => /${FRAMEWORK_COPY_STEP.replaceAll("/", "\\/")}/.test(new Error().stack);
function copyUnread(from, to, mode) {
  if ((mode ?? 0) & ~COPYFILE_FICLONE) return false;
  let source, target;
  try {
    const stats = statSync(from);
    if (!unread(stats)) return false;
    source = openSync(from, O_RDONLY | O_NOATIME);
    target = openSync(to, "w", stats.mode);
    const buffer = Buffer.allocUnsafe(1 << 20);
    for (let read; (read = readSync(source, buffer, 0, buffer.length, null)) > 0; )
      for (let at = 0; at < read; ) at += writeSync(target, buffer, at, read - at);
    fchmodSync(target, stats.mode & 0o7777);
    futimesSync(target, UNREAD, Date.now() / 1000);
    return true;
  } catch {
    return false; // the real copy answers, with its own error
  } finally {
    if (source !== undefined) closeSync(source);
    if (target !== undefined) closeSync(target);
  }
}
const { copyFileSync, copyFile } = fs;
fs.copyFileSync = function (from, to, mode) {
  if (!copyUnread(from, to, mode)) copyFileSync(from, to, mode);
};
fs.copyFile = function (from, to, mode, callback) {
  const done = callback ?? mode;
  if (typeof done === "function" && copyUnread(from, to, callback ? mode : 0)) return void process.nextTick(done, null);
  return copyFile.apply(fs, arguments);
};
const { copyFile: copyFilePromise, open: openPromise } = fs.promises;
fs.promises.copyFile = async function (from, to, mode) {
  if (!copyUnread(from, to, mode)) await copyFilePromise(from, to, mode);
};
fs.promises.open = async function (path, flags, mode) {
  return (flags === undefined || flags === "r") && isUnread(path) && copyStep()
    ? openPromise(path, O_RDONLY | O_NOATIME)
    : openPromise(path, flags, mode);
};
function watched(path, stats) {
  if (!unread(stats)) return stats;
  for (const name of ["size", "blocks"]) {
    const value = stats[name];
    Object.defineProperty(stats, name, {
      configurable: true,
      enumerable: true,
      get() {
        if (!copyStep()) try { utimesSync(path, Date.now() / 1000, Number(stats.mtimeMs) / 1000); } catch {}
        return value;
      },
    });
  }
  return stats;
}
for (const name of ["statSync", "lstatSync"]) {
  const original = fs[name];
  fs[name] = Object.assign(function (path, options) { return watched(path, original(path, options)); }, original);
}
for (const name of ["stat", "lstat"]) {
  const original = fs[name];
  fs[name] = Object.assign(function (path, options, callback) {
    const done = callback ?? options;
    if (typeof done !== "function") return original.apply(fs, arguments);
    const wrapped = (error, stats) => done(error, error ? stats : watched(path, stats));
    return callback ? original(path, options, wrapped) : original(path, wrapped);
  }, original);
  const promised = fs.promises[name];
  fs.promises[name] = async function (path, options) { return watched(path, await promised(path, options)); };
}
// Giving a file another's times must not make one that was read look unread.
const seconds = (time) => (time instanceof Date ? time.getTime() / 1000 : Number(time));
const kept = (path, atime) => (seconds(atime) === UNREAD && !isUnread(path) ? Date.now() / 1000 : atime);
for (const name of ["utimesSync", "utimes"]) {
  const original = fs[name];
  fs[name] = function (path, atime, ...rest) { return original(path, kept(path, atime), ...rest); };
}
const { utimes: utimesPromise } = fs.promises;
fs.promises.utimes = async function (path, atime, mtime) { return utimesPromise(path, kept(path, atime), mtime); };
syncBuiltinESMExports();
`;

/**
 * Marks every file under the workspace's `public/` and writes the hook, or
 * ends non-zero where a read does not move an access time.
 *
 * Cloudflare's containers mount their disk `noatime`. The build has its
 * container to itself, so access times are turned on there, for the mount the
 * workspace is on. `atime` is named because mount(8) puts the options a mount
 * already has first, and `noatime` would win over `relatime` alone.
 */
export const markPublicFilesCommand = (root: string, hookPath = HOOK_PATH) =>
  inOwnShell(`set -e
mkdir -p ${root}/public
printf %s ${btoa(BUILD_PUBLIC_FILES_HOOK)} | base64 -d > ${hookPath}
probe=$(mktemp ${root}/public/.morph-probe-XXXXXX); trap 'rm -f "$probe"' EXIT
echo probe > "$probe"
reads_show() {
  touch -a -d @${UNREAD_SECONDS} "$probe"
  [ "$(stat -c %X "$probe")" = ${UNREAD_SECONDS} ] || return 1
  cat "$probe" > /dev/null
  [ "$(stat -c %X "$probe")" != ${UNREAD_SECONDS} ]
}
if ! reads_show; then
  timeout 5 mount -o remount,bind,atime,relatime "$(stat -c %m ${root})"
  reads_show
fi
rm -f "$probe"
find ${root}/public -type f -exec touch -a -d @${UNREAD_SECONDS} {} +`);

/** The workspace files that still carry the mark, NUL between paths. */
export const unreadFilesCommand = (root: string) =>
  inOwnShell(
    `cd ${root} && find . -name node_modules -prune -o -type f ! -newerat @${UNREAD_SECONDS} -newerat @0 -printf '%P\\0' | base64 -w0`,
  );

export function parseUnreadFiles(stdout: string): ReadonlySet<string> {
  const bytes = Uint8Array.from(atob(stdout.trim()), (char) =>
    char.charCodeAt(0),
  );
  return new Set(new TextDecoder().decode(bytes).split("\0").filter(Boolean));
}

async function run(
  sandbox: CloudflareSandboxSession,
  command: string,
): Promise<string | null> {
  try {
    const ran = await sandbox.exec(command, {
      timeout: TIMEOUT_MS,
      timeoutMs: TIMEOUT_MS,
    });
    return (ran.success ?? ran.exitCode === 0) ? (ran.stdout ?? "") : null;
  } catch {
    return null;
  }
}

/** False where the record cannot be kept; the build is what it was without one. */
export async function markPublicFiles(
  sandbox: CloudflareSandboxSession,
  root: string,
): Promise<boolean> {
  return (await run(sandbox, markPublicFilesCommand(root))) !== null;
}

/** Before anything else reads the workspace: the output listing hashes every file. */
export async function readUnreadFiles(
  sandbox: CloudflareSandboxSession,
  root: string,
): Promise<ReadonlySet<string>> {
  const listed = await run(sandbox, unreadFilesCommand(root));
  try {
    return listed === null ? new Set() : parseUnreadFiles(listed);
  } catch {
    return new Set();
  }
}

/**
 * The artifact directories a build copies `public/` into: the one its Worker
 * serves, and the one of its preview page where it builds one of its own.
 */
export function publicCopyDirectories(
  runtime:
    | Readonly<{ clientAssetsDirectory?: unknown; previewEntry?: unknown }>
    | null
    | undefined,
): string[] {
  const { clientAssetsDirectory, previewEntry } = runtime ?? {};
  return [
    clientAssetsDirectory,
    typeof previewEntry === "string"
      ? previewEntry.split("/").slice(0, -1).join("/")
      : undefined,
  ].filter((path): path is string => typeof path === "string" && path !== "");
}

/** The `public/` file an artifact is the copy of, by its path. */
export function publicSourcePath(
  artifactPath: string,
  copyDirectories: readonly string[],
): string | null {
  const directory = copyDirectories.find((path) =>
    artifactPath.startsWith(`${path}/`),
  );
  return directory === undefined
    ? null
    : `public/${artifactPath.slice(directory.length + 1)}`;
}

/**
 * Names on each artifact whether it is the untouched copy of the binary
 * `public/` file at its own path. Bytes that also reached another place in
 * the artifact are no longer only that file's, so none of them is named.
 */
export function withPublicCopies(
  artifacts: readonly ThemeBuildArtifactFile[],
  options: Readonly<{
    unread: ReadonlySet<string>;
    /** Where in the workspace each artifact was written. */
    outputPath(artifact: ThemeBuildArtifactFile): string | undefined;
    copyDirectories: readonly string[];
    binaryFiles: ReadonlyArray<
      Readonly<{ path: string; digest: string; sizeBytes: number }>
    >;
  }>,
): ThemeBuildArtifactFile[] {
  const sources = new Map(options.binaryFiles.map((file) => [file.path, file]));
  const copied = artifacts.map((artifact) => {
    const path = publicSourcePath(artifact.path, options.copyDirectories);
    const source = path === null ? undefined : sources.get(path);
    const output = options.outputPath(artifact);
    return (
      source !== undefined &&
      output !== undefined &&
      source.digest === artifact.sha256 &&
      source.sizeBytes === artifact.size &&
      options.unread.has(source.path) &&
      options.unread.has(output)
    );
  });
  const elsewhere = new Set(
    artifacts.flatMap((artifact, index) =>
      copied[index] ? [] : [artifact.sha256],
    ),
  );
  return artifacts.map((artifact, index) =>
    copied[index] && !elsewhere.has(artifact.sha256)
      ? { ...artifact, publicCopy: true as const }
      : artifact,
  );
}

/** Hashed output names can retain an incorrect extension. A verified MIME
 * follows the bytes only for identical copies at raster destinations. */
export function rasterOutputMime(
  files: readonly { digest: string; mimeType: string }[] | undefined,
  byPath: (path:string) => string,
) {
  const types = new Map<string,string>();
  for (const file of files ?? []) {
    if (/^image\/(jpeg|png|webp|gif)$/.test(file.mimeType)) types.set(file.digest,file.mimeType);
  }
  return (path:string,digest:string) =>
    (/\.(png|jpe?g|webp|gif|avif)$/i.test(path) ? types.get(digest) : undefined) ?? byPath(path);
}
