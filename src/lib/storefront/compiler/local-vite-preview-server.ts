import fs from "node:fs/promises";
import fsSync, { type Stats } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, fork } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import type { ViteDevServer } from "vite";
import { maxBinaryFileBytesForPath, THEME_SOURCE_ASSET_LIMITS } from "../theme-public-files";
import { ATOMIC_WRITE_TEMP_PATTERN } from "./atomic-write-temp";
import {
  LocalThemeWorkspaceWriter,
  writeFileAtomically,
} from "./local-theme-workspace-writer";
import { boundedPreviewLogAppender } from "./bounded-preview-log";
import {
  PREVIEW_SERVED_INSTANCE_TIMING,
  formatPreviewServedInstance,
  type PreviewServedInstance,
} from "../editor/preview-protocol";
import type { PreviewServing } from "../editor/preview-serving";
import {
  isLoopbackPreviewHostname,
  LOCAL_PREVIEW_HOST,
} from "./local-preview-host";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import {
  planFencedStart,
  planFencedWrite,
  type FenceLedgerRecord,
} from "./preview-write-fence";
import {
  resolveThemeFramework,
  UNRECORDED_THEME_FRAMEWORK,
  type ThemeFrameworkAdapter,
} from "../theme-framework";
import { ASTRO_PREVIEW_CONFIG_PATH } from "../theme-framework/astro-preview-workspace";
import {
  createDiskPrebuildStores,
  ensurePrebuildGeneratedAssets,
  type PrebuildGeneratedAssetCacheStore,
  type PrebuildProgressEvent,
} from "./prebuild-generated-assets";
import type { ThemeSourceBlobStore } from "../storage/theme-storage.types";
import {
  isBinaryWorkspaceFile,
  materializeThemeSandboxWorkspace,
  themeWorkspaceFingerprint,
  type ThemePreviewRuntime,
  type ThemeWorkspacePlanFile,
  type ThemeWorkspaceWriter,
} from "./theme-sandbox-workspace";
import {
  THEME_PREVIEW_CONTENT_SNAPSHOT_MODULE_PATH,
  previewContentDigest,
  previewContentHash,
  previewContentTicket,
  withPreviewInstance,
} from "./theme-preview-content";
import { classifyWorkspacePath } from "./preview-server-observation";
import {
  boundRouteRecordRead,
  composeNodeOptions,
  judgeRouteRecordRead,
  plannedRouteManifestCapture,
  plansRouteManifestCapture,
  ROUTE_MANIFEST_HOOKS_PATH,
  ROUTE_MANIFEST_RECORD_PATH,
  workspaceRouteSource,
  type RouteManifestCapture,
  type RouteRecordRead,
} from "../theme-framework/route-manifest-container";
import { ROUTE_MANIFEST_MAX_BYTES } from "../theme-framework/route-manifest";
import type { PreviewContentWriteResult } from "./preview-content-write";
import {
  PREVIEW_CONTENT_TICKET_HEADER,
  PREVIEW_INSTANCE_HEADER,
} from "./theme-preview-start-runtime";
import { START_PREVIEW_ADDRESS_PROBE_PATH } from "../service/preview-address-probe";
import type {
  StartPreviewServerInput,
  StartPreviewServerResult,
  ThemePreviewServer,
} from "./theme-preview-server.types";
import {
  isWorkspaceGeneratedThemePath,
  refuseReservedPreviewSyncPath,
  THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH,
  THEME_PREVIEW_WORKSPACE_FINGERPRINT_RELATIVE_PATH,
  THEME_WORKSPACE_VITE_CACHE_RELATIVE_DIRECTORY,
  refuseThemeWorkspacePath,
} from "./theme-workspace-path";
import type { ThemePreviewDevServer } from "../theme-framework/theme-framework.types";
import { NATIVE_PREVIEW_STAGE } from "../theme-framework/tanstack-start-native-preview";
import {
  PREVIEW_CONFIG_STALE,
  previewConfigAdmits,
  previewConfigStaleMessage,
} from "./preview-config-identity";
import {
  loadLocalStartToolchain,
  localPreviewViteCacheDir,
  localThemeToolchainModules,
  localThemeToolchainProblem,
  localThemeToolchainRoot,
  type LocalThemeToolchainRef,
} from "./local-theme-toolchain";
import { selectThemeToolchain } from "../theme-framework/theme-toolchain-selection";

/**
 * The second implementation of `ThemePreviewServer`: a real Vite dev server on
 * this machine, out of a checkout, instead of inside a container.
 *
 * The sandbox transport is the one that ships. This one exists so the editor's
 * end-to-end path — start a preview, edit a file, see the page update — can be
 * exercised without a container image and without Cloudflare. It is not a
 * stand-in that pretends to serve a Theme: it runs the same pinned toolchain
 * over the same generated workspace, and the editor frames a real React app it
 * can really select in.
 *
 * What it therefore is not is evidence about the sandbox. CI runs this one, so
 * a green run proves the editor works against a local Vite server; the sandbox
 * still needs its own occasional real run. `theme-preview-server-parity` is what
 * keeps the two from drifting apart silently, and `isServing` below records the
 * one contract point where they deliberately differ.
 *
 * Deliberate differences from the sandbox transport, all of them about there
 * being no container:
 *
 * - **Loopback only.** Nothing here is reachable from another machine, and the
 *   address is the one actually bound rather than a configured preview
 *   hostname, which names a Cloudflare proxy this transport does not have.
 * - **No process id.** The dev server runs in this process, so there is no
 *   separate one to name or to kill.
 * - **The workspace survives a stop.** Nothing to destroy: the directory is
 *   the next start's cache, and the fingerprint below is what makes reusing it
 *   safe.
 * - **The file watcher, and nothing else about serving.** The generated config
 *   polls, because a container's writes arrive through the Sandbox API rather
 *   than as filesystem events and nothing else would tell the watcher. Locally
 *   that is overridden back to native events, because with polling an edit
 *   applied through `/applyFiles` does not reach the served module:
 *   `local-preview-sidecar.test.ts` is red without the override and green with
 *   it, reproducibly, on an idle machine. What polling does to lose the edit is
 *   not established — the load-dependence points at the watcher's first scan,
 *   which is a hypothesis and not a measurement. The evidence is narrower than
 *   it looks in one more way: inside the full suite that test passes either
 *   way, so only its isolated run is decisive.
 */

export type LocalVitePreviewServerOptions = Readonly<{
  /**
   * Where Theme workspaces are laid out.
   *
   * A directory rather than a temp dir per start: keeping it is what lets a
   * restart reuse the files, and the reconciliation in the materializer is
   * what makes a stale file unable to survive a new plan.
   */
  workspacesRoot?: string;
  /**
   * Root the same pinned packages resolve from, standing in for the toolchain
   * baked into the sandbox image.
   */
  toolchainRoot?: string;
  approvedDependencies?: readonly string[];
  readyTimeoutMs?: number;
  /** How long a stop may wait on Vite's own teardown before carrying on. */
  stopTimeoutMs?: number;
  maxLogLines?: number;
  /**
   * Most dev servers kept running at once. Starting another stops the one
   * least recently used first. A Start preview is a Vite process plus a
   * workerd, about 0.7 GB together, and none is ever stopped otherwise: a
   * full Start E2E shard left 17 running (12.6 GB, the machine swapping), and
   * the specs that came last stalled or could not start a server
   * (handoff/2026-12-02/flaky-b). A stopped preview starts again on its next
   * `start`, which every editor load sends.
   */
  maxRunningPreviews?: number;
  /** Port to bind. Zero, the default, asks the OS for a free one. */
  port?: number;
  /**
   * Most bytes one preview's staging may hold. Larger than the whole
   * `public/` quota, so one start's files always fit.
   */
  maxStagedBytes?: number;
  /**
   * A staged file younger than this may be about to be named by a start —
   * this tab's or another's — and is never evicted to make room. A stage that
   * finds no room without evicting one is refused instead.
   */
  stagedGraceMs?: number;
  /** A staged file not staged again within this long is removed. */
  stagedTtlMs?: number;
  /** A temporary file this old belongs to a stage that did not finish. */
  staleTempMs?: number;
  /**
   * Whether this machine's developer opted in to running a Theme's own
   * build configuration here (`MORPH_LOCAL_NATIVE_PREVIEW_TRUSTED=1`, read
   * by the sidecar: `localNativePreviewTrusted`). Off by default; see
   * `localNativePreviewUntrustedMessage`.
   */
  trustNativePreview?: boolean;
  /** Optional R2/custom cache store for controlled Astro prebuild generated assets. */
  prebuildAssetCacheStore?: PrebuildGeneratedAssetCacheStore;
  /** Optional immutable blob store paired with `prebuildAssetCacheStore`. */
  prebuildBlobStore?: ThemeSourceBlobStore;
  /** Optional progress callback emitted while restoring or generating prebuild assets. */
  onPrebuildProgress?: (event: PrebuildProgressEvent) => void;
}>;

/**
 * The developer's opt-in to an own-config Live Preview on this machine, in
 * the sidecar's environment (its process env, which `pnpm theme:preview`
 * fills from `.dev.vars`).
 */
export const LOCAL_NATIVE_PREVIEW_TRUSTED_ENV =
  "MORPH_LOCAL_NATIVE_PREVIEW_TRUSTED";

/** Whether `env` holds the opt-in: exactly `1`, nothing else. */
export function localNativePreviewTrusted(
  env: Readonly<Record<string, unknown>>,
): boolean {
  return env[LOCAL_NATIVE_PREVIEW_TRUSTED_ENV] === "1";
}

/**
 * Why the local transport refuses an own-config preview by default (Codex
 * A-1 review P0). The Theme's `vite.config` is code Vite imports before any
 * of Morph's guards run, and here it runs as the developer, in an ordinary
 * Node process: it can read the developer's credentials and other previews'
 * drafts, change the shared toolchain, and reach the network. The reduced
 * environment, the loopback listener and Vite's `fs.allow` do not restrict
 * Node. The container preview is where the build and preview boundary is
 * (the Cloudflare Sandbox), so that is where such a Theme is previewed.
 */
export function localNativePreviewUntrustedMessage(): string {
  return `NATIVE_PREVIEW_LOCAL_UNTRUSTED: This Theme carries its own build configuration, which runs only in the container Live Preview: on this machine its vite.config would run as you, with your files and credentials. To preview Themes you trust here anyway, set ${LOCAL_NATIVE_PREVIEW_TRUSTED_ENV}=1 for the local preview sidecar (in .dev.vars) and restart it.`;
}

/** A running dev server, in this process or (Start preview) in a child. */
type PreviewServerHandle = Readonly<{
  listening(): boolean;
  close(): Promise<void>;
}>;

type RunningPreview = Readonly<{
  /** Host path the workspace was laid out in. */
  root: string;
  /**
   * `localPreviewReuseKey` of the plan this server was laid out from: what
   * a later start must match to reuse it. Null once a source sync has
   * changed the workspace, so no plan can claim to describe it any more and
   * the next start lays its own files out again.
   */
  reuseKey: string | null;
  /**
   * The runtime this server was started for. Reuse needs it to match as
   * well as the reuse key: a Theme without Start routes plans the same
   * files for either runtime, yet a `start` preview runs in a child process
   * at another path, so a matching fingerprint alone could hand a Theme that
   * now records another runtime the server of the old one.
   */
  previewRuntime: ThemePreviewRuntime;
  /**
   * Whether this server records a route manifest: a Start child launched
   * with the capture hook, or a framework's own dev server whose plan laid
   * out its capture (an Astro preview). The client-only preview's Vite runs
   * no generator.
   */
  capturesRoutes: boolean;
  url: string;
  origin: string;
  server: PreviewServerHandle;
  /**
   * Whether a Worker serves this preview and names the content snapshot it
   * reads on the address probe (a Start or framework dev-server preview), so
   * a content sync can be confirmed.
   */
  confirmsContent: boolean;
  /**
   * The nonce this dev server was started with, stamped into the content
   * file (`previewInstance`); only a probe naming it confirms a content
   * sync. Null for a preview that confirms nothing.
   */
  instance: string | null;
  /**
   * Which start of this preview in this process the server is, named on
   * every response it gives (`Server-Timing: morph-instance`) so an open page
   * can say which one it was served by. Separate from `instance`, which is
   * the content snapshot's stamp and stays null where nothing confirms
   * content. A Start child names the one this process handed it, and is
   * registered only once it confirms it. Null where nothing names one (a
   * framework's own dev server) or a child did not confirm it.
   */
  servedInstance: PreviewServedInstance | null;
  /**
   * What a start reports serving: the bridge its plan laid out, bound to
   * `servedInstance`. Kept with the server, so a reuse reports the record
   * rather than a new reading. Null where the plan's bridge is unknown.
   */
  serving: PreviewServing | null;
  /**
   * The build configuration identity the start that laid this server's
   * workspace out was planned for (`previewConfigIdentity`), or null when it
   * named none. A sync naming another one is not written into this server
   * (`PREVIEW_CONFIG_STALE`, `previewConfigAdmits`).
   */
  config: string | null;
}>;


/** The draft content snapshot's path in a workspace (`/workspace/...`). */
const CONTENT_DATA_PATH = `/workspace/${THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH}`;

/** The forked child that serves one Start preview; see the child's header. */
const START_PREVIEW_CHILD = fileURLToPath(
  new URL("./local-vite-preview-child.mjs", import.meta.url),
);

/**
 * Names the wrapper config (workspace-relative) a Start child serves instead
 * of the generated `vite.config.ts`: a Start Theme previewed with its own
 * configuration (`vite-dev`). Unset for every other Start preview, whose
 * child is exactly as before.
 */
const LOCAL_PREVIEW_CONFIG_FILE_ENV = "MORPH_PREVIEW_CONFIG_FILE";

/**
 * Every process below `pid` (a Start child's workerd, and anything that
 * starts), read with `pgrep -P` while they are still its descendants: once
 * the child exits they are re-parented and can no longer be found from it.
 * None where `pgrep` is unavailable (Windows), which leaves the child's own
 * exit as the only wait, as before.
 */
function processDescendants(pid: number | undefined): number[] {
  if (pid === undefined || process.platform === "win32") return [];
  let children: number[] = [];
  try {
    children = execFileSync("pgrep", ["-P", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\n")
      .filter(Boolean)
      .map(Number)
      .filter(Number.isInteger);
  } catch {
    // pgrep exits 1 when there is none, and fails where it is missing.
  }
  return children.flatMap((child) => [child, ...processDescendants(child)]);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalAll(pids: readonly number[], signal: NodeJS.Signals) {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

/** Waits up to `ms` for every pid to exit; answers the ones still running. */
async function untilExited(pids: readonly number[], ms: number): Promise<number[]> {
  const deadline = Date.now() + ms;
  let left = pids.filter(processAlive);
  while (left.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    left = left.filter(processAlive);
  }
  return left;
}

/** The forked child that runs a framework's own dev server (`astro dev`). */
const DEV_SERVER_PREVIEW_CHILD = fileURLToPath(
  new URL("./local-astro-preview-child.mjs", import.meta.url),
);

/** What Vite itself writes under a root's `node_modules`: its caches. */
const VITE_OWN_MODULES_ENTRIES: ReadonlySet<string> = new Set([
  ".vite",
  ".vite-temp",
]);

/**
 * Points `<root>/node_modules` at a toolchain's packages, replacing whatever
 * link was there.
 *
 * A real directory there is one of two things. Before workspaces were linked
 * to a toolchain they had no `node_modules`, and Vite made one for its cache;
 * a workspace laid out then is still on disk under the same preview id, and
 * a directory holding nothing but Vite's own entries is moved aside, whole,
 * to a new `node_modules.legacy-<time>-<id>` under the workspace's
 * `.morph/vite-cache` (Morph's, never a Theme path, never cleaned as stale),
 * and replaced by the link. Nothing is deleted: a file a user kept in one of
 * Vite's entries, or one another process added meanwhile, moves with it.
 * Anything else in it is not Morph's and not Vite's: it is left as it is and
 * the start is refused, naming what is there. The entries are read again
 * immediately before the move, and the same rule applies to that reading.
 *
 * `afterCheck` is for tests: it runs between the first reading and the
 * second.
 */
export async function linkToolchainModules(
  root: string,
  modules: string,
  hooks: Readonly<{ afterCheck?: () => Promise<void> }> = {},
): Promise<void> {
  const link = path.join(root, "node_modules");
  const existing = await moveLegacyModulesAside(root, hooks);
  if (existing && (await fs.readlink(link)) === modules) return;
  if (existing) await fs.unlink(link);
  await fs.symlink(modules, link, "dir");
}

/**
 * The directory every Start workspace that runs on the toolchain at
 * `modules` lives in, under `workspacesRoot`: `.start-<id>`, where `<id>` is
 * named by the toolchain's path. Its `node_modules` is the one link to that
 * toolchain (`ensureStartToolchainParent`); the workspaces in it have none of
 * their own.
 *
 * Why the toolchain is not linked in the workspace: Tailwind's Vite plugin
 * finds class names by scanning the whole Vite root, and its scanner follows
 * symlinks and, outside a git repository, skips no `node_modules`. A
 * `node_modules` link in the workspace made it read the whole toolchain
 * install on every scan (measured on 437f6e5: 27,651 files and 3.2 s, against
 * 87 files and 47 ms without the link), and the first page of a new
 * workspace waited for it: a cold start of a captured E2E workspace answered
 * its client entry after 6.7-7.7 s with the link in the workspace and
 * 0.4-0.5 s with it one level up. Node and Vite find the packages by walking
 * up from the workspace, and the parent's link is the first `node_modules`
 * they reach.
 *
 * Why a parent of its own, not `workspacesRoot` itself: one link shared by
 * every workspace under the root could be retargeted by a start from another
 * checkout with another install while a preview is running on the first (its
 * later lookups would then resolve the second); and a sibling workspace of
 * another framework (Astro's, directly under the root) would find Start's
 * packages by walking up past its own install. Named by the toolchain, a
 * parent is only ever linked to one install, and nothing but Start
 * workspaces is under it. Dot-first, so no preview id can name it
 * (`previewIdProblem`).
 */
export function startWorkspacesParent(
  workspacesRoot: string,
  modules: string,
): string {
  const id = createHash("sha256")
    .update(path.resolve(modules))
    .digest("hex")
    .slice(0, 16);
  return path.join(workspacesRoot, `.start-${id}`);
}

/**
 * Makes `parent` (`startWorkspacesParent`) a real directory whose
 * `node_modules` links to `modules`, before any workspace in it is laid out.
 *
 * The link is written once, by creating it where nothing is (a symlink is
 * created whole or not at all, and never over an existing name), and never
 * replaced: a link already there to `modules` is kept as it is, and anything
 * else there (a link to another install, a real directory) is refused and
 * left as it is, as is a parent that is not a real directory. Two starts at
 * once both find the one link.
 */
export async function ensureStartToolchainParent(
  parent: string,
  modules: string,
): Promise<void> {
  const refuse = (what: string): never => {
    throw new Error(
      `LOCAL_PREVIEW_TOOLCHAIN_PARENT: ${what}. Morph writes this directory and its one link itself; remove it to have it written again.`,
    );
  };
  const isRealDirectory = async () =>
    (await fs.lstat(parent).catch(() => null))?.isDirectory() ?? null;
  if ((await isRealDirectory()) === false) {
    refuse(`"${parent}" is not a directory`);
  }
  await fs.mkdir(parent, { recursive: true });
  if ((await isRealDirectory()) !== true) {
    refuse(`"${parent}" is not a directory`);
  }
  const link = path.join(parent, "node_modules");
  try {
    await fs.symlink(modules, link, "dir");
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const existing = await fs.lstat(link);
  if (!existing.isSymbolicLink()) {
    refuse(`"${link}" is not the toolchain link`);
  }
  const target = await fs.readlink(link);
  if (target !== modules) {
    refuse(`"${link}" links to "${target}", not to "${modules}"`);
  }
}

/**
 * Leaves a Start workspace without a `node_modules` of its own (see
 * `startWorkspacesParent`): a link an earlier start wrote there is removed
 * (its target is not touched); a legacy directory is moved aside or refused,
 * as `linkToolchainModules` does. Only after `ensureStartToolchainParent`, so
 * the workspace never resolves a package past its parent's link.
 */
export async function clearStartWorkspaceModules(
  root: string,
  hooks: Readonly<{ afterCheck?: () => Promise<void> }> = {},
): Promise<void> {
  if (await moveLegacyModulesAside(root, hooks)) {
    await fs.unlink(path.join(root, "node_modules"));
  }
}

/**
 * Removes the workspace an earlier version laid a Start preview out in,
 * directly under the workspaces root (`<workspacesRoot>/<previewId>`), which
 * nothing reads since Start workspaces moved into their toolchain's parent
 * (`startWorkspacesParent`). Asked by a Start start of the same id, after its
 * own workspace is laid out.
 *
 * That path is also where an Astro workspace of the same id lives, so it is
 * removed only when it is provably a Start workspace Morph laid out there:
 * - a real directory, not a symbolic link (never followed);
 * - its `vite.config.ts` a regular file holding the config a Start plan
 *   generates for that very path: the `@tanstack/react-start` plugin import
 *   and the build output under this host path (`hostPathLiteral("/dist")`,
 *   theme-sandbox-workspace.ts, the same since before the move). An
 *   own-config (`vite-dev`) workspace holds the Theme's own `vite.config.ts`
 *   (the generated config is `.morph/vite.preview.config.ts`), and no Theme
 *   could name this machine's workspace path, so one is left;
 * - no `.morph/astro.preview.config.mjs`, which every Astro plan writes and no
 *   Theme may (`NATIVE_RESERVED_PATH`).
 * Anything else is left as it is, as is a workspace `inUse` names (a server
 * of this process serving from it). Never throws: what it did, or why it did
 * nothing, is the answer, for the start's log.
 */
export async function removeLegacyStartWorkspace(
  workspacesRoot: string,
  previewId: string,
  options: Readonly<{
    inUse: (root: string) => boolean;
    /** For tests: what removes the directory (default `fs.rm`). */
    remove?: (target: string) => Promise<void>;
  }>,
): Promise<{ outcome: "absent" | "removed" | "kept" | "failed"; reason?: string }> {
  const legacy = path.join(workspacesRoot, previewId);
  try {
    const found = await fs.lstat(legacy).catch(() => null);
    if (!found) return { outcome: "absent" };
    if (!found.isDirectory()) {
      return { outcome: "kept", reason: "not a real directory" };
    }
    if (options.inUse(legacy)) {
      return { outcome: "kept", reason: "a running server serves from it" };
    }
    const configPath = path.join(legacy, "vite.config.ts");
    const config = await fs.lstat(configPath).catch(() => null);
    const text = config?.isFile() ? await fs.readFile(configPath, "utf8") : "";
    const outDir = JSON.stringify(`${legacy.split(path.sep).join("/")}/dist`);
    if (
      !text.includes('from "@tanstack/react-start/plugin/vite"') ||
      !text.includes(outDir)
    ) {
      return { outcome: "kept", reason: "no vite.config.ts a Start plan generated here" };
    }
    const astro = await fs
      .lstat(path.join(legacy, ASTRO_PREVIEW_CONFIG_PATH))
      .then(() => true)
      .catch((error: NodeJS.ErrnoException) => error.code !== "ENOENT");
    if (astro) return { outcome: "kept", reason: "an Astro workspace" };
    // Removes a link inside as a link; never follows one.
    await (options.remove ??
      ((target) => fs.rm(target, { recursive: true, force: true })))(legacy);
    return { outcome: "removed" };
  } catch (error) {
    return {
      outcome: "failed",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Makes `<root>/node_modules` safe to link or remove: a real directory of
 * Vite's own entries is moved aside (see `linkToolchainModules`); anything
 * else real is refused, left as it is. Returns what is left there: the
 * stats of a link, or null.
 */
async function moveLegacyModulesAside(
  root: string,
  hooks: Readonly<{ afterCheck?: () => Promise<void> }>,
): Promise<Stats | null> {
  const link = path.join(root, "node_modules");
  let existing: Stats | null = await fs.lstat(link).catch(() => null);
  if (existing && !existing.isSymbolicLink()) {
    const check = async () => {
      const foreign = (await fs.lstat(link)).isDirectory()
        ? (await fs.readdir(link)).filter(
            (entry) => !VITE_OWN_MODULES_ENTRIES.has(entry),
          )
        : null;
      if (foreign === null || foreign.length > 0) {
        throw new Error(
          `LOCAL_PREVIEW_WORKSPACE_MODULES: "${link}" is not the toolchain link Morph writes${
            foreign === null
              ? ""
              : ` (it holds ${foreign.slice(0, 3).map((entry) => `"${entry}"`).join(", ")}${foreign.length > 3 ? ", …" : ""})`
          }. Remove it; Morph links a workspace's packages itself.`,
        );
      }
    };
    await check();
    const aside = path.join(
      root,
      THEME_WORKSPACE_VITE_CACHE_RELATIVE_DIRECTORY,
      `node_modules.legacy-${Date.now()}-${randomUUID().slice(0, 8)}`,
    );
    await fs.mkdir(path.dirname(aside), { recursive: true });
    await hooks.afterCheck?.();
    await check();
    await fs.rename(link, aside);
    existing = null;
  }
  return existing;
}

/**
 * Stamps the content file a workspace holds with the dev server about to
 * serve it, by one rename. A workspace without one has nothing to stamp.
 */
async function stampPreviewInstance(root: string, instance: string): Promise<void> {
  const target = path.join(root, THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH);
  const text = await fs.readFile(target, "utf8").catch(() => null);
  if (text === null) return;
  await writeFileAtomically(target, withPreviewInstance(text, instance));
}

/**
 * Whether `target` already holds exactly `content`.
 *
 * A start lays its plan over a workspace that usually holds most of it
 * already. Writing a file that is already right is not harmless: it is a
 * filesystem event, and on macOS FSEvents can hand such an event to the
 * watcher of the dev server started a moment *after* the write. Measured on
 * the client lane (Mac, 2026-11-26): the generated `vite.config.ts`,
 * rewritten unchanged, arrived at the new server about 100 ms after it began
 * listening as a config change, and Vite restarted itself while the frame
 * was loading its first modules. Linux's inotify never reports a write made
 * before the watch, which is why only a Mac showed it.
 */
async function holdsSameContent(
  target: string,
  content: string | Uint8Array,
): Promise<boolean> {
  const onDisk = await fs.readFile(target).catch(() => null);
  if (onDisk === null) return false;
  return typeof content === "string"
    ? onDisk.equals(Buffer.from(content, "utf8"))
    : onDisk.equals(content);
}

/** The draft content snapshot's module in a workspace (`/workspace/...`). */
const CONTENT_SNAPSHOT_MODULE_PATH = `/workspace/${THEME_PREVIEW_CONTENT_SNAPSHOT_MODULE_PATH}`;

/** A text file a plan lays out, or null when it has none at `filePath`. */
function plannedText(
  files: readonly ThemeWorkspacePlanFile[],
  filePath: string,
): string | null {
  const file = files.find((candidate) => candidate.path === filePath);
  return file && "content" in file ? file.content : null;
}

/** The draft content snapshot a plan lays out, or null when it has none. */
function plannedContentText(
  files: readonly ThemeWorkspacePlanFile[],
): string | null {
  return plannedText(files, CONTENT_DATA_PATH);
}

/** No Theme source paths: only the `preview-content` kind is asked about. */
const NO_THEME_SOURCE_PATHS: ReadonlySet<string> = new Set();

/**
 * What decides, in this process, whether a start may reuse the dev server
 * already running for its preview: the plan's fingerprint without the draft
 * content snapshot — the two files `classifyWorkspacePath` calls
 * `preview-content`, the data file and its module.
 *
 * Every tab of one author shares a preview, and every start carries a fresh
 * content ticket, which the snapshot module holds verbatim. Compared whole,
 * no two starts matched, so each one restarted the dev server, and for those
 * seconds the other tabs' renewal found nothing serving. Content is data the
 * running server reads on each request; it is written into the reused server
 * below under the ticket rule a content sync is, so it needs no restart. The
 * sandbox transport reaches the same answer from its manifest diff
 * (`isContentOnlyChange`).
 *
 * Local only: the marker on disk is still the whole `workspaceFingerprint`,
 * which the sandbox transport reads and orders its own writes by.
 */
export function localPreviewReuseKey(
  files: readonly ThemeWorkspacePlanFile[],
): string {
  return themeWorkspaceFingerprint(
    files.filter(
      (file) =>
        classifyWorkspacePath(file.path, NO_THEME_SOURCE_PATHS) !==
        "preview-content",
    ),
  );
}

/** The origin of a URL, or null when it is not one this can read. */
function safeOrigin(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function withPreviewServerBase(
  origin: string,
  framework: ThemeFrameworkAdapter,
  runtime?: ThemePreviewRuntime,
): string {
  return new URL(framework.preview.framePath(runtime), `${origin}/`).toString();
}

function withReadyTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const SHA256_DIGEST = /^[0-9a-f]{64}$/;
/**
 * A preview id that is its own directory name: what Morph derives (32 hex
 * digits, theme-preview-session-id.ts) and the plain names tests use. Never
 * dot-first: the directories Morph keeps beside the workspaces
 * (`.start-<toolchain>`, `.binary-staging`) are, so no id can name one.
 */
const PREVIEW_ID_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,119}$/;
/**
 * Names a workspace may never have, compared without case (a macOS checkout
 * folds it): a `node_modules` among the workspaces is found by every sibling
 * walking up for a package, and was once the toolchain link itself.
 */
const RESERVED_PREVIEW_IDS: ReadonlySet<string> = new Set(["node_modules"]);

/**
 * Why a preview id cannot name a local workspace, or null.
 *
 * Refused, not rewritten: a name that had to be made safe is not the
 * preview the caller meant, and two ids rewritten alike would share one
 * workspace. Asked before anything is read or written for the id; an
 * authenticated sidecar caller can send any string here, even if the editor
 * only ever sends derived ids.
 */
export function previewIdProblem(previewId: string): string | null {
  if (!PREVIEW_ID_NAME.test(previewId)) {
    return `${JSON.stringify(previewId.slice(0, 130))} is not a preview id (letters, digits, "-", "_" and ".", not first, at most 120)`;
  }
  if (RESERVED_PREVIEW_IDS.has(previewId.toLowerCase())) {
    return `"${previewId}" is a reserved name`;
  }
  return null;
}

/** The largest staged file: matches the per-file ceiling for `src/` build inputs. */
const LOCAL_PREVIEW_MAX_BINARY_BYTES = THEME_SOURCE_ASSET_LIMITS.maxFileBytes;

/** A refused stage: the request was wrong, not the sidecar. */
export class LocalPreviewStagingError extends Error {
  constructor(reason: string) {
    super(`BINARY_STAGE_REFUSED: ${reason}.`);
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** A preview id as its directory name; throws for one `previewIdProblem` refuses. */
function workspaceDirectoryName(previewId: string): string {
  const problem = previewIdProblem(previewId);
  if (problem) throw new Error(`LOCAL_PREVIEW_ID_REFUSED: ${problem}.`);
  return previewId;
}

/**
 * Re-exported so the callers that already ask this module where a local
 * preview may live keep asking one place. The rule itself lives in
 * `local-preview-host`, which is pure, because the Worker imports it and this
 * module must never reach a Worker bundle.
 */
export { LOCAL_PREVIEW_HOST, isLoopbackPreviewHostname };

/**
 * Raised when the started server is polling for file changes.
 *
 * The `watch: { usePolling: false }` override below is load-bearing and, until
 * this check, was guarded only by a test that has to run alone to mean
 * anything: the defect is a race with the watcher's first scan, so it appears
 * only when a write lands immediately after `start()`. Anything that keeps the
 * watcher busy first — a prior request, a full suite, a CI machine under load —
 * hides it. A structural check has none of that dependence. The merged config
 * either says polling or it does not, on any machine, under any load, on every
 * start.
 */
export const LOCAL_PREVIEW_POLLING_WATCHER = "LOCAL_PREVIEW_POLLING_WATCHER";

/**
 * The record of a workspace this transport just laid out, judged against
 * those files. A plan without the capture has none to read.
 */
async function routeManifestOf(
  root: string,
  prepared: Readonly<{
    routeRegistry: unknown;
    workspaceFiles: Parameters<typeof workspaceRouteSource>[0];
  }>,
): Promise<RouteManifestCapture> {
  const framework = plannedRouteManifestCapture(prepared.workspaceFiles);
  if (!framework) {
    return {
      status: "unavailable",
      reason: prepared.routeRegistry ? "client-preview" : "not-start",
    };
  }
  return judgeRouteRecordRead(
    await boundRouteRecordRead(
      readLocalRouteRecord(path.join(root, ROUTE_MANIFEST_RECORD_PATH)),
    ),
    workspaceRouteSource(prepared.workspaceFiles),
    framework,
  );
}

/**
 * A workspace's route manifest record off disk, within bounds. The record
 * is the Theme's to write, so the path is opened once and everything is
 * decided on that descriptor:
 * - `O_NOFOLLOW`: a symbolic link is named, not followed;
 * - `O_NONBLOCK`: opening a FIFO or a device returns at once, and `fstat`
 *   on the descriptor then names anything that is no regular file;
 * - at most the cap and one byte are read from it, so a file that grows or
 *   is replaced after the open still cannot load more.
 * A path with nothing at it is `absent`; anything else that cannot be read
 * is `failed`.
 */
export async function readLocalRouteRecord(
  file: string,
): Promise<RouteRecordRead> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(
      file,
      fsSync.constants.O_RDONLY |
        fsSync.constants.O_NOFOLLOW |
        fsSync.constants.O_NONBLOCK,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    // What `O_NOFOLLOW` answers for a symbolic link (EMLINK on some BSDs).
    if (code === "ELOOP" || code === "EMLINK") return { kind: "symlink" };
    return { kind: "failed" };
  }
  try {
    if (!(await handle.stat()).isFile()) return { kind: "not-regular" };
    const buffer = Buffer.alloc(ROUTE_MANIFEST_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
        length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > ROUTE_MANIFEST_MAX_BYTES) return { kind: "too-large" };
    return { kind: "text", text: buffer.subarray(0, length).toString("utf8") };
  } catch {
    return { kind: "failed" };
  } finally {
    await handle.close().catch(() => {});
  }
}

export class LocalVitePreviewServer implements ThemePreviewServer {
  private readonly workspacesRoot: string;
  private readonly toolchainRoot: string;
  private readonly approvedDependencies: ReadonlySet<string>;
  private readonly readyTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly maxLogLines: number;
  private readonly maxRunningPreviews: number;
  /** When each preview was last started, written to or asked about. */
  private readonly lastUsedAt = new Map<string, number>();
  /**
   * Starts accepted and not yet answered, per preview. Each holds a slot
   * from the moment it is accepted, so two starts at once never both find
   * the one free slot; and a preview with a start pending is never the one
   * stopped to make room (its start would be queued behind the stop, and
   * the stop behind a start waiting for room: neither would finish).
   */
  private readonly acceptedStarts = new Map<string, number>();
  /** Room is made one start at a time. */
  private capacityTurn: Promise<void> = Promise.resolve();
  private readonly port: number;
  private readonly running = new Map<string, RunningPreview>();
  /**
   * Per preview, the version last written to each file and the generation
   * it was read at, and the writes queued behind one another so that
   * comparing against it and writing are one step. See
   * `preview-write-fence.ts`.
   */
  private readonly fenceLedgers = new Map<string, FenceLedgerRecord>();
  private readonly writeQueues = new Map<string, Promise<unknown>>();
  private readonly maxStagedBytes: number;
  private readonly stagedTtlMs: number;
  private readonly staleTempMs: number;
  private readonly stagedGraceMs: number;
  /**
   * This process's session, for `servedInstance`: a fresh value whenever the
   * transport starts, so a serial is only ever compared with another from
   * the same run.
   */
  private readonly servedSession = randomUUID();
  /** Per preview, how many servers this session has started for it. */
  private readonly servedSerials = new Map<string, number>();
  /** Per preview, the port its last Start server bound (`portFor`). */
  private readonly boundPorts = new Map<string, number>();
  /** `LocalVitePreviewServerOptions.trustNativePreview`. */
  private readonly trustNativePreview: boolean;
  private readonly prebuildAssetCacheStore?: PrebuildGeneratedAssetCacheStore;
  private readonly prebuildBlobStore?: ThemeSourceBlobStore;
  private readonly onPrebuildProgress?: (event: PrebuildProgressEvent) => void;

  constructor(options: LocalVitePreviewServerOptions = {}) {
    this.trustNativePreview = options.trustNativePreview === true;
    this.prebuildAssetCacheStore = options.prebuildAssetCacheStore;
    this.prebuildBlobStore = options.prebuildBlobStore;
    this.onPrebuildProgress = options.onPrebuildProgress;
    this.workspacesRoot = path.resolve(
      options.workspacesRoot ?? path.join(process.cwd(), ".morph-previews"),
    );
    this.toolchainRoot = path.resolve(options.toolchainRoot ?? process.cwd());
    this.approvedDependencies = new Set(
      options.approvedDependencies ?? DEFAULT_APPROVED_DEPENDENCIES,
    );
    this.readyTimeoutMs = options.readyTimeoutMs ?? 60_000;
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5_000;
    this.maxLogLines = options.maxLogLines ?? 200;
    this.maxRunningPreviews = Math.max(1, options.maxRunningPreviews ?? 4);
    this.port = options.port ?? 0;
    this.maxStagedBytes = options.maxStagedBytes ?? 64 * 1024 * 1024;
    this.stagedTtlMs = options.stagedTtlMs ?? 60 * 60 * 1000;
    this.staleTempMs = options.staleTempMs ?? 10 * 60 * 1000;
    this.stagedGraceMs = options.stagedGraceMs ?? 10 * 60 * 1000;
  }

  /**
   * The host path a preview's workspace lives in, for the framework its Theme
   * records (Start when none): a Start workspace in the private parent of its
   * toolchain (`startWorkspacesParent`), a framework with its own dev server
   * (Astro) directly under the workspaces root. Throws for an id
   * `previewIdProblem` refuses. Everything after a start uses the root that
   * start recorded (`RunningPreview.root`).
   */
  workspaceRootFor(
    previewId: string,
    framework: string = UNRECORDED_THEME_FRAMEWORK,
  ): string {
    const resolved = resolveThemeFramework(framework, { astroThemes: true });
    if (!resolved.ok) throw new Error(resolved.message);
    return this.workspaceRootIn(previewId, resolved.framework);
  }

  private workspaceRootIn(
    previewId: string,
    framework: ThemeFrameworkAdapter,
  ): string {
    const name = workspaceDirectoryName(previewId);
    return framework.preview.devServer
      ? path.join(this.workspacesRoot, name)
      : path.join(this.startWorkspacesParentFor(framework), name);
  }

  /** See `startWorkspacesParent`. */
  private startWorkspacesParentFor(framework: ThemeFrameworkAdapter): string {
    return startWorkspacesParent(
      this.workspacesRoot,
      path.join(this.toolchainRootFor(framework.id), "node_modules"),
    );
  }

  /**
   * Whether the framework's pinned packages are installed here.
   *
   * The container's toolchain is at a fixed path and the image guarantees it
   * is installed. Here it is the same lockfile installed into
   * sandbox/toolchains/ (`pnpm toolchain:start`, `pnpm toolchain:astro`), so
   * a local preview runs what a container runs; a workspace reaches it
   * through the `node_modules` link this transport writes (in the workspace,
   * or for Start in its private parent), never the Morph app's own packages.
   * Without it the start is refused in one sentence, instead of failing as a
   * resolution error several layers down that reads like a Theme bug.
   */
  private toolchainProblem(toolchain: LocalThemeToolchainRef): string | null {
    const problem = localThemeToolchainProblem(toolchain, this.toolchainRoot);
    return problem ? `LOCAL_PREVIEW_TOOLCHAIN_MISSING: ${problem}` : null;
  }

  /**
   * Where a toolchain is in this checkout; see `toolchainProblem`. A
   * framework's baseline, or the toolchain a Theme's own files choose
   * (theme-toolchain-selection.ts).
   */
  private toolchainRootFor(toolchain: LocalThemeToolchainRef): string {
    return localThemeToolchainRoot(toolchain, this.toolchainRoot);
  }

  /**
   * Starts, or re-uses, the dev server for a Theme.
   *
   * The two questions the sandbox transport asks separately are asked
   * separately here too, because they have different answers: whether the
   * workspace on disk is already exactly this plan, and whether a server is
   * already watching it.
   *
   * A matching workspace keeps its running server, so asking twice for the same
   * revision does not restart anything. A changed plan stops the old server
   * first: Vite can keep serving a route graph compiled from files that are
   * already gone, and a preview that shows a page the author just deleted is
   * worse than one that takes a moment to come back.
   */
  async start(
    input: StartPreviewServerInput,
  ): Promise<StartPreviewServerResult> {
    const id = input.previewId;
    this.acceptedStarts.set(id, (this.acceptedStarts.get(id) ?? 0) + 1);
    try {
      return await this.startAccepted(input);
    } finally {
      const left = (this.acceptedStarts.get(id) ?? 1) - 1;
      if (left > 0) this.acceptedStarts.set(id, left);
      else this.acceptedStarts.delete(id);
    }
  }

  private async startAccepted(
    input: StartPreviewServerInput,
  ): Promise<StartPreviewServerResult> {
    const requestStartedAt = Date.now();
    const logs: string[] = [];
    // The id names a directory: refused before anything is read, written or
    // recorded for it (`previewIdProblem`).
    const idProblem = previewIdProblem(input.previewId);
    if (idProblem) {
      return {
        ok: false,
        stage: "preview-id",
        errorMessage: `LOCAL_PREVIEW_ID_REFUSED: ${idProblem}.`,
        logs,
      };
    }
    this.touch(input.previewId);
    const addLog = boundedPreviewLogAppender(logs, {
      maxLines: this.maxLogLines,
    });

    // A local transport must not be reachable off this machine. Refused rather
    // than ignored: a caller that configured a preview hostname expects that
    // name to be where the preview is, and silently serving somewhere else is
    // how an editor ends up framing an address nothing resolves.
    if (!isLoopbackPreviewHostname(input.previewHostname)) {
      return {
        ok: false,
        stage: "preview-origin",
        errorMessage: `LOCAL_PREVIEW_NOT_LOOPBACK: A locally-run Live Preview binds loopback only, but the configured preview host is "${input.previewHostname}".`,
        logs,
      };
    }

    // The framework the Theme records, before anything is laid out or run;
    // one Morph cannot preview is not previewed as another.
    const recordedFramework = resolveThemeFramework(input.framework, {
      astroThemes: input.astroThemes === true,
    });
    if (!recordedFramework.ok) {
      return {
        ok: false,
        stage: "preview-framework",
        errorMessage: recordedFramework.message,
        logs,
      };
    }
    const framework = recordedFramework.framework;

    const root = this.workspaceRootIn(input.previewId, framework);
    // A preview has no build record: its toolchain is the one the Theme's
    // own files choose, as a new build of them records.
    const toolchain = selectThemeToolchain(framework.id, input.files);
    const toolchainFailure = this.toolchainProblem(toolchain);
    if (toolchainFailure) {
      return {
        ok: false,
        stage: "preview-toolchain",
        errorMessage: toolchainFailure,
        logs,
      };
    }
    // The generated config is read by a toolchain resolving against the real
    // filesystem, so it is told the real root. Plan paths stay in the
    // workspace's own vocabulary, which the writer below translates.
    const hostWorkspaceRoot = root.split(path.sep).join("/");

    const workspacePlanStartedAt = Date.now();
    let prepared: ReturnType<typeof framework.planWorkspace>;
    try {
      // Uploads are addressed by digest. Apply the narrower public quota
      // once the start request supplies the destination of each blob.
      for (const file of input.files) {
        if ("binary" in file && file.binary &&
            file.binary.sizeBytes > maxBinaryFileBytesForPath(file.path)) {
          throw new Error(`BINARY_TOO_LARGE: "${file.path}" exceeds its file size limit.`);
        }
      }
      prepared = framework.planWorkspace({
        files: input.files,
        entry: input.entry,
        buildId: input.previewId,
        dependencies: input.dependencies,
        approvedDependencies: this.approvedDependencies,
        mode: "preview-server",
        previewContent: input.previewContent,
        astroHidePlan: input.astroHidePlan,
        previewRuntime: input.previewRuntime,
        ...(input.externalAssets && input.externalAssets.length > 0
          ? { externalAssets: input.externalAssets }
          : {}),
        hostWorkspaceRoot,
        toolchainRoot: this.toolchainRootFor(toolchain).split(path.sep).join("/"),
        nativeStartBuild: input.nativeStartBuild === true,
      });
    } catch (error) {
      // The plan throws for a Theme it cannot read (a route file saved
      // half-written). Answered, as the container's server does: thrown, the
      // sidecar would wrap the reason the author is to read.
      await this.retireRefusedStart(input, addLog);
      return {
        ok: false,
        stage: "preview-workspace",
        errorMessage:
          error instanceof Error
            ? error.message
            : "Could not plan the Theme workspace.",
        logs,
      };
    }
    const workspacePlanMs = Date.now() - workspacePlanStartedAt;
    if (!prepared.ok) {
      await this.retireRefusedStart(input, addLog);
      return {
        ok: false,
        stage: prepared.stage,
        errorMessage: prepared.errorMessage,
        logs,
      };
    }
    // A Theme's own config runs as the developer here; only by their
    // explicit opt-in (`localNativePreviewUntrustedMessage`). Refused before
    // anything is laid out or run.
    if (prepared.devServer?.kind === "vite-dev" && !this.trustNativePreview) {
      await this.retireRefusedStart(input, addLog);
      return {
        ok: false,
        stage: NATIVE_PREVIEW_STAGE,
        errorMessage: localNativePreviewUntrustedMessage(),
        logs,
      };
    }
    const reuseKey = localPreviewReuseKey(prepared.workspaceFiles);

    // Everything that reads or replaces this preview's workspace or server
    // runs in the preview's one queue, with `writeFiles`: a sync cannot land
    // between a start's reconciliation and its writes, nor on a server that
    // is being replaced, and a start cannot reuse a server that one queued
    // ahead of it is about to replace.
    return this.serialised(
      input.previewId,
      async (): Promise<StartPreviewServerResult> => {
        // Judged here, in the queue, against what has actually been written:
        // a start read before a newer one — or before a sync of a newer save —
        // must not lay the older files back over it. Refused whole, as a fenced
        // sync is; the same version passes. The ledger is raised only once
        // the start has laid its files out — a start refused or failed here
        // raises nothing.
        const ledgerBefore = this.fenceLedgers.get(input.previewId) ?? {
          files: {},
          readAt: {},
          generation: 0,
        };
        const plan = planFencedStart(ledgerBefore, {
          versions: input.fileVersions ?? {},
          generation: input.sourceGeneration ?? null,
        });
        if (plan.staleGeneration) {
          return {
            ok: false,
            stage: "preview-start-stale",
            errorMessage: `PREVIEW_START_STALE: the workspace was already laid out from source generation ${ledgerBefore.generation}; this start was read at ${input.sourceGeneration}.`,
            logs,
          };
        }
        if (plan.stale.length > 0) {
          return {
            ok: false,
            stage: "preview-start-stale",
            errorMessage: `PREVIEW_START_STALE: a newer version of ${plan.stale
              .slice(0, 3)
              .join(
                ", ",
              )}${plan.stale.length > 3 ? ", …" : ""} is already laid out.`,
            logs,
          };
        }
        const recordLaidOut = () =>
          this.fenceLedgers.set(input.previewId, plan.ledger);
        const existing = this.running.get(input.previewId);
        const previewRuntime: ThemePreviewRuntime =
          input.previewRuntime ?? "client";
        if (
          existing &&
          existing.reuseKey !== null &&
          existing.reuseKey === reuseKey &&
          existing.previewRuntime === previewRuntime &&
          // A child that died keeps its entry; reusing it would answer ok
          // for an address nothing listens on. It falls through to a restart.
          existing.server.listening()
        ) {
          // Every file it names apart from the content snapshot is the one
          // already there. The snapshot may differ in its ticket and in its
          // content; it is written under the rule a content sync is — only a
          // higher ticket replaces what is on disk.
          recordLaidOut();
          // The same files, planned under this start's identity.
          this.running.set(input.previewId, {
            ...existing,
            config: input.previewConfig ?? null,
          });
          const plannedContent = plannedContentText(prepared.workspaceFiles);
          if (plannedContent !== null) {
            const written = await this.writeContentNow(
              input.previewId,
              plannedContent,
            );
            // The Worker reads the data file; a page in the browser loads the
            // snapshot module, so the same snapshot goes there too — but only
            // when the data file took it, so an older start never puts its
            // module over the newer content on disk.
            const plannedModule = plannedText(
              prepared.workspaceFiles,
              CONTENT_SNAPSHOT_MODULE_PATH,
            );
            if (written.outcome === "written" && plannedModule !== null) {
              await writeFileAtomically(
                path.join(
                  existing.root,
                  THEME_PREVIEW_CONTENT_SNAPSHOT_MODULE_PATH,
                ),
                plannedModule,
              );
            }
            if (written.outcome === "conflict") {
              addLog(
                `PREVIEW_CONTENT_TICKET_CONFLICT: this start's snapshot names ticket ${written.ticket} with other content than the one already laid out; the one on disk was kept.`,
              );
            }
          }
          return {
            ok: true,
            url: existing.url,
            processId: undefined,
            readyMs: 0,
            timings: this.timings({
              requestStartedAt,
              workspacePlanMs,
              workspaceReused: true,
              reusedProcess: true,
            }),
            hoistedContentFields: prepared.hoistedContentFields,
            warnings: prepared.previewWarnings,
            logs,
            // The same files, so the same bridge, on the same server.
            serving: existing.serving,
            routeManifest: await routeManifestOf(root, prepared),
          };
        }
        if (existing) {
          await this.stop(input.previewId);
          this.touch(input.previewId);
        }
        // Room for this server, before it takes its share of the machine.
        await this.makeRoom(input.previewId, addLog);

        const workspaceStartedAt = Date.now();
        let mkdirCalls = 0;
        let writeCalls = 0;
        let deleteCalls = 0;
        const writer = new LocalThemeWorkspaceWriter({ root });
        const measured: ThemeWorkspaceWriter = {
          async mkdir(dirPath, options) {
            mkdirCalls += 1;
            await writer.mkdir(dirPath, options);
          },
          // A file that already holds what the plan says is left alone, so
          // the server started next is not told about a write that changed
          // nothing (see holdsSameContent). Only real writes are counted.
          async writeFile(filePath, content) {
            if (await holdsSameContent(writer.hostPath(filePath), content)) {
              return;
            }
            writeCalls += 1;
            await writer.writeFile(filePath, content);
          },
          listFiles: (dirPath, options) => writer.listFiles(dirPath, options),
          async deleteFile(filePath) {
            deleteCalls += 1;
            await writer.deleteFile(filePath);
          },
        };

        const toolchainModules = path.join(
          this.toolchainRootFor(toolchain),
          "node_modules",
        );
        try {
          // A Start workspace's parent and its one toolchain link, before
          // anything of the workspace is written: a parent linked elsewhere
          // is refused here, never laid out under or retargeted.
          if (!framework.preview.devServer) {
            await ensureStartToolchainParent(path.dirname(root), toolchainModules);
          }
          // The marker means one thing: every file of this plan is on disk. It
          // is withdrawn before the first file changes, so a start that fails
          // halfway leaves no marker a later start could trust, and it is
          // committed only after the last file is written. It does not say
          // that Vite came up; that is the running server's to say.
          await writer.mkdir("/workspace", { recursive: true });
          await writer.writeFile(
            `/workspace/${THEME_PREVIEW_WORKSPACE_FINGERPRINT_RELATIVE_PATH}`,
            "dirty",
          );
          // A snapshot already here with a higher ticket was written by a
          // content sync after this start read its drafts; it stays.
          const onDisk = await fs
            .readFile(path.join(root, THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH), "utf8")
            .catch(() => null);
          const plannedContent = plannedContentText(prepared.workspaceFiles);
          const workspaceFiles =
            onDisk !== null &&
            plannedContent !== null &&
            previewContentTicket(onDisk) > previewContentTicket(plannedContent)
              ? prepared.workspaceFiles.map((file) =>
                  file.path === CONTENT_DATA_PATH
                    ? { path: file.path, content: onDisk }
                    : file,
                )
              : prepared.workspaceFiles;
          await materializeThemeSandboxWorkspace(
            measured,
            workspaceFiles,
            {
              // Staged ahead of this start when it came over the sidecar, which
              // cannot carry a loader; handed in directly when run in-process.
              loadBinary:
                input.loadBinary ??
                ((ref, filePath) =>
                  this.readStagedBinary(input.previewId, ref, filePath)),
            },
          );
          // Committed last, so a partial write can never make a later start trust
          // an incomplete workspace. The in-memory reuse key is what actually
          // decides reuse in this process; this is the same marker the
          // sandbox writes, for a start that follows a process restart.
          await writer.writeFile(
            `/workspace/${THEME_PREVIEW_WORKSPACE_FINGERPRINT_RELATIVE_PATH}`,
            prepared.workspaceFingerprint,
          );
          // Every dev server resolves the toolchain's packages by walking up
          // from the workspace: a framework's own dev server through a link
          // in it, as a container's does; a Start server through its
          // parent's, checked above, which Tailwind's scan of the workspace
          // never reads (startWorkspacesParent).
          if (framework.preview.devServer) {
            await linkToolchainModules(root, toolchainModules);
          } else {
            await clearStartWorkspaceModules(root);
          }
          // Laid out whole: what the ledger records is now on disk, whether
          // or not the server that follows comes up.
          recordLaidOut();
        } catch (error) {
          return {
            ok: false,
            stage: "preview-workspace",
            errorMessage:
              error instanceof Error
                ? error.message
                : "Could not lay out the Theme workspace.",
            logs,
          };
        }
        const workspaceMaterializeMs = Date.now() - workspaceStartedAt;
        // This id's Start workspace from before the move, if it is provably
        // one; a failure is logged, never the start's.
        if (!framework.preview.devServer) {
          const legacy = await removeLegacyStartWorkspace(
            this.workspacesRoot,
            input.previewId,
            {
              inUse: (dir) =>
                [...this.running.values()].some(
                  (running) => path.resolve(running.root) === path.resolve(dir),
                ),
            },
          );
          if (legacy.outcome === "removed" || legacy.outcome === "failed") {
            addLog(
              `LOCAL_PREVIEW_LEGACY_WORKSPACE: ${legacy.outcome} "${path.join(this.workspacesRoot, input.previewId)}"${legacy.reason ? `: ${legacy.reason}` : ""}`,
            );
          }
        }
        if (deleteCalls > 0) {
          addLog(
            `Removed ${deleteCalls} file(s) an older workspace plan had left behind.`,
          );
        }
        const workspaceMs = Date.now() - workspaceStartedAt;

        const startedAt = Date.now();
        // The plan names its own dev server when it is not its framework's:
        // a Start Theme previewed with its own configuration (`vite-dev`).
        const devServer = prepared.devServer ?? framework.preview.devServer;
        const frameworkDevServer = devServer?.kind === "astro-dev";
        if (frameworkDevServer && framework.id === "astro") {
          const textSources = input.files.flatMap((file) =>
            !isBinaryWorkspaceFile(file)
              ? [{ path: file.path, content: file.content }]
              : [],
          );
          const binaryRefs = input.files.flatMap((file) =>
            isBinaryWorkspaceFile(file)
              ? [
                  {
                    path: file.path,
                    digest: file.binary.digest,
                    sizeBytes: file.binary.sizeBytes,
                  },
                ]
              : [],
          );
          const fallbackStores =
            this.prebuildAssetCacheStore && this.prebuildBlobStore
              ? null
              : createDiskPrebuildStores(
                  path.join(this.workspacesRoot, ".prebuild-cache"),
                );
          const prebuildScope =
            /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(input.previewId)
              ? input.previewId
              : createHash("sha256").update(input.previewId).digest("hex");
          const prebuildOutcome = await ensurePrebuildGeneratedAssets({
            workspaceRoot: root,
            files: textSources,
            binaryFiles: binaryRefs,
            scope: prebuildScope,
            ...(input.sourceGeneration !== undefined
              ? { revisionId: `gen-${input.sourceGeneration}` }
              : {}),
            cacheStore:
              this.prebuildAssetCacheStore ?? fallbackStores!.cacheStore,
            blobStore: this.prebuildBlobStore ?? fallbackStores!.blobStore,
            tools: {
              modules: localThemeToolchainModules("astro", this.toolchainRoot),
              configPath: devServer.configPath,
              env: { NODE_ENV: "development", ...devServer.env },
            },
            onProgress: (event) => {
              addLog(event.message);
              this.onPrebuildProgress?.(event);
            },
          });
          if (
            prebuildOutcome.status === "refused" ||
            prebuildOutcome.status === "failed"
          ) {
            // As on the cloud transport: `astro dev` never runs `prebuild`.
            addLog(
              `PREVIEW_PREBUILD_SKIPPED: ${prebuildOutcome.code}: ${prebuildOutcome.message}`,
            );
          }
          if (prebuildOutcome.status === "cache-hit") {
            addLog(
              `PREBUILD_CACHE_HIT: restored ${prebuildOutcome.restoredCount} generated assets in ${prebuildOutcome.elapsedMs}ms (0 puts).`,
            );
          } else if (prebuildOutcome.status === "generated") {
            addLog(
              `PREBUILD_GENERATED: created ${prebuildOutcome.generatedFiles.length} assets in ${prebuildOutcome.elapsedMs}ms (${prebuildOutcome.r2Ops.puts} puts).`,
            );
          }
        }
        if (input.previewRuntime === "start" || devServer) {
          try {
            // Stamped into the content file before the server starts, so its
            // Worker names this server and no earlier one on the probe.
            const instance = randomUUID();
            await stampPreviewInstance(root, instance);
            // A Start child names the instance this process mints for it on
            // every response, as the in-process server does, and confirms it
            // back; so does a Start child running the project's own config
            // (`vite-dev`). A framework's own dev server is handed none.
            const minted = frameworkDevServer
              ? null
              : this.nextServedInstance(input.previewId);
            const servedTiming = minted
              ? `${PREVIEW_SERVED_INSTANCE_TIMING};desc="${formatPreviewServedInstance(minted)}"`
              : null;
            const child = await this.startChildServer(
              root,
              addLog,
              devServer,
              servedTiming,
              // The Start child's Vite runs the route generator: it is
              // started with the capture hook this plan laid out, on the
              // generated config or the project's own.
              !frameworkDevServer &&
                plansRouteManifestCapture(prepared.workspaceFiles),
              // A framework's own dev server keeps the transport's port as
              // it always has; a Start child, on the generated config or the
              // project's own (`vite-dev`), asks for its address back.
              frameworkDevServer
                ? this.port
                : this.portFor(input.previewId),
              input.siteEnv,
            );
            if (!frameworkDevServer) {
              this.boundPorts.set(input.previewId, child.port);
            }
            // Registered only when the child confirmed exactly what it was
            // handed; anything else leaves it unknown, and the preview serves.
            const servedInstance =
              minted && child.servedTiming === servedTiming ? minted : null;
            if (minted && !servedInstance) {
              addLog(
                "Start child did not confirm its served instance; the instance serving this preview is unknown.",
              );
            }
            const origin = `http://${LOCAL_PREVIEW_HOST}:${child.port}`;
            const url = withPreviewServerBase(
              origin,
              framework,
              input.previewRuntime,
            );
            const childServing: PreviewServing | null = prepared.previewBridge
              ? { bridge: prepared.previewBridge, instance: servedInstance }
              : null;
            const planned = plannedRouteManifestCapture(prepared.workspaceFiles);
            this.running.set(input.previewId, {
              root,
              reuseKey,
              previewRuntime,
              // Launched with the Start hook above, or an Astro dev server
              // whose integration records from astro:routes:resolved.
              capturesRoutes: frameworkDevServer
                ? planned === "astro"
                : planned === "tanstack-start",
              url,
              origin,
              server: child.handle,
              confirmsContent: true,
              instance,
              servedInstance,
              serving: childServing,
              config: input.previewConfig ?? null,
            });
            return {
              ok: true,
              url,
              processId: undefined,
              readyMs: Date.now() - startedAt,
              timings: {
                ...this.timings({
                  requestStartedAt,
                  workspacePlanMs,
                  workspaceReused: false,
                  reusedProcess: false,
                }),
                workspaceMs,
                workspaceMaterializeMs,
                mkdirCalls,
                writeCalls,
                readCalls: 0,
                viteReadyMs: Date.now() - startedAt,
              },
              hoistedContentFields: prepared.hoistedContentFields,
              warnings: prepared.previewWarnings,
              logs,
              serving: childServing,
              routeManifest: await routeManifestOf(root, prepared),
            };
          } catch (error) {
            // The child holds its port strictly: one taken meanwhile fails
            // this start, and the next one asks for any port.
            this.boundPorts.delete(input.previewId);
            return {
              ok: false,
              stage: "preview-server-start",
              errorMessage:
                error instanceof Error ? error.message : "Failed to start preview",
              logs,
            };
          }
        }
        let server: ViteDevServer | null = null;
        const servedInstance = this.nextServedInstance(input.previewId);
        const servedTiming = `${PREVIEW_SERVED_INSTANCE_TIMING};desc="${formatPreviewServedInstance(servedInstance)}"`;
        try {
          // The Start toolchain's Vite, never the Morph app's.
          const { vite } = await loadLocalStartToolchain(this.toolchainRoot);
          server = await vite.createServer({
            // The same generated config the container runs, pointed at this root.
            configFile: path.join(root, "vite.config.ts"),
            root,
            // This preview's own cache: the default is under the workspace's
            // `node_modules`, the toolchain link every preview shares.
            cacheDir: localPreviewViteCacheDir(root),
            // Host and port are this transport's decisions, not the Theme's: the
            // config states what may be served, never where. Inline options merge
            // over the file's, so `server.fs` and `hmr` still come from it — but
            // `watch` is overridden, and the reason is a command anyone can run
            // rather than a theory:
            //
            //   pnpm exec vitest run src/lib/storefront/service/local-preview-sidecar.test.ts
            //
            // Remove `usePolling: false` and "serves a Theme the Worker can reach"
            // goes red: an edit written through `/applyFiles` never reaches the
            // served module. Put it back and the file is green. The generated config
            // polls because a container's writes arrive through the Sandbox API
            // rather than as filesystem events; a local write *is* a filesystem
            // event, and polling is what loses it.
            //
            // Why polling loses it is not established. The shape of the evidence —
            // red on an idle machine, green inside the full suite where the load is
            // higher — points at the watcher's first scan, but that is a hypothesis
            // and not a measurement. Read that test's verdict only when it runs
            // alone: a green `pnpm test` says nothing about this option.
            server: {
              host: LOCAL_PREVIEW_HOST,
              port: this.portFor(input.previewId),
              // The generated config is the plan's, never an author's file:
              // a changed one is a changed plan, which this transport answers
              // by stopping this server and starting another. Vite's own
              // restart on a config change is therefore never wanted here,
              // and it is harmful: a restart drops every connection, and a
              // frame loading its first modules at that moment never comes up
              // (see holdsSameContent for how a stale event reaches it).
              // A save's temporary file is none of the Theme's either:
              // chokidar's own "~" filter holds only for inotify with
              // `atomic`, never for macOS FSEvents (ATOMIC_WRITE_TEMP_PATTERN).
              watch: {
                usePolling: false,
                ignored: [
                  (watched: string) =>
                    path.resolve(watched) ===
                    path.resolve(root, "vite.config.ts"),
                  ATOMIC_WRITE_TEMP_PATTERN,
                ],
              },
            },
            clearScreen: false,
            customLogger: this.previewLogger(vite, addLog),
            // Added here, in this process, rather than to the generated
            // config: the workspace — and so its fingerprint — stays exactly
            // the plan's, while every response says which start served it.
            plugins: [
              {
                name: "morph-preview-served-instance",
                configureServer(dev) {
                  dev.middlewares.use((_request, response, next) => {
                    response.setHeader("Server-Timing", servedTiming);
                    next();
                  });
                },
              },
            ],
          });
          // Asserted on the merged configuration rather than trusted from the
          // options passed in: the generated config asks for polling, these
          // options override it, and Vite resolves the two. Reading the result is
          // the only way to know which one won — and the failure this prevents is
          // silent, because a polling watcher serves a Theme perfectly well and
          // only loses the writes that arrive while it is still enumerating.
          if (server.config.server.watch?.usePolling) {
            throw new Error(
              `${LOCAL_PREVIEW_POLLING_WATCHER}: this transport needs native filesystem events, and the resolved Vite config asks for polling. A local write is a filesystem event; polling is what loses it while the watcher's first scan is still running. The generated config polls because a container's writes arrive through the Sandbox API instead — so the override belongs here, in the transport that does not use it.`,
            );
          }

          await withReadyTimeout(
            server.listen(),
            this.readyTimeoutMs,
            `LOCAL_PREVIEW_TIMEOUT: Vite did not start listening within ${this.readyTimeoutMs}ms.`,
          );
          const address = server.httpServer?.address();
          const boundPort =
            address && typeof address === "object" ? address.port : null;
          if (!boundPort) {
            throw new Error(
              "LOCAL_PREVIEW_NO_PORT: Vite started without a listening socket.",
            );
          }

          this.boundPorts.set(input.previewId, boundPort);
          const origin = `http://${LOCAL_PREVIEW_HOST}:${boundPort}`;
          const url = withPreviewServerBase(
            origin,
            framework,
            input.previewRuntime,
          );
          // Bound to the instance this server names on every response.
          const serving: PreviewServing | null = prepared.previewBridge
            ? { bridge: prepared.previewBridge, instance: servedInstance }
            : null;
          this.running.set(input.previewId, {
            root,
            reuseKey,
            previewRuntime,
            capturesRoutes: false,
            url,
            origin,
            server: {
              listening: () => server!.httpServer?.listening === true,
              close: () => this.closeServer(server!),
            },
            // The client-only preview has no Worker to read a snapshot.
            confirmsContent: false,
            instance: null,
            servedInstance,
            serving,
            config: input.previewConfig ?? null,
          });

          return {
            ok: true,
            url,
            processId: undefined,
            readyMs: Date.now() - startedAt,
            timings: {
              ...this.timings({
                requestStartedAt,
                workspacePlanMs,
                workspaceReused: false,
                reusedProcess: false,
              }),
              workspaceMs,
              workspaceMaterializeMs,
              mkdirCalls,
              writeCalls,
              // Reconciliation deletes have no field in this result shape, which is
              // the sandbox's. They are counted and logged instead of being
              // reported as reads, which is what they are not.
              readCalls: 0,
              viteReadyMs: Date.now() - startedAt,
            },
            hoistedContentFields: prepared.hoistedContentFields,
            warnings: prepared.previewWarnings,
            logs,
            serving,
            // The client-only preview: its Vite runs no route generator.
            routeManifest: await routeManifestOf(root, prepared),
          };
        } catch (error) {
          if (server) await this.closeServer(server).catch(() => {});
          return {
            ok: false,
            stage: "preview-server-start",
            errorMessage:
              error instanceof Error
                ? error.message
                : "Failed to start preview",
            logs,
          };
        }
      },
    );
  }

  /**
   * Whether the server this process started is still listening, on this
   * preview's address.
   *
   * The sandbox compares hostnames where this compares origins, and the
   * difference is real rather than an oversight: a developer reaches the
   * sandbox through a proxy that rewrites the scheme and port and leaves the
   * host alone, so origins never match there. Nothing sits between the editor
   * and this server — it frames the exact address returned — so an origin is
   * both comparable and the stricter question.
   */
  async isServing(input: {
    previewId: string;
    previewHostname: string;
    expectedOrigin?: string | null;
  }): Promise<boolean> {
    const running = this.running.get(input.previewId);
    if (!running) return false;
    if (!running.server.listening()) return false;
    // An editor asking about its preview is using it.
    this.touch(input.previewId);
    if (!input.expectedOrigin) return true;
    const expected = safeOrigin(input.expectedOrigin);
    return expected !== null && expected === running.origin;
  }

  /**
   * The instance registered for `previewId` now, or null for none (or one
   * that names none). Whether it is still serving is `isServing`'s to say.
   */
  servedInstanceFor(previewId: string): PreviewServedInstance | null {
    return this.running.get(previewId)?.servedInstance ?? null;
  }

  /**
   * The port a new Start server for `previewId` asks for.
   *
   * A frame whose server another start replaced is reloaded in place, at the
   * address it was loaded from (preview-instance-watch.ts), so the server
   * that replaces one comes back on the port the last one bound. Vite 7 read
   * `port: 0` as its default port and so landed there by itself; Vite 8 binds
   * an ephemeral port for 0, a new one per server. A first server, or a
   * transport given an explicit port, asks for the transport's own. Not
   * strict: a port taken meanwhile moves the server on, and the editor's
   * address probe recovers that frame as it would any lost address.
   */
  private portFor(previewId: string): number {
    if (this.port !== 0) return this.port;
    return this.boundPorts.get(previewId) ?? 0;
  }

  /**
   * The next instance of `previewId` in this session. Every server this
   * process starts for a preview takes one, in-process or in a child, so a
   * serial is never reused for a different server.
   */
  private nextServedInstance(previewId: string): PreviewServedInstance {
    const served: PreviewServedInstance = {
      session: this.servedSession,
      serial: (this.servedSerials.get(previewId) ?? 0) + 1,
    };
    this.servedSerials.set(previewId, served.serial);
    return served;
  }

  /**
   * Stops the dev server, and forgets it.
   *
   * The workspace is left where it is. There is no container to destroy, and
   * the directory is the next start's cache; the fingerprint is what makes
   * reusing it safe. Stopping a preview that is not running is the outcome the
   * caller asked for, so it is not an error.
   *
   * `processId` is accepted because the contract carries it. The dev server
   * runs in this process, so there is no second one to name; a caller holding
   * an id from a transport that does have processes is asking a question that
   * is still meaningful, so it is ignored rather than refused.
   */
  /**
   * Where a preview's staged binary files wait, by digest.
   *
   * Beside the workspaces, never inside one: the workspace is laid out only
   * by a start, which is what keeps its fingerprint honest, and Vite serves
   * the workspace. A preview id cannot name this directory, since workspace
   * names never begin with a dot.
   */
  private stagingRootFor(previewId: string): string {
    return path.join(
      this.workspacesRoot,
      ".binary-staging",
      workspaceDirectoryName(previewId),
    );
  }

  /**
   * Keeps one binary file's bytes for the start that will name them.
   *
   * Nothing is written until the bytes are shown to be what the caller says:
   * a well-formed digest, a size within the per-file quota, and bytes of that
   * size that hash to that digest. They land under a temporary name and are
   * renamed into place, so a reader never sees half a file. The workspace is
   * not touched; a start lays them out, and only a start commits it.
   */
  async stageBinary(input: {
    previewId: string;
    digest: string;
    sizeBytes: number;
    bytes: Uint8Array;
  }): Promise<{ staged: true }> {
    // Refused, not made safe: a name that had to be rewritten is not the
    // preview the caller meant, and staging under another name would hand its
    // bytes to whichever preview that name belongs to.
    if (previewIdProblem(input.previewId)) {
      throw new LocalPreviewStagingError("the preview id is not a valid name");
    }
    if (!SHA256_DIGEST.test(input.digest)) {
      throw new LocalPreviewStagingError("the digest is not a SHA-256");
    }
    if (
      !Number.isInteger(input.sizeBytes) ||
      input.sizeBytes < 0 ||
      input.sizeBytes > LOCAL_PREVIEW_MAX_BINARY_BYTES
    ) {
      throw new LocalPreviewStagingError("the size is out of range");
    }
    if (input.bytes.byteLength !== input.sizeBytes) {
      throw new LocalPreviewStagingError(
        `${input.bytes.byteLength} bytes arrived, ${input.sizeBytes} were declared`,
      );
    }
    if (sha256Hex(input.bytes) !== input.digest) {
      throw new LocalPreviewStagingError("the bytes do not hash to the digest");
    }
    // Expired first: it removes directories it empties, which would include
    // this preview's own if it were created before.
    await this.expireStaging();
    const root = this.stagingRootFor(input.previewId);
    await fs.mkdir(root, { recursive: true });
    await this.makeRoomInStaging(root, input.digest, input.sizeBytes);
    const target = path.join(root, input.digest);
    const temporary = path.join(root, `.${input.digest}.${randomUUID()}.tmp`);
    await fs.writeFile(temporary, input.bytes);
    await fs.rename(temporary, target);
    return { staged: true };
  }

  /**
   * Removes what no start can still want, across every preview's staging:
   * temporary files of stages that never finished, and files not staged
   * again within the time limit. Directories left empty go too, so a preview
   * that is gone leaves nothing behind.
   */
  private async expireStaging() {
    const stagingRoot = path.join(this.workspacesRoot, ".binary-staging");
    const now = Date.now();
    for (const directory of await fs
      .readdir(stagingRoot, { withFileTypes: true })
      .catch(() => [])) {
      if (!directory.isDirectory()) continue;
      const root = path.join(stagingRoot, directory.name);
      let remaining = 0;
      for (const entry of await fs
        .readdir(root, { withFileTypes: true })
        .catch(() => [])) {
        if (!entry.isFile()) continue;
        const file = path.join(root, entry.name);
        const stat = await fs.stat(file).catch(() => null);
        if (!stat) continue;
        const limit = entry.name.endsWith(".tmp")
          ? this.staleTempMs
          : this.stagedTtlMs;
        if (now - stat.mtimeMs > limit) {
          await fs.rm(file, { force: true });
        } else {
          remaining += 1;
        }
      }
      // Only a directory idle for as long as a stale temporary file: one just
      // created by a stage in another request is empty until its file lands.
      const idle = await fs.stat(root).catch(() => null);
      if (remaining === 0 && idle && now - idle.mtimeMs > this.staleTempMs) {
        await fs.rmdir(root).catch(() => undefined);
      }
    }
  }

  /**
   * Makes room for one more file in a preview's staging, or refuses.
   *
   * Only files older than the grace period are evicted, oldest first: a
   * younger one may be about to be named by a start. If the file still does
   * not fit, the stage is refused — a start that cannot be prepared says so,
   * rather than quietly removing what another is preparing. Bytes already
   * staged under the same digest are not counted twice.
   */
  private async makeRoomInStaging(
    root: string,
    digest: string,
    incomingBytes: number,
  ) {
    const now = Date.now();
    const kept: { file: string; size: number; modified: number }[] = [];
    for (const entry of await fs
      .readdir(root, { withFileTypes: true })
      .catch(() => [])) {
      if (!entry.isFile() || entry.name === digest) continue;
      const file = path.join(root, entry.name);
      const stat = await fs.stat(file).catch(() => null);
      if (stat) kept.push({ file, size: stat.size, modified: stat.mtimeMs });
    }
    kept.sort((left, right) => left.modified - right.modified);
    let total = kept.reduce((sum, entry) => sum + entry.size, 0);
    for (const oldest of kept) {
      if (total + incomingBytes <= this.maxStagedBytes) break;
      if (now - oldest.modified <= this.stagedGraceMs) break;
      await fs.rm(oldest.file, { force: true });
      total -= oldest.size;
    }
    if (total + incomingBytes > this.maxStagedBytes) {
      throw new LocalPreviewStagingError(
        "the preview's staging is full of files a start may still need",
      );
    }
  }

  /** A staged file's bytes, checked again: the disk is not the transfer. */
  private async readStagedBinary(
    previewId: string,
    ref: { digest: string; sizeBytes: number },
    filePath: string,
  ): Promise<Uint8Array> {
    // The digest names a file, so it is checked before it becomes a path: a
    // start's JSON is the caller's word, and `../` is not a SHA-256.
    if (!SHA256_DIGEST.test(ref.digest)) {
      throw new Error(
        `BINARY_DIGEST_INVALID: "${filePath}" names no SHA-256 digest.`,
      );
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(
        await fs.readFile(
          path.join(this.stagingRootFor(previewId), ref.digest),
        ),
      );
    } catch {
      throw new Error(
        `BINARY_NOT_STAGED: "${filePath}" (${ref.digest}) was not staged before the start.`,
      );
    }
    if (bytes.byteLength !== ref.sizeBytes || sha256Hex(bytes) !== ref.digest) {
      throw new Error(
        `BINARY_STAGED_CORRUPT: the staged bytes of "${filePath}" are not ${ref.digest}.`,
      );
    }
    return bytes;
  }

  /**
   * Writes a newer draft content snapshot into a running preview, then waits
   * until the preview's Worker reads it (docs/astro-theme-plan.md 6.5, 6.6).
   *
   * `content` is the whole data file as Core built it, carrying its ticket
   * and the hash of its content, which is checked here. Written only if its
   * ticket is higher than the one on disk — a lower one arriving late is
   * refused, never laid over a newer snapshot; the same ticket with other
   * content is refused as a conflict; the same ticket with the same content
   * is the same write, and is confirmed again — and by one rename, so a
   * reader sees the old file or the new one. Applied means the Worker of
   * the dev server running now has named this ticket or a later one on its
   * address probe: only then may a page reload and expect it.
   */
  async writeContent(
    previewId: string,
    content: string,
    options: Readonly<{
      confirmTimeoutMs?: number;
      /**
       * The config identity of the saved source (`previewConfigIdentity`):
       * the snapshot is written only into a server started for it.
       */
      config?: string | null;
    }> = {},
  ): Promise<PreviewContentWriteResult> {
    if (this.running.has(previewId)) this.touch(previewId);
    const ticket = previewContentTicket(content);
    if (ticket === 0) {
      throw new Error(
        "PREVIEW_CONTENT_INVALID: a content sync carries a snapshot with its ticket.",
      );
    }
    if (previewContentHash(content) !== (await previewContentDigest(content))) {
      throw new Error(
        "PREVIEW_CONTENT_INVALID: the snapshot's hash is not the hash of its content.",
      );
    }
    const written = await this.serialised(previewId, async () => {
      const running = this.running.get(previewId);
      if (running && !previewConfigAdmits(running.config, options.config)) {
        return { outcome: "config-stale" as const, ticket: 0 };
      }
      return this.writeContentNow(previewId, content);
    });
    if (written.outcome === "config-stale") {
      return { applied: false, reason: PREVIEW_CONFIG_STALE, ticket: 0 };
    }
    if (written.outcome === "superseded") {
      return {
        applied: false,
        reason: "PREVIEW_CONTENT_SUPERSEDED",
        ticket: written.ticket,
      };
    }
    if (written.outcome === "conflict") {
      return {
        applied: false,
        reason: "PREVIEW_CONTENT_TICKET_CONFLICT",
        ticket: written.ticket,
      };
    }
    return this.confirmContent(previewId, ticket, options);
  }

  /**
   * Waits until the Worker of the dev server running now names `ticket` or
   * a later one, without writing: for a sync whose answer was lost.
   */
  async confirmContent(
    previewId: string,
    ticket: number,
    options: Readonly<{ confirmTimeoutMs?: number }> = {},
  ): Promise<PreviewContentWriteResult> {
    const running = this.running.get(previewId);
    if (!running?.confirmsContent || !running.instance) {
      return {
        applied: false,
        reason: "PREVIEW_CONTENT_UNCONFIRMABLE",
        ticket,
      };
    }
    const instance = running.instance;
    const deadline = Date.now() + (options.confirmTimeoutMs ?? 10_000);
    let read = 0;
    for (;;) {
      // A server stopped while this waits (one made room for another
      // preview) never confirms anything: said at once, as a write to a
      // stopped preview is, rather than after the whole wait.
      if (this.running.get(previewId) !== running) {
        throw new Error(
          `LOCAL_PREVIEW_NOT_RUNNING: the preview server for "${previewId}" stopped before it confirmed ticket ${ticket}.`,
        );
      }
      try {
        const probe = await fetch(
          new URL(START_PREVIEW_ADDRESS_PROBE_PATH, running.origin),
          { cache: "no-store", signal: AbortSignal.timeout(5_000) },
        );
        // A probe from any other server — one this preview ran before —
        // says nothing about the snapshot this one reads.
        read =
          probe.headers.get(PREVIEW_INSTANCE_HEADER) === instance
            ? Number(probe.headers.get(PREVIEW_CONTENT_TICKET_HEADER) ?? 0)
            : 0;
      } catch {
        // Not answering yet; asked again until the deadline.
      }
      // `read` is only ever set from a probe naming `instance`, so that is
      // the instance that confirmed it.
      if (read >= ticket) return { applied: true, ticket: read, instance };
      if (Date.now() >= deadline) {
        return {
          applied: false,
          reason: "PREVIEW_CONTENT_NOT_CONFIRMED",
          ticket: read,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** The ticketed write itself; call only from the preview's queue. */
  private async writeContentNow(
    previewId: string,
    content: string,
  ): Promise<{
    outcome: "written" | "same" | "superseded" | "conflict";
    ticket: number;
  }> {
    const running = this.running.get(previewId);
    if (!running) {
      throw new Error(
        `LOCAL_PREVIEW_NOT_RUNNING: There is no preview server for "${previewId}".`,
      );
    }
    const target = path.join(running.root, THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH);
    const onDisk = await fs.readFile(target, "utf8").catch(() => null);
    const current = previewContentTicket(onDisk);
    const ticket = previewContentTicket(content);
    if (ticket < current) return { outcome: "superseded", ticket: current };
    if (ticket === current) {
      return {
        outcome:
          previewContentHash(onDisk) === previewContentHash(content)
            ? "same"
            : "conflict",
        ticket: current,
      };
    }
    await writeFileAtomically(
      target,
      running.instance ? withPreviewInstance(content, running.instance) : content,
    );
    return { outcome: "written", ticket };
  }

  async stop(previewId: string, _processId?: string): Promise<void> {
    const running = this.running.get(previewId);
    this.running.delete(previewId);
    this.lastUsedAt.delete(previewId);
    if (!running) return;
    await running.server.close();
  }

  private touch(previewId: string) {
    this.lastUsedAt.set(previewId, Date.now());
  }

  /**
   * Stops the least recently used servers until the running ones and the
   * accepted starts (this one, `previewId`, among them) fit under
   * `maxRunningPreviews`. One start at a time makes room.
   */
  private makeRoom(previewId: string, addLog: (line: string) => void) {
    const turn = this.capacityTurn.then(() =>
      this.stopLeastRecentlyUsed(previewId, addLog),
    );
    this.capacityTurn = turn.catch(() => {});
    return turn;
  }

  private async stopLeastRecentlyUsed(
    previewId: string,
    addLog: (line: string) => void,
  ) {
    const taken = () =>
      new Set([...this.running.keys(), ...this.acceptedStarts.keys()]).size;
    while (taken() > this.maxRunningPreviews) {
      let oldest: string | null = null;
      for (const id of this.running.keys()) {
        if (id === previewId || this.acceptedStarts.has(id)) continue;
        if (
          oldest === null ||
          (this.lastUsedAt.get(id) ?? 0) < (this.lastUsedAt.get(oldest) ?? 0)
        ) {
          oldest = id;
        }
      }
      if (oldest === null) {
        addLog(
          `PREVIEW_RUNNING_OVER_LIMIT: more than ${this.maxRunningPreviews} previews run while every other one has a start of its own in progress.`,
        );
        return;
      }
      const victim = oldest;
      addLog(
        `PREVIEW_STOPPED_LEAST_RECENTLY_USED: stopped preview ${victim} to keep at most ${this.maxRunningPreviews} running; it starts again on its next start.`,
      );
      // In the victim's own queue: never under one of its operations (a
      // sync, a reuse, a write), and before any queued after this. The stop
      // returns once its processes have exited.
      await this.serialised(victim, () => this.stop(victim)).catch(
        () => undefined,
      );
    }
  }

  /**
   * Forks one dev server — a Start preview's Vite, or a framework's own dev
   * server — and waits until it listens. Its output joins this start's log;
   * it exits when this process does.
   *
   * A Start child is handed `servedTiming`, the `Server-Timing` value naming
   * the instance this process minted for it, and answers with what it put
   * on its responses (`servedTiming` on its ready; null for none). The
   * caller compares the two.
   */
  private startChildServer(
    root: string,
    addLog: (line: string) => void,
    devServer?: ThemePreviewDevServer,
    servedTiming: string | null = null,
    captureRoutes = false,
    port: number = this.port,
    siteEnv: Readonly<Record<string, string>> = {},
  ): Promise<{
    port: number;
    handle: PreviewServerHandle;
    servedTiming: unknown;
  }> {
    // `astro dev` has a child of its own; a Start preview, on the generated
    // config or on the project's own (`vite-dev`, named to the child by
    // `LOCAL_PREVIEW_CONFIG_FILE_ENV`), runs in the Start child.
    const frameworkDevServer = devServer?.kind === "astro-dev" ? devServer : null;
    // Stated for this launch, never inherited: the route manifest's capture
    // hook (route-manifest-container.ts), as a file URL so a workspace path
    // with a space in it is still one option, composed with the dev
    // server's own hook rather than replaced by it.
    const nodeOptions = composeNodeOptions(
      captureRoutes
        ? `--import=${pathToFileURL(path.join(root, ROUTE_MANIFEST_HOOKS_PATH)).href}`
        : null,
      devServer?.env.NODE_OPTIONS,
    );
    return new Promise((resolve, reject) => {
      const child = fork(
        frameworkDevServer ? DEV_SERVER_PREVIEW_CHILD : START_PREVIEW_CHILD,
        [
          root,
          LOCAL_PREVIEW_HOST,
          String(port),
          ...(frameworkDevServer ? [frameworkDevServer.configPath] : []),
          ...(!frameworkDevServer && servedTiming ? [servedTiming] : []),
        ],
        {
          cwd: root,
          stdio: ["ignore", "pipe", "pipe", "ipc"],
          env: {
            ...siteEnv,
            PATH: process.env.PATH ?? "",
            NODE_ENV: "development",
            // The Start child (the generated config or the project's own,
            // `vite-dev`) imports Vite from this toolchain by path, never by
            // a lookup that could reach the Morph app's packages.
            ...(frameworkDevServer
              ? {}
              : {
                  MORPH_LOCAL_PREVIEW_TOOLCHAIN_MODULES: localThemeToolchainModules(
                    "tanstack-start",
                    this.toolchainRoot,
                  ),
                }),
            ...devServer?.env,
            ...(devServer?.kind === "vite-dev"
              ? { [LOCAL_PREVIEW_CONFIG_FILE_ENV]: devServer.configPath }
              : {}),
            ...(nodeOptions ? { NODE_OPTIONS: nodeOptions } : {}),
          },
        },
      );
      let alive = true;
      let settled = false;
      // A child refused or given up on goes with whatever it started.
      const killFamily = () => {
        signalAll(processDescendants(child.pid), "SIGKILL");
        child.kill("SIGKILL");
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killFamily();
        reject(
          new Error(
            `LOCAL_PREVIEW_TIMEOUT: Vite did not start listening within ${this.readyTimeoutMs}ms.`,
          ),
        );
      }, this.readyTimeoutMs);
      const onOutput = (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split("\n")) {
          if (line.trim()) addLog(line);
        }
      };
      child.stdout?.on("data", onOutput);
      child.stderr?.on("data", onOutput);
      child.on("exit", () => {
        alive = false;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("PREVIEW_SERVER_EXITED: Vite exited before it was ready to serve."));
        }
      });
      child.on("message", (message: {
        type?: string;
        port?: number;
        message?: string;
        servedTiming?: unknown;
      }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (message?.type === "ready" && typeof message.port === "number") {
          resolve({
            port: message.port,
            servedTiming: message.servedTiming ?? null,
            handle: {
              listening: () => alive,
              // Returns once the child and every process it started (the
              // workerd its Vite runs) have exited: a stop that made room for
              // another preview has then really freed it.
              close: async () => {
                const family = processDescendants(child.pid);
                if (alive) {
                  await new Promise<void>((done) => {
                    const force = setTimeout(() => {
                      signalAll(processDescendants(child.pid), "SIGKILL");
                      child.kill("SIGKILL");
                    }, this.stopTimeoutMs);
                    child.once("exit", () => {
                      clearTimeout(force);
                      done();
                    });
                    child.kill("SIGTERM");
                  });
                }
                const left = await untilExited(family, this.stopTimeoutMs);
                if (left.length > 0) {
                  signalAll(left, "SIGKILL");
                  await untilExited(left, this.stopTimeoutMs);
                }
              },
            },
          });
        } else {
          killFamily();
          reject(new Error(message?.message ?? "PREVIEW_SERVER_START_FAILED"));
        }
      });
    });
  }

  /**
   * Closes a dev server without waiting on the crawl it is about to cancel.
   *
   * Two waits have to be handled explicitly, and both of them are the
   * difference between a preview that can be replaced and one that cannot.
   *
   * Vite's `close()` cancels the static-import crawl and *then* waits for
   * in-flight requests, so a request still waiting for that crawl to reach idle
   * never settles and `close()` waits on it forever. Measured against this
   * toolchain, that is exactly what happens after any JSX module has been
   * transformed: the first request for a Theme module leaves the server unable
   * to stop. Waiting for idle first costs tens of milliseconds and removes it.
   *
   * Separately, an HTTP server's `close()` waits for open sockets to end, and a
   * browser — or a test client with a keep-alive connection — does not end one
   * because the server wants it to. Destroying the sockets is the right answer
   * here: the preview is going away, and a page being torn down should see the
   * connection end rather than a request that never finishes.
   */
  private async closeServer(server: ViteDevServer): Promise<void> {
    await Promise.race([
      server.waitForRequestsIdle().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, this.stopTimeoutMs)),
    ]);
    const closing = server.close();
    const httpServer = server.httpServer;
    // Not on every server type Vite can hand back, hence the check rather than
    // a call: HTTP/2 has no such method and does not need one here.
    if (httpServer && "closeAllConnections" in httpServer) {
      httpServer.closeAllConnections();
    }
    await closing;
  }

  /**
   * Writes edited files into a workspace already being served.
   *
   * The same thing the sandbox transport's caller does through the container
   * API, and for the same reason: Vite is watching the workspace, so writing
   * the file is what makes the page update — by hot module replacement rather
   * than by a reload, which is what keeps the state the author is looking at.
   *
   * A fingerprint that matched before this call no longer describes the
   * workspace, so it is invalidated first — the marker on disk and the
   * running server's reuse key both — once any file is about to change: the
   * next start lays the whole plan out again instead of trusting a partial
   * update, or files no plan named.
   *
   * The paths the workspace owns are refused by the same two rules the sandbox
   * path refuses them with, before anything is read or written: an editor may
   * write Theme source, and the generated config, the platform's own marker and
   * the generated `package.json` are not that.
   */
  /**
   * The route manifest record of a running preview's workspace, as it is on
   * disk now, or null: no such preview, no record, or one the bounded read
   * would not load (too large, or not read in time). Unjudged text; the
   * caller judges it against the files it knows the workspace holds.
   */
  async readRouteManifest(previewId: string): Promise<string | null> {
    const running = this.running.get(previewId);
    // The instance that is serving, by what it was started with: the Start
    // preview's Vite runs the generator, and an Astro preview's integration
    // records from Astro's hook. What the Theme has saved since is not
    // asked, and neither is what is at the record's path.
    if (!running || !running.capturesRoutes) return null;
    const read = await boundRouteRecordRead(
      readLocalRouteRecord(path.join(running.root, ROUTE_MANIFEST_RECORD_PATH)),
    );
    return read.kind === "text" ? read.text : null;
  }

  async writeFiles(
    previewId: string,
    files: readonly { path: string; content: string; fence?: number; derived?: boolean }[],
    /** The source generation the sync was checked at; see the sandbox's. */
    generation?: number | null,
    /**
     * The config identity of the saved source the sync was checked against
     * (`previewConfigIdentity`): written only into a server started for it.
     */
    config?: string | null,
  ): Promise<{
    changed: readonly string[];
    unchanged: readonly string[];
    refused: readonly string[];
  }> {
    // Queued per preview, so the fence comparison and the write it allows are
    // one step: no other write for this preview — nor a start — can land
    // between them.
    return this.serialised(previewId, () =>
      this.writeFilesNow(previewId, files, generation ?? null, config ?? null),
    );
  }

  /**
   * A start refused at planning (a forbidden binding or an invalid config
   * saved, the native build switched off, a Theme's own config without the
   * developer's opt-in) stops the server an older plan started, so it
   * neither keeps serving that plan nor takes another sync (Codex A-1
   * review P1). In the preview's queue and by the fence's generation, as
   * every start is ordered: a start read before the one that laid the
   * running workspace out retires nothing. A start naming no generation is
   * not ordered by one.
   */
  private async retireRefusedStart(
    input: StartPreviewServerInput,
    addLog: (line: string) => void,
  ): Promise<void> {
    const previewId = input.previewId;
    await this.serialised(previewId, async () => {
      const ledger = this.fenceLedgers.get(previewId);
      const generation = input.sourceGeneration ?? null;
      if (
        ledger &&
        typeof generation === "number" &&
        generation < ledger.generation
      ) {
        addLog("Kept the running Live Preview: a newer start laid it out.");
        return;
      }
      if (typeof generation === "number") {
        // Raised as a start's would be: a start read before this refusal
        // cannot lay its older files back out afterwards.
        this.fenceLedgers.set(previewId, {
          ...(ledger ?? { files: {}, readAt: {} }),
          generation: Math.max(ledger?.generation ?? 0, generation),
        });
      }
      if (!this.running.has(previewId)) return;
      await this.stop(previewId);
      addLog(
        "Retired the running Live Preview: this start was refused at planning.",
      );
    });
  }

  /** Runs `operation` after everything already queued for this preview. */
  private async serialised<T>(
    previewId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.writeQueues.get(previewId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(operation);
    this.writeQueues.set(previewId, run);
    try {
      return await run;
    } finally {
      if (this.writeQueues.get(previewId) === run) {
        this.writeQueues.delete(previewId);
      }
    }
  }

  private async writeFilesNow(
    previewId: string,
    files: readonly { path: string; content: string; fence?: number; derived?: boolean }[],
    generation: number | null,
    config: string | null,
  ): Promise<{
    changed: readonly string[];
    unchanged: readonly string[];
    refused: readonly string[];
  }> {
    const running = this.running.get(previewId);
    if (!running) {
      throw new Error(
        `LOCAL_PREVIEW_NOT_RUNNING: There is no preview server for "${previewId}".`,
      );
    }
    // Started for another build configuration: nothing of this sync is
    // written; the editor reconnects and starts from the saved source.
    if (!previewConfigAdmits(running.config, config)) {
      throw new Error(previewConfigStaleMessage());
    }
    for (const file of files) {
      const refusal = refuseThemeWorkspacePath(file.path);
      if (refusal) throw new Error(refusal);
      if (isWorkspaceGeneratedThemePath(file.path)) {
        throw new Error(
          `RESERVED_THEME_GENERATED_PATH: Theme source cannot replace the generated workspace file "${file.path}"`,
        );
      }
      // Morph's (or the native build's) in every workspace, as the native
      // planner reserves it; a sync skips it before it gets here.
      const reserved = refuseReservedPreviewSyncPath(file.path, file, generation);
      if (reserved) throw new Error(reserved);
    }

    const current: Record<string, string | null> = {};
    for (const file of files) {
      current[file.path] = await fs
        .readFile(path.join(running.root, file.path), "utf8")
        .catch(() => null);
    }
    // A caller that sends no fence is not ordered against anyone; one that
    // does is held to the newest version this preview has taken.
    const fenced = files.filter(
      (file): file is typeof file & { fence: number } =>
        typeof file.fence === "number",
    );
    const ledger = this.fenceLedgers.get(previewId) ?? {
      files: {},
      readAt: {},
      generation: 0,
    };
    const plan = planFencedWrite(ledger, fenced, current, generation);
    if (plan.refused.length > 0) {
      return { changed: [], unchanged: [], refused: plan.refused };
    }

    const writer = new LocalThemeWorkspaceWriter({ root: running.root });
    const changed: string[] = [];
    const unchanged: string[] = [];
    let invalidated = false;
    // A derived file the fence held is not written; it stays as it is.
    const held = new Set(plan.held);
    for (const file of files) {
      if (held.has(file.path)) {
        unchanged.push(file.path);
        continue;
      }
      if (current[file.path] === file.content) {
        unchanged.push(file.path);
        continue;
      }
      if (!invalidated) {
        // In memory too: the reuse key is what a start in this process is
        // judged by, and the plan it came from no longer describes these
        // files. Withdrawn before the first write, as the marker is, so a
        // sync that throws halfway leaves nothing a start could reuse.
        // Only while this entry is still the registered one: a stop that landed
        // during the reads above has removed it, and must stay removed.
        if (this.running.get(previewId) === running) {
          this.running.set(previewId, { ...running, reuseKey: null });
        }
        await writer.writeFile(
          `/workspace/${THEME_PREVIEW_WORKSPACE_FINGERPRINT_RELATIVE_PATH}`,
          "dirty",
        );
        invalidated = true;
      }
      const target = `/workspace/${file.path.replace(/\\/g, "/")}`;
      // A new file may be the first in its folder. The container's script
      // makes the folder; without this, the same sync failed here with
      // ENOENT, and only on this transport.
      await writer.mkdir(target.slice(0, target.lastIndexOf("/")), {
        recursive: true,
      });
      await writer.writeFile(target, file.content);
      changed.push(file.path);
    }
    this.fenceLedgers.set(previewId, plan.ledger);
    return { changed, unchanged, refused: [] };
  }

  /** Every preview this process is serving, for a caller that has to clean up. */
  servingPreviewIds(): readonly string[] {
    return [...this.running.keys()];
  }

  /**
   * Vite's own logger, kept as the log this result reports.
   *
   * `silent` suppresses its printing but not the messages: a failed start has
   * to say why, and the platform's start-failure record is built from these.
   */
  private previewLogger(
    vite: typeof import("vite"),
    addLog: (line: string) => void,
  ) {
    const logger = vite.createLogger("silent");
    logger.error = (message) => {
      addLog(message);
    };
    logger.warn = (message) => {
      addLog(message);
    };
    logger.info = () => {};
    return logger;
  }

  /**
   * The shape the sandbox transport reports, with container-only stages at
   * zero.
   *
   * A field with no counterpart here is zero rather than a plausible small
   * number: nothing was measured, and a fabricated duration would make the two
   * transports look comparable in exactly the place they are not.
   */
  private timings(input: {
    requestStartedAt: number;
    workspacePlanMs: number;
    workspaceReused: boolean;
    reusedProcess: boolean;
  }) {
    return {
      totalMs: Date.now() - input.requestStartedAt,
      sandboxHandleMs: 0,
      workspaceMs: 0,
      workspacePlanMs: input.workspacePlanMs,
      workspaceFingerprintReadMs: 0,
      workspaceMaterializeMs: 0,
      workspaceReused: input.workspaceReused,
      firstFilesystemCallMs: 0,
      mkdirCalls: 0,
      mkdirCumulativeMs: 0,
      writeCalls: 0,
      writeCumulativeMs: 0,
      readCalls: 0,
      readCumulativeMs: 0,
      exposePortMs: 0,
      configureLifecycleMs: 0,
      processLookupMs: 0,
      viteReadyMs: 0,
      reusedProcess: input.reusedProcess,
    };
  }
}
