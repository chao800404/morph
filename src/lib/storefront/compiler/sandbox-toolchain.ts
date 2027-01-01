import { isContainerStartFailure } from "./container-start-failure";
import { runWithConcurrency } from "./run-with-concurrency";
import type { SandboxPullRequest } from "./sandbox-file-pull";
import {
  shortToolchainId,
  type ThemeToolchain,
} from "../theme-framework/theme-toolchains";
import {
  SANDBOX_WRITE_PART_BYTES,
  writeSandboxWorkspaceFile,
} from "./sandbox-file-writer";
import {
  THEME_BUILD_DEADLINE_EXCEEDED,
  THEME_BUILD_DEADLINE_MS,
  ThemeBuildDeadlineError,
  themeBuildDeadline,
  themeBuildDeadlineMessage,
  type ThemeBuildDeadline,
} from "./theme-build-deadline";
import {
  THEME_BUILD_DEPENDENCY_ROOT,
  THEME_DEPENDENCY_ROOT,
  THEME_DEPS_INTEGRITY_MISMATCH,
  THEME_DEPS_NOT_INSTALLED,
  keepsPackageManager,
  themeRootScriptRuns,
} from "./theme-dependency-install";
import { relockCommand, type ThemePackageManager } from "./theme-package-manager";

/** The one session capability this needs, as both build and preview sessions have it. */
export type SandboxToolchainSession = {
  exec(
    command: string,
    options?: { cwd?: string; timeout?: number; timeoutMs?: number },
  ): Promise<{
    success?: boolean;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
  }>;
};

/**
 * Where a Theme's own dependencies are installed: one function here,
 * `installThemeDependencies`, beside the link step below. Nothing else in
 * src/lib or src/server runs a package manager's install
 * (sandbox-install-isolation.test.ts names this file and function as the
 * only home).
 *
 * Its contract (owner decision, 2026-12-15: a Theme's own packages are
 * trusted like its source, as on any build platform):
 *
 * - a frozen lockfile: `npm ci`, so what is installed is what the Theme's
 *   `package-lock.json` names, never what a range resolves to that day; Core
 *   has refused a missing or out-of-sync lockfile before this runs
 *   (theme-dependency-install.ts);
 * - lifecycle scripts run: packages' own install scripts during the install,
 *   and the Theme's root scripts afterwards in its workspace
 *   (`runThemeRootInstallScripts`), each once per run, and again on every
 *   build pass and every preview start, so they must be idempotent;
 * - no platform credential in the environment the install runs in: every
 *   command here gets `themeInstallEnvironment()`, a fixed list, and the
 *   container it runs in is a build container, which is never a deployment
 *   container (the only one a Cloudflare token is handed to;
 *   sandbox-wrangler-theme-worker-deployer.ts);
 * - no package manager configuration from the Theme (`.npmrc`, `.yarnrc*`,
 *   `pnpm-workspace.yaml`, `.pnpmfile.*`): those never reach a workspace
 *   (`isPackageManagerConfigPath`, theme-workspace-path.ts), and the user and
 *   global npm configuration are pointed at nothing;
 * - one installed set per `installKey`, installed outside the workspace and
 *   kept as an archive, so a Live Preview, which has no network, restores the
 *   set the build side produced and never installs;
 * - a build succeeds only on a set whose archive is stored: where the store
 *   fails, the build fails (`THEME_DEPS_ARCHIVE_FAILED`), so what is
 *   published is what the next preview or build restores. The build may run
 *   while the archive is being stored (`openSecondReader`), never end before.
 */
export const THEME_INSTALL_ENVIRONMENT_KEYS = [
  "ASTRO_TELEMETRY_DISABLED",
  "CI",
  "CLOUDFLARE_CF_FETCH_ENABLED",
  "HOME",
  "NPM_CONFIG_AUDIT",
  "NPM_CONFIG_CACHE",
  "NPM_CONFIG_FUND",
  "NPM_CONFIG_GLOBALCONFIG",
  "NPM_CONFIG_UPDATE_NOTIFIER",
  "NPM_CONFIG_USERCONFIG",
  "WRANGLER_SEND_METRICS",
] as const;

/** The whole environment an install or a root script is given. */
export function themeInstallEnvironment(
  root: string,
): Record<(typeof THEME_INSTALL_ENVIRONMENT_KEYS)[number], string> {
  return {
    // The tools' own reports and lookups, not anything the site asked for.
    ASTRO_TELEMETRY_DISABLED: "1",
    CI: "true",
    CLOUDFLARE_CF_FETCH_ENABLED: "false",
    HOME: `${root}/.home`,
    NPM_CONFIG_AUDIT: "false",
    NPM_CONFIG_CACHE: `${root}/.npm-cache`,
    NPM_CONFIG_FUND: "false",
    // npm refuses one file as both; a path that does not exist reads as empty.
    NPM_CONFIG_GLOBALCONFIG: "/nonexistent/morph-no-global-npmrc",
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
    NPM_CONFIG_USERCONFIG: "/dev/null",
    WRANGLER_SEND_METRICS: "false",
  };
}

/**
 * One part of an archive, as the store holds it: the most one `writeFile`
 * carries (sandbox-file-writer.ts), because a restore writes each part into
 * the container in one call. One number, there.
 */
export const THEME_DEPENDENCY_ARCHIVE_PART_BYTES = SANDBOX_WRITE_PART_BYTES;
/** At most 1200 MiB of archive; each part is one read and one write. */
const MAX_ARCHIVE_PARTS = 400;

/**
 * Parts read out of the container and stored at once. Each is held whole
 * (`THEME_DEPENDENCY_ARCHIVE_PART_BYTES`) in an isolate of 128 MB.
 */
const ARCHIVE_PART_STORE_CONCURRENCY = 4;
/**
 * How long `npm ci` may run before it is taken for hung. A real site's
 * install took about 5 minutes in a local container (2026-12-17 trial: git
 * dependencies with their own nested installs); a cloud container is
 * slower. One number, pinned in sandbox-build-timeouts.test.ts.
 */
export const THEME_DEPENDENCY_INSTALL_TIMEOUT_MS = 1_200_000;
const INSTALL_TIMEOUT_MS = THEME_DEPENDENCY_INSTALL_TIMEOUT_MS;
/** Packing, unpacking or checking an archive in the container. */
export const THEME_DEPENDENCY_ARCHIVE_TIMEOUT_MS = 300_000;
const ARCHIVE_TIMEOUT_MS = THEME_DEPENDENCY_ARCHIVE_TIMEOUT_MS;
/**
 * One `npm run` of a Theme's own root script (several events where npm
 * groups them). A real site's `postinstall` took about 12 s
 * (2026-12-17 trial); a `prepare` that compiles takes longer.
 */
export const THEME_ROOT_SCRIPT_TIMEOUT_MS = 300_000;
const ROOT_SCRIPT_TIMEOUT_MS = THEME_ROOT_SCRIPT_TIMEOUT_MS;
export const THEME_DEPENDENCY_INSTALLED_MARKER = ".morph-installed";
const INSTALLED_MARKER = THEME_DEPENDENCY_INSTALLED_MARKER;

/**
 * What a build must have left to store a restored archive again (packing and
 * uploading the largest set measured, and the build itself after it).
 */
const RESTORE_AS_ZSTD_ROOM_MS = 8 * 60_000;
/** The whole time storing it again may take, and packing it, of that. */
const RESTORE_AS_ZSTD_LIMIT_MS = 4 * 60_000;
const RESTORE_AS_ZSTD_PACK_LIMIT_S = 120;

export type ThemeDependencyArchiveManifest = Readonly<{
  /**
   * How the tar of `node_modules` is compressed: 1 gzip, 2 zstd. Archives
   * are stored as zstd, which one CPU unpacks in less than half the time. A
   * Morph from before format 2 refuses such a manifest as one it cannot use,
   * and its next build installs and stores its own.
   */
  format: 1 | 2;
  installKey: string;
  /** SHA-256 of the whole archive, compressed. */
  sha256: string;
  sizeBytes: number;
  parts: readonly Readonly<{ sha256: string; sizeBytes: number }>[];
  /**
   * The store attempt whose parts these are (`archiveThemeDependencies`):
   * each attempt writes its parts under its own id, so the manifest names
   * the parts it was written for and no other writer's. Absent in an
   * archive stored before 2026-12-17, whose parts lie directly under the
   * key.
   */
  attempt?: string;
}>;

/**
 * Where installed sets are kept between containers, by `installKey`.
 *
 * Two builds of one lockfile can store at the same time, and their archives
 * are not the same bytes (tar records times; a package's script writes what
 * it likes). So nothing two writers write shares a key but the manifest,
 * and the manifest is written once:
 *
 * - `writePart` puts a part under the attempt's own id;
 * - `writeManifest` writes only where no manifest is stored, and answers
 *   the manifest that stands: the one given, or the earlier writer's. It is
 *   written last, so a set with one is whole.
 *
 * A manifest that fails its check (unreadable, a part missing or not the
 * part it records) is not left to fail every build of its lockfile: a build
 * installs again and replaces that manifest, named by its etag, so a
 * manifest another build has replaced in the meantime is never written over.
 */
export type ThemeDependencyArchiveStore = {
  /**
   * The manifest stored for the key, with the store's version of it; null
   * where none is stored. A stored manifest that cannot be read as one is
   * answered with `manifest: null`: it is there, and can be replaced.
   */
  readManifest(installKey: string): Promise<ThemeDependencyStoredManifest | null>;
  /** `attempt` as the manifest names it; none for an archive stored before attempts. */
  readPart(
    installKey: string,
    index: number,
    attempt?: string,
  ): Promise<Uint8Array | null>;
  /** The key `readPart` reads, for a container that reads the part itself. */
  partKey?(installKey: string, index: number, attempt?: string): string;
  writePart(
    installKey: string,
    attempt: string,
    index: number,
    bytes: Uint8Array,
  ): Promise<void>;
  /**
   * Writes the manifest where none is stored, or, given `replace`, where
   * the stored one is still the version with that etag: a manifest that
   * failed its check, replaced by whoever checked it. Answers what stands
   * afterwards, the manifest given or another writer's.
   */
  writeManifest(
    installKey: string,
    manifest: ThemeDependencyArchiveManifest,
    replace?: Readonly<{ etag: string }>,
  ): Promise<ThemeDependencyStoredManifest>;
  /** Whether someone says now that they are installing this key. */
  isInstalling?(installKey: string): Promise<boolean>;
  /**
   * Says that `owner` is installing this key now; said again, that it still
   * is. False while another says so. What is said lapses by itself
   * (`THEME_INSTALL_CLAIM_TTL_MS`), so an installer that died holds nobody
   * up for long. It only saves work: what makes one archive stand is
   * `writeManifest`.
   *
   * One that `yields` is taken over by any that does not: an install nobody
   * waits for gives way to a build, which has the set sooner by installing it
   * than by waiting for it to be installed, stored and read back.
   */
  claimInstall?(
    installKey: string,
    owner: string,
    yields?: boolean,
  ): Promise<boolean>;
  /** Takes back what `owner` said; what another said since stands. */
  releaseInstall?(installKey: string, owner: string): Promise<void>;
};

/** How long an install is taken to be running after it last said so. */
export const THEME_INSTALL_CLAIM_TTL_MS = 60_000;
const INSTALL_CLAIM_RENEWAL_MS = 20_000;
const INSTALL_WAIT_STEP_MS = 2_000;
/** How long a build waits for another install of its lockfile at most. */
const INSTALL_WAIT_LIMIT_MS = 240_000;

export type ThemeInstallClaim = Readonly<{
  release(): Promise<void>;
  /** Whether it still stands: false once a build took a yielding one over. */
  stands(): Promise<boolean>;
  /** Yields no more from here on; false where it was taken over already. */
  keep(): Promise<boolean>;
}>;

/**
 * Claims the install of a key and keeps saying so until released; null while
 * another is at it. A store that cannot be asked claims nothing and stops
 * nobody.
 */
export async function claimThemeInstall(
  store: ThemeDependencyArchiveStore,
  installKey: string,
  options: Readonly<{ yields?: boolean }> = {},
): Promise<ThemeInstallClaim | null> {
  const owner = crypto.randomUUID();
  let yields = options.yields === true;
  const claimed = await store
    .claimInstall?.(installKey, owner, yields)
    .catch(() => undefined);
  if (claimed === false) return null;
  if (!claimed) {
    return {
      release: async () => undefined,
      stands: async () => true,
      keep: async () => true,
    };
  }
  // Only an answer ends it: a store that cannot be asked now said nothing.
  const stands = async () =>
    (await store
      .claimInstall?.(installKey, owner, yields)
      .catch(() => undefined)) !== false;
  const renewal = setInterval(() => void stands(), INSTALL_CLAIM_RENEWAL_MS);
  return {
    async release() {
      clearInterval(renewal);
      await store.releaseInstall?.(installKey, owner).catch(() => undefined);
    },
    stands,
    keep() {
      yields = false;
      return stands();
    },
  };
}

/** What an install answers when a build took its claim over (`keep`). */
export const THEME_DEPS_INSTALL_TAKEN_OVER = "THEME_DEPS_INSTALL_TAKEN_OVER";
class ThemeInstallTakenOverError extends Error {}

/** A manifest as the store holds it; `manifest` null when it cannot be read as one. */
export type ThemeDependencyStoredManifest = Readonly<{
  etag: string;
  manifest: ThemeDependencyArchiveManifest | null;
}>;

/** An attempt id as `archiveThemeDependencies` makes it: a UUID. */
export const THEME_DEPENDENCY_ARCHIVE_ATTEMPT = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export type SandboxDependencySession = SandboxToolchainSession & {
  exec(
    command: string,
    options?: {
      cwd?: string;
      timeout?: number;
      timeoutMs?: number;
      env?: Record<string, string>;
    },
  ): Promise<{
    success?: boolean;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
  }>;
  writeFile(
    path: string,
    content: string,
    options?: { encoding?: string },
  ): Promise<unknown>;
  readFile(
    path: string,
    options?: { encoding?: string } | "utf8" | "binary",
  ): Promise<unknown>;
};

export type ThemeDependencyInstallResult =
  | Readonly<{
      ok: true;
      source: "container" | "archive" | "installed";
      /** The archive of what was installed, where it is still being stored. */
      archive?: ThemeDependencyArchiveInProgress;
    }>
  | Readonly<{ ok: false; code: string; message: string }>;

/**
 * An archive packed, and its digests taken, before the install answered, and
 * stored from there on. Whoever is given one must wait for `settled` before
 * the container goes: a read of a destroyed container starts it again.
 */
export type ThemeDependencyArchiveInProgress = Readonly<{
  /** How it ended; it never rejects. */
  settled: Promise<ThemeDependencyArchiveOutcome>;
  /** Stores no further part and no manifest; `settled` answers soon after. */
  abandon(): void;
}>;

export type ThemeDependencyArchiveOutcome =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; superseded?: undefined; code: string; message: string }>
  /**
   * Another build of the same lockfile stored its archive first. That one is
   * what later containers restore, and this container holds another set.
   */
  | Readonly<{ ok: false; superseded: true }>;

/** Reads the container's files; see `openSecondReader`. */
export type SandboxFileReader = {
  readFile(path: string, options?: { encoding?: "none" }): Promise<unknown>;
};

/**
 * A successful or failed dependency preparation's own account of where its
 * wall time went. Cumulative read/write times may overlap and must not be
 * added to elapsed phases; `totalMs`, `restoreMs` and the other `*Ms` fields
 * are elapsed phases.
 */
export type ThemeDependencyInstallTimings = Readonly<{
  installKey: string;
  install: boolean;
  ok: boolean;
  source: "container" | "archive" | "installed" | null;
  code?: string;
  totalMs: number;
  preparedMs: number;
  manifestLookupMs: number;
  /** Spent waiting for another install of the same lockfile. */
  waitedMs: number;
  restoreCalls: number;
  restoreParts: number;
  restoreMs: number;
  restoreClearMs: number;
  restoreReadCumulativeMs: number;
  restoreWriteCumulativeMs: number;
  restoreUnpackMs: number;
  npmInstallMs: number;
  archiveStoreMs: number;
  linkMs: number;
}>;

type MutableDependencyInstallTimings = {
  -readonly [K in keyof ThemeDependencyInstallTimings]: ThemeDependencyInstallTimings[K];
};

/** Where an installed set holds the manager that installed it. */
const KEPT_MANAGER = "node_modules/.morph-manager";

type DependencySet = Readonly<{
  installKey: string;
  root: string;
  installManifest: string;
  lockfile: string;
  /** Whose lockfile `lockfile` is, and who installs it; npm where unsaid. */
  manager?: ThemePackageManager;
  /** Flags the Theme's `.npmrc` asked for, already held to Morph's list. */
  npmFlags?: readonly string[];
  /** A toolchain directory to fill missing packages in from, if any. */
  supplyFrom?: string | null;
  /** The Theme's own root scripts, which may call the manager by its name. */
  rootScripts?: readonly string[];
}>;

export type ThemeDependencyInstallOptions = Readonly<{
  /** Whether this container may install from the network at all. */
  install: boolean;
  store?: ThemeDependencyArchiveStore;
  addLog: (level: "info" | "warn" | "error", message: string) => void;
  /** False when the caller links the workspace itself (a Live Preview). */
  link?: boolean;
  /**
   * Has the container read the archive itself and unpack it into `directory`,
   * every digest checked. False where it could not: the parts are written.
   */
  pullArchive?: (
    archive: NonNullable<SandboxPullRequest["archive"]>,
  ) => Promise<boolean>;
  /**
   * Awaited before `npm ci`, the first point where packages' own scripts run.
   * Throwing stops the install.
   */
  beforeInstall?: () => Promise<void>;
  /**
   * Opens a second way to read this container's files, one that answers while
   * a command runs in the session (which answers nothing until it ends). With
   * it a set just installed is packed here and stored after the answer, under
   * `archive` of the result. Without it, or where it cannot be opened, the
   * archive is stored first.
   */
  openSecondReader?: () => Promise<SandboxFileReader>;
  /**
   * The caller's own claim on this install (`claimThemeInstall`), which it
   * releases itself. Without one the install claims the key where nothing is
   * stored for it, or waits for whoever has.
   */
  claim?: ThemeInstallClaim;
  /**
   * Whether the build is still to be made; asked while it waits for another
   * install, when nothing runs here that a cancel would end.
   */
  stillRunning?: () => Promise<boolean>;
  /** Receives the measured source and phases once, including on refusal. */
  onTimings?: (timings: ThemeDependencyInstallTimings) => void;
  /**
   * The deadline of the build this install is part of
   * (theme-build-deadline.ts): each command gets the lesser of its own
   * timeout and what is left, and running out is refused under
   * `THEME_BUILD_DEADLINE_EXCEEDED`.
   */
  deadline?: ThemeBuildDeadline;
}>;

const succeeded = (result: { success?: boolean; exitCode?: number }) =>
  result.success ?? result.exitCode === 0;

const tail = (text: string, lines = 30) =>
  text.trim().split("\n").slice(-lines).join("\n");

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer,
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function readSandboxBytes(
  session: {
    readFile(path: string, options?: { encoding?: "none" }): Promise<unknown>;
  },
  path: string,
): Promise<Uint8Array> {
  const read = await session.readFile(path, { encoding: "none" });
  const raw =
    read && typeof read === "object" && "content" in read
      ? (read as { content: unknown }).content
      : read;
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (raw && typeof (raw as ReadableStream).getReader === "function") {
    return new Uint8Array(await new Response(raw as ReadableStream).arrayBuffer());
  }
  throw new Error(`THEME_DEPS_ARCHIVE_UNREADABLE: ${path} was not read as bytes.`);
}

const partName = (index: number) => `part-${String(index).padStart(5, "0")}`;

/**
 * A command that sets shell options, changes directory or exits, kept to a
 * shell of its own.
 *
 * The Sandbox SDK writes each command into the session's one long-lived
 * shell. `set -e` there stays on for every later command, so the next one
 * that fails ends the shell and the session with it; `exit` ends it at once;
 * `cd` and `export` move every later command. A build's first prerender pass
 * fails by design (it finds what content the pages read), and after an
 * archive was packed with `set -e` that failure ended the build's session:
 * every Theme that installs its own packages and prerenders a page reading
 * content failed with "shell exited" (2026-12-16). In a subshell all of it
 * ends with the command, whose status is the subshell's.
 */
export const inOwnShell = (command: string) => `( ${command} )`;

/**
 * Takes the lock on putting a set in place, in the current directory. The
 * starts of one preview share a container and this root. It is the kernel's
 * (`flock`, through perl, as macOS has no command for it), held through the
 * shell's descriptor 9, so it goes with the shell however that ends and no
 * age is ever judged. For `inOwnShell`.
 */
const PUBLISH_LOCK = `exec 9>>.publish-lock && perl -MFcntl=:flock -e 'flock(STDIN, LOCK_EX) or die "flock: $!"' <&9`;

/**
 * Puts the complete set at `${directory}/node_modules` in place in the
 * current directory and records it, unless the set `record` prints is there
 * already; then removes `directory`. For `inOwnShell`.
 *
 * Nothing in place is touched before the new set is seen to be there. The
 * marker is gone before the old set leaves and is written after the new one
 * stands, so an interruption leaves at worst no set and no marker. The old
 * set is moved aside, and deleted once the lock is free.
 */
const publishInstalledSet = (directory: string, record: string) =>
  [
    `${PUBLISH_LOCK} || exit 1`,
    `if [ -d node_modules ] && [ "$(cat ${INSTALLED_MARKER} 2>/dev/null)" = "$(${record})" ]; then :; else test -d ${directory}/node_modules && rm -f ${INSTALLED_MARKER} && { [ ! -e node_modules ] || mv node_modules ${directory}/replaced; } && mv ${directory}/node_modules node_modules && ${record} > ${INSTALLED_MARKER} || exit 1; fi`,
    "exec 9>&-",
    `rm -rf ${directory} || :`,
  ].join("; ");

/**
 * Removes a restore's own directory. Its name goes first, under the lock: a
 * publish still running after its call timed out then finds no set to move,
 * never one that is being deleted.
 */
const discardRestoreCommand = (directory: string) =>
  inOwnShell(
    `if [ -e ${directory} ]; then ${PUBLISH_LOCK} && mv ${directory} ${directory}.gone; exec 9>&-; rm -rf ${directory}.gone; fi`,
  );

/** stdin to stdout through one of Node's zstd streams; the image has no `zstd`. */
const zstdFilter = (stream: "createZstdCompress" | "createZstdDecompress") =>
  `node -e 'require("node:stream").pipeline(process.stdin, require("node:zlib").${stream}(), process.stdout, (error) => { if (error) { console.error(error.message); process.exit(1); } })'`;

/** Unpacks `.archive` into the current directory. For a shell with `set -e`. */
const unpackArchive = (format: ThemeDependencyArchiveManifest["format"]) =>
  format === 1
    ? "tar -xzf .archive"
    : `{ ${zstdFilter("createZstdDecompress")} < .archive || : > .archive-failed; } | { tar -xf - && cat > /dev/null; }; test ! -e .archive-failed`;

/**
 * Packs `node_modules` of the current directory into `.parts/part-NNNNN`,
 * and prints the archive's SHA-256, its size, then each part's SHA-256 and
 * size.
 *
 * tar writes into split, so the whole archive is never a file: beside the
 * installed set the disk holds the parts only, not the parts and the archive
 * they were cut from (321 MB less at the peak of the largest install
 * measured, 2026-12-16). The digest and the size are read back from the
 * parts, which are what a restore joins. A pipeline answers with its last
 * command's status, so a tar that fails leaves a flag the next command reads;
 * nothing is printed and no part is left. In a shell of its own
 * (`inOwnShell`): its `set -e` and `exit` are not the session's.
 */
export function packThemeDependencyArchiveCommand(
  partBytes: number = THEME_DEPENDENCY_ARCHIVE_PART_BYTES,
): string {
  return inOwnShell([
    "set -e",
    "rm -rf .parts .archive-failed",
    "mkdir .parts",
    `{ tar -cf - node_modules || : > .archive-failed; } | { ${zstdFilter("createZstdCompress")} || : > .archive-failed; } | split -b ${partBytes} -d -a 5 - .parts/part-`,
    "if [ -e .archive-failed ]; then rm -rf .parts .archive-failed; echo 'tar could not pack node_modules' >&2; exit 1; fi",
    "cat .parts/part-* | sha256sum | cut -d' ' -f1",
    "cat .parts/part-* | wc -c",
    `for part in .parts/part-*; do echo "$(sha256sum "$part" | cut -d' ' -f1) $(stat -c %s "$part")"; done`,
  ].join("; "));
}

/**
 * Makes the installed set of `set.installKey` present at `set.root` in this
 * container, and links the workspace to it.
 *
 * In order: a set this container already holds; the stored archive, checked
 * against its manifest part by part and as a whole; and, only where
 * `install` allows it (a build container, which has a network and no
 * credential), an install from the lockfile, archived afterwards for every
 * later container. A Live Preview passes `install: false`: without an
 * archive it is refused, and nothing is fetched.
 *
 * Where it installs and is given a store, it answers ok only with the
 * archive stored, and on the set that archive unpacks to (lead decision,
 * 2026-12-17). A build on packages no archive records could publish what no
 * later container can restore. So:
 *
 * - an install is recorded in the container after its manifest is written,
 *   together with the digest of the archive the set is;
 * - where another build's manifest was stored first, that archive stands:
 *   this container's set is replaced by it, digests checked, rather than
 *   the build failing or running on bytes the store does not hold;
 * - a set the container already holds is used as it is only when it was
 *   recorded against the archive now stored. With none stored it is
 *   archived; held against another archive, or none, it is replaced by the
 *   stored one;
 * - a stored archive that fails its check is replaced: the build installs
 *   again and writes its manifest over the one it checked (by etag). If
 *   another build replaced it first, that one is checked, once. A Live
 *   Preview replaces nothing and is refused.
 *
 * The store failing (a read or a write) is `THEME_DEPS_ARCHIVE_FAILED`, and
 * a command that runs out of the build's deadline is
 * `THEME_BUILD_DEADLINE_EXCEEDED`: both are answers, never exceptions.
 */
export async function installThemeDependencies(
  session: SandboxDependencySession,
  set: DependencySet,
  options: ThemeDependencyInstallOptions,
): Promise<ThemeDependencyInstallResult> {
  const metrics: MutableDependencyInstallTimings = {
    installKey: set.installKey,
    install: options.install,
    ok: false,
    source: null,
    totalMs: 0,
    preparedMs: 0,
    manifestLookupMs: 0,
    waitedMs: 0,
    restoreCalls: 0,
    restoreParts: 0,
    restoreMs: 0,
    restoreClearMs: 0,
    restoreReadCumulativeMs: 0,
    restoreWriteCumulativeMs: 0,
    restoreUnpackMs: 0,
    npmInstallMs: 0,
    archiveStoreMs: 0,
    linkMs: 0,
  };
  const startedAt = Date.now();
  const turn: InstallTurn = { claim: null };
  try {
    let result: ThemeDependencyInstallResult;
    try {
      result = await installWithinDeadline(session, set, options, metrics, turn);
    } catch (error) {
      if (!(error instanceof ThemeBuildDeadlineError)) throw error;
      const message = themeBuildDeadlineMessage(THEME_BUILD_DEADLINE_MS);
      options.addLog("error", message);
      result = { ok: false, code: THEME_BUILD_DEADLINE_EXCEEDED, message };
    }
    metrics.ok = result.ok;
    metrics.source = result.ok ? result.source : null;
    if (!result.ok) metrics.code = result.code;
    if (result.ok && result.archive && turn.claim) {
      // Held until the archive is stored: that is what others wait for.
      const { claim } = turn;
      const { archive } = result;
      turn.claim = null;
      const settled = archive.settled.finally(() => claim.release());
      return { ...result, archive: { ...archive, settled } };
    }
    return result;
  } finally {
    await turn.claim?.release();
    metrics.totalMs = Date.now() - startedAt;
    options.onTimings?.(metrics);
  }
}

/** What a failed install of pnpm, Yarn or Bun says, in Morph's words. */
function managerInstallFailure(
  { name, version, lockfilePath }: ThemePackageManager,
  output: string,
): Readonly<{ code: string; detail: string; lines: number }> {
  if (
    /ERR_PNPM_(?:OUTDATED_LOCKFILE|LOCKFILE_CONFIG_MISMATCH|NO_LOCKFILE)|Your lockfile needs to be updated|YN0028|lockfile had changes, but lockfile is frozen/.test(
      output,
    )
  ) {
    return {
      code: "THEME_DEPS_LOCKFILE_OUT_OF_SYNC",
      detail: `package.json and ${lockfilePath} are out of sync, by ${name}'s own check (${name} ${version}). Write the lockfile again: ${relockCommand[name]}; then save both files together. If the project is installed with another version of ${name}, name it in package.json's "packageManager".`,
      lines: 15,
    };
  }
  if (/ERR_PNPM_IGNORED_BUILDS/.test(output)) {
    return {
      code: "THEME_DEPS_INSTALL_FAILED",
      detail: `pnpm ${version} asks which packages may run their install scripts before it installs. Answer it in the project (\`pnpm approve-builds\`) and save pnpm-workspace.yaml.`,
      lines: 15,
    };
  }
  return {
    code: "THEME_DEPS_INSTALL_FAILED",
    detail: `${name} ${version} could not install the Theme's ${lockfilePath}:`,
    lines: 30,
  };
}

/** What an install claimed itself, for `installThemeDependencies` to release. */
type InstallTurn = { claim: ThemeInstallClaim | null };

async function installWithinDeadline(
  session: SandboxDependencySession,
  set: DependencySet,
  options: ThemeDependencyInstallOptions,
  metrics: MutableDependencyInstallTimings,
  turn: InstallTurn,
): Promise<ThemeDependencyInstallResult> {
  const { root, installKey } = set;
  const keyedRoot = `${THEME_DEPENDENCY_ROOT}/${installKey}`;
  // The one directory every build uses is a build's only: the starts of a
  // Live Preview share a container, and one may still run on another set.
  const buildRoot = root === THEME_BUILD_DEPENDENCY_ROOT && options.install;
  if (!/^[0-9a-f]{64}$/.test(installKey) || (root !== keyedRoot && !buildRoot)) {
    return {
      ok: false,
      code: "THEME_DEPS_ROOT_INVALID",
      message: `THEME_DEPS_ROOT_INVALID: ${root} is not a dependency directory Morph made.`,
    };
  }
  const env = themeInstallEnvironment(root);
  const deadline = options.deadline;
  // Every command: its own timeout or what is left of the build, and one
  // that failed as the build's time ran out is the deadline's failure.
  const run = async (command: string, timeoutMs: number, cwd = root) => {
    const bounded = deadline ? deadline.bound(timeoutMs) : timeoutMs;
    try {
      const result = await session.exec(command, { cwd, timeout: bounded, timeoutMs: bounded, env });
      if (!succeeded(result) && deadline?.exceeded()) {
        throw new ThemeBuildDeadlineError();
      }
      return result;
    } catch (error) {
      if (deadline?.exceeded()) throw new ThemeBuildDeadlineError();
      throw error;
    }
  };
  const refuse = (code: string, detail: string): ThemeDependencyInstallResult => {
    const message = `${code}: ${detail}`;
    options.addLog("error", message);
    return { ok: false, code, message };
  };
  const short = installKey.slice(0, 12);

  const preparedStartedAt = Date.now();
  // A marker is believed only with a set beside it.
  const readMarkerCommand = `[ ! -d ${root}/node_modules ] || cat ${root}/${INSTALLED_MARKER} 2>/dev/null || true`;
  // A package's install script may have written down where it was run. A set
  // installed by a build is restored by a preview under its key, and sets
  // stored earlier the other way round: each finds the other's name.
  const elsewhere = buildRoot ? keyedRoot : THEME_BUILD_DEPENDENCY_ROOT;
  const prepared = await run(
    `mkdir -p ${root}/.home && { ln -sfn ${root} ${elsewhere} || :; } && { ${readMarkerCommand}; }`,
    30_000,
    "/",
  );
  metrics.preparedMs += Date.now() - preparedStartedAt;
  if (!succeeded(prepared)) {
    return refuse(
      "THEME_DEPS_INSTALL_FAILED",
      `Could not prepare ${root}: ${tail(prepared.stderr || prepared.stdout || "unknown error", 5)}`,
    );
  }

  // The marker: the key, then the digest of the archive this set is (none
  // for a set recorded before archives were, or where there is no store).
  const markerLines = (stdout = "") => stdout.trim().split("\n");
  const marker = markerLines(prepared.stdout);
  const held = marker[0] === installKey;
  const heldArchive =
    held && /^[0-9a-f]{64}$/.test(marker[1] ?? "") ? marker[1]! : null;
  let source: "container" | "archive" | "installed" | null = held
    ? "container"
    : null;
  const record = (archiveSha256: string | null) =>
    `printf '%s\n%s' "${installKey}" "${archiveSha256 ?? ""}"`;
  const recordCommand = (archiveSha256: string | null) =>
    `${record(archiveSha256)} > ${INSTALLED_MARKER}`;

  /**
   * Makes the stored archive the set this container holds: every part
   * checked against the manifest, the whole against its digest in the
   * container, unpacked in a directory of this attempt's own and only then
   * put in place (`publishInstalledSet`). Of two starts restoring one set,
   * the second keeps the first one's, and one that fails leaves what was
   * there. A build has its container to itself and a disk too small for two
   * large sets, so there the old set goes first. Null when done.
   */
  const restore = async (
    store: ThemeDependencyArchiveStore,
    manifest: ThemeDependencyArchiveManifest,
  ): Promise<ThemeDependencyInstallResult | null> => {
    if (
      (manifest.format !== 1 && manifest.format !== 2) ||
      manifest.installKey !== installKey ||
      !/^[0-9a-f]{64}$/.test(manifest.sha256) ||
      manifest.parts.length === 0 ||
      manifest.parts.length > MAX_ARCHIVE_PARTS ||
      (manifest.attempt !== undefined &&
        !THEME_DEPENDENCY_ARCHIVE_ATTEMPT.test(manifest.attempt))
    ) {
      return refuse(
        THEME_DEPS_INTEGRITY_MISMATCH,
        `The stored dependency archive ${short} has a manifest Morph cannot use.`,
      );
    }
    const restoreStartedAt = Date.now();
    metrics.restoreCalls += 1;
    metrics.restoreParts += manifest.parts.length;
    // This attempt's own, until it has been removed.
    let directory: string | null = null;
    const discard = async () => {
      if (!directory) return;
      const command = discardRestoreCommand(directory);
      directory = null;
      // Also once a build's deadline has passed, so not through `run`.
      await session
        .exec(command, { cwd: root, timeout: 60_000, timeoutMs: 60_000, env })
        .catch(() => undefined);
    };
    try {
      if (options.install) {
        const cleared = await run(
          `rm -rf ${root}/${INSTALLED_MARKER} ${root}/node_modules`,
          60_000,
          "/",
        );
        if (!succeeded(cleared)) {
          return refuse(
            "THEME_DEPS_RESTORE_FAILED",
            `Could not clear ${root}: ${tail(cleared.stderr || "", 5)}`,
          );
        }
      }
      if (options.pullArchive && store.partKey) {
        directory = `${root}/.pull-${crypto.randomUUID()}`;
        const pulled = await options.pullArchive({
          directory,
          compression: manifest.format === 1 ? "gzip" : "zstd",
          sha256: manifest.sha256,
          parts: manifest.parts.map((part, index) => ({
            key: store.partKey!(installKey, index, manifest.attempt),
            sizeBytes: part.sizeBytes,
            sha256: part.sha256,
          })),
        });
        if (pulled) {
          const placed = await run(
            inOwnShell(
              `set -e; ${publishInstalledSet(directory, record(manifest.sha256))}`,
            ),
            60_000,
          );
          if (succeeded(placed)) {
            directory = null;
            options.addLog(
              "info",
              `Theme dependencies ${short} restored from their archive (${manifest.parts.length} parts, ${manifest.sizeBytes} bytes), read by the container.`,
            );
            return null;
          }
        }
        await discard();
        // Another start's launch refuses this one's reads, and by then that
        // start has the set in place.
        const [heldKey, heldDigest] = markerLines(
          (await run(readMarkerCommand, 30_000, "/")).stdout,
        );
        if (heldKey === installKey && heldDigest === manifest.sha256) {
          options.addLog(
            "info",
            `Theme dependencies ${short} were restored by another start of this preview.`,
          );
          return null;
        }
      }
      directory = `${root}/.pull-${crypto.randomUUID()}`;
      const partsDirectory = `${directory}/.parts`;
      const clearStartedAt = Date.now();
      const cleared = await run(`mkdir -p ${partsDirectory}`, 60_000, "/");
      metrics.restoreClearMs += Date.now() - clearStartedAt;
      if (!succeeded(cleared)) {
        return refuse(
          "THEME_DEPS_RESTORE_FAILED",
          `Could not write to ${root}: ${tail(cleared.stderr || "", 5)}`,
        );
      }
      // A part in flight costs the isolate its bytes, their base64 and the
      // SDK's copy of that (SANDBOX_WRITE_PART_BYTES), and a cold preview
      // lays out its workspace beside this, all in 128 MB.
      const restorePartConcurrency = 3;
      let nextIndex = 0;
      let refusal: ThemeDependencyInstallResult | null = null;
      let thrown: { value: unknown } | undefined;
      const writePart = async (index: number): Promise<void> => {
        const expected = manifest.parts[index]!;
        // Between parts too: the store's reads are not commands with a timeout.
        deadline?.bound(1);
        let bytes: Uint8Array | null;
        const readStartedAt = Date.now();
        try {
          bytes = await store.readPart(installKey, index, manifest.attempt);
        } catch (error) {
          metrics.restoreReadCumulativeMs += Date.now() - readStartedAt;
          // The store did not answer: nothing is known of the archive, so
          // nothing is replaced.
          if (!refusal) {
            refusal = refuse(
              "THEME_DEPS_ARCHIVE_FAILED",
              `Could not read part ${index + 1} of ${manifest.parts.length} of the dependency archive ${short} from the store. Nothing is wrong with the Theme; try again. Cause: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          return;
        }
        metrics.restoreReadCumulativeMs += Date.now() - readStartedAt;
        if (
          !bytes ||
          bytes.byteLength !== expected.sizeBytes ||
          (await sha256Hex(bytes)) !== expected.sha256
        ) {
          if (!refusal) {
            refusal = refuse(
              THEME_DEPS_INTEGRITY_MISMATCH,
              `Part ${index + 1} of ${manifest.parts.length} of the stored dependency archive ${short} is missing or is not the part its manifest records. Nothing was installed from it.`,
            );
          }
          return;
        }
        const writeStartedAt = Date.now();
        try {
          // A part is one write. An archive stored before parts were held to
          // the writer's limit has larger ones: each is written as pieces that
          // sort where the part does, so the join below reads the same bytes.
          if (bytes.byteLength <= SANDBOX_WRITE_PART_BYTES) {
            await writeSandboxWorkspaceFile(
              session,
              `${partsDirectory}/${partName(index)}`,
              bytes,
            );
            return;
          }
          for (
            let offset = 0, piece = 0;
            offset < bytes.byteLength;
            offset += SANDBOX_WRITE_PART_BYTES, piece += 1
          ) {
            await writeSandboxWorkspaceFile(
              session,
              `${partsDirectory}/${partName(index)}.${String(piece).padStart(3, "0")}`,
              bytes.subarray(offset, offset + SANDBOX_WRITE_PART_BYTES),
            );
          }
        } finally {
          metrics.restoreWriteCumulativeMs += Date.now() - writeStartedAt;
        }
      };
      const workers = Array.from(
        { length: Math.min(restorePartConcurrency, manifest.parts.length) },
        async () => {
          while (!refusal && !thrown) {
            const index = nextIndex;
            nextIndex += 1;
            if (index >= manifest.parts.length) break;
            try {
              await writePart(index);
            } catch (error) {
              if (!thrown) thrown = { value: error };
            }
          }
        },
      );
      await Promise.all(workers);
      if (thrown) throw thrown.value;
      if (refusal) return refusal;
      const unpackStartedAt = Date.now();
      const unpacked = await run(
        inOwnShell(
          `set -e; export LC_ALL=C; cd ${directory}; digest="$(cat .parts/part-* | tee .archive | sha256sum | cut -d' ' -f1)"; rm -rf .parts; test "$digest" = "${manifest.sha256}" || { rm -f .archive; echo MORPH_ARCHIVE_DIGEST_MISMATCH >&2; exit 41; }; ${unpackArchive(manifest.format)}; rm -f .archive; cd ${root}; ${publishInstalledSet(directory, record(manifest.sha256))}`,
        ),
        ARCHIVE_TIMEOUT_MS,
      );
      metrics.restoreUnpackMs += Date.now() - unpackStartedAt;
      if (!succeeded(unpacked)) {
        // By its status too: a shell that was killed has its text, and so
        // these words, printed by the one that ran it.
        return unpacked.exitCode === 41 &&
          (unpacked.stderr ?? "").includes("MORPH_ARCHIVE_DIGEST_MISMATCH")
          ? refuse(
              THEME_DEPS_INTEGRITY_MISMATCH,
              `The dependency archive ${short}, as written into the container, is not the archive its manifest records. Nothing was installed from it.`,
            )
          : refuse(
              "THEME_DEPS_RESTORE_FAILED",
              `Could not unpack the dependency archive ${short}: ${tail(unpacked.stderr || unpacked.stdout || "", 10)}`,
            );
      }
      directory = null;
      options.addLog(
        "info",
        `Theme dependencies ${short} restored from their archive (${manifest.parts.length} parts, ${manifest.sizeBytes} bytes).`,
      );
      return null;
    } catch (error) {
      // The disk went with the container, and a call would start another.
      if (isContainerStartFailure(error)) directory = null;
      throw error;
    } finally {
      await discard();
      metrics.restoreMs += Date.now() - restoreStartedAt;
    }
  };

  /** A refusal that says the stored archive is bad, not that reading it failed. */
  const failedItsCheck = (refusal: ThemeDependencyInstallResult | null) =>
    refusal !== null && !refusal.ok && refusal.code === THEME_DEPS_INTEGRITY_MISMATCH;
  /** `restore`, of a manifest as the store holds it. */
  const restoreStored = (
    store: ThemeDependencyArchiveStore,
    stored: ThemeDependencyStoredManifest,
  ) =>
    stored.manifest
      ? restore(store, stored.manifest)
      : Promise.resolve(
          refuse(
            THEME_DEPS_INTEGRITY_MISMATCH,
            `The manifest stored for the dependency archive ${short} cannot be read as one. Nothing was installed from it.`,
          ),
        );
  /**
   * The etag of a stored manifest that failed its check and that this build
   * replaces, after installing again.
   */
  let replaceEtag: string | null = null;

  /**
   * Stores the set this container holds and records it against the archive
   * that stands. That is its own, unless another build of the same lockfile
   * stored one first: then this container's set is replaced by that archive
   * (`replaced`), so the build runs on what every later container restores.
   *
   * An archive that stands and fails its check is replaced by this build's
   * own, once, by the etag of the manifest that was checked. Where this
   * write was itself such a replacement and lost, what stands now is
   * checked once and the build fails if that is bad too: no loop.
   */
  const archiveNotStored = (error: unknown) =>
    refuse(
      "THEME_DEPS_ARCHIVE_FAILED",
      `The Theme's packages (${short}) are installed in this build's container, but their archive could not be stored, so the build stops here: a build on packages no archive records could not be restored by a Live Preview or shown to match a later build. Nothing is wrong with the Theme; start the build again. Cause: ${error instanceof Error ? error.message : String(error)}`,
    );
  const storeArchive = async (
    store: ThemeDependencyArchiveStore,
  ): Promise<
    | Readonly<{ refusal: ThemeDependencyInstallResult }>
    | Readonly<{ refusal: null; replaced: boolean }>
  > => {
    const notStored = (error: unknown) => ({ refusal: archiveNotStored(error) });
    let stored: Awaited<ReturnType<typeof archiveThemeDependencies>>;
    const archiveStartedAt = Date.now();
    try {
      stored = await archiveThemeDependencies(
        session,
        set,
        store,
        run,
        replaceEtag,
        deadline,
        undefined,
        options.claim,
      );
    } catch (error) {
      if (error instanceof ThemeBuildDeadlineError) throw error;
      if (error instanceof ThemeInstallTakenOverError) {
        return {
          refusal: {
            ok: false,
            code: THEME_DEPS_INSTALL_TAKEN_OVER,
            message: `${THEME_DEPS_INSTALL_TAKEN_OVER}: a build is installing the Theme's packages (${short}) itself.`,
          },
        };
      }
      return notStored(error);
    } finally {
      metrics.archiveStoreMs += Date.now() - archiveStartedAt;
    }
    const { own } = stored;
    let standing = stored.standing;
    // Whether `node_modules` is still the set `own` was packed from: a
    // restore that was tried clears it.
    let ownSetHeld = true;
    let mayReplace = replaceEtag === null;
    for (;;) {
      if (standing.manifest?.attempt === own.attempt) {
        if (!ownSetHeld) {
          const refusal = await restore(store, own);
          return refusal ? { refusal } : { refusal: null, replaced: true };
        }
        options.addLog("info", `Theme dependency archive ${short} stored.`);
        // Recorded last: a set is this container's own only once its archive
        // is stored, so a build that follows a failed store installs and
        // stores again instead of reading the set as whole.
        const sealed = await run(recordCommand(own.sha256), 60_000);
        if (!succeeded(sealed)) {
          return {
            refusal: refuse(
              "THEME_DEPS_INSTALL_FAILED",
              `Could not record the install in ${root}: ${tail(sealed.stderr || "", 5)}`,
            ),
          };
        }
        return { refusal: null, replaced: false };
      }
      options.addLog(
        "info",
        `Another build stored the dependency archive ${short} first; this build uses that archive.`,
      );
      const refusal = await restoreStored(store, standing);
      if (!refusal) return { refusal: null, replaced: true };
      if (!failedItsCheck(refusal) || !mayReplace) return { refusal };
      options.addLog(
        "warn",
        `That archive failed its check; replacing it with this build's own.`,
      );
      ownSetHeld = false;
      mayReplace = false;
      try {
        standing = await store.writeManifest(installKey, own, {
          etag: standing.etag,
        });
      } catch (error) {
        return notStored(error);
      }
    }
  };

  /**
   * Packs the set just installed and stores the archive after answering. The
   * parts are cut and their digests taken here, before the Theme's own code
   * runs, and each part read later is held to them, so what is stored is what
   * npm installed. The set is not recorded in the container (the session is
   * the build's by then), and a build's container is destroyed after it.
   */
  const storeArchiveLater = async (
    store: ThemeDependencyArchiveStore,
    reader: SandboxFileReader,
  ): Promise<ThemeDependencyArchiveInProgress | ThemeDependencyInstallResult> => {
    const packStartedAt = Date.now();
    let packed: PackedDependencyArchive;
    try {
      packed = await packThemeDependencies(run);
    } catch (error) {
      if (error instanceof ThemeBuildDeadlineError) throw error;
      return archiveNotStored(error);
    } finally {
      metrics.archiveStoreMs += Date.now() - packStartedAt;
    }
    let abandoned = false;
    const storing = async (): Promise<ThemeDependencyArchiveOutcome> => {
      const startedAt = Date.now();
      try {
        const { own, standing } = await storePackedDependencies(reader, set, store, packed, {
          deadline,
          stopped: () => abandoned,
        });
        if (standing.manifest?.attempt !== own.attempt) {
          options.addLog(
            "info",
            `Another build stored the dependency archive ${short} first.`,
          );
          return { ok: false, superseded: true };
        }
        options.addLog("info", `Theme dependency archive ${short} stored.`);
        console.info(JSON.stringify({
          scope: "storefront.theme.dependencies.archived",
          installKey,
          sizeBytes: packed.sizeBytes,
          parts: packed.parts.length,
          ms: Date.now() - startedAt,
        }));
        return { ok: true };
      } catch (error) {
        if (error instanceof ThemeBuildDeadlineError) {
          return {
            ok: false,
            code: THEME_BUILD_DEADLINE_EXCEEDED,
            message: themeBuildDeadlineMessage(THEME_BUILD_DEADLINE_MS),
          };
        }
        const { code, message } = archiveNotStored(error) as Extract<
          ThemeDependencyInstallResult,
          { ok: false }
        >;
        return { ok: false, code, message };
      }
    };
    return {
      settled: storing(),
      abandon: () => {
        abandoned = true;
      },
    };
  };

  /**
   * Stores the set just restored from a gzip archive again, as zstd: once
   * per lockfile, before any Theme code ran here. The build goes on with
   * what it restored when that cannot be done, or another build was first.
   */
  const storeAsZstd = async (
    store: ThemeDependencyArchiveStore,
    stored: ThemeDependencyStoredManifest,
  ): Promise<void> => {
    if (
      !options.install ||
      stored.manifest?.format !== 1 ||
      (deadline && deadline.bound(RESTORE_AS_ZSTD_ROOM_MS) < RESTORE_AS_ZSTD_ROOM_MS)
    ) {
      return;
    }
    const startedAt = Date.now();
    // Its own limit, inside the build's: running out of it ends this only.
    const limit = themeBuildDeadline(startedAt + RESTORE_AS_ZSTD_LIMIT_MS);
    try {
      const { own, standing } = await archiveThemeDependencies(
        session,
        set,
        store,
        (command, timeoutMs) => run(command, limit.bound(timeoutMs)),
        stored.etag,
        limit,
        // Ended in the container, not by the session's timeout: the build
        // goes on in this session.
        `timeout -k 5 ${RESTORE_AS_ZSTD_PACK_LIMIT_S} sh -c '${packThemeDependencyArchiveCommand().replaceAll("'", "'\\''")}'`,
      );
      if (standing.manifest?.attempt !== own.attempt) return;
      const sealed = await run(recordCommand(own.sha256), 60_000);
      if (!succeeded(sealed)) throw new Error(tail(sealed.stderr || "", 5));
      options.addLog("info", `Theme dependency archive ${short} stored again as zstd.`);
    } catch (error) {
      if (deadline?.exceeded()) throw new ThemeBuildDeadlineError();
      await run("rm -rf .parts .archive-failed", 60_000);
      options.addLog(
        "warn",
        `Theme dependency archive ${short} was not stored again as zstd; the stored one stays in use. Cause: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      metrics.archiveStoreMs += Date.now() - startedAt;
    }
  };

  /**
   * A stored archive failed its check. A Live Preview is refused. A build
   * installs again and replaces the manifest it checked.
   */
  const replaceByInstalling = (
    stored: ThemeDependencyStoredManifest,
    refusal: ThemeDependencyInstallResult,
  ): ThemeDependencyInstallResult | null => {
    if (!options.install) return refusal;
    options.addLog(
      "warn",
      `The stored dependency archive ${short} failed its check, so this build installs the Theme's packages again and replaces it.`,
    );
    replaceEtag = stored.etag;
    source = null;
    return null;
  };

  /**
   * Nothing is stored for the lockfile, and this container installs: claims
   * the install, or waits while another is at it and answers what it stored.
   * Null is this container's to install; that one gave up, or took too long.
   */
  const claimOrWait = async (
    store: ThemeDependencyArchiveStore,
  ): Promise<ThemeDependencyStoredManifest | null> => {
    const waitStartedAt = Date.now();
    let waited = false;
    for (;;) {
      turn.claim = await claimThemeInstall(store, installKey);
      // Asked again: stored, and the claim released, since it was last asked.
      const stored = await store.readManifest(installKey).catch(() => null);
      metrics.waitedMs = waited ? Date.now() - waitStartedAt : 0;
      if (stored) {
        await turn.claim?.release();
        turn.claim = null;
        return stored;
      }
      if (turn.claim || Date.now() - waitStartedAt >= INSTALL_WAIT_LIMIT_MS) {
        return null;
      }
      if (!waited) {
        options.addLog(
          "info",
          `The Theme's packages (${short}) are being installed already; waiting for that set.`,
        );
      }
      waited = true;
      deadline?.bound(INSTALL_WAIT_STEP_MS);
      await new Promise((done) => setTimeout(done, INSTALL_WAIT_STEP_MS));
      // A command sent to a cancelled build's container would start it again.
      if (options.stillRunning && !(await options.stillRunning())) {
        throw new Error(
          "THEME_DEPS_INSTALL_ABANDONED: the build is no longer running, so its packages are not waited for.",
        );
      }
    }
  };

  // The stored archive is asked for where it decides anything: a container
  // that holds nothing, and a build, which uses a set the container already
  // holds only as the set the stored archive unpacks to. A manifest being
  // there is not enough: it may be another build's, of other bytes.
  if (options.store && (source === null || options.install)) {
    const store = options.store;
    let stored: ThemeDependencyStoredManifest | null;
    const lookupStartedAt = Date.now();
    try {
      stored = await store.readManifest(installKey);
    } catch (error) {
      metrics.manifestLookupMs += Date.now() - lookupStartedAt;
      return refuse(
        "THEME_DEPS_ARCHIVE_FAILED",
        `Could not ask the store for the archive of the Theme's packages (${short}). Nothing is wrong with the Theme; try again. Cause: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    metrics.manifestLookupMs += Date.now() - lookupStartedAt;
    if (!stored && options.install && !options.claim) {
      stored = await claimOrWait(store);
    }
    if (source === "container" && !stored) {
      // Held from an earlier build whose archive never reached the store.
      const archived = await storeArchive(store);
      if (archived.refusal) return archived.refusal;
      if (archived.replaced) source = "archive";
    } else if (
      stored &&
      (source === null || !stored.manifest || stored.manifest.sha256 !== heldArchive)
    ) {
      if (source === "container") {
        options.addLog(
          "info",
          `This container's copy of the Theme's packages (${short}) is not the stored archive's; replacing it with the archive.`,
        );
      }
      const refusal = await restoreStored(store, stored);
      if (!refusal) {
        source = "archive";
        await storeAsZstd(store, stored);
      } else if (!failedItsCheck(refusal)) {
        return refusal;
      } else {
        const refused = replaceByInstalling(stored, refusal);
        if (refused) return refused;
      }
    }
  }

  let archive: ThemeDependencyArchiveInProgress | null = null;
  if (source === null) {
    if (!options.install) {
      // The editor reads this code and offers the build as one button
      // (preview-packages-not-installed-notice.tsx).
      return refuse(
        THEME_DEPS_NOT_INSTALLED,
        `This Theme's packages (${short}) have not been installed yet, and this container installs nothing from the network. Start a Build Preview: the build installs them once, and every preview after it uses that set.`,
      );
    }
    await session.writeFile(`${root}/package.json`, set.installManifest);
    const manager = set.manager;
    if (
      manager &&
      (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manager.version) ||
        !manager.settings.every((setting) => /^[a-z-]+=[a-z]+$/.test(setting)))
    ) {
      return refuse(
        "THEME_DEPS_INSTALL_FAILED",
        `${manager.name} ${manager.version} is not a version or a setting Morph installs with.`,
      );
    }
    await session.writeFile(
      `${root}/${manager?.lockfilePath ?? "package-lock.json"}`,
      set.lockfile,
    );
    for (const file of manager?.files ?? []) {
      const at = file.path.lastIndexOf("/");
      if (at > 0) await run(`mkdir -p '${file.path.slice(0, at)}'`, 30_000);
      await session.writeFile(`${root}/${file.path}`, file.content);
    }
    options.addLog(
      "info",
      `Installing the Theme's packages from its lockfile (${short})...`,
    );
    // Exactly the lockfile, with packages' own lifecycle scripts. The
    // Theme's root scripts are not here: this manifest has none, and they run
    // in the workspace afterwards (runThemeRootInstallScripts).
    const flags = (set.npmFlags ?? []).filter((flag) =>
      /^--(?:legacy-peer-deps|strict-peer-deps|engine-strict)$/.test(flag),
    );
    await options.beforeInstall?.();
    const npmStartedAt = Date.now();
    let command = `npm ci ${[...flags, "--no-audit", "--no-fund"].join(" ")}`;
    if (manager) {
      // The manager itself, at its exact version, beside npm's cache: gone
      // with it before the set is packed. Bun is in the image already.
      const { name, version } = manager;
      const spec = `${name === "yarn" && !version.startsWith("1.") ? "@yarnpkg/cli-dist" : name}@${version}`;
      const own = "$PWD/.npm-cache";
      const fetched = `{ [ "$(${name} --version 2>/dev/null)" = "${version}" ] || npm install --prefix .npm-cache/manager --no-save --no-audit --no-fund ${spec}; }`;
      const frozen = {
        pnpm: `pnpm install --frozen-lockfile --store-dir "${own}/pnpm" --config.manage-package-manager-versions=false ${manager.settings.map((setting) => `--config.${setting}`).join(" ")}`,
        yarn: version.startsWith("1.")
          ? `yarn install --frozen-lockfile --non-interactive --cache-folder "${own}/yarn"`
          : `YARN_ENABLE_TELEMETRY=0 YARN_ENABLE_GLOBAL_CACHE=false YARN_NODE_LINKER=node-modules YARN_CACHE_FOLDER="${own}/yarn" YARN_GLOBAL_FOLDER="${own}/yarn-global" yarn install --immutable`,
        bun: `bun install --frozen-lockfile --cache-dir "${own}/bun"`,
      }[name];
      command = inOwnShell(
        `set -e; ${fetched}; export PATH="${own}/manager/node_modules/.bin:$PATH"; ${frozen}`,
      );
    }
    // The marker first: it must not vouch for a set still being written.
    const installed = await run(
      `rm -rf ${INSTALLED_MARKER} node_modules && ${command} 2>&1`,
      INSTALL_TIMEOUT_MS,
    );
    metrics.npmInstallMs += Date.now() - npmStartedAt;
    const output = `${installed.stdout ?? ""}\n${installed.stderr ?? ""}`;
    if (!succeeded(installed) && /\bERESOLVE\b/.test(output)) {
      return refuse(
        "THEME_DEPS_PEER_CONFLICT",
        `npm ci refused the lockfile on its strict peer dependency check (ERESOLVE). If the project is installed with legacy peer resolution, say so in the Theme's .npmrc with the line "legacy-peer-deps=true", which Morph honours.\n${tail(output, 15)}`,
      );
    }
    if (!succeeded(installed) && manager) {
      const said = managerInstallFailure(manager, output);
      return refuse(said.code, `${said.detail}\n${tail(output, said.lines)}`);
    }
    if (!succeeded(installed)) {
      return /in sync|Missing: .* from lock file|Invalid: lock file/i.test(output)
        ? refuse(
            "THEME_DEPS_LOCKFILE_OUT_OF_SYNC",
            `package.json and package-lock.json are out of sync, by npm's own check. Write the lockfile again from this package.json (--package-lock-only) and save both files together.\n${tail(output, 15)}`,
          )
        : refuse(
            "THEME_DEPS_INSTALL_FAILED",
            `npm ci failed for the Theme's lockfile:\n${tail(output)}`,
          );
    }
    if (set.supplyFrom) {
      if (!/^\/opt\/morph-toolchain\/[a-z0-9.-]+$/.test(set.supplyFrom)) {
        return refuse(
          "THEME_DEPS_INSTALL_FAILED",
          `${set.supplyFrom} is not a toolchain directory.`,
        );
      }
      const filled = await run(
        supplyToolchainPackagesCommand(set.supplyFrom, root),
        ARCHIVE_TIMEOUT_MS,
        "/",
      );
      if (!succeeded(filled)) {
        return refuse(
          "THEME_DEPS_INSTALL_FAILED",
          `Could not add the platform's Cloudflare adapter to the Theme's packages: ${tail(filled.stderr || filled.stdout || "", 10)}`,
        );
      }
      options.addLog(
        "info",
        `The lockfile installs no Cloudflare adapter; added the toolchain's, with ${(filled.stdout ?? "").trim() || "0"} packages it needs.`,
      );
    }
    // npm's cache goes before the set is packed: the disk holds the set and
    // its parts at the peak, not the downloads as well.
    // The manager stays, with the set, where a root script may call it: a
    // Live Preview runs those scripts too, and fetches nothing.
    const kept = keepsPackageManager(set)
      ? `if [ -d .npm-cache/manager/node_modules ]; then rm -rf ${KEPT_MANAGER} && mv .npm-cache/manager/node_modules ${KEPT_MANAGER}; fi && `
      : "";
    const cleaned = await run(`${kept}rm -rf .npm-cache .home/.npm`, 60_000);
    if (!succeeded(cleaned)) {
      return refuse(
        "THEME_DEPS_INSTALL_FAILED",
        `Could not clear npm's cache in ${root}: ${tail(cleaned.stderr || "", 5)}`,
      );
    }
    options.addLog("info", `Theme packages installed (${short}).`);
    // Over an archive that failed its check it is stored first, as below: a
    // replacement that loses has more to settle than a build can go on with.
    const reader =
      options.store && replaceEtag === null
        ? await options.openSecondReader?.().catch(() => null)
        : null;
    if (options.store && reader) {
      const later = await storeArchiveLater(options.store, reader);
      if ("ok" in later) return later;
      archive = later;
      source = "installed";
    } else if (options.store) {
      const archived = await storeArchive(options.store);
      if (archived.refusal) return archived.refusal;
      source = archived.replaced ? "archive" : "installed";
    } else {
      // No store (a caller that keeps no archive): recorded against none.
      const sealed = await run(recordCommand(null), 60_000);
      if (!succeeded(sealed)) {
        return refuse(
          "THEME_DEPS_INSTALL_FAILED",
          `Could not record the install in ${root}: ${tail(sealed.stderr || "", 5)}`,
        );
      }
      source = "installed";
    }
  }

  if (options.link !== false) {
    const linkStartedAt = Date.now();
    // Astro resolves virtual component styles outside the Vite root as
    // project-relative URLs. Give isolated pnpm packages a physical path
    // under /workspace after sealing the archive. Never copy a live preview.
    const localTree = buildRoot && set.supplyFrom && set.manager?.name === "pnpm" &&
      !set.manager.settings.includes("node-linker=hoisted");
    const attach = localTree ? "cp -a" : "ln -s";
    const linked = await session.exec(
      `mkdir -p /workspace && rm -rf /workspace/node_modules && ${attach} ${root}/node_modules /workspace/node_modules`,
      { cwd: "/", timeout: 30_000, timeoutMs: 30_000, env },
    );
    metrics.linkMs += Date.now() - linkStartedAt;
    if (!succeeded(linked)) {
      archive?.abandon();
      await archive?.settled;
      return refuse(
        "THEME_TOOLCHAIN_LINK_FAILED",
        `Could not link the workspace to the Theme's packages ${short}: ${linked.stderr || linked.stdout || "unknown error"}`,
      );
    }
  }
  return archive ? { ok: true, source, archive } : { ok: true, source };
}

/**
 * Copies into the installed set every top-level package of the toolchain
 * that the lockfile did not install, and prints how many. A package the
 * lockfile installed is never replaced, so the Theme's own versions stand
 * (its framework and Vite are the toolchain's versions already, by the
 * plan's pins) and the adapter runs on the one copy of each.
 */
function supplyToolchainPackagesCommand(toolchainRoot: string, root: string): string {
  return inOwnShell([
    "set -e",
    `cd ${root}/node_modules`,
    // Keep the adapter on Astro's own Vite in isolated pnpm trees. The
    // relative link stays within node_modules when the archive moves.
    'if [ -L astro ] && [ ! -e vite ]; then',
    '  target=$(readlink -f astro/../vite)',
    '  case "$target" in "$PWD"/.pnpm/*/node_modules/vite) ;; *) exit 1 ;; esac',
    '  test -d "$target"',
    '  ln -s "${target#"$PWD"/}" vite',
    'fi',
    `cd ${toolchainRoot}/node_modules`,
    "count=0",
    "for p in * @*/*; do",
    '  case "$p" in @*/*) ;; @*) continue ;; esac',
    '  [ -d "$p" ] || continue',
    `  if [ ! -e "${root}/node_modules/$p" ]; then`,
    `    mkdir -p "${root}/node_modules/$(dirname "$p")"`,
    `    cp -a "$p" "${root}/node_modules/$p"`,
    "    count=$((count + 1))",
    "  fi",
    "done",
    "echo $count",
  ].join("\n"));
}

type PackedDependencyArchive = Pick<
  ThemeDependencyArchiveManifest,
  "sha256" | "sizeBytes" | "parts"
>;

type RunDependencyCommand = (
  command: string,
  timeoutMs: number,
) => Promise<{ success?: boolean; exitCode?: number; stdout?: string; stderr?: string }>;

/** Packs the installed set into `.parts`, and answers what it cut. */
async function packThemeDependencies(
  run: RunDependencyCommand,
  packCommand: string = packThemeDependencyArchiveCommand(),
): Promise<PackedDependencyArchive> {
  const packed = await run(packCommand, ARCHIVE_TIMEOUT_MS);
  if (!succeeded(packed)) {
    throw new Error(tail(packed.stderr || packed.stdout || "tar failed", 5));
  }
  const lines = (packed.stdout ?? "").trim().split("\n");
  const sha256 = lines[0] ?? "";
  const sizeBytes = Number.parseInt(lines[1] ?? "", 10);
  const parts = lines.slice(2).map((line) => {
    const [digest, size] = line.trim().split(/\s+/);
    return { sha256: digest ?? "", sizeBytes: Number.parseInt(size ?? "", 10) };
  });
  if (
    !/^[0-9a-f]{64}$/.test(sha256) ||
    !Number.isInteger(sizeBytes) ||
    parts.length === 0 ||
    parts.length > MAX_ARCHIVE_PARTS ||
    parts.some((part) => !/^[0-9a-f]{64}$/.test(part.sha256) || !Number.isInteger(part.sizeBytes))
  ) {
    throw new Error(
      parts.length > MAX_ARCHIVE_PARTS
        ? `THEME_DEPS_LIMIT_EXCEEDED: the archive is ${sizeBytes} bytes, over the ${MAX_ARCHIVE_PARTS * THEME_DEPENDENCY_ARCHIVE_PART_BYTES} byte limit`
        : "the container's archive listing could not be read",
    );
  }
  return { sha256, sizeBytes, parts };
}

/** Stores the parts a pack cut, each held to its digest, then the manifest. */
async function storePackedDependencies(
  reader: Pick<SandboxDependencySession, "readFile"> | SandboxFileReader,
  set: DependencySet,
  store: ThemeDependencyArchiveStore,
  packed: PackedDependencyArchive,
  options: Readonly<{
    /** The etag of a stored manifest that failed its check, to write over. */
    replaceEtag?: string | null;
    deadline?: ThemeBuildDeadline;
    /** Asked between parts and before the manifest: whether to give up. */
    stopped?: () => boolean;
  }> = {},
): Promise<
  Readonly<{
    /** The manifest of the archive this call wrote the parts of. */
    own: ThemeDependencyArchiveManifest;
    /** What the store holds afterwards: `own`, or another writer's. */
    standing: ThemeDependencyStoredManifest;
  }>
> {
  const { root, installKey } = set;
  const { parts } = packed;
  // Between parts too: the store's writes are not commands with a timeout.
  const goOn = () => {
    options.deadline?.bound(1);
    if (options.stopped?.()) throw new Error("the build it belongs to has ended");
  };
  // This attempt's own prefix: another build storing the same key at the
  // same time writes none of these objects.
  const attempt = crypto.randomUUID();
  await runWithConcurrency(
    [...parts.keys()],
    ARCHIVE_PART_STORE_CONCURRENCY,
    async (index) => {
      goOn();
      const bytes = await readSandboxBytes(reader, `${root}/.parts/${partName(index)}`);
      if (
        bytes.byteLength !== parts[index]!.sizeBytes ||
        (await sha256Hex(bytes)) !== parts[index]!.sha256
      ) {
        throw new Error(`part ${index + 1} was not read as the container wrote it`);
      }
      await store.writePart(installKey, attempt, index, bytes);
    },
  );
  // The parts stored last ran side by side, with no check after them.
  goOn();
  const own: ThemeDependencyArchiveManifest = {
    format: 2,
    installKey,
    attempt,
    ...packed,
  };
  // Written only where none is stored (or over the one that failed its
  // check); the answer is the one that stands.
  const standing = await store.writeManifest(
    installKey,
    own,
    options.replaceEtag ? { etag: options.replaceEtag } : undefined,
  );
  if (!standing) {
    throw new Error("the store answered no manifest for this install key");
  }
  return { own, standing };
}

/** Packs and stores the set, leaving no part in the container. */
async function archiveThemeDependencies(
  session: SandboxDependencySession,
  set: DependencySet,
  store: ThemeDependencyArchiveStore,
  run: RunDependencyCommand,
  replaceEtag: string | null = null,
  deadline?: ThemeBuildDeadline,
  packCommand?: string,
  claim?: ThemeInstallClaim,
) {
  const packed = await packThemeDependencies(run, packCommand);
  try {
    // From the first part on it is worth waiting for, so it yields no more:
    // a build that asks now has the set sooner from here than from npm.
    if (claim && !(await claim.keep())) throw new ThemeInstallTakenOverError();
    return await storePackedDependencies(session, set, store, packed, {
      replaceEtag,
      deadline,
    });
  } finally {
    await run("rm -rf .parts", 60_000);
  }
}

/**
 * The commands that run a Theme's root lifecycle scripts, each script once,
 * in the order `npm ci` runs them (`themeRootScriptRuns`,
 * theme-dependency-install.ts, which also refuses a Theme whose scripts
 * `npm run` would run and `npm ci` would not). The script runs as npm runs
 * any script: its `node_modules/.bin` on the path, npm's own variables set.
 *
 * `events` are the declared scripts a command runs, for the log and for a
 * failure's message.
 */
export function themeRootScriptCommands(
  rootScripts: readonly string[],
): readonly Readonly<{ command: string; events: readonly string[] }>[] {
  return themeRootScriptRuns(rootScripts).map(({ script, events }) => ({
    command: `npm run ${script} 2>&1`,
    events,
  }));
}

/**
 * The Theme's own root lifecycle scripts (`postinstall` and the others
 * `npm ci` runs for the root package), in its workspace, after its packages
 * are linked: in a build before the build command, in a Live Preview before
 * its dev server. Same environment as the install: no platform credential.
 *
 * Each declared script runs once per call (`themeRootScriptCommands`). The
 * calls repeat: a build lays its workspace out again for every pass and runs
 * them in each, and every preview start runs them. Nothing here remembers
 * that a script ran, by decision (2026-12-17): a root script must be
 * idempotent, giving the same files however many times it runs
 * (docs/astro-theme-plan.md 2.2.3).
 */
export async function runThemeRootInstallScripts(
  session: SandboxDependencySession,
  set: Readonly<{
    root: string;
    rootScripts: readonly string[];
    assetScripts?: readonly string[];
    manager?: ThemePackageManager;
  }>,
  options: Readonly<{
    cwd: string;
    addLog: (level: "info" | "warn" | "error", message: string) => void;
    assetPhase?: "predev" | "prebuild";
    /** The deadline of the build these scripts run in; none in a preview. */
    deadline?: ThemeBuildDeadline;
  }>,
): Promise<
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; code: string; message: string }>
> {
  const runs = [...themeRootScriptCommands(set.rootScripts)];
  const phase = options.assetPhase;
  if (phase && set.assetScripts?.includes(phase)) {
    runs.push({
      command: phase === "predev" ? "npm --ignore-scripts run predev 2>&1" : "npm --ignore-scripts run prebuild 2>&1",
      events: [phase],
    });
  }
  // pnpm 11 looks at the installed packages before it runs a script and would
  // install over them; they are the lockfile's already.
  const managed = keepsPackageManager(set)
    ? `PATH="${set.root}/${KEPT_MANAGER}/.bin:$PATH" pnpm_config_verify_deps_before_run=false `
    : "";
  for (const { command, events } of runs) {
    // Throws when the build's time is spent; the build's runner reports it.
    const timeoutMs = options.deadline
      ? options.deadline.bound(ROOT_SCRIPT_TIMEOUT_MS)
      : ROOT_SCRIPT_TIMEOUT_MS;
    const ran = await session.exec(`${managed}${command}`, {
      cwd: options.cwd,
      timeout: timeoutMs,
      timeoutMs,
      env: themeInstallEnvironment(set.root),
    });
    if (!succeeded(ran) && options.deadline?.exceeded()) {
      throw new ThemeBuildDeadlineError();
    }
    if (!succeeded(ran)) {
      const named = events.map((event) => `"${event}"`).join(", ");
      const message = `THEME_DEPS_ROOT_SCRIPT_FAILED: The Theme's own ${named} ${events.length > 1 ? "scripts (package.json) ran as one command, which" : "script (package.json)"} failed:\n${tail(`${ran.stdout ?? ""}\n${ran.stderr ?? ""}`, 20)}`;
      options.addLog("error", message);
      return { ok: false, code: "THEME_DEPS_ROOT_SCRIPT_FAILED", message };
    }
    for (const event of events) {
      options.addLog("info", `Ran the Theme's "${event}" script.`);
    }
  }
  return { ok: true };
}

/**
 * Before anything of the Theme is written or run: the container's manifest for
 * the recorded toolchain must be the one the build records, and this build's
 * workspace is linked to that toolchain (and to no other).
 *
 * A compatibility and provenance check, not tamper evidence: processes in the
 * container run as root, so code that runs after this can still change the
 * installed files. It shows the container declared the expected toolchain
 * when the build began.
 */
export async function prepareSandboxToolchain(
  session: SandboxToolchainSession,
  toolchain: ThemeToolchain,
  addLog: (level: "info" | "warn" | "error", message: string) => void,
  options: Readonly<{
    /**
     * False when the caller links the workspace itself: the Live Preview
     * makes the link inside its write fence, by the workspace's owner only
     * (user, 2026-11-24). The build links here, as before.
     */
    link?: boolean;
  }> = {},
): Promise<
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; code: string; message: string }>
> {
  const hashed = await session.exec(`sha256sum ${toolchain.manifestPath}`, {
    cwd: "/",
    timeout: 30_000,
    timeoutMs: 30_000,
  });
  const found = (hashed.stdout ?? "").trim().split(/\s+/)[0] ?? "";
  if (
    !(hashed.success ?? hashed.exitCode === 0) ||
    !/^[0-9a-f]{64}$/.test(found)
  ) {
    return {
      ok: false,
      code: "THEME_TOOLCHAIN_MISMATCH",
      message: `The container has no readable manifest for toolchain ${shortToolchainId(toolchain.id)} at ${toolchain.manifestPath}.`,
    };
  }
  if (found !== toolchain.id) {
    return {
      ok: false,
      code: "THEME_TOOLCHAIN_MISMATCH",
      message: `The container's toolchain manifest hashes to ${found}, but the build records ${toolchain.id}. It is not built with a different toolchain.`,
    };
  }
  if (options.link === false) {
    addLog(
      "info",
      `Toolchain ${toolchain.framework} ${shortToolchainId(toolchain.id)} checked against its manifest.`,
    );
    return { ok: true };
  }
  const linked = await session.exec(
    `mkdir -p /workspace && rm -f /workspace/node_modules && ln -s ${toolchain.root}/node_modules /workspace/node_modules`,
    { cwd: "/", timeout: 30_000, timeoutMs: 30_000 },
  );
  if (!(linked.success ?? linked.exitCode === 0)) {
    return {
      ok: false,
      code: "THEME_TOOLCHAIN_LINK_FAILED",
      message: `Could not link the workspace to toolchain ${shortToolchainId(toolchain.id)}: ${linked.stderr || linked.stdout || "unknown error"}`,
    };
  }
  addLog(
    "info",
    `Toolchain ${toolchain.framework} ${shortToolchainId(toolchain.id)} checked against its manifest and linked.`,
  );
  return { ok: true };
}
