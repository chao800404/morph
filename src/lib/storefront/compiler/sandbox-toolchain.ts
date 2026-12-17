import {
  shortToolchainId,
  type ThemeToolchain,
} from "../theme-framework/theme-toolchains";
import {
  SANDBOX_WRITE_PART_BYTES,
  writeSandboxWorkspaceFile,
} from "./sandbox-file-writer";
import { THEME_DEPS_NOT_INSTALLED } from "./theme-dependency-install";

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
 * - a build runs only on a set whose archive is stored: where the store
 *   fails, the build fails (`THEME_DEPS_ARCHIVE_FAILED`), so what is
 *   published is what the next preview or build restores.
 */
export const THEME_INSTALL_ENVIRONMENT_KEYS = [
  "CI",
  "HOME",
  "NPM_CONFIG_AUDIT",
  "NPM_CONFIG_CACHE",
  "NPM_CONFIG_FUND",
  "NPM_CONFIG_GLOBALCONFIG",
  "NPM_CONFIG_UPDATE_NOTIFIER",
  "NPM_CONFIG_USERCONFIG",
] as const;

/** The whole environment an install or a root script is given. */
export function themeInstallEnvironment(
  root: string,
): Record<(typeof THEME_INSTALL_ENVIRONMENT_KEYS)[number], string> {
  return {
    CI: "true",
    HOME: `${root}/.home`,
    NPM_CONFIG_AUDIT: "false",
    NPM_CONFIG_CACHE: `${root}/.npm-cache`,
    NPM_CONFIG_FUND: "false",
    // npm refuses one file as both; a path that does not exist reads as empty.
    NPM_CONFIG_GLOBALCONFIG: "/nonexistent/morph-no-global-npmrc",
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
    NPM_CONFIG_USERCONFIG: "/dev/null",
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
const INSTALL_TIMEOUT_MS = 600_000;
const ARCHIVE_TIMEOUT_MS = 300_000;
const ROOT_SCRIPT_TIMEOUT_MS = 120_000;
const INSTALLED_MARKER = ".morph-installed";

export type ThemeDependencyArchiveManifest = Readonly<{
  format: 1;
  installKey: string;
  /** SHA-256 of the whole archive (a gzip tar of `node_modules`). */
  sha256: string;
  sizeBytes: number;
  parts: readonly Readonly<{ sha256: string; sizeBytes: number }>[];
}>;

/**
 * Where installed sets are kept between containers, by `installKey`. A
 * manifest is written last, so a set with one is whole.
 */
export type ThemeDependencyArchiveStore = {
  readManifest(installKey: string): Promise<ThemeDependencyArchiveManifest | null>;
  readPart(installKey: string, index: number): Promise<Uint8Array | null>;
  writePart(installKey: string, index: number, bytes: Uint8Array): Promise<void>;
  writeManifest(
    installKey: string,
    manifest: ThemeDependencyArchiveManifest,
  ): Promise<void>;
};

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
  | Readonly<{ ok: true; source: "container" | "archive" | "installed" }>
  | Readonly<{ ok: false; code: string; message: string }>;

type DependencySet = Readonly<{
  installKey: string;
  root: string;
  installManifest: string;
  lockfile: string;
  /** Flags the Theme's `.npmrc` asked for, already held to Morph's list. */
  npmFlags?: readonly string[];
  /** A toolchain directory to fill missing packages in from, if any. */
  supplyFrom?: string | null;
}>;

export type ThemeDependencyInstallOptions = Readonly<{
  /** Whether this container may install from the network at all. */
  install: boolean;
  store?: ThemeDependencyArchiveStore;
  addLog: (level: "info" | "warn" | "error", message: string) => void;
  /** False when the caller links the workspace itself (a Live Preview). */
  link?: boolean;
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

async function readBytes(
  session: SandboxDependencySession,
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
const inOwnShell = (command: string) => `( ${command} )`;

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
    "rm -rf .parts .archive.tgz .archive-failed",
    "mkdir .parts",
    `{ tar -czf - node_modules || : > .archive-failed; } | split -b ${partBytes} -d -a 5 - .parts/part-`,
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
 * archive stored (lead decision, 2026-12-17): an install is recorded in the
 * container after its manifest is written, and a set the container already
 * holds is archived if the store has none. A build on packages no archive
 * records could publish what no later container can restore.
 */
export async function installThemeDependencies(
  session: SandboxDependencySession,
  set: DependencySet,
  options: ThemeDependencyInstallOptions,
): Promise<ThemeDependencyInstallResult> {
  const { root, installKey } = set;
  if (!/^\/opt\/morph-deps\/[0-9a-f]{64}$/.test(root) || !root.endsWith(installKey)) {
    return {
      ok: false,
      code: "THEME_DEPS_ROOT_INVALID",
      message: `THEME_DEPS_ROOT_INVALID: ${root} is not a dependency directory Morph made.`,
    };
  }
  const env = themeInstallEnvironment(root);
  const run = (command: string, timeoutMs: number, cwd = root) =>
    session.exec(command, { cwd, timeout: timeoutMs, timeoutMs, env });
  const refuse = (code: string, detail: string): ThemeDependencyInstallResult => {
    const message = `${code}: ${detail}`;
    options.addLog("error", message);
    return { ok: false, code, message };
  };
  const short = installKey.slice(0, 12);

  const prepared = await session.exec(
    `mkdir -p ${root}/.home && cat ${root}/${INSTALLED_MARKER} 2>/dev/null || true`,
    { cwd: "/", timeout: 30_000, timeoutMs: 30_000, env },
  );
  if (!succeeded(prepared)) {
    return refuse(
      "THEME_DEPS_INSTALL_FAILED",
      `Could not prepare ${root}: ${tail(prepared.stderr || prepared.stdout || "unknown error", 5)}`,
    );
  }

  let source: "container" | "archive" | "installed" | null =
    (prepared.stdout ?? "").trim() === installKey ? "container" : null;

  /** Stores the set this container holds, or answers the build's refusal. */
  const storeArchive = async (
    store: ThemeDependencyArchiveStore,
  ): Promise<ThemeDependencyInstallResult | null> => {
    try {
      await archiveThemeDependencies(session, set, store, run);
    } catch (error) {
      return refuse(
        "THEME_DEPS_ARCHIVE_FAILED",
        `The Theme's packages (${short}) are installed in this build's container, but their archive could not be stored, so the build stops here: a build on packages no archive records could not be restored by a Live Preview or shown to match a later build. Nothing is wrong with the Theme; start the build again. Cause: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    options.addLog("info", `Theme dependency archive ${short} stored.`);
    return null;
  };

  // A set this container holds from an earlier build whose archive never
  // reached the store is stored now, before this build uses it.
  if (source === "container" && options.install && options.store) {
    let stored: ThemeDependencyArchiveManifest | null;
    try {
      stored = await options.store.readManifest(installKey);
    } catch (error) {
      return refuse(
        "THEME_DEPS_ARCHIVE_FAILED",
        `Could not ask whether the archive of the Theme's packages (${short}) is stored, so the build stops here; start it again. Cause: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!stored) {
      const failed = await storeArchive(options.store);
      if (failed) return failed;
    }
  }

  const manifest =
    source === null && options.store
      ? await options.store.readManifest(installKey)
      : null;
  if (source === null && manifest) {
    if (
      manifest.format !== 1 ||
      manifest.installKey !== installKey ||
      manifest.parts.length === 0 ||
      manifest.parts.length > MAX_ARCHIVE_PARTS
    ) {
      return refuse(
        "THEME_DEPS_INTEGRITY_MISMATCH",
        `The stored dependency archive ${short} has a manifest Morph cannot use.`,
      );
    }
    const cleared = await run(
      `rm -rf ${root}/node_modules ${root}/.parts && mkdir -p ${root}/.parts`,
      60_000,
      "/",
    );
    if (!succeeded(cleared)) {
      return refuse(
        "THEME_DEPS_RESTORE_FAILED",
        `Could not clear ${root}: ${tail(cleared.stderr || "", 5)}`,
      );
    }
    for (let index = 0; index < manifest.parts.length; index += 1) {
      const expected = manifest.parts[index]!;
      const bytes = await options.store!.readPart(installKey, index);
      if (
        !bytes ||
        bytes.byteLength !== expected.sizeBytes ||
        (await sha256Hex(bytes)) !== expected.sha256
      ) {
        return refuse(
          "THEME_DEPS_INTEGRITY_MISMATCH",
          `Part ${index + 1} of ${manifest.parts.length} of the stored dependency archive ${short} is missing or is not the part its manifest records. Nothing was installed from it.`,
        );
      }
      // A part is one write. An archive stored before parts were held to
      // the writer's limit has larger ones: each is written as pieces that
      // sort where the part does, so the join below reads the same bytes.
      if (bytes.byteLength <= SANDBOX_WRITE_PART_BYTES) {
        await writeSandboxWorkspaceFile(
          session,
          `${root}/.parts/${partName(index)}`,
          bytes,
        );
        continue;
      }
      for (
        let offset = 0, piece = 0;
        offset < bytes.byteLength;
        offset += SANDBOX_WRITE_PART_BYTES, piece += 1
      ) {
        await writeSandboxWorkspaceFile(
          session,
          `${root}/.parts/${partName(index)}.${String(piece).padStart(3, "0")}`,
          bytes.subarray(offset, offset + SANDBOX_WRITE_PART_BYTES),
        );
      }
    }
    const unpacked = await run(
      inOwnShell(
        `set -e; export LC_ALL=C; cat .parts/part-* > .archive.tgz; rm -rf .parts; test "$(sha256sum .archive.tgz | cut -d' ' -f1)" = "${manifest.sha256}" || { rm -f .archive.tgz; echo MORPH_ARCHIVE_DIGEST_MISMATCH >&2; exit 41; }; tar -xzf .archive.tgz; rm -f .archive.tgz; printf %s "${installKey}" > ${INSTALLED_MARKER}`,
      ),
      ARCHIVE_TIMEOUT_MS,
    );
    if (!succeeded(unpacked)) {
      return (unpacked.stderr ?? "").includes("MORPH_ARCHIVE_DIGEST_MISMATCH")
        ? refuse(
            "THEME_DEPS_INTEGRITY_MISMATCH",
            `The dependency archive ${short}, as written into the container, is not the archive its manifest records. Nothing was installed from it.`,
          )
        : refuse(
            "THEME_DEPS_RESTORE_FAILED",
            `Could not unpack the dependency archive ${short}: ${tail(unpacked.stderr || unpacked.stdout || "", 10)}`,
          );
    }
    options.addLog(
      "info",
      `Theme dependencies ${short} restored from their archive (${manifest.parts.length} parts, ${manifest.sizeBytes} bytes).`,
    );
    source = "archive";
  }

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
    await session.writeFile(`${root}/package-lock.json`, set.lockfile);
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
    const installed = await run(
      `rm -rf node_modules && npm ci ${[...flags, "--no-audit", "--no-fund"].join(" ")} 2>&1`,
      INSTALL_TIMEOUT_MS,
    );
    const output = `${installed.stdout ?? ""}\n${installed.stderr ?? ""}`;
    if (!succeeded(installed) && /\bERESOLVE\b/.test(output)) {
      return refuse(
        "THEME_DEPS_PEER_CONFLICT",
        `npm ci refused the lockfile on its strict peer dependency check (ERESOLVE). If the project is installed with legacy peer resolution, say so in the Theme's .npmrc with the line "legacy-peer-deps=true", which Morph honours.\n${tail(output, 15)}`,
      );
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
    const cleaned = await run("rm -rf .npm-cache .home/.npm", 60_000);
    if (!succeeded(cleaned)) {
      return refuse(
        "THEME_DEPS_INSTALL_FAILED",
        `Could not clear npm's cache in ${root}: ${tail(cleaned.stderr || "", 5)}`,
      );
    }
    options.addLog("info", `Theme packages installed (${short}).`);
    if (options.store) {
      const failed = await storeArchive(options.store);
      if (failed) return failed;
    }
    // Recorded last: a set is this container's own only once its archive is
    // stored, so a build that follows a failed store installs and stores
    // again instead of reading the set as whole.
    const sealed = await run(
      `printf %s "${installKey}" > ${INSTALLED_MARKER}`,
      60_000,
    );
    if (!succeeded(sealed)) {
      return refuse(
        "THEME_DEPS_INSTALL_FAILED",
        `Could not record the install in ${root}: ${tail(sealed.stderr || "", 5)}`,
      );
    }
    source = "installed";
  }

  if (options.link !== false) {
    const linked = await session.exec(
      `mkdir -p /workspace && rm -rf /workspace/node_modules && ln -s ${root}/node_modules /workspace/node_modules`,
      { cwd: "/", timeout: 30_000, timeoutMs: 30_000, env },
    );
    if (!succeeded(linked)) {
      return refuse(
        "THEME_TOOLCHAIN_LINK_FAILED",
        `Could not link the workspace to the Theme's packages ${short}: ${linked.stderr || linked.stdout || "unknown error"}`,
      );
    }
  }
  return { ok: true, source };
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

async function archiveThemeDependencies(
  session: SandboxDependencySession,
  set: DependencySet,
  store: ThemeDependencyArchiveStore,
  run: (
    command: string,
    timeoutMs: number,
  ) => Promise<{ success?: boolean; exitCode?: number; stdout?: string; stderr?: string }>,
): Promise<void> {
  const { root, installKey } = set;
  const packed = await run(
    packThemeDependencyArchiveCommand(),
    ARCHIVE_TIMEOUT_MS,
  );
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
  try {
    for (let index = 0; index < parts.length; index += 1) {
      const bytes = await readBytes(session, `${root}/.parts/${partName(index)}`);
      if (
        bytes.byteLength !== parts[index]!.sizeBytes ||
        (await sha256Hex(bytes)) !== parts[index]!.sha256
      ) {
        throw new Error(`part ${index + 1} was not read as the container wrote it`);
      }
      await store.writePart(installKey, index, bytes);
    }
    await store.writeManifest(installKey, {
      format: 1,
      installKey,
      sha256,
      sizeBytes,
      parts,
    });
  } finally {
    await run("rm -rf .parts", 60_000);
  }
}

/**
 * npm's root lifecycle events after an install, as `npm ci` runs them: two
 * scripts with the pair npm runs around each, and `prepublish` between.
 */
const ROOT_SCRIPT_GROUPS = [
  ["preinstall", "install", "postinstall"],
  ["prepublish"],
  ["preprepare", "prepare", "postprepare"],
] as const;

/**
 * The commands that run a Theme's root lifecycle scripts, each script once,
 * in the order `npm ci` runs them.
 *
 * `npm run <name>` runs `pre<name>` and `post<name>` around the script it is
 * asked for. Asked for event by event, `npm run install` therefore ran
 * `preinstall` and `postinstall` a second time, and `npm run prepare` its own
 * pair (2026-12-17 review). So where the Theme declares `install` (or
 * `prepare`), that one command runs all three and the pair is not asked for;
 * where it does not, nothing runs the pair for it and each is asked for by
 * name. The script runs as npm runs any script: its `node_modules/.bin` on
 * the path, npm's own variables set.
 *
 * `events` are the declared scripts a command runs, for the log and for a
 * failure's message. Anything that is not one of npm's events is dropped.
 */
export function themeRootScriptCommands(
  rootScripts: readonly string[],
): readonly Readonly<{ command: string; events: readonly string[] }>[] {
  const declared = new Set(rootScripts);
  const commands: { command: string; events: readonly string[] }[] = [];
  for (const group of ROOT_SCRIPT_GROUPS) {
    const events = group.filter((event) => declared.has(event));
    const main = group.length === 3 ? group[1] : group[0];
    if (declared.has(main)) {
      commands.push({ command: `npm run ${main} 2>&1`, events });
      continue;
    }
    for (const event of events) {
      commands.push({ command: `npm run ${event} 2>&1`, events: [event] });
    }
  }
  return commands;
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
  set: Readonly<{ root: string; rootScripts: readonly string[] }>,
  options: Readonly<{
    cwd: string;
    addLog: (level: "info" | "warn" | "error", message: string) => void;
  }>,
): Promise<
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; code: string; message: string }>
> {
  for (const { command, events } of themeRootScriptCommands(set.rootScripts)) {
    const ran = await session.exec(command, {
      cwd: options.cwd,
      timeout: ROOT_SCRIPT_TIMEOUT_MS,
      timeoutMs: ROOT_SCRIPT_TIMEOUT_MS,
      env: themeInstallEnvironment(set.root),
    });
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
