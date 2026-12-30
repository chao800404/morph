import { runPreviewContainerAstroPrebuild } from "./container-astro-prebuild";
import { planAstroPrebuildScripts, previewPrebuildSteps } from "../theme-framework/astro-prebuild-scripts";
import type { ContainerTransferFile } from "@/lib/storefront/service/container-file-transfer";
import type { ThemeExternalAssetManifestEntry } from "../external-assets/external-asset-types";
import {
  PREVIEW_KEPT_SITE,
  type PreviewSitePlan,
} from "./r2-preview-package-snapshots";
import {
  pullSandboxFiles,
  reuseWorkspaceBinaries,
} from "./sandbox-file-pull";
import {
  noPreviewViteCacheCommand,
  placePreviewViteCacheCommand,
  previewViteCacheKey,
  type PreviewViteCacheKeyInput,
  type PreviewViteCacheSavePlan,
} from "./preview-vite-cache";
import type { PreviewViteCacheReader } from "./r2-preview-vite-cache-store";
import {
  boundRouteRecordRead,
  composeNodeOptions,
  judgeRouteRecordRead,
  parseRouteRecordRead,
  plannedRouteManifestCapture,
  plansRouteManifestCapture,
  ROUTE_MANIFEST_READ_TIMEOUT_MS,
  ROUTE_MANIFEST_RECORD_PATH,
  routeManifestNodeOption,
  routeRecordReadCommand,
  workspaceRouteSource,
  type RouteManifestCapture,
  type RouteRecordRead,
} from "../theme-framework/route-manifest-container";
import { ROUTE_MANIFEST_SCHEMA } from "../theme-framework/route-manifest-key";
import {
  resolveThemeFramework,
  type ThemeFrameworkAdapter,
} from "../theme-framework";
import type { PreviewServing } from "../editor/preview-serving";
import {
  parsePreviewRequestTraceRecords,
  PREVIEW_REQUEST_TRACE_ENV,
  readPreviewRequestTraceRecord,
  PREVIEW_REQUEST_TRACE_STATUS_PATH,
} from "./theme-preview-request-trace";
import { registeredThemeToolchains } from "../theme-framework/theme-toolchains";
import { selectThemeToolchain } from "../theme-framework/theme-toolchain-selection";
import {
  installThemeDependencies,
  prepareSandboxToolchain,
  runThemeRootInstallScripts,
  type SandboxDependencySession,
  type ThemeDependencyArchiveStore,
} from "./sandbox-toolchain";
import {
  planThemeDependencyInstall,
  THEME_DEPENDENCY_PREVIEW_STAGE,
  THEME_DEPENDENCY_ROOT,
  type ThemeDependencyPlan,
} from "./theme-dependency-install";
import { previewsWithOwnStartConfig } from "../theme-framework/tanstack-start-native-preview";
import {
  materializeThemeSandboxWorkspace,
  unplannedWorkspaceFiles,
  type ThemeWorkspaceFile,
  type ThemeWorkspaceTextFile,
  type ThemeWorkspaceWriter,
  isBinaryWorkspaceFile,
  type ThemeWorkspaceBinaryLoader,
  type ThemePreviewRuntime,
} from "./theme-sandbox-workspace";
import {
  sandboxBulkWriter,
  writeSandboxWorkspaceFile,
  type SandboxFileWriter,
} from "./sandbox-file-writer";
import {
  containerStartFailure,
  isContainerStartFailure,
} from "./container-start-failure";
import { THEME_PREVIEW_SERVER_BASE_PATH } from "./theme-preview-dev-server";
import { PREVIEW_CONFIG_RETIRED } from "./preview-config-identity";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { boundedPreviewLogAppender } from "./bounded-preview-log";
import {
  collectPreviewServerFailureDiagnostics,
  FAILURE_EVIDENCE_TIMEOUT_MS,
} from "./preview-server-failure-diagnostics";
import { START_PREVIEW_ADDRESS_PROBE_PATH } from "../service/preview-address-probe";
import { resolveThemePreviewServerHost } from "@/lib/storefront/service/theme-preview-server-origin";
import {
  isDirtyWorkspaceMarker,
  newDirtyWorkspaceMarker,
  THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH,
  THEME_PREVIEW_WORKSPACE_FINGERPRINT_RELATIVE_PATH,
  THEME_PREVIEW_WORKSPACE_MANIFEST_RELATIVE_PATH,
} from "./theme-workspace-path";
import { verifyWorkspaceOnDisk } from "./theme-workspace-verification";
import { parseThemeRouteSourcePath } from "./theme-route-registry";
import {
  fenceLedgerRouteGate,
  fenceLedgerStaleServer,
  fenceLedgerVouchesFor,
  gatedServeCommand,
  PREVIEW_FENCE_LEDGER_PATH,
  PREVIEW_INSTANCE_PATH,
  PREVIEW_START_STAGING_PREFIX,
  runFencedWriteInSandbox,
  runPreviewContentRequestInSandbox,
  writePreviewServeGate,
  type FenceSandbox,
  type PreviewClaimStanding,
  type PreviewRouteGate,
  type PreviewStartClaim,
} from "./preview-write-fence-sandbox";
import {
  PREVIEW_ROUTE_EVIDENCE_MAC_HEADER,
  PREVIEW_ROUTE_EVIDENCE_MAX_ITEMS,
  PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER,
  PREVIEW_ROUTE_EVIDENCE_PROBE_PATH,
  PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER,
  parsePreviewRouteEvidence,
  previewRouteEvidenceTokenPath,
  routeEvidencePasses,
  type PreviewRouteEvidenceAsk,
} from "./theme-preview-route-evidence";
import type { ThemePreviewContentSnapshot } from "./theme-preview-content";
import type { AstroHidePreviewPlan } from "../theme-framework/astro-hide-plan";
import type { PlatformHostnameEnv } from "@/lib/storefront/service/storefront-request-routing";
import {
  diffWorkspaceFileDigests,
  enterPreviewStart,
  isContentOnlyChange,
  logPreviewServerEvent,
  newPreviewAttemptId,
  parseWorkspaceManifest,
  previewAddressDigest,
  routeDeltaBetween,
  serializeWorkspaceManifest,
  workspaceFileDigests,
  type WorkspaceChange,
  type WorkspaceFileDigests,
  type WorkspaceManifest,
} from "./preview-server-observation";
import type { PreviewStartAttemptStatus } from "./preview-start-attempt-guard";
import {
  classifyPreviewStartInterruption,
  type ThrownStartError,
} from "./preview-start-retry";
import type {
  PreviewStartRetrySignal,
  PreviewStartRetryStep,
} from "../editor/preview-start-recovery";

/**
 * Runs a Theme's Live Preview as a real Vite dev server inside a sandbox
 * container, instead of compiling it to an artifact.
 *
 * A build answers "what will ship". A preview answers "what am I editing",
 * and it has to answer that repeatedly, in the time between keystrokes. The
 * same container that produces the artifact can hold a dev server open
 * instead: dependencies are already baked into the image, so there is no
 * install step, and Vite transpiles Theme source on demand and pushes later
 * edits over HMR rather than rebuilding.
 *
 * The server is the untrusted side of the isolation contract. It executes
 * Theme JavaScript, so it is reachable only on its own origin, it is given no
 * Morph credential of any kind, and the port it listens on is fixed so the
 * exposed URL cannot end up pointing at nothing.
 */

/** Port the dev server listens on inside the container. */
export const THEME_PREVIEW_SERVER_PORT = 5173;

/** Platform-owned marker written only after a complete workspace succeeds. */
export const THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH = `/workspace/${THEME_PREVIEW_WORKSPACE_FINGERPRINT_RELATIVE_PATH}`;

/** Per-file digests of the committed workspace; read only for the log. */
export const THEME_PREVIEW_WORKSPACE_MANIFEST_PATH = `/workspace/${THEME_PREVIEW_WORKSPACE_MANIFEST_RELATIVE_PATH}`;

/** The host of a URL, or null when it is not one this can read. */
function safeHostname(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/**
 * Any registered toolchain's Vite or Astro dev server: what a running preview
 * server is.
 */
const PREVIEW_VITE_BINS = registeredThemeToolchains().flatMap((toolchain) => [
  `${toolchain.root}/node_modules/.bin/vite`,
  `${toolchain.root}/node_modules/.bin/astro dev`,
]);
/** The same server, started from a Theme's own installed packages. */
const PREVIEW_DEPENDENCY_BIN = new RegExp(
  `${THEME_DEPENDENCY_ROOT}/[0-9a-f]{64}/node_modules/\\.bin/(?:vite|astro dev)(?![\\w-])`,
);
function isPreviewViteCommand(command: string | undefined): boolean {
  return Boolean(
    command &&
      (PREVIEW_VITE_BINS.some((bin) => command.includes(bin)) ||
        PREVIEW_DEPENDENCY_BIN.test(command)),
  );
}

export type PreviewServerProcess = Readonly<{
  id?: string;
  /**
   * Cloudflare Sandbox's process-aware readiness check.
   *
   * It checks the port from inside the container and stops waiting if this
   * process exits. Older providers may not expose it, so log readiness remains
   * as a compatibility path rather than a second source of truth.
   */
  waitForPort?(
    port: number,
    options?: { path?: string; statusMin?: number; statusMax?: number },
  ): Promise<void>;
  /** Its output so far (`Process.getLogs`); read only to explain a failure. */
  getLogs?(): Promise<{ stdout: string; stderr: string }>;
}>;

function withReadyTimeout(
  ready: Promise<"ready" | "exited">,
  timeoutMs: number,
): Promise<"ready" | "exited" | "timeout"> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: "ready" | "exited" | "timeout") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    void ready.then(finish, () => finish("exited"));
  });
}

async function waitForProcessToStop(
  session: PreviewServerSession,
  processId: string | undefined,
  timeoutMs = 5_000,
): Promise<boolean> {
  if (!processId || !session.listProcesses) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const processes = await session.listProcesses().catch(() => null);
    if (
      processes &&
      !processes.some(
        (process) =>
          process.id === processId &&
          (process.status === "running" || process.status === "starting"),
      )
    ) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

function withPreviewServerBase(
  exposedUrl: string,
  framework: ThemeFrameworkAdapter,
  runtime?: ThemePreviewRuntime,
): string {
  const url = new URL(exposedUrl);
  url.pathname = previewServerPath(framework, runtime);
  return url.toString();
}

/**
 * The sandbox surface a preview server needs, beyond writing its workspace.
 */
export type PreviewServerSession = Omit<ThemeWorkspaceWriter, "writeFile"> &
  SandboxFileWriter &
  Readonly<{
    readFile?(
      path: string,
      options?: { encoding?: string },
    ): Promise<{ content?: unknown } | string>;
    /**
     * Never pass `onOutput` or `onExit`: `@cloudflare/sandbox` opens an
     * uncancellable `streamProcessLogs` RPC stream when either is set, keeping
     * `ContainerControlClient` busy and `inflightRequests > 0` for the life of
     * the dev server so `sleepAfter` can never expire.
     */
    startProcess(
      command: string,
      options?: {
        env?: Record<string, string>;
        cwd?: string;
      },
    ): Promise<PreviewServerProcess>;
    exposePort(
      port: number,
      options: { hostname: string; name?: string; token?: string },
    ): Promise<{ url: string }>;
    /** Processes already running in this container, if it can say. */
    listProcesses?(): Promise<
      ReadonlyArray<{
        id?: string;
        command?: string;
        status?: string;
        /** Once it ended; read only to explain a failure. */
        exitCode?: number | null;
      }>
    >;
    /**
     * A listed process by id, with its port check; null once the container
     * no longer has it. Older providers may not expose it.
     */
    getProcess?(id: string): Promise<PreviewServerProcess | null>;
    /**
     * A process's output so far (`ISandbox.getProcessLogs`). Read only to
     * explain a dev server that never served (failure diagnostics).
     */
    getProcessLogs?(id: string): Promise<{ stdout: string; stderr: string }>;
    killProcess?(id?: string): Promise<void>;
    unexposePort?(port: number): Promise<void>;
    /**
     * Preview URLs the active runtime can currently forward. Authorization
     * that survives in Durable Object storage without the runtime behind it
     * is omitted, which is what makes this the answer to whether an address
     * still resolves.
     */
    getExposedPorts?(
      hostname: string,
    ): Promise<ReadonlyArray<{ url: string; port: number; status: string }>>;
    setSleepAfter?(value: string | number): Promise<void>;
    /**
     * The preview Durable Object's current-start record (`PreviewSandbox`,
     * `preview-start-attempt-guard.ts`). A start claims it, a retry asks it
     * before it is sent, every success asks it before it is answered, and
     * a stop ends it. A session without them is never retried. A claim
     * returns its number, which the start registers as the workspace's
     * owner in the container's fence ledger (user, 2026-11-24).
     */
    claimPreviewStart?(input: {
      attemptId: string;
      deadlineAt: number;
    }): Promise<{ seq: number }>;
    checkPreviewStart?(input: {
      attemptId: string;
      next?: string;
    }): Promise<PreviewStartAttemptStatus>;
    endPreviewStarts?(): Promise<void>;
    /**
     * `PreviewSandbox`'s file transfers (container-file-transfer.ts): the
     * container reads a cold start's stored files itself, and none once
     * `seal` was called, before any Theme code runs.
     */
    openFileTransfer?(
      files: readonly ContainerTransferFile[],
    ): Promise<string | null>;
    sealFileTransfers?(): Promise<void>;
    /**
     * `PreviewContainer`'s: starts a stopped container with these installed
     * packages already in it, where a snapshot holds them.
     */
    startWithPackages?(installKey: string): Promise<void>;
    /** `PreviewSandbox`'s: keeps this dev server's Vite cache, later. */
    savePreviewViteCacheSoon?(plan: PreviewViteCacheSavePlan): Promise<void>;
    /**
     * `PreviewContainer`'s: has a snapshot made, later, of what this cold
     * start read, for the next one to start with.
     */
    keepSiteSoon?(plan: PreviewSitePlan): Promise<void>;
    /**
     * Runs a command to completion. Every write to the workspace — a sync's,
     * and a start's — is applied through it, under the container's lock.
     */
    exec(command: string): Promise<{
      success: boolean;
      exitCode: number;
      stdout: string;
      stderr: string;
    }>;
    destroy(): Promise<void>;
  }>;

export type PreviewServerProvider = Readonly<{
  getSandbox(
    binding: unknown,
    sandboxId: string,
  ): Promise<PreviewServerSession>;
}>;

export type StartPreviewServerInput = Readonly<{
  /** Identifies the container, and so the preview URL, for this Theme. */
  previewId: string;
  files: readonly ThemeWorkspaceFile[];
  /** `null` only where the framework's preview uses none (`preview.entryFile`). */
  entry: string | null;
  dependencies?: Readonly<Record<string, string>>;
  /** Host the preview URL is built on. Must not be platform surface. */
  previewHostname: string;
  /**
   * The Worker vars that name Morph's hostnames, so every platform hostname
   * can be refused, not just one. Only these: a start crosses to another
   * process on the sidecar transport, and the rest of the env holds secrets.
   * Build it with `pickPlatformHostnameEnv`, never by passing the env.
   */
  platformHostEnv: PlatformHostnameEnv | undefined;
  /**
   * The site's secrets as its code finds them in its environment
   * (`siteSecretEnvironment`): placeholders, but for those an admin made
   * readable in previews.
   */
  siteEnv?: Readonly<Record<string, string>>;
  /** Authenticated draft content reduced to render-only values. */
  previewContent?: ThemePreviewContentSnapshot;
  /**
   * An Astro site's Hide plan of these files (D3), made by Core with the
   * parser; see `PrepareThemeWorkspaceInput`. JSON, like the rest of a start.
   */
  astroHidePlan?: AstroHidePreviewPlan;
  /**
   * The saved version of each file being laid out, recorded as the preview's
   * write fences so a sync made from an older version cannot land afterwards.
   * See `preview-write-fence.ts`.
   */
  fileVersions?: Readonly<Record<string, number>>;
  /**
   * The Theme source generation `files` were read at — the same snapshot,
   * checked by reading it before and after (`readAtSourceGeneration`). A
   * start read before a save that a sync has already laid out is refused,
   * including when that save created a file this start's plan never had.
   */
  sourceGeneration?: number;
  /**
   * Confirmed build-time external assets shared between Live Preview and Build.
   * Omitted when empty so normal sites remain unchanged.
   */
  externalAssets?: readonly ThemeExternalAssetManifestEntry[];
  /**
   * Reads a binary file's bytes when it is written. Required whenever
   * `files` holds one; never serialised, so a transport that crosses a
   * process boundary carries binary files its own way.
   */
  loadBinary?: ThemeWorkspaceBinaryLoader;
  /**
   * PROTOTYPE: `start` serves the Theme through the Start server in workerd,
   * at the root path; see `theme-preview-start-runtime.ts`. Absent means
   * today's client-only preview.
   */
  previewRuntime?: ThemePreviewRuntime;
  /**
   * The framework the Theme records. Absent reads as TanStack Start, as
   * every preview did before frameworks were recorded; one Morph cannot
   * preview is refused before anything is started, never previewed as
   * another framework. Passed as recorded, so a value that names no
   * framework is refused too (`THEME_FRAMEWORK_UNKNOWN`).
   */
  framework?: string | null;
  /**
   * Whether this server previews Astro (`MORPH_ASTRO_THEMES=1`, never in
   * production; `astroThemesEnabled`). Decided by the Worker that starts the
   * preview, the policy point for both transports; absent, Astro is refused
   * as before (`THEME_FRAMEWORK_UNAVAILABLE`).
   */
  astroThemes?: boolean;
  /**
   * Whether this server previews a Start Theme that carries its own build
   * configuration with it (`MORPH_NATIVE_START_BUILD=1`, never in
   * production; `nativeStartBuildEnabled`). Decided by the Worker that
   * starts the preview, for both transports; absent, such a Theme is
   * refused (`NATIVE_START_BUILD_UNAVAILABLE`), as its build is, and never
   * previewed with the platform's configuration
   * (tanstack-start-native-preview.ts).
   */
  nativeStartBuild?: boolean;
  /**
   * The build configuration identity Core computed for these files and the
   * native build switch (`previewConfigIdentity`). Recorded with the
   * workspace this start lays out; a later sync naming another one is not
   * written into it (`PREVIEW_CONFIG_STALE`). Absent: recorded as none,
   * which every sync naming an identity finds stale (`previewConfigAdmits`).
   */
  previewConfig?: string;
  /**
   * When set, apply only a single added fixed page directly onto a warm running
   * Full Start preview without staging RPCs or restarting Vite; falls back with
   * `stage: "preview-warm-fallback"` whenever the preview is cold, stale, or
   * ineligible.
   */
  warmRouteDeltaOnly?: Readonly<{
    addedSourcePath: string;
    addedRoutePath: string;
  }>;
}>;

/** Where a preview of this framework and runtime is framed, on the exposed origin. */
export function previewServerPath(
  framework: ThemeFrameworkAdapter,
  runtime: ThemePreviewRuntime | undefined,
): string {
  return framework.preview.framePath(runtime);
}

export type StartPreviewServerResult =
  | Readonly<{
      ok: true;
      /** Ties this start to its `[preview-observe]` lines on the server. */
      attemptId?: string;
      url: string;
      processId: string | undefined;
      readyMs: number;
      timings: PreviewServerTimings;
      /** Modules whose `contentFields` export was lifted for Fast Refresh. */
      hoistedContentFields: readonly string[];
      /** Preview behaviour that will differ from the build, and why. */
      warnings: ReadonlyArray<{ path: string; message: string }>;
      logs: readonly string[];
      /**
       * The route manifest this preview's own generator run recorded, as
       * the transport read it and judged it against the files this start
       * laid out (route-manifest-container.ts). Absent from an older
       * transport. Shadow mode: nothing decides anything from it.
       */
      routeManifest?: RouteManifestCapture;
      /** The fixed page whose only source change cleared the live route gate. */
      verifiedFixedPage?: Readonly<{ routePath: string; added: boolean }>;
      /**
       * The bridge this start's plan laid out and the instance serving it.
       * Null (or absent, from an older transport) is unknown. It names what
       * was written and started, nothing more: a write still waits for the
       * page's own acknowledgement.
       */
      serving?: PreviewServing | null;
      /**
       * Present only when this answer is the automatic retry's: the first
       * attempt was interrupted (`preview-start-retry.ts`). Server-side
       * only — `errorMessage` is container output and never reaches the
       * browser; the server function answers the browser-safe part.
       */
      recoveredFrom?: PreviewStartRecoveredFrom;
    }>
  | Readonly<{
      ok: false;
      attemptId?: string;
      stage: string;
      errorMessage: string;
      logs: readonly string[];
      /** The attempt this one retried, when the failure is the retry's. */
      retryOf?: string;
    }>;

/** The preview's route manifest record, by its path in the container. */
export const THEME_PREVIEW_ROUTE_MANIFEST_PATH = `/workspace/${ROUTE_MANIFEST_RECORD_PATH}`;

/**
 * A workspace's route manifest record, read within bounds. The record is
 * the Theme's to write, so nothing about it is trusted: one command in the
 * container decides what is at the path and hands back at most one byte
 * past the cap (`routeRecordReadCommand`), and the whole operation has a
 * time limit (`boundRouteRecordRead`). The record never travels through
 * `readFile`, which would load whatever is there.
 */
export function readSandboxRouteRecord(
  session: Pick<PreviewServerSession, "exec">,
  filePath: string,
  timeoutMs?: number,
): Promise<RouteRecordRead> {
  const read = async (): Promise<RouteRecordRead> => {
    // The script's exit is part of its answer: only a record read whole
        // exits 0 (`parseRouteRecordRead`).
    const answered = await session.exec(routeRecordReadCommand(filePath));
    return parseRouteRecordRead({
      stdout: typeof answered.stdout === "string" ? answered.stdout : "",
      exitCode:
        typeof answered.exitCode === "number"
          ? answered.exitCode
          : answered.success
            ? 0
            : -1,
    });
  };
  return boundRouteRecordRead(read(), timeoutMs);
}

/**
 * The record of a start's own workspace, judged against the files the start
 * laid out, as the framework whose capture the plan laid out: a Start
 * preview's generator run, or an Astro preview's `astro:routes:resolved`
 * hook. A plan without a capture has none to read: a client-only preview
 * runs no generator.
 */
async function readPreviewRouteManifest(
  session: Pick<PreviewServerSession, "exec">,
  prepared: Readonly<{
    workspaceRoot: string;
    routeRegistry: unknown;
    workspaceFiles: Parameters<typeof workspaceRouteSource>[0];
  }>,
  timeoutMs?: number,
): Promise<RouteManifestCapture> {
  const framework = plannedRouteManifestCapture(
    prepared.workspaceFiles,
    prepared.workspaceRoot,
  );
  if (!framework) {
    return {
      status: "unavailable",
      reason: prepared.routeRegistry ? "client-preview" : "not-start",
    };
  }
  return judgeRouteRecordRead(
    await readSandboxRouteRecord(
      session,
      `${prepared.workspaceRoot}/${ROUTE_MANIFEST_RECORD_PATH}`,
      timeoutMs,
    ),
    workspaceRouteSource(prepared.workspaceFiles, prepared.workspaceRoot),
    framework,
  );
}

/**
 * The page a route file serves on its own, or null: the root, a layout, a
 * route piece, a pathless or dynamic route has no one address whose HTML
 * says the file is (or is no longer) part of the running route tree.
 */
function routeGatePagePath(file: string): string | null {
  const route = parseThemeRouteSourcePath(file);
  if (
    !route ||
    route.routeType !== "route" ||
    route.isRoutePiece ||
    route.isPathless ||
    route.isSplat ||
    route.path.includes("$")
  ) {
    return null;
  }
  return route.path;
}

/** Only a single flat page goes through the in-place client router update. */
function verifiedFixedPageDelta(gate: {
  added: readonly string[];
  removed: readonly string[];
}) {
  if (gate.added.length + gate.removed.length !== 1) return undefined;
  const file = gate.added[0] ?? gate.removed[0];
  const match = /^src\/routes\/([a-z0-9][a-z0-9-]*)\.tsx$/.exec(file);
  const routePath = routeGatePagePath(file);
  if (!match || routePath !== "/" + match[1]) return undefined;
  return { routePath, added: gate.added.length === 1 };
}

/** What a route file's own elements carry in the preview's HTML. */
const routeSourceMarker = (file: string) =>
  `data-morph-source-file="${file}"`;

type RouteGateProbe = Readonly<{ path: string; marker: string }>;

type RouteProbeResponse = {
  status: number;
  has: boolean;
  headersMs?: number;
  bodyMs?: number;
};

type RouteProbeTiming = {
  /** Worker time spent dispatching the command and receiving its result. */
  commandMs: number;
  /** Container time for the slowest fully read response in the batch. */
  headersMs: number | null;
  bodyMs: number | null;
};

const ROUTE_GATE_PROBE_FRAME = "morph-route-probe";
const ROUTE_GATE_EVIDENCE_FRAME = "morph-route-evidence";
/** The most of one evidence answer a start reads. */
const ROUTE_GATE_EVIDENCE_MAX_CHARS = 65_536;
/**
 * The most of one request's question, as its header carries it (URI-encoded
 * JSON): well under the 16 KiB Node allows a request's headers in all, so
 * long paths never cost a 431. A single pair longer than this goes alone.
 */
const ROUTE_GATE_EVIDENCE_QUERY_MAX_CHARS = 6_000;
/** The most of the evidence line, every answer of a large delta together. */
const ROUTE_GATE_EVIDENCE_LINE_MAX_CHARS = 1_048_576;

/** What a start's probe asks the running router, and how it may ask. */
type RouteGateEvidenceRequest = Readonly<{
  /** The dev server's token, outside the workspace; read in the container. */
  tokenPath: string;
  probePath: string;
  queryHeader: string;
  /** The probe's own nonce for the request, which the answer is signed for. */
  nonceHeader: string;
  /** The MAC of the nonce and the question; on the answer, of its bytes. */
  macHeader: string;
  items: readonly PreviewRouteEvidenceAsk[];
}>;

/**
 * The script a start asks its own dev server for pages with, for `node -e`:
 * one GET per page on the container's loopback, where the server listens and
 * no preview address or credential is involved, answered with the status and
 * whether the HTML carries the route file's marker. A path that would leave
 * the loopback origin is not requested. Written without a single quote; the
 * request travels as base64.
 *
 * With `evidence`, the running router's own answer for the delta is asked
 * for first, on the same loopback (theme-preview-route-evidence.ts), and the
 * pages only once it has answered or failed: a page asked beside it could
 * be answered by the tree before the one the router's answer is of (an old
 * splat's 404 for a new route that answers 500), and the pages' statuses
 * are what says the new tree can be served.
 * The dev server's token is read here, in the container, and is never sent:
 * the request carries a nonce made here and the MAC of the nonce and the
 * question, and an answer is taken only when its own MAC, of the same nonce
 * and its very bytes, is the one the token makes. Whatever served the
 * request (a Theme's request middleware can) cannot make that. A delta of
 * more pairs than one request may ask about, or of a longer question than
 * one header should carry, is asked in as many requests, each with a nonce
 * and MACs of its own, and is answered only if every one is. The second line is the answer as one line of JSON, or one word for
 * why there is none: `no-key` (no token file), `key-unreadable`,
 * `nothing-asked`, `request-failed`, `refused` (no 200), `too-long`,
 * `bad-mac` (not the token's), `unreadable` (not JSON), `unavailable` (the
 * function had no answer). The pages are asked either way.
 *
 * Exported for the test that runs it against a real Start dev server
 * (local-vite-preview-server.route-evidence.test.ts).
 */
export const ROUTE_GATE_PROBE_SCRIPT = [
  `const a=JSON.parse(Buffer.from(process.argv[1],"base64").toString("utf8"));`,
  `const o="http://127.0.0.1:"+a.port;`,
  `const pages=()=>Promise.all(a.routes.map(async(r)=>{try{`,
  `const u=new URL(r.path,o);if(u.origin!==o)return{status:0,has:false};`,
  `const started=performance.now();const s=await fetch(u,{redirect:"manual",headers:{accept:"text/html"},signal:AbortSignal.timeout(a.timeoutMs)});`,
  `const headersMs=performance.now()-started;const body=await s.text();`,
  `return{status:s.status,has:body.includes(r.marker),headersMs,bodyMs:performance.now()-started-headersMs}`,
  `}catch(e){return{status:0,has:false}}}));`,
  `const evidence=(async()=>{const e=a.evidence;if(!e)return"nothing-asked";let token;`,
  `try{token=require("fs").readFileSync(e.tokenPath,"utf8")}catch(x){return x&&x.code==="ENOENT"?"no-key":"key-unreadable"}`,
  `if(!e.items.length)return"nothing-asked";`,
  `const c=require("crypto");const mac=(purpose,nonce,text)=>c.createHmac("sha256",token).update(purpose+"\\n"+nonce+"\\n"+text).digest("hex");`,
  `const parts=[];let part=[];for(const item of e.items){const next=part.concat([item]);`,
  `if(part.length&&(next.length>${PREVIEW_ROUTE_EVIDENCE_MAX_ITEMS}||encodeURIComponent(JSON.stringify(next)).length>${ROUTE_GATE_EVIDENCE_QUERY_MAX_CHARS})){parts.push(part);part=[item]}else part=next}`,
  `if(part.length)parts.push(part);`,
  `const got=await Promise.all(parts.map(async(part)=>{let s,body;const nonce=c.randomUUID();const query=encodeURIComponent(JSON.stringify(part));`,
  `try{s=await fetch(o+e.probePath,{redirect:"manual",headers:{accept:"application/json",[e.queryHeader]:query,[e.nonceHeader]:nonce,[e.macHeader]:mac("ask",nonce,query)},signal:AbortSignal.timeout(a.timeoutMs)});`,
  `body=await s.text()}catch(x){return"request-failed"}`,
  `if(s.status!==200)return"refused";if(body.length>${ROUTE_GATE_EVIDENCE_MAX_CHARS})return"too-long";`,
  `const given=Buffer.from(String(s.headers.get(e.macHeader)||""));const expected=Buffer.from(mac("answer",nonce,body));`,
  `if(given.length!==expected.length||!c.timingSafeEqual(given,expected))return"bad-mac";`,
  `try{const j=JSON.parse(body);if(!j||j.v!==1||j.available!==true||!Array.isArray(j.items)||j.items.length!==part.length)return"unavailable";return j.items}catch(x){return"unreadable"}}));`,
  `const none=got.find((g)=>typeof g==="string");return none||JSON.stringify({v:1,available:true,items:got.flat()})})();`,
  `evidence.then((e)=>pages().then((x)=>[x,e])).then(([x,e])=>{process.stdout.write("${ROUTE_GATE_PROBE_FRAME} "+JSON.stringify(x)+"\\n${ROUTE_GATE_EVIDENCE_FRAME} "+e)});`,
].join("");

/**
 * Each page's status and whether its marker was served, and the evidence
 * line: the answer as text, or the probe's word for why there is none;
 * null when unanswered.
 */
async function probeRoutePages(
  session: Pick<PreviewServerSession, "exec">,
  routes: readonly RouteGateProbe[],
  timeoutMs: number,
  evidence: RouteGateEvidenceRequest | null = null,
): Promise<{
  pages: RouteProbeResponse[];
  evidence: string | null;
  reason: string | null;
} | null> {
  const request = new TextEncoder().encode(
    JSON.stringify({
      port: THEME_PREVIEW_SERVER_PORT,
      timeoutMs,
      routes,
      ...(evidence ? { evidence } : {}),
    }),
  );
  const command = `node -e '${ROUTE_GATE_PROBE_SCRIPT}' '${btoa(String.fromCharCode(...request))}'`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answered = await Promise.race([
      session.exec(command),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs + 1_000);
      }),
    ]);
    const stdout = typeof answered?.stdout === "string" ? answered.stdout : "";
    if (!stdout.startsWith(`${ROUTE_GATE_PROBE_FRAME} `)) return null;
    const [pagesLine = "", evidenceLine = ""] = stdout.split("\n");
    const parsed: unknown = JSON.parse(
      pagesLine.slice(ROUTE_GATE_PROBE_FRAME.length + 1),
    );
    if (!Array.isArray(parsed) || parsed.length !== routes.length) return null;
    const framed = evidenceLine.startsWith(`${ROUTE_GATE_EVIDENCE_FRAME} `);
    const evidenceText = framed
      ? evidenceLine.slice(ROUTE_GATE_EVIDENCE_FRAME.length + 1)
      : "";
    const answer =
      evidenceText.startsWith("{") &&
      evidenceText.length <= ROUTE_GATE_EVIDENCE_LINE_MAX_CHARS;
    return {
      reason: answer
        ? null
        : !framed
          ? "unanswered"
          : /^[a-z-]{1,32}$/.test(evidenceText)
            ? evidenceText
            : evidenceText.startsWith("{")
              ? "too-long"
              : "unreadable",
      pages: parsed.map(
        (entry: {
          status?: unknown;
          has?: unknown;
          headersMs?: unknown;
          bodyMs?: unknown;
        }) => ({
          status: typeof entry?.status === "number" ? entry.status : 0,
          has: entry?.has === true,
          headersMs: timingMs(entry?.headersMs),
          bodyMs: timingMs(entry?.bodyMs),
        }),
      ),
      evidence: answer ? evidenceText : null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The route id a Start route record gives each of its files, or none for a
 * text that does not read as such a record. Only what the record says: the
 * caller decides whether the record is one to trust.
 */
function recordedRouteIdsByFile(recordText: string): Map<string, string> {
  const ids = new Map<string, string>();
  try {
    const record = JSON.parse(recordText) as {
      schema?: unknown;
      framework?: unknown;
      nodes?: unknown;
    } | null;
    if (
      !record ||
      record.schema !== ROUTE_MANIFEST_SCHEMA ||
      record.framework !== "tanstack-start" ||
      !Array.isArray(record.nodes)
    ) {
      return ids;
    }
    for (const node of record.nodes as Array<{
      id?: unknown;
      filePath?: unknown;
    } | null>) {
      if (
        node &&
        typeof node.id === "string" &&
        node.id.length > 0 &&
        typeof node.filePath === "string"
      ) {
        ids.set(node.filePath, node.id);
      }
    }
  } catch {
    ids.clear();
  }
  return ids;
}

/**
 * The id each file a delta removes had, from the previous plan's record, or
 * none of them.
 *
 * A removed file's id is asked of the running router once the file is gone,
 * and "the router does not hold it" passes the check: an id that was never
 * the file's would pass while the real one is still mounted. So the id is
 * taken only from a record that is judged to be the previous plan's, the
 * way every record is judged (`judgeRouteRecordRead`: Core's own digest of
 * the route files, the generator and its config), not from whatever record
 * is on disk:
 *
 * - The previous plan's route files are this plan's, without the files the
 *   delta adds, with the files it removes or changes as they were. Those
 *   are read from the disk, before anything is laid out, and each must be
 *   the file the known disk describes (its digest in `knownDisk`, the
 *   committed manifest or a verified read).
 * - The record on disk must be that plan's: a stale one (an older plan's,
 *   which the server has not caught up from), one of a disk something else
 *   wrote, or one that does not read as a record gives no ids.
 *
 * Without ids the router is not asked about the delta and the check does
 * not pass on it: the server is replaced, as for any failed check.
 */
async function readPreviousPlanRouteIds(
  session: Pick<PreviewServerSession, "exec" | "readFile">,
  prepared: Readonly<{
    workspaceRoot: string;
    workspaceFiles: Parameters<typeof workspaceRouteSource>[0];
  }>,
  knownDisk: WorkspaceFileDigests,
  delta: Readonly<{
    added: readonly string[];
    removed: readonly string[];
    changed: readonly string[];
  }>,
): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  if (!session.readFile) return found;
  const root = prepared.workspaceRoot;
  const earlier = new Map<string, string>();
  try {
    for (const file of [...delta.removed, ...delta.changed]) {
      const path = `${root}/${file}`;
      const value = await session.readFile(path, { encoding: "utf-8" });
      const content =
        typeof value === "string"
          ? value
          : typeof value.content === "string"
            ? value.content
            : null;
      if (
        content === null ||
        knownDisk[path] === undefined ||
        workspaceFileDigests([{ path, content }])[path] !== knownDisk[path]
      ) {
        return found;
      }
      earlier.set(path, content);
    }
  } catch {
    return found;
  }
  const added = new Set(delta.added.map((file) => `${root}/${file}`));
  const previous = [
    ...prepared.workspaceFiles.flatMap((file) => {
      if (added.has(file.path)) return [];
      const content = earlier.get(file.path);
      return content === undefined ? [file] : [{ path: file.path, content }];
    }),
    ...delta.removed.map((file) => ({
      path: `${root}/${file}`,
      content: earlier.get(`${root}/${file}`)!,
    })),
  ];
  const judged = judgeRouteRecordRead(
    await readSandboxRouteRecord(
      session,
      `${root}/${ROUTE_MANIFEST_RECORD_PATH}`,
      ROUTE_MANIFEST_READ_TIMEOUT_MS,
    ),
    workspaceRouteSource(previous, root),
    "tanstack-start",
  );
  if (judged.status !== "ok") return found;
  const ids = recordedRouteIdsByFile(judged.manifestJson);
  for (const file of delta.removed) {
    const id = ids.get(file);
    if (id !== undefined) found[file] = id;
  }
  return found;
}

/**
 * What to ask the running router for a delta: each added file's id from the
 * record that matches the plan, each removed file's from the previous
 * plan's record (`readPreviousPlanRouteIds`), against the page's own path.
 * Null when any file has no such id: the router is then not asked at all,
 * and nothing it could say passes the check.
 */
function routeEvidenceAsks(
  gate: Readonly<{
    added: readonly string[];
    removed: readonly string[];
    removedIds?: Readonly<Record<string, string>>;
  }>,
  routes: readonly RouteGateProbe[],
  planRecord: string,
): PreviewRouteEvidenceAsk[] | null {
  const addedIds = recordedRouteIdsByFile(planRecord);
  const asks: PreviewRouteEvidenceAsk[] = [];
  for (const [index, file] of [...gate.added, ...gate.removed].entries()) {
    const routeId =
      index < gate.added.length
        ? addedIds.get(file)
        : gate.removedIds &&
            Object.prototype.hasOwnProperty.call(gate.removedIds, file)
          ? gate.removedIds[file]
          : undefined;
    if (typeof routeId !== "string" || routeId.length === 0) return null;
    asks.push({ path: routes[index]!.path, routeId });
  }
  return asks;
}

function timingMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** How a route delta's readiness check ended, for the start's log line. */
type RouteGateObservation = {
  outcome: "passed" | "timeout" | "refused" | "marker-mismatch";
  /** This start found another start's check pending, and waited on it. */
  waited?: true;
  budgetMs?: number;
  waitedMs?: number;
  /** When the route record first matched the plan, from the check's start. */
  recordMs?: number | null;
  /**
   * Trace points of the add (absolute ms since epoch, or offsets from the
   * check's start): when the fenced apply returned, when the check began
   * and ended, and when the last probe, the one that passed, began. A gap
   * between `recordMs` and `passingProbeStartMs` is time spent waiting.
   */
  appliedAtMs?: number;
  startedAtMs?: number;
  endedAtMs?: number;
  passingProbeStartMs?: number | null;
  /** How many times the pages were asked for. */
  probes?: number;
  /** The most recent probe, including one that timed out. */
  lastProbeTiming?: RouteProbeTiming;
  /**
   * What the check was judged on: `router`, the running router's own
   * answer (with every page answered below 500), which is the only thing a
   * check passes on; `unavailable`, nothing, because the start never got
   * one it could take. There is no other rule: without the router's signed
   * answer the check does not pass and the server is replaced.
   */
  evidence?: "router" | "unavailable";
  /**
   * Why the latest probe brought no answer: the probe's own word (`no-key`,
   * `bad-mac`, `request-failed`, `refused`, ...; `ROUTE_GATE_PROBE_SCRIPT`),
   * `no-id` (a file of the delta has no id to ask about), `unanswered` (the
   * probe itself did not answer), `unreadable` (not an answer to what was
   * asked). Absent when the latest probe brought one.
   */
  evidenceReason?: string;
};

/** The interrupted first attempt a retried start recovered from. */
export type PreviewStartRecoveredFrom = Readonly<{
  attemptId: string;
  stage: string;
  reason: "sandbox-interrupted";
  /** Required: which allow-listed interruption this was. */
  signal: PreviewStartRetrySignal;
  step: PreviewStartRetryStep;
  attempts: 2;
  errorMessage: string;
}>;

/** Refusals of a start that is no longer the current one (auto-retry v2, §3). */
const NOT_CURRENT_START: Readonly<
  Record<
    Exclude<PreviewStartAttemptStatus, "current" | "expired"> | "unconfirmed",
    { stage: string; errorMessage: string }
  >
> = {
  stopped: {
    stage: "preview-start-stopped",
    errorMessage:
      "PREVIEW_START_STOPPED: The preview was stopped while this start was running; its result is not used.",
  },
  superseded: {
    stage: "preview-start-superseded",
    errorMessage:
      "PREVIEW_START_SUPERSEDED: A newer start of this preview replaced this one; its result is not used.",
  },
  unconfirmed: {
    stage: "preview-start-unconfirmed",
    errorMessage:
      "PREVIEW_START_UNCONFIRMED: Could not confirm this start is still the preview's current one; its result is not used.",
  },
};

/**
 * A retry asks before each of its container steps whether it is still the
 * current start; this carries the refusal out of the step it stopped, so
 * the start answers it there. What it may still do in the container then
 * depends on the refusal (`refusalLeavesWorkspace`).
 */
class PreviewStartNotCurrentError extends Error {
  constructor(readonly refusal: { stage: string; errorMessage: string }) {
    super(refusal.errorMessage);
    this.name = "PreviewStartNotCurrentError";
  }
}

/**
 * Whether the Durable Object has already said the workspace is not this
 * start's: another start of the preview claimed it (superseded), or the
 * preview was stopped (the container is gone, and a write would only wake
 * it). Then nothing shared is even attempted. Otherwise it is the fence
 * ledger, under its lock, that decides whether this start may still write
 * the shared marker (`op: "mark"`, user 2026-11-24): a deadline or
 * unconfirmed refusal still marks the workspace untrusted while the ledger
 * names this attempt's claim as its owner, and writes nothing once it
 * names another.
 */
function refusalLeavesWorkspace(refusal: { stage: string }): boolean {
  return (
    refusal.stage === NOT_CURRENT_START.superseded.stage ||
    refusal.stage === NOT_CURRENT_START.stopped.stage
  );
}

/**
 * What a start has put in its staging directory, for the container to apply:
 * the files at their workspace-relative paths, and the files the plan no
 * longer has.
 */
type StagedStart = {
  staging: string | null;
  files: string[];
  inlineFiles?: ReadonlyArray<Readonly<{ path: string; content: string }>>;
  prune: string[];
};

const WORKSPACE_ROOT = "/workspace";

const workspaceRelative = (absolutePath: string) =>
  absolutePath.slice(WORKSPACE_ROOT.length + 1);

/** What one start decided, gathered as it goes and logged when it ends. */
type StartObservation = {
  readonly attemptId: string;
  workspace?: {
    reused: boolean;
    fingerprint: string;
    /** The marker found: a fingerprint, `dirty` after an incremental sync, or none. */
    previous: string | null;
    /** A committed marker the fence ledger did not vouch for: laid out again. */
    unvouched?: true;
    /**
     * A route delta found, at the lock, that another start had committed
     * this same plan since it read the marker: it wrote nothing and took
     * that commit as its own.
     */
    joined?: true;
    change?: WorkspaceChange;
    /**
     * What was written: nothing, only the content snapshot, only the route
     * files that differ (a Start preview's page add or delete), or everything.
     */
    update?: "none" | "content-only" | "route-delta" | "full";
    /** For a `dirty` workspace: how many files were read back, or why not. */
    verification?: { read: number } | { failed: string };
    /** False when another writer marked the workspace before this one committed. */
    committed?: boolean;
    /** How many files already held a newer version, refusing the start. */
    refused?: number;
  };
  /** A route delta's readiness check, when one was run or fell back. */
  routeGate?: RouteGateObservation;
  vite?: {
    /** `restarted-after-gate`: reused first, replaced when the check failed. */
    action: "reused" | "restarted" | "restarted-after-gate" | "started";
    runningProcessId: string | null;
    processId: string | null;
    /**
     * `restarted-after-gate` only: how long the new server was given to
     * become ready, the limit less the time the failed check took.
     */
    readyWaitMs?: number;
    /**
     * Present, and true, only when this start handed the Vite process the
     * container-side request record's switch (theme-preview-request-trace.ts):
     * the record's health signal on the Worker's side. Absent otherwise, so a
     * deployment's log is unchanged.
     */
    requestTrace?: true;
  };
  address?: { reused: boolean; digest: string | null };
  /** Why the start left the workspace marked untrusted instead of succeeding. */
  failedClosed?: string;
  /** The start step running now, when it is one a retry may follow. */
  step?: PreviewStartRetryStep;
  /**
   * What the fence ledger said of this attempt's claim when it refused it
   * (user, 2026-11-24): another claim owns the workspace, or none can be
   * proven. Absent while the attempt owns it.
   */
  ledger?: Exclude<PreviewClaimStanding, "owner">;
  /** What the start threw, and in which step, when it threw. */
  thrown?: ThrownStartError;
};

/** One start request, across its attempts. */
type StartRequestState = Readonly<{
  inflight: Readonly<{ concurrentAtEntry: number }>;
  requestStartedAt: number;
  deadlineAt: number;
  /** The session its Durable Object is asked through; null: unguarded. */
  guard: PreviewServerSession | null;
  /**
   * The number the Durable Object issued for this request's claim, which
   * both its attempts register in the fence ledger; null when unguarded.
   */
  claimSeq: number | null;
}>;

/** A sandbox handle, and how long getting it took. */
type AcquiredPreviewSession = Readonly<{
  session: PreviewServerSession;
  ms: number;
}>;

function shortMarker(marker: string | null): string | null {
  if (marker === null) return null;
  return isDirtyWorkspaceMarker(marker) ? "dirty" : marker.slice(0, 12);
}

export type PreviewServerTimings = Readonly<{
  /** Entire server start request, including lazy container startup. */
  totalMs: number;
  /** Getting the Durable Object handle only; this does not start the container. */
  sandboxHandleMs: number;
  /** Wall time spent transforming and laying out the workspace. */
  workspaceMs: number;
  /** Pure in-memory transform and validation time. */
  workspacePlanMs: number;
  /** Time spent reading the prior successful workspace marker. */
  workspaceFingerprintReadMs: number;
  /** Filesystem time used to materialize a changed workspace. */
  workspaceMaterializeMs: number;
  /** True when the complete workspace already matched and no source was written. */
  workspaceReused: boolean;
  /** First filesystem call, where a sleeping container normally starts lazily. */
  firstFilesystemCallMs: number;
  mkdirCalls: number;
  /** Sum of individual mkdir durations; may exceed wall time when calls overlap. */
  mkdirCumulativeMs: number;
  writeCalls: number;
  /** Sum of individual write durations; may exceed wall time when calls overlap. */
  writeCumulativeMs: number;
  readCalls: number;
  readCumulativeMs: number;
  exposePortMs: number;
  configureLifecycleMs: number;
  processLookupMs: number;
  viteReadyMs: number;
  /** Cold restore and workspace staging overlap. Do not add their durations. */
  dependencyRestoreMs?: number;
  processLaunchMs?: number;
  portReadyMs?: number;
  claimMs?: number;
  applyStagedMs?: number;
  reusedProcess: boolean;
}>;

export type CloudflareSandboxVitePreviewServerOptions = Readonly<{
  sandboxBinding?: unknown;
  sandboxProvider?: PreviewServerProvider;
  approvedDependencies?: readonly string[];
  /**
   * Where the archive of a Theme's own installed packages is read from
   * (theme-dependency-install.ts). A preview container has no network: it
   * restores the set a build stored, and never installs.
   */
  dependencyArchiveStore?: ThemeDependencyArchiveStore;
  /**
   * Where a binary file's bytes are stored, by digest, in the bucket
   * `PreviewSandbox` reads. With it, a cold container reads them itself.
   */
  sourceBlobKey?: (digest: string) => string;
  /** Where Vite caches are kept for cold starts (preview-vite-cache.ts). */
  viteCacheStore?: PreviewViteCacheReader;
  /**
   * How long to wait for Vite to report itself ready.
   *
   * The container starts lazily on the first filesystem operation, then the
   * workspace is materialized and Vite becomes ready. Keep room for slow-tail
   * starts rather than tearing down a server that was about to answer; the
   * returned stage timings make local and deployed latency measurable.
   */
  readyTimeoutMs?: number;
  /** How long a replaced Vite process may take to release its port. */
  stopTimeoutMs?: number;
  /** Idle time after which the container may be reclaimed. */
  sleepAfter?: string | number;
  maxLogLines?: number;
  /**
   * Starts Vite with the container-side request record on
   * (theme-preview-request-trace.ts). Diagnostics for the container
   * acceptance job only; never set in production.
   */
  requestTrace?: boolean;
  /**
   * Limit of each best-effort step that explains a dev server that never
   * served (`preview-server-failure-diagnostics.ts`), before the start
   * fails closed. The steps run side by side.
   */
  failureDiagnosticsTimeoutMs?: number;
  /**
   * The server-side deadline of one start request, shared by its first
   * attempt and its retry (auto-retry v2, §2): each attempt waits for Vite
   * at most what is left of it, and a success that comes back after it is
   * not answered as ready. The length is to be set from the container
   * diagnostics; until then it is the editor's own wait for a start
   * (`PREVIEW_SERVER_TIMEOUT_MS`, 180 s), past which no one is listening.
   */
  startDeadlineMs?: number;
  /** The pause before the retry; counted inside `retryWindowMs`. */
  retryPauseMs?: number;
  /** How long after the request began a retry may still be sent. */
  retryWindowMs?: number;
  /**
   * How long a route delta may wait for the running dev server to serve the
   * new plan before it is replaced, at most; never more than half of what is
   * left of the start, so the replacement has time to come up.
   */
  routeGateTimeoutMs?: number;
  /** The pause between two looks at the record and the pages. */
  routeGatePollMs?: number;
  /** The clock the deadline and the window are read on. Tests only. */
  now?: () => number;
  /** How the pause is waited out. Tests only. */
  pause?: (ms: number) => Promise<void>;
}>;

/** See `startDeadlineMs`. */
const PREVIEW_START_DEADLINE_MS = 180_000;
/** One retry, after this pause (the replacement container was up 0.5 s later). */
const PREVIEW_START_RETRY_PAUSE_MS = 500;
/** Including the pause: a retry is sent only within this of the request. */
const PREVIEW_START_RETRY_WINDOW_MS = 30_000;

/**
 * Directory and cache filenames read by `update-check@1.5.4`
 * (`@cloudflare/vite-plugin`) and Wrangler's own update check before calling
 * `https://registry.npmjs.org/`.
 */
const UPDATE_CHECK_CACHE_DIR = "/tmp/update-check";
const UPDATE_CHECK_CACHE_FILES = [
  "@cloudflare-vite-plugin-latest.json",
  "wrangler-latest.json",
] as const;

/** Request record lines per log line: each line stays some 15 KB. */
const REQUEST_TRACE_RECORDS_PER_LINE = 100;

/** Per preview and Vite process, the last record line this isolate logged. */
const requestTraceLoggedThrough = new Map<string, number>();

function readFailure(error: unknown): "missing" | "unreadable" {
  // The SDK answers a file that is not there with FileNotFoundError.
  return (error as { name?: unknown } | null)?.name === "FileNotFoundError" ||
    /not found|no such file|ENOENT/i.test(String(error))
    ? "missing"
    : "unreadable";
}

/**
 * The checks a start passes before it may touch a container: its preview
 * host and the framework the Theme records. Pure and cheap. A start that
 * fails one acquires no container, claims nothing and changes nothing
 * (docs/astro-theme-plan.md, A1).
 */
function resolveStartPrerequisites(
  input: StartPreviewServerInput,
):
  | Readonly<{ ok: true; previewHost: string; framework: ThemeFrameworkAdapter }>
  | Readonly<{ ok: false; stage: string; errorMessage: string }> {
  // One rule, shared with the editor side that later frames the URL. A
  // preview on any platform host would put Theme code in Morph's cookie jar.
  const host = resolveThemePreviewServerHost({
    configuredPreviewHostname: input.previewHostname,
    env: input.platformHostEnv,
  });
  if (!host.enabled) {
    return {
      ok: false,
      stage: "preview-origin",
      errorMessage: `${host.reason}: A Live Preview that runs Theme JavaScript needs its own host, separate from every Morph hostname.`,
    };
  }
  const recordedFramework = resolveThemeFramework(input.framework, {
    astroThemes: input.astroThemes === true,
  });
  if (!recordedFramework.ok) {
    return {
      ok: false,
      stage: "preview-framework",
      errorMessage: recordedFramework.message,
    };
  }
  return {
    ok: true,
    previewHost: host.hostname,
    framework: recordedFramework.framework,
  };
}

export class CloudflareSandboxVitePreviewServer {
  private readonly sandboxBinding?: unknown;
  private readonly sandboxProvider?: PreviewServerProvider;
  private readonly approvedDependencies: ReadonlySet<string>;
  private readonly dependencyArchiveStore?: ThemeDependencyArchiveStore;
  private readonly sourceBlobKey?: (digest: string) => string;
  private readonly viteCacheStore?: PreviewViteCacheReader;
  private readonly readyTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly sleepAfter: string | number;
  private readonly maxLogLines: number;
  private readonly requestTrace: boolean;
  private readonly failureDiagnosticsTimeoutMs: number;
  private readonly startDeadlineMs: number;
  private readonly retryPauseMs: number;
  private readonly retryWindowMs: number;
  private readonly routeGateTimeoutMs: number;
  private readonly routeGatePollMs: number;
  private readonly now: () => number;
  private readonly pause: (ms: number) => Promise<void>;

  constructor(options: CloudflareSandboxVitePreviewServerOptions = {}) {
    this.sandboxBinding = options.sandboxBinding;
    this.sandboxProvider = options.sandboxProvider;
    this.approvedDependencies = new Set(
      options.approvedDependencies ?? DEFAULT_APPROVED_DEPENDENCIES,
    );
    this.dependencyArchiveStore = options.dependencyArchiveStore;
    this.sourceBlobKey = options.sourceBlobKey;
    this.viteCacheStore = options.viteCacheStore;
    this.readyTimeoutMs = options.readyTimeoutMs ?? 180_000;
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5_000;
    // An editor in a background tab stops renewing and lets go of its preview
    // after 5 minutes (preview-idle-guard.ts). Until then the preview has to be
    // there when the author returns: longer than that and one renewal.
    this.sleepAfter = options.sleepAfter ?? "7m";
    this.maxLogLines = options.maxLogLines ?? 200;
    this.requestTrace = options.requestTrace === true;
    this.failureDiagnosticsTimeoutMs =
      options.failureDiagnosticsTimeoutMs ?? FAILURE_EVIDENCE_TIMEOUT_MS;
    this.startDeadlineMs = options.startDeadlineMs ?? PREVIEW_START_DEADLINE_MS;
    this.retryPauseMs = options.retryPauseMs ?? PREVIEW_START_RETRY_PAUSE_MS;
    this.retryWindowMs = options.retryWindowMs ?? PREVIEW_START_RETRY_WINDOW_MS;
    this.routeGateTimeoutMs = options.routeGateTimeoutMs ?? 10_000;
    this.routeGatePollMs = options.routeGatePollMs ?? 250;
    this.now = options.now ?? (() => Date.now());
    this.pause =
      options.pause ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** `acquire`, with how long getting the handle took. */
  private async acquireTimed(
    previewId: string,
  ): Promise<AcquiredPreviewSession> {
    const startedAt = Date.now();
    const session = await this.acquire(previewId);
    return { session, ms: Date.now() - startedAt };
  }

  private async acquire(previewId: string): Promise<PreviewServerSession> {
    if (this.sandboxProvider) {
      return this.sandboxProvider.getSandbox(this.sandboxBinding, previewId);
    }
    if (this.sandboxBinding) {
      const { getSandbox } = await import("@cloudflare/sandbox");
      return getSandbox(this.sandboxBinding as any, previewId) as any;
    }
    throw new Error(
      "SANDBOX_UNAVAILABLE: Cloudflare Sandbox binding or provider is not configured in current environment",
    );
  }

  /**
   * Starts the preview, retrying the whole start at most once after the one
   * allow-listed sandbox interruption (auto-retry v2;
   * `preview-start-retry.ts`). Both attempts share one server-side deadline
   * and the one start slot this request entered, and the preview's Durable
   * Object decides whether each is still the current start: a stopped,
   * superseded or expired start is not sent again, and its late success is
   * not answered as ready.
   */
  async start(
    input: StartPreviewServerInput,
  ): Promise<StartPreviewServerResult> {
    const inflight = enterPreviewStart(input.previewId);
    const requestStartedAt = this.now();
    const deadlineAt = requestStartedAt + this.startDeadlineMs;
    const firstAttemptId = newPreviewAttemptId();
    try {
      // A start refused before any container (its preview host, its
      // framework) acquires none and claims nothing: claiming acquires the
      // container. Its one attempt runs unguarded and stops at the same
      // check, before its own acquire, so it never reaches a container and
      // has no workspace to own.
      const refusedBeforeContainer = !resolveStartPrerequisites(input).ok;
      // One handle for the claim and the first attempt.
      const firstAcquire = refusedBeforeContainer
        ? null
        : this.acquireTimed(input.previewId);
      // Claimed before any container step: from here on a newer start or a
      // stop is visible to this one.
      const claimed =
        firstAcquire === null
          ? null
          : await this.claimStart(firstAcquire, firstAttemptId, deadlineAt);
      if (claimed === "unconfirmed") {
        // Ownership cannot be proven without a number (user, 2026-11-24):
        // nothing shared is written, so the start does not run at all. The
        // Durable Object that could not be asked is the one that holds the
        // container, so nothing would have reached it either.
        const refusal = NOT_CURRENT_START.unconfirmed;
        logPreviewServerEvent("start", {
          attemptId: firstAttemptId,
          previewId: input.previewId,
          startedAt: new Date().toISOString(),
          concurrentAtEntry: inflight.concurrentAtEntry,
          outcome: "failed",
          stage: refusal.stage,
          error: refusal.errorMessage.slice(0, 200),
          workspace: null,
          vite: null,
          address: null,
          failedClosed: null,
          guarded: false,
        });
        return { ok: false, attemptId: firstAttemptId, ...refusal, logs: [] };
      }
      const request: StartRequestState = {
        inflight,
        requestStartedAt,
        deadlineAt,
        guard: claimed?.session ?? null,
        claimSeq: claimed?.seq ?? null,
      };
      const first = await this.startAttempt(input, request, {
        attemptId: firstAttemptId,
        mayRetry: true,
        ...(firstAcquire ? { acquired: firstAcquire } : {}),
      });
      if (!first.retry) return first.result;

      // The pause counts inside the window; both are read again after it.
      await this.pause(this.retryPauseMs);
      const retryAttemptId = newPreviewAttemptId();
      const refusal = await this.refuseRetry(request, {
        attemptId: firstAttemptId,
        next: retryAttemptId,
      });
      if (refusal) {
        logPreviewServerEvent("start-retry", {
          retryOf: firstAttemptId,
          previewId: input.previewId,
          outcome: "cancelled",
          reason: refusal.reason,
        });
        // Stopped or superseded: say so. Out of time: the first failure
        // stands, as if no retry existed.
        return refusal.answer
          ? { ...refusal.answer, logs: first.result.logs }
          : first.result;
      }
      logPreviewServerEvent("start-retry", {
        retryOf: firstAttemptId,
        attemptId: retryAttemptId,
        previewId: input.previewId,
        outcome: "sent",
        signal: first.retry.signal,
        step: first.retry.step,
      });
      const second = await this.startAttempt(input, request, {
        attemptId: retryAttemptId,
        mayRetry: false,
        retryOf: firstAttemptId,
      });
      if (!second.result.ok) {
        return { ...second.result, retryOf: firstAttemptId };
      }
      return {
        ...second.result,
        recoveredFrom: {
          attemptId: firstAttemptId,
          stage: first.retry.stage,
          reason: "sandbox-interrupted",
          signal: first.retry.signal,
          step: first.retry.step,
          attempts: 2,
          errorMessage: first.retry.errorMessage,
        },
      };
    } finally {
      inflight.leave();
    }
  }

  /**
   * Claims the preview for this start in its Durable Object, and returns
   * the session to ask it again through, with the claim's number. Null for
   * a session with no such guard (a provider without the Durable Object):
   * the start then runs as before, unguarded, and is never retried.
   * "unconfirmed" when the guard is there but the claim failed or returned
   * no number: workspace ownership cannot be proven (user, 2026-11-24).
   */
  private async claimStart(
    acquiring: Promise<AcquiredPreviewSession>,
    attemptId: string,
    deadlineAt: number,
  ): Promise<
    { session: PreviewServerSession; seq: number } | null | "unconfirmed"
  > {
    let session: PreviewServerSession;
    try {
      ({ session } = await acquiring);
    } catch {
      // The first attempt awaits the same handle, and answers this.
      return null;
    }
    if (
      typeof session.claimPreviewStart !== "function" ||
      typeof session.checkPreviewStart !== "function"
    ) {
      return null;
    }
    try {
      const claimed = await session.claimPreviewStart({ attemptId, deadlineAt });
      const seq = (claimed as { seq?: unknown } | undefined)?.seq;
      if (typeof seq !== "number" || !Number.isSafeInteger(seq)) {
        return "unconfirmed";
      }
      return { session, seq };
    } catch {
      return "unconfirmed";
    }
  }

  /**
   * Why the retry must not be sent, read after the pause: the request's
   * deadline or its retry window has passed, or its Durable Object no longer
   * names the first attempt as current. When none holds, the Durable Object
   * has already handed "current" to `next`.
   */
  private async refuseRetry(
    request: StartRequestState,
    attempt: { attemptId: string; next: string },
  ): Promise<{
    reason: string;
    answer: StartPreviewServerResult | null;
  } | null> {
    const now = this.now();
    if (now >= request.deadlineAt) return { reason: "deadline", answer: null };
    if (now - request.requestStartedAt > this.retryWindowMs) {
      return { reason: "retry-window", answer: null };
    }
    let status: PreviewStartAttemptStatus;
    try {
      status = await request.guard!.checkPreviewStart!(attempt);
    } catch {
      return { reason: "unconfirmed", answer: null };
    }
    if (status === "current") return null;
    if (status === "expired") return { reason: "deadline", answer: null };
    return {
      reason: status,
      answer: {
        ok: false,
        attemptId: attempt.attemptId,
        ...NOT_CURRENT_START[status],
        logs: [],
      },
    };
  }

  /**
   * Why a successful attempt must not be answered as ready: the request's
   * deadline has passed, or the preview's Durable Object no longer names it
   * as the current start (or cannot say). Null to answer it. A retry asks
   * the same before each of its container steps (`beforeContainerStep`).
   */
  private async refuseLateSuccess(
    request: StartRequestState,
    attemptId: string,
  ): Promise<{ stage: string; errorMessage: string } | null> {
    if (this.now() >= request.deadlineAt) {
      return this.deadlineRefusal();
    }
    if (!request.guard) return null;
    let status: PreviewStartAttemptStatus;
    try {
      status = await request.guard.checkPreviewStart!({ attemptId });
    } catch {
      return NOT_CURRENT_START.unconfirmed;
    }
    if (status === "current") return null;
    if (status === "expired") return this.deadlineRefusal();
    return NOT_CURRENT_START[status];
  }

  private deadlineRefusal(): { stage: string; errorMessage: string } {
    return {
      stage: "preview-start-deadline",
      errorMessage: `PREVIEW_START_DEADLINE: This start did not finish within its ${this.startDeadlineMs}ms deadline; its result is not used.`,
    };
  }

  /**
   * One attempt of a start, with its own attempt id and its own
   * `[preview-observe] start` line. Says whether it may be retried: only
   * the first attempt, only when guarded, only for the allow-listed
   * interruption thrown by one of the start's own steps, and only while the
   * request is inside its deadline and its retry window.
   */
  private async startAttempt(
    input: StartPreviewServerInput,
    request: StartRequestState,
    attempt: {
      attemptId: string;
      mayRetry: boolean;
      retryOf?: string;
      /** The handle the claim reached for (first attempt only). */
      acquired?: Promise<AcquiredPreviewSession>;
    },
  ): Promise<{
    result: StartPreviewServerResult;
    retry: {
      signal: PreviewStartRetrySignal;
      step: PreviewStartRetryStep;
      stage: string;
      errorMessage: string;
    } | null;
  }> {
    const observation: StartObservation = { attemptId: attempt.attemptId };
    const startedAt = new Date().toISOString();
    let lateReadyTimings: PreviewServerTimings | undefined;
    let result: StartPreviewServerResult | null = null;
    let retry: {
      signal: PreviewStartRetrySignal;
      step: PreviewStartRetryStep;
      stage: string;
      errorMessage: string;
    } | null = null;
    let requestTraceStatus: unknown;
    let requestTraceRecord: unknown;
    try {
      const remainingMs = request.deadlineAt - this.now();
      if (remainingMs <= 0) {
        result = { ok: false, ...this.deadlineRefusal(), logs: [] };
        return { result: { ...result, attemptId: attempt.attemptId }, retry };
      }
      // Never a full ready timeout for a retry: what is left of the
      // request's deadline, at most.
      result = await this.startObserved(input, observation, {
        readyTimeoutMs: Math.min(this.readyTimeoutMs, remainingMs),
        ...(attempt.acquired ? { acquired: attempt.acquired } : {}),
        // Both attempts register the request's number in the fence ledger;
        // the retry outranks its first attempt (user, 2026-11-24).
        ...(request.claimSeq !== null
          ? {
              claim: {
                seq: request.claimSeq,
                attempt: attempt.retryOf ? 2 : 1,
                attemptId: attempt.attemptId,
              },
            }
          : {}),
        // A retry also asks before each of its container steps, with the
        // same check its success asks: once another start of this preview
        // has claimed it (another tab), or it was stopped or ran out of
        // time, it stops before its next step, so it never lays its files
        // over the newer start's or starts a second dev server. The first
        // attempt does not ask per step (the retry is the rare path).
        //
        // Check-then-act, not atomic with the write: the DO answer and the
        // container step are two calls, so a claim that lands between them
        // lets that one step run after it. That is no longer what keeps a
        // superseded attempt out of the workspace: the fence ledger is
        // (user, 2026-11-24). Once the newer start has registered its claim
        // there, this attempt's fence, marker, content stamp and dev server
        // launch are refused under the container's lock, whichever attempt
        // it is. This check only stops a retry earlier, before its own
        // staging writes.
        ...(attempt.retryOf && request.guard
          ? {
              beforeContainerStep: async () => {
                const refused = await this.refuseLateSuccess(
                  request,
                  attempt.attemptId,
                );
                if (refused) throw new PreviewStartNotCurrentError(refused);
              },
            }
          : {}),
      });
      if (result.ok) {
        if (this.requestTrace) {
          requestTraceStatus = await this.readRequestTraceStatus(
            input.previewId,
          );
          requestTraceRecord = await this.readRequestTraceRecord(
            input.previewId,
            observation.attemptId,
          );
        }
        const refused = await this.refuseLateSuccess(
          request,
          attempt.attemptId,
        );
        if (refused) {
          // Preserve measurements without reporting a late or stale start as ready.
          if (refused.stage === "preview-start-deadline") lateReadyTimings = result.timings;
          result = { ok: false, ...refused, logs: result.logs };
        }
      } else if (attempt.mayRetry && request.guard && observation.thrown) {
        const signal = classifyPreviewStartInterruption(observation.thrown);
        const now = this.now();
        if (
          signal &&
          observation.thrown.step &&
          now < request.deadlineAt &&
          now - request.requestStartedAt <= this.retryWindowMs
        ) {
          retry = {
            signal,
            step: observation.thrown.step,
            stage: result.stage,
            errorMessage: result.errorMessage,
          };
        }
      }
      return { result: { ...result, attemptId: attempt.attemptId }, retry };
    } finally {
      logPreviewServerEvent("start", {
        attemptId: observation.attemptId,
        previewId: input.previewId,
        startedAt,
        concurrentAtEntry: request.inflight.concurrentAtEntry,
        outcome: result === null ? "threw" : result.ok ? "ready" : "failed",
        ...(result && !result.ok
          ? { stage: result.stage, error: result.errorMessage.slice(0, 200) }
          : {}),
        workspace: observation.workspace ?? null,
        vite: observation.vite ?? null,
        ...(observation.routeGate ? { routeGate: observation.routeGate } : {}),
        address: observation.address ?? null,
        failedClosed: observation.failedClosed ?? null,
        ...(request.guard ? {} : { guarded: false }),
        ...(retry ? { retry: "scheduled" } : {}),
        ...(attempt.retryOf ? { retryOf: attempt.retryOf, attempt: 2 } : {}),
        ...(observation.ledger ? { ledger: observation.ledger } : {}),
        ...(requestTraceStatus !== undefined ? { requestTraceStatus } : {}),
        ...(requestTraceRecord !== undefined ? { requestTraceRecord } : {}),
        ...(result?.ok ? { timings: result.timings } : {}),
        ...(lateReadyTimings ? { lateReadyTimings } : {}),
      });
    }
  }

  /**
   * The container-side request record's own state
   * (theme-preview-request-trace.ts), read back through the sandbox's file
   * API: its health signal when the container's log holds none of it. Only
   * the record's three fields are kept; anything else reads as what it is.
   */
  private async readRequestTraceStatus(previewId: string): Promise<
    | {
        pid: number | null;
        httpServer: boolean | null;
        writeError: string | null;
        capped: boolean | null;
      }
    | "missing"
    | "unreadable"
  > {
    try {
      const session = await this.acquire(previewId);
      if (!session.readFile) return "unreadable";
      const value = await session.readFile(PREVIEW_REQUEST_TRACE_STATUS_PATH, {
        encoding: "utf-8",
      });
      const text =
        typeof value === "string"
          ? value
          : typeof value.content === "string"
            ? value.content
            : null;
      if (text === null) return "unreadable";
      const parsed = JSON.parse(text.slice(0, 512)) as Record<string, unknown>;
      return {
        pid: typeof parsed.pid === "number" ? parsed.pid : null,
        httpServer:
          typeof parsed.httpServer === "boolean" ? parsed.httpServer : null,
        writeError:
          typeof parsed.writeError === "string"
            ? parsed.writeError.slice(0, 40)
            : null,
        capped: typeof parsed.capped === "boolean" ? parsed.capped : null,
      };
    } catch (error) {
      return readFailure(error);
    }
  }

  /**
   * The container-side request record itself, read back the same way and
   * written to this log in parts, so the job log holds what the container's
   * own log could not. Read after a start completes, and before a start
   * whose dev server never served fails closed (failure diagnostics);
   * never after any other failed request. Lines already logged by this isolate for the same Vite
   * process are left out; one logged twice by another isolate carries the
   * same process id and line number.
   */
  private async readRequestTraceRecord(
    previewId: string,
    attemptId: string,
  ): Promise<
    | {
        chars: number;
        records: number;
        logged: number;
        invalid: number;
        readMs: number;
      }
    | "missing"
    | "unreadable"
  > {
    const readStarted = Date.now();
    let text: string;
    try {
      const session = await this.acquire(previewId);
      text = await readPreviewRequestTraceRecord(
        (command) => session.exec(command),
        attemptId,
      );
    } catch (error) {
      return readFailure(error);
    }
    const readMs = Date.now() - readStarted;
    const { records, invalid } = parsePreviewRequestTraceRecords(text);
    const fresh = records.filter((record) => {
      if (typeof record.pid !== "number" || typeof record.n !== "number") {
        return true;
      }
      const key = `${previewId}:${record.pid}`;
      if (record.n <= (requestTraceLoggedThrough.get(key) ?? 0)) return false;
      requestTraceLoggedThrough.set(key, record.n);
      return true;
    });
    const parts = Math.ceil(fresh.length / REQUEST_TRACE_RECORDS_PER_LINE);
    for (let part = 0; part < parts; part++) {
      logPreviewServerEvent("request-trace", {
        attemptId,
        previewId,
        part: part + 1,
        parts,
        records: fresh.slice(
          part * REQUEST_TRACE_RECORDS_PER_LINE,
          (part + 1) * REQUEST_TRACE_RECORDS_PER_LINE,
        ),
      });
    }
    return {
      chars: text.length,
      records: records.length,
      logged: fresh.length,
      invalid,
      readMs,
    };
  }

  /**
   * Writes a start's files into a staging directory of their own, and works
   * out which workspace files the plan no longer has. Nothing in
   * `/workspace` changes here; that is `op: "start"`, under the lock.
   *
   * A full update stages every planned file through the same materializer
   * as ever, pointed at the staging directory; a content-only one stages the
   * changed content files alone; a route delta stages the changed files and
   * names the ones the plan no longer has, to be removed in the same step.
   */
  private async stageStart(
    session: PreviewServerSession,
    writer: ThemeWorkspaceWriter,
    workspaceFiles: readonly ThemeWorkspaceFile[],
    update: "content-only" | "route-delta" | "full",
    changedPaths: ReadonlySet<string>,
    loadBinary: ThemeWorkspaceBinaryLoader | undefined,
    incrementalFull = false,
  ): Promise<StagedStart> {
    const staging = `${PREVIEW_START_STAGING_PREFIX}${crypto.randomUUID()}`;
    const toStaging = (path: string) => {
      if (path === WORKSPACE_ROOT) return staging;
      if (!path.startsWith(`${WORKSPACE_ROOT}/`)) {
        throw new Error(`PREVIEW_START_PATH_OUTSIDE_WORKSPACE: ${path}`);
      }
      return `${staging}${path.slice(WORKSPACE_ROOT.length)}`;
    };
    const settleStagingBatch = async (operations: Promise<unknown>[]) => {
      // A rejected RPC does not cancel the others. Let them finish before
      // removing their directory, or a late write can recreate it.
      const outcomes = await Promise.allSettled(operations);
      const failures = outcomes.filter((outcome) => outcome.status === "rejected");
      const stoppedOrUnavailable = failures.find(
        ({ reason }) =>
          (reason instanceof PreviewStartNotCurrentError &&
            reason.refusal.stage === NOT_CURRENT_START.stopped.stage) ||
          isContainerStartFailure(reason),
      );
      const failure = stoppedOrUnavailable ?? failures[0];
      if (failure) throw failure.reason;
    };
    // Mapped writes only: without a way to list or delete, the materializer
    // leaves reconciliation to the prune list worked out below.
    const stagingWriter: ThemeWorkspaceWriter = {
      mkdir: (path, options) => writer.mkdir(toStaging(path), options),
      writeFile: (path, content) => writer.writeFile(toStaging(path), content),
      ...(writer.openBulk
        ? {
            openBulk: () => {
              const bulk = writer.openBulk!();
              return {
                mkdirs: (directories) =>
                  bulk.mkdirs(directories.map(toStaging)),
                write: (file) =>
                  bulk.write({ ...file, path: toStaging(file.path) }),
                flush: () => bulk.flush(),
                close: () => bulk.close(),
              };
            },
          }
        : {}),
    };

    try {
      if (update === "full" && (!incrementalFull || changedPaths.size === 0)) {
        let prune: string[] = [];
        if (session.listFiles) {
          const listed = await session.listFiles(WORKSPACE_ROOT, {
            recursive: true,
            includeHidden: true,
          });
          if (!listed.success) {
            // Deliberately fatal, as it was when the start wrote in place:
            // a workspace nobody can describe cannot be reconciled.
            throw new Error(
              "Could not list the existing Theme preview workspace.",
            );
          }
          prune = unplannedWorkspaceFiles(listed.files, workspaceFiles).map(
            workspaceRelative,
          );
        }
        const binaries = workspaceFiles.filter(isBinaryWorkspaceFile);
        const sourceBlobKey = this.sourceBlobKey;
        const write = (files: readonly ThemeWorkspaceFile[]) =>
          materializeThemeSandboxWorkspace(stagingWriter, files, {
            loadBinary,
            binaryByteBudget: 4 * 1024 * 1024,
            maxBinaryConcurrency: 2,
          });
        if (sourceBlobKey === undefined || binaries.length === 0) {
          await write(workspaceFiles);
        } else {
          // The container reads its binaries while the text is written.
          let pulled = false;
          await settleStagingBatch([
            pullSandboxFiles(session, {
              kept: PREVIEW_KEPT_SITE.files,
              files: binaries.map((file) => ({
                key: sourceBlobKey(file.binary.digest),
                path: toStaging(file.path),
                sizeBytes: file.binary.sizeBytes,
                sha256: file.binary.digest,
              })),
            }).then((done) => {
              pulled = done;
            }),
            write(workspaceFiles.filter((file) => !isBinaryWorkspaceFile(file))),
          ]);
          if (!pulled) {
            const { reused } = await reuseWorkspaceBinaries(
              session,
              binaries.map((file) => ({
                from: file.path,
                path: toStaging(file.path),
                sizeBytes: file.binary.sizeBytes,
                sha256: file.binary.digest,
              })),
            );
            const missingBinaries = binaries.filter(
              (file) => !reused.has(toStaging(file.path)),
            );
            if (missingBinaries.length > 0) await write(missingBinaries);
          }
        }
        return {
          staging,
          files: workspaceFiles.map((file) => workspaceRelative(file.path)),
          prune,
        };
      }

      if (update === "full") {
        // Warm full update against a known disk: stage only differing files
        // and prune removed ones; the fence requires the expected marker and
        // falls back to a full rewrite on mismatch.
        const stagedFiles = workspaceFiles.filter((file) =>
          changedPaths.has(file.path),
        );
        const planned = new Set(workspaceFiles.map((file) => file.path));
        const prune = [...changedPaths]
          .filter((path) => !planned.has(path))
          .map(workspaceRelative);
        if (stagedFiles.length === 0) {
          return {
            staging: null,
            files: [],
            prune,
          };
        }
        if (
          stagedFiles.length === 1 &&
          !isBinaryWorkspaceFile(stagedFiles[0]!) &&
          "content" in stagedFiles[0]!
        ) {
          const single = stagedFiles[0]!;
          const target = toStaging(single.path);
          await writer.mkdir(target.slice(0, target.lastIndexOf("/")), {
            recursive: true,
          });
          await stagingWriter.writeFile(single.path, single.content);
          return {
            staging,
            files: [workspaceRelative(single.path)],
            prune,
          };
        }
        await materializeThemeSandboxWorkspace(stagingWriter, stagedFiles, {
          loadBinary,
          binaryByteBudget: 4 * 1024 * 1024,
          maxBinaryConcurrency: 2,
        });
        return {
          staging,
          files: stagedFiles.map((file) => workspaceRelative(file.path)),
          prune,
        };
      }

      const stagedFiles = workspaceFiles.filter(
        (file): file is Extract<ThemeWorkspaceFile, { content: string }> =>
          changedPaths.has(file.path) &&
          !isBinaryWorkspaceFile(file) &&
          "content" in file,
      );
      const prune =
        update === "route-delta"
          ? (() => {
              const planned = new Set(workspaceFiles.map((file) => file.path));
              return [...changedPaths]
                .filter((path) => !planned.has(path))
                .map(workspaceRelative);
            })()
          : [];
      const stagedRouteFiles = stagedFiles.filter((file) =>
        file.path.startsWith(`${WORKSPACE_ROOT}/src/routes/`),
      ).length;
      const totalInlineBytes = stagedFiles.reduce(
        (sum, file) => sum + file.content.length,
        0,
      );
      if (
        stagedRouteFiles <= 1 &&
        stagedFiles.length <= 3 &&
        totalInlineBytes <= 256 * 1024
      ) {
        return {
          staging: null,
          files: [],
          inlineFiles: stagedFiles.map((file) => ({
            path: workspaceRelative(file.path),
            content: file.content,
          })),
          prune,
        };
      }
      const targetDirs =
        stagedFiles.length > 0
          ? [
              ...new Set(
                stagedFiles.map((file) => {
                  const target = toStaging(file.path);
                  return target.slice(0, target.lastIndexOf("/"));
                }),
              ),
            ]
          : [staging];
      await settleStagingBatch(
        targetDirs.map((dir) => writer.mkdir(dir, { recursive: true })),
      );
      await settleStagingBatch(
        stagedFiles.map((file) =>
          stagingWriter.writeFile(file.path, file.content),
        ),
      );
      const files = stagedFiles.map((file) => workspaceRelative(file.path));
      return {
        staging,
        files,
        prune,
      };
    } catch (error) {
      // Any failure clears its own staging, and only that (user,
      // 2026-11-24), except a start the preview's stop refused: the stop
      // destroyed the container and its /tmp with it, and a call would only
      // wake it. The same holds once the container failed to start: a call
      // would start a new one (`isContainerStartFailure`).
      if (
        !(
          error instanceof PreviewStartNotCurrentError &&
          error.refusal.stage === NOT_CURRENT_START.stopped.stage
        ) &&
        !isContainerStartFailure(error)
      ) {
        await this.discardStaging(session, staging);
      }
      throw error;
    }
  }


  /**
   * The key of the Vite cache a cold start makes, and the stored one read
   * into the container, still packed: it is unpacked only once transfers are
   * sealed (`placePreviewViteCacheCommand`). Null where no key can be made;
   * no cache is never a failed start.
   */
  private async pullViteCache(
    session: PreviewServerSession,
    scope: string,
    installKey: string,
    input: Omit<PreviewViteCacheKeyInput, "packages">,
  ): Promise<{ key: string; unpacked: string | null } | null> {
    const store = this.viteCacheStore;
    if (!store) return null;
    try {
      const packages = await this.dependencyArchiveStore?.readManifest(installKey);
      if (!packages?.manifest) return null;
      const key = await previewViteCacheKey({
        ...input,
        packages: `${installKey}:${packages.manifest.sha256}`,
      });
      const stored = await store.read(scope, key).catch(() => null);
      if (!stored) return { key, unpacked: null };
      // Unpacked as it arrives, beside the workspace's files: only a move is
      // left for when they are in place.
      const unpacked = `/tmp/morph-vite-cache-${crypto.randomUUID()}`;
      const pulled = await pullSandboxFiles(session, {
        archive: {
          directory: unpacked,
          kept: `${PREVIEW_KEPT_SITE.viteCache}/${stored.attempt}`,
          compression: "gzip",
          parts: stored.parts.map((part, index) => ({
            key: store.partKey(scope, key, stored, index),
            sizeBytes: part.sizeBytes,
            sha256: part.sha256,
          })),
        },
      });
      if (!pulled) await session.exec(`rm -rf ${unpacked}`).catch(() => undefined);
      return { key, unpacked: pulled ? unpacked : null };
    } catch {
      return null;
    }
  }

  /** Best effort: `/tmp` is cleared with the container anyway. */
  private async discardStaging(
    session: PreviewServerSession,
    staging: string | null,
  ): Promise<void> {
    if (!staging) return;
    await session.exec(`rm -rf ${staging}`).catch(() => undefined);
  }

  /**
   * Best effort: seeds 1-hour update-check caches in `/tmp/update-check` so
   * `@cloudflare/vite-plugin` and Wrangler skip probing `registry.npmjs.org`
   * inside the offline Live Preview container.
   */
  private async seedOfflineUpdateCheckCache(
    session: PreviewServerSession,
  ): Promise<void> {
    if (!session.exec) return;
    const payload = JSON.stringify({ latest: "0.0.0", lastUpdate: Date.now() });
    const targets = UPDATE_CHECK_CACHE_FILES.map(
      (name) => `${UPDATE_CHECK_CACHE_DIR}/${name}`,
    ).join(" ");
    await session
      .exec(
        `mkdir -p ${UPDATE_CHECK_CACHE_DIR} && printf '%s' '${payload}' | tee ${targets} >/dev/null`,
      )
      .catch(() => undefined);
  }

  /**
   * Waits, within `budgetMs`, for the running dev server to serve a route
   * delta: first the generator's record must match the files laid out (it
   * ran again, on this plan), then the server itself must say it serves the
   * plan. The record alone proves the generator ran, not that the server
   * renders from the new route tree.
   *
   * The server says so through its own router (`routeEvidencePasses`): an
   * added file's id is in the router and its page's path matches that id; a
   * removed file's id is gone and the path no longer matches it. And it
   * must be able to serve that tree: every page of the delta, asked for
   * after the router answered, is answered below 500.
   *
   * Nothing else passes the check. A server whose signed answer the start
   * cannot get (no key file, a failed or refused request, a MAC that is not
   * the key's, a file with no id to ask about) is replaced, as for any
   * failed check; the observation says why (`evidence`, `evidenceReason`).
   */
  /**
   * Whether the workspace now stands committed for `fingerprint`, by a start
   * that kept the server `processId`: the marker names it, the fence ledger
   * vouches for that commit, any readiness check it still owes is for that
   * server, and that server is still running. Null otherwise, and when any
   * of it cannot be read.
   */
  private async readSamePlanCommit(
    session: PreviewServerSession,
    fingerprint: string,
    processId: string | undefined,
  ): Promise<{ gate: PreviewRouteGate | null } | null> {
    if (!processId || !session.readFile) return null;
    const readText = async (path: string) => {
      const value = await session.readFile!(path, { encoding: "utf-8" });
      return typeof value === "string"
        ? value
        : typeof value.content === "string"
          ? value.content
          : null;
    };
    try {
      if ((await readText(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH))?.trim() !== fingerprint) {
        return null;
      }
      const ledger = await readText(PREVIEW_FENCE_LEDGER_PATH);
      if (!fenceLedgerVouchesFor(ledger, fingerprint)) return null;
      if (fenceLedgerStaleServer(ledger) === processId) return null;
      const gate = fenceLedgerRouteGate(ledger, fingerprint);
      if (gate !== null && gate.processId !== processId) return null;
      const running = (await session.listProcesses?.()) ?? [];
      const stillServing = running.some(
        (process) =>
          process.id === processId &&
          isPreviewViteCommand(process.command) &&
          (process.status === "running" || process.status === "starting"),
      );
      return stillServing ? { gate } : null;
    } catch {
      return null;
    }
  }

  private async awaitRouteGate(
    session: PreviewServerSession,
    prepared: Parameters<typeof readPreviewRouteManifest>[1],
    gate: Readonly<{
      added: readonly string[];
      removed: readonly string[];
      removedIds?: Readonly<Record<string, string>>;
    }>,
    budgetMs: number,
    /** The container lists the server as still starting, not yet running. */
    serverStarting = false,
  ): Promise<
    Readonly<{
      outcome: "passed" | "timeout" | "refused";
      capture: RouteManifestCapture | null;
      waitedMs: number;
      recordMs: number | null;
      startedAtMs: number;
      endedAtMs: number;
      passingProbeStartMs: number | null;
      probes: number;
      lastProbeTiming?: RouteProbeTiming;
      evidence?: "router" | "unavailable";
      evidenceReason?: string;
    }>
  > {
    const startedAt = Date.now();
    const deadline = startedAt + budgetMs;
    let capture: RouteManifestCapture | null = null;
    let recordMs: number | null = null;
    // When the latest probe began, from the check's start.
    let probeStartMs: number | null = null;
    let probes = 0;
    let lastProbeTiming: RouteProbeTiming | undefined;
    // Whether the running router has answered in this check. Only its
    // signed answer passes one; there is no rule for a check without it.
    let routerAnswered = false;
    // Why the latest probe brought none.
    let evidenceReason: string | null = null;
    const ended = (outcome: "passed" | "timeout" | "refused") => {
      const waitedMs = Date.now() - startedAt;
      return {
        outcome,
        capture,
        waitedMs,
        recordMs,
        startedAtMs: startedAt,
        endedAtMs: startedAt + waitedMs,
        passingProbeStartMs: probeStartMs,
        probes,
        ...(lastProbeTiming ? { lastProbeTiming } : {}),
        ...(probes > 0 || evidenceReason
          ? {
              evidence: routerAnswered
                ? ("router" as const)
                : ("unavailable" as const),
            }
          : {}),
        ...(evidenceReason ? { evidenceReason } : {}),
      };
    };
    const routes: RouteGateProbe[] = [];
    for (const file of [...gate.added, ...gate.removed]) {
      const path = routeGatePagePath(file);
      if (path === null) return ended("refused");
      routes.push({ path, marker: routeSourceMarker(file) });
    }
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return ended("timeout");
      capture = await readPreviewRouteManifest(
        session,
        prepared,
        Math.min(ROUTE_MANIFEST_READ_TIMEOUT_MS, remaining),
      );
      if (capture.status === "ok") {
        recordMs ??= Date.now() - startedAt;
        const left = deadline - Date.now();
        if (left <= 0) return ended("timeout");
        const asks = routeEvidenceAsks(gate, routes, capture.manifestJson);
        if (asks === null) {
          // A file with no id to ask the router about: the record matches
          // the plan and the ids of removed files were settled before the
          // delta, so no later look changes this.
          evidenceReason = "no-id";
          return ended("refused");
        }
        probes += 1;
        probeStartMs = Date.now() - startedAt;
        const probeStartedAt = performance.now();
        const answered = await probeRoutePages(
          session,
          routes,
          Math.min(5_000, left),
          {
            tokenPath: previewRouteEvidenceTokenPath(prepared.workspaceRoot),
            probePath: PREVIEW_ROUTE_EVIDENCE_PROBE_PATH,
            queryHeader: PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER,
            nonceHeader: PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER,
            macHeader: PREVIEW_ROUTE_EVIDENCE_MAC_HEADER,
            items: asks,
          },
        );
        const answers = answered?.pages;
        lastProbeTiming = {
          commandMs: Math.round(performance.now() - probeStartedAt),
          headersMs: null,
          bodyMs: null,
        };
        let slowestMs = -1;
        for (const { headersMs, bodyMs } of answers ?? []) {
          if (headersMs === undefined || bodyMs === undefined) continue;
          const responseMs = headersMs + bodyMs;
          if (responseMs <= slowestMs) continue;
          slowestMs = responseMs;
          lastProbeTiming.headersMs = Math.round(headersMs);
          lastProbeTiming.bodyMs = Math.round(bodyMs);
        }
        const evidence = answered
          ? parsePreviewRouteEvidence(answered.evidence, asks)
          : null;
        evidenceReason = evidence
          ? null
          : !answered
            ? "unanswered"
            : (answered.reason ?? "unreadable");
        if (evidence) {
          routerAnswered = true;
          // The router holding (or no longer holding) a route says the
          // tree is the plan's, not that the server can serve it: a page
          // that is not answered, or answers a server error, is not ready
          // whatever the router says.
          if (
            answers?.every(
              (answer) => answer.status !== 0 && answer.status < 500,
            ) &&
            evidence.every((item, index) =>
              routeEvidencePasses(
                index < gate.added.length ? "added" : "removed",
                item,
              ),
            )
          ) {
            return ended("passed");
          }
        } else if (evidenceReason === "no-key" && !serverStarting) {
          // No key file to ask with. A running dev server published one
          // before it listened and keeps it for its life, so this one never
          // did, or could not: waiting changes nothing. The pages' answers
          // are not a substitute (a mounted route's loader can answer 404).
          // A server still starting may not have got that far: it is asked
          // again, within the budget, rather than replaced while it boots.
          return ended("refused");
        }
      } else if (
        capture.status === "refused"
          ? capture.code === "ROUTE_MANIFEST_VIRTUAL_ROUTES" ||
            capture.code === "ROUTE_MANIFEST_UNSUPPORTED_GENERATOR"
          : capture.reason !== "record-read-timeout" &&
            capture.reason !== "record-read-failed"
      ) {
        // Nothing a later look would change.
        return ended("refused");
      }
      const pauseMs = Math.min(this.routeGatePollMs, deadline - Date.now());
      if (pauseMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
      }
    }
  }

  private async startObserved(
    input: StartPreviewServerInput,
    observation: StartObservation,
    limits: Readonly<{
      readyTimeoutMs: number;
      /**
       * Asked before each container step that changes the container
       * (staging writes, toolchain link, fence, expose, lifecycle, stale
       * server stop, content stamp, dev server start). Throws
       * `PreviewStartNotCurrentError` to stop the start there.
       */
      beforeContainerStep?: () => Promise<void>;
      /**
       * This attempt's claim on the workspace (user, 2026-11-24): registered
       * in the fence ledger before the first workspace step, carried by the
       * fence, required for the shared marker, the content stamp and the
       * dev server launch. Absent for an unguarded start.
       */
      claim?: PreviewStartClaim;
      /**
       * The sandbox handle this start already reached for to claim the
       * preview (first attempt only), so it is not acquired a second time.
       * A rejected one fails this attempt as its own acquire would.
       */
      acquired?: Promise<AcquiredPreviewSession>;
    }>,
  ): Promise<StartPreviewServerResult> {
    const beforeContainerStep =
      limits.beforeContainerStep ?? (async () => undefined);
    const claim = limits.claim;
    /**
     * For the fail-closed marker: false once the Durable Object has said
     * another start owns the workspace or the preview was stopped
     * (`refusalLeavesWorkspace`); then nothing shared is attempted.
     */
    const stillCurrent = () =>
      beforeContainerStep().then(
        () => true,
        (error: unknown) =>
          !(
            error instanceof PreviewStartNotCurrentError &&
            refusalLeavesWorkspace(error.refusal)
          ),
      );
    /** The answer of an attempt the fence ledger no longer names as owner. */
    const notOwner = (
      standing: Exclude<PreviewClaimStanding, "owner">,
    ): { stage: string; errorMessage: string } => {
      observation.ledger = standing;
      return standing === "superseded"
        ? NOT_CURRENT_START.superseded
        : NOT_CURRENT_START.unconfirmed;
    };
    const requestStartedAt = Date.now();
    const logs: string[] = [];
    const addLog = boundedPreviewLogAppender(logs, {
      maxLines: this.maxLogLines,
    });

    const prerequisites = resolveStartPrerequisites(input);
    if (!prerequisites.ok) {
      return {
        ok: false,
        stage: prerequisites.stage,
        errorMessage: prerequisites.errorMessage,
        logs,
      };
    }
    const { previewHost, framework } = prerequisites;
    // A framework's own dev server (`astro dev`), when its adapter names one;
    // otherwise Vite with the generated `vite.config.ts`.
    const devServer = framework.preview.devServer;
    // A Worker that names the content snapshot it reads on the address probe
    // serves this preview (Start's own, or a framework's dev server), so a
    // content sync can be written and confirmed here (docs/astro-theme-plan.md
    // 6.5, 6.6), as the local transport does.
    const confirmsContent = input.previewRuntime === "start" || Boolean(devServer);
    // A preview has no build record; it uses the registry's toolchain for its
    // framework — of several, the one the Theme's own files choose, as a new
    // build of them records (theme-toolchain-selection.ts) — checked against
    // the container's manifest before it starts.
    const toolchain = selectThemeToolchain(framework.id, input.files);
    // A Theme that brings its lockfile runs on the packages it installs, the
    // set its build made (theme-dependency-install.ts). Decided from the
    // source alone, before any container is asked for.
    // A Start Theme previewed with Morph's configuration runs on Morph's
    // packages, as its build does.
    const dependencyPlan: ThemeDependencyPlan =
      framework.id === "tanstack-start" &&
      !previewsWithOwnStartConfig(input.files, input.nativeStartBuild === true)
        ? { ok: true, install: null }
        : planThemeDependencyInstall(
            input.files.filter(
              (file): file is Extract<typeof file, { content: string }> =>
                !isBinaryWorkspaceFile(file),
            ),
            toolchain,
          );
    if (!dependencyPlan.ok) {
      return {
        ok: false,
        stage: THEME_DEPENDENCY_PREVIEW_STAGE,
        errorMessage: dependencyPlan.message,
        logs,
      };
    }
    const dependencyInstall = dependencyPlan.install;
    if (!dependencyInstall && dependencyPlan.notUsed) {
      addLog(
        `The Theme's own packages are not installed; it runs on Morph's. ${dependencyPlan.notUsed.message}`,
      );
    }
    // Where the workspace's packages are: the Theme's own set, or the
    // toolchain.
    const packagesRoot = dependencyInstall?.root ?? toolchain.root;

    let session: PreviewServerSession | null = null;
    // This attempt's own staging directory, from when it is written until
    // the fence takes it (the fence removes it, applied or refused). A start
    // stopped in between clears it, and only it (user, 2026-11-24).
    let pendingStaging: string | null = null;
    /**
     * Writes the shared dirty marker, only while this start owns the
     * workspace (user, 2026-11-24). Guarded, the fence ledger decides it
     * under its lock (`op: "mark"`): "another-owner" when it names another
     * claim, "unproven" when it cannot say (or could not be asked), and
     * either way nothing shared was written. Unguarded, the marker is
     * written as before.
     */
    const markUntrusted = async (): Promise<
      "marked" | "another-owner" | "unproven"
    > => {
      // Every marker call's result is logged for its attempt: a failed or
      // refused write is not swallowed (round 3, formal 1c).
      const logMarker = (
        result: "marked" | "another-owner" | "unproven" | "write-failed",
        error?: unknown,
      ) =>
        logPreviewServerEvent("fail-closed-marker", {
          attemptId: observation.attemptId,
          previewId: input.previewId,
          guarded: Boolean(claim),
          result,
          ...(error === undefined
            ? {}
            : {
                error: (error instanceof Error
                  ? error.message
                  : String(error)
                ).slice(0, 200),
              }),
        });
      if (!claim) {
        try {
          await session!.writeFile(
            THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
            newDirtyWorkspaceMarker(),
          );
          logMarker("marked");
        } catch (error) {
          addLog("Could not mark the Live Preview workspace untrusted.");
          // The answer is unchanged (unguarded, as before); the line says
          // the marker was not written, and why.
          logMarker("write-failed", error);
        }
        return "marked";
      }
      try {
        const marked = await runFencedWriteInSandbox(
          session as unknown as FenceSandbox,
          {
            op: "mark",
            claim,
            marker: {
              path: THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
              content: newDirtyWorkspaceMarker(),
            },
          },
        );
        if (marked.ownership === "owner") {
          logMarker("marked");
          return "marked";
        }
        observation.ledger =
          marked.ownership === "superseded" ? "superseded" : "unknown";
        addLog(
          "The Live Preview workspace is no longer this start's; left unmarked.",
        );
        const standing =
          marked.ownership === "superseded" ? "another-owner" : "unproven";
        logMarker(standing);
        return standing;
      } catch (error) {
        addLog("Could not mark the Live Preview workspace untrusted.");
        logMarker("unproven", error);
        return "unproven";
      }
    };
    try {
      // The handle the claim was asked through, when this attempt was handed
      // one: a start reaches for its container once, whatever the answer.
      const acquired = await (limits.acquired ??
        this.acquireTimed(input.previewId));
      session = acquired.session;
      const sandboxHandleMs = acquired.ms;
      // A start that cannot finish leaves the workspace untrusted rather than
      // destroyed. The sandbox is shared by every tab of this preview, and
      // destroying it took down pages another request had just brought up.
      // The marker goes back to `dirty`, so the next start rebuilds the whole
      // workspace and restarts Vite instead of trusting what this one left,
      // but only while the workspace is still this start's: once another
      // start owns it, this one writes nothing shared and answers
      // superseded ("another-owner").
      const failClosed = async (
        reason: string,
      ): Promise<"marked" | "another-owner" | "unproven" | "left"> => {
        observation.failedClosed = reason;
        logPreviewServerEvent("fail-closed", {
          attemptId: observation.attemptId,
          previewId: input.previewId,
          reason,
        });
        // The Durable Object already says it is another start's, or that the
        // preview was stopped: nothing shared is attempted.
        if (!(await stillCurrent())) return "left";
        return markUntrusted();
      };
      /**
       * Before a dev server that never served fails closed: its output
       * tail, the request record, the preview port's listener and the
       * process tree, into this start's log. Best effort and bounded; the
       * answer is the same whatever it finds or however it fails.
       */
      const explainNotServing = async (
        processId: string | null | undefined,
        process: PreviewServerProcess | null | undefined,
        waitOutcome: "timeout" | "exited",
      ) => {
        const diagnosticsStartedAt = Date.now();
        const lines = await collectPreviewServerFailureDiagnostics({
          session: session!,
          processId,
          process,
          waitOutcome,
          port: THEME_PREVIEW_SERVER_PORT,
          timeoutMs: this.failureDiagnosticsTimeoutMs,
          ...(this.requestTrace
            ? {
                readRequestTrace: async () => {
                  const [status, record] = await Promise.all([
                    this.readRequestTraceStatus(input.previewId),
                    this.readRequestTraceRecord(
                      input.previewId,
                      observation.attemptId,
                    ),
                  ]);
                  return { status, record };
                },
              }
            : {}),
        }).catch(() => [] as string[]);
        for (const line of lines) addLog(line);
        logPreviewServerEvent("failure-diagnostics", {
          attemptId: observation.attemptId,
          previewId: input.previewId,
          processId: processId ?? null,
          waitOutcome,
          // From the end of the ready wait to here: what the diagnostics
          // added to the failure's answer, and its bound.
          diagnosticsMs: Date.now() - diagnosticsStartedAt,
          diagnosticsTimeoutMs: this.failureDiagnosticsTimeoutMs,
          lines,
        });
      };

      let firstFilesystemCallMs = 0;
      let sawFilesystemCall = false;
      let mkdirCalls = 0;
      let mkdirCumulativeMs = 0;
      let writeCalls = 0;
      let writeCumulativeMs = 0;
      let readCalls = 0;
      let readCumulativeMs = 0;
      const recordFilesystemCall = async <T>(
        operation: () => Promise<T>,
        kind: "mkdir" | "write" | "read",
      ): Promise<T> => {
        const startedAt = Date.now();
        try {
          return await operation();
        } finally {
          const durationMs = Date.now() - startedAt;
          if (!sawFilesystemCall) {
            sawFilesystemCall = true;
            firstFilesystemCallMs = durationMs;
          }
          if (kind === "mkdir") {
            mkdirCalls += 1;
            mkdirCumulativeMs += durationMs;
          } else if (kind === "write") {
            writeCalls += 1;
            writeCumulativeMs += durationMs;
          } else {
            readCalls += 1;
            readCumulativeMs += durationMs;
          }
        }
      };
      const measuredWriter: ThemeWorkspaceWriter = {
        mkdir: async (path, options) => {
          await beforeContainerStep();
          return recordFilesystemCall(
            () => session!.mkdir(path, options),
            "mkdir",
          );
        },
        writeFile: async (path, content) => {
          await beforeContainerStep();
          return recordFilesystemCall(
            () => writeSandboxWorkspaceFile(session!, path, content),
            "write",
          );
        },
        // A full layout goes several files to a call. Each call is still
        // one of the start's container steps, checked and measured as one.
        openBulk: () =>
          sandboxBulkWriter(
            {
              writeFile: async (path, content, options) => {
                await beforeContainerStep();
                return recordFilesystemCall(
                  () => session!.writeFile(path, content, options),
                  "write",
                );
              },
              exec: async (command) => {
                await beforeContainerStep();
                return recordFilesystemCall(
                  () => session!.exec(command),
                  /^mkdir -p( '[^']*')+$/.test(command) ? "mkdir" : "write",
                );
              },
            },
            {
              partsDirectory: `/tmp/morph-workspace-parts-${crypto.randomUUID()}`,
              flushConcurrency: 1,
              nodeUnpack: true,
            },
          ),
        ...(session.listFiles
          ? { listFiles: (path, options) => session!.listFiles!(path, options) }
          : {}),
        ...(session.deleteFile
          ? {
              deleteFile: async (path) => {
                await beforeContainerStep();
                return session!.deleteFile!(path);
              },
            }
          : {}),
      };

      const workspaceStartedAt = Date.now();
      const workspacePlanStartedAt = Date.now();
      // Before the first step that touches /workspace: from here on, a
      // newer start that registers its claim refuses every shared write of
      // this one under the fence's lock (user, 2026-11-24). An interruption
      // here is the fence's own, and may be retried.
      const registerClaim = async () => {
        if (!claim) return null;
        await beforeContainerStep();
        observation.step = "fence";
        const registered = await runFencedWriteInSandbox(
          session as unknown as FenceSandbox,
          {
            op: "claim",
            claim,
            read: {
              fingerprintPath: THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
              manifestPath: THEME_PREVIEW_WORKSPACE_MANIFEST_PATH,
            },
          },
        );
        observation.step = undefined;
        if (registered.ownership && registered.ownership !== "owner") {
          return { refusal: notOwner(registered.ownership), snapshot: null };
        }
        return { refusal: null, snapshot: registered.snapshot ?? null };
      };

      const prepared = framework.planWorkspace({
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
        toolchainRoot: packagesRoot,
        ...(dependencyInstall
          ? {
              // One source with the install: the lockfile's packages for
              // the Theme, and what the plan added for Morph's own entry.
              allowedPackages: dependencyInstall.packageNames,
              platformPackages: dependencyInstall.suppliedPackages,
            }
          : {}),
        nativeStartBuild: input.nativeStartBuild === true,
      });
      const workspacePlanMs = Date.now() - workspacePlanStartedAt;
      if (!prepared.ok) {
        // A start refused at planning (a forbidden binding or an invalid
        // config saved, the native build switched off) never leaves the
        // server an older plan started serving and taking syncs (Codex A-1
        // review P1). Retired under the fence's lock, in the order every
        // start is: not if a newer claim owns the workspace or a newer
        // generation laid it out. Best effort; the refusal is the answer.
        try {
          await beforeContainerStep();
          // Listed before the lock is asked, so a server a newer start
          // launches after it is never among those stopped.
          const listed =
            (await session!.listProcesses?.().catch(() => null)) ?? [];
          const serving = listed.filter(
            (process): process is typeof process & { id: string } =>
              typeof process.id === "string" &&
              isPreviewViteCommand(process.command) &&
              (process.status === "running" || process.status === "starting"),
          );
          const retired = await runFencedWriteInSandbox(
            session as unknown as FenceSandbox,
            {
              op: "retire",
              ...(claim ? { claim } : {}),
              generation: input.sourceGeneration ?? null,
              config: PREVIEW_CONFIG_RETIRED,
              marker: {
                path: THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
                content: newDirtyWorkspaceMarker(),
              },
            },
          );
          if (retired.retired === true) {
            for (const process of serving) {
              await session!.killProcess?.(process.id).catch(() => {});
            }
            addLog(
              `Retired the running Live Preview (${serving.length} dev server(s)): this start was refused at planning.`,
            );
          } else {
            addLog(
              "Kept the running Live Preview: a newer start owns its workspace.",
            );
          }
        } catch (error) {
          addLog(
            `PREVIEW_RETIRE_FAILED: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        return {
          ok: false,
          stage: prepared.stage,
          errorMessage: prepared.errorMessage,
          logs,
        };
      }
      // The plan names its own dev server when it is not its framework's: a
      // Start Theme previewed with its own configuration (`vite-dev`).
      const launchedDevServer = prepared.devServer ?? devServer;
      // Before the first step in the container, which is what starts it.
      if (dependencyInstall && !input.warmRouteDeltaOnly) {
        await beforeContainerStep();
        await session.startWithPackages?.(dependencyInstall.installKey);
      }
      const claimStartedAt = Date.now();
      const claimed = await registerClaim();
      const claimMs = Date.now() - claimStartedAt;
      if (claimed?.refusal) return { ok: false, ...claimed.refusal, logs };
      const claimSnapshot = claimed?.snapshot ?? null;

      // Checks the container's toolchain manifest (read only), reads the
      // workspace marker (which also remains the measured lazy-start boundary
      // for a sleeping container), and lists running processes in parallel.
      // The workspace's link to the toolchain is made by the fence, by the
      // owner only (user, 2026-11-24).
      await beforeContainerStep();
      const workspaceFingerprintReadStartedAt = Date.now();
      const readUtf8File = async (filePath: string): Promise<string | null> => {
        if (!session!.readFile) return null;
        try {
          const value = await recordFilesystemCall(
            () =>
              session!.readFile!(filePath, {
                encoding: "utf-8",
              }),
            "read",
          );
          return typeof value === "string"
            ? value
            : typeof value.content === "string"
              ? value.content
              : null;
        } catch {
          return null;
        }
      };
      const readFingerprint = async (): Promise<string | null> =>
        (await readUtf8File(THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH))?.trim() ??
        null;
      const runToolchainCheck = () =>
        prepareSandboxToolchain(
          session!,
          toolchain,
          (_level, message) => addLog(message),
          { link: false },
        );
      let toolchainReady: Awaited<ReturnType<typeof prepareSandboxToolchain>>;
      let existingWorkspaceFingerprint: string | null;
      let processLookup: {
        list: Awaited<ReturnType<NonNullable<PreviewServerSession["listProcesses"]>>> | undefined;
        ms: number;
      };
      let preloadedLedgerText: string | null | undefined;
      let preloadedManifestText: string | null | undefined;
      // When guarded by a claim, `registerClaim()` above already proved the
      // container is reachable and returned the fingerprint, ledger, and
      // manifest under the same lock, so only toolchain check and process list
      // remain.
      if (claim) {
        if (claimSnapshot) {
          existingWorkspaceFingerprint = claimSnapshot.fingerprint;
          preloadedLedgerText = claimSnapshot.ledger;
          preloadedManifestText = claimSnapshot.manifest;
          [toolchainReady, processLookup] = await Promise.all([
            runToolchainCheck(),
            (async () => {
              const startedAt = Date.now();
              const list = await session!.listProcesses?.().catch(() => []);
              return { list, ms: Date.now() - startedAt };
            })(),
          ]);
        } else {
          [
            toolchainReady,
            existingWorkspaceFingerprint,
            processLookup,
            preloadedLedgerText,
            preloadedManifestText,
          ] = await Promise.all([
            runToolchainCheck(),
            readFingerprint(),
            (async () => {
              const startedAt = Date.now();
              const list = await session!.listProcesses?.().catch(() => []);
              return { list, ms: Date.now() - startedAt };
            })(),
            readUtf8File(PREVIEW_FENCE_LEDGER_PATH),
            readUtf8File(THEME_PREVIEW_WORKSPACE_MANIFEST_PATH),
          ]);
        }
      } else {
        toolchainReady = await runToolchainCheck();
        if (!toolchainReady.ok) {
          return {
            ok: false,
            stage: "preview-toolchain",
            errorMessage: `${toolchainReady.code}: ${toolchainReady.message}`,
            logs,
          };
        }
        [existingWorkspaceFingerprint, processLookup] = await Promise.all([
          readFingerprint(),
          (async () => {
            const startedAt = Date.now();
            const list = await session!.listProcesses?.().catch(() => []);
            return { list, ms: Date.now() - startedAt };
          })(),
        ]);
      }
      if (!toolchainReady.ok) {
        return {
          ok: false,
          stage: "preview-toolchain",
          errorMessage: `${toolchainReady.code}: ${toolchainReady.message}`,
          logs,
        };
      }
      let coldStaged: StagedStart | null = null;
      // Of a cold start only: the key of the Vite cache it makes, and where
      // the container put the one stored under it.
      let viteCache: { key: string; unpacked: string | null } | null = null;
      let coldStageMs = 0;
      let dependencyRestoreMs: number | undefined;
      if (dependencyInstall) {
        // Present already in a container that served this Theme before;
        // otherwise restored from the build's archive, checked against its
        // digests. Never installed here: this container has no network.
        for (const warning of dependencyInstall.warnings) addLog(warning);
        await beforeContainerStep();
        if (existingWorkspaceFingerprint === null && !input.warmRouteDeltaOnly) {
          // Cold container: `/opt/morph-deps/<key>` and `/tmp/morph-preview-stage-*`
          // are disjoint, so overlap archive restore with workspace staging.
          const coldStageStartedAt = Date.now();
          observation.step = "stage";
          const stagePromise = this.stageStart(
            session,
            measuredWriter,
            prepared.workspaceFiles,
            "full",
            new Set(),
            input.loadBinary,
            false,
          ).then((staged) => ({
            staged,
            ms: Date.now() - coldStageStartedAt,
          }));
          const restoreStartedAt = Date.now();
          const restorePromise = installThemeDependencies(
            session as unknown as SandboxDependencySession,
            dependencyInstall,
            {
              install: false,
              store: this.dependencyArchiveStore,
              addLog: (_level, message) => addLog(message),
              link: false,
              pullArchive: (archive) => pullSandboxFiles(session!, { archive }),
              onTimings: (timings) => {
                console.info(JSON.stringify({
                  scope: "storefront.theme.preview.dependencies.timings",
                  previewId: input.previewId,
                  ...timings,
                }));
              },
            },
          ).finally(() => {
            dependencyRestoreMs = Date.now() - restoreStartedAt;
          });
          const viteCachePromise = launchedDevServer
            ? this.pullViteCache(session, input.previewId, dependencyInstall.installKey, {
                files: prepared.workspaceFiles,
                workspaceRoot: prepared.workspaceRoot,
                configPath: launchedDevServer.configPath,
                cacheDirectory: launchedDevServer.viteCacheDirectory,
                rootScripts: dependencyInstall.rootScripts,
              })
            : null;
          const [restoredSettled, stagedSettled, viteCacheSettled] =
            await Promise.allSettled([
              restorePromise,
              stagePromise,
              viteCachePromise,
            ]);
          if (viteCacheSettled.status === "fulfilled") {
            viteCache = viteCacheSettled.value;
          }
          if (stagedSettled.status === "fulfilled") {
            coldStaged = stagedSettled.value.staged;
            coldStageMs = stagedSettled.value.ms;
            pendingStaging = coldStaged.staging;
          }
          if (restoredSettled.status === "rejected") {
            if (
              pendingStaging &&
              !(
                restoredSettled.reason instanceof PreviewStartNotCurrentError &&
                restoredSettled.reason.refusal.stage ===
                  NOT_CURRENT_START.stopped.stage
              ) &&
              !isContainerStartFailure(restoredSettled.reason)
            ) {
              await this.discardStaging(session, pendingStaging);
              pendingStaging = null;
            }
            throw restoredSettled.reason;
          }
          const restored = restoredSettled.value;
          if (!restored.ok) {
            if (pendingStaging) {
              await this.discardStaging(session, pendingStaging);
              pendingStaging = null;
            }
            observation.step = undefined;
            return {
              ok: false,
              stage: THEME_DEPENDENCY_PREVIEW_STAGE,
              errorMessage: restored.message,
              logs,
            };
          }
          if (stagedSettled.status === "rejected") {
            throw stagedSettled.reason;
          }
          observation.step = undefined;
        } else {
          const restored = await installThemeDependencies(
            session as unknown as SandboxDependencySession,
            dependencyInstall,
            {
              install: false,
              store: this.dependencyArchiveStore,
              addLog: (_level, message) => addLog(message),
              link: false,
              onTimings: (timings) => {
                console.info(JSON.stringify({
                  scope: "storefront.theme.preview.dependencies.timings",
                  previewId: input.previewId,
                  ...timings,
                }));
              },
            },
          );
          if (!restored.ok) {
            return {
              ok: false,
              stage: THEME_DEPENDENCY_PREVIEW_STAGE,
              errorMessage: restored.message,
              logs,
            };
          }
        }
      }

      // A committed marker is trusted only when the fence ledger vouches for
      // that very commit, with nothing written since (user, 2026-11-24).
      // Otherwise the workspace is laid out again, whatever the marker and
      // the manifest say. A dirty marker is not trusted anyway: the disk is
      // read back below.
      let markerVouched = false;
      // A route delta's check another start left pending for this marker.
      let vouchedRouteGate: PreviewRouteGate | null = null;
      let preloadedManifest: WorkspaceManifest | null | undefined;
      if (
        existingWorkspaceFingerprint !== null &&
        !isDirtyWorkspaceMarker(existingWorkspaceFingerprint) &&
        session.readFile
      ) {
        const committedFingerprint = existingWorkspaceFingerprint;
        const shouldPreloadManifest =
          committedFingerprint !== prepared.workspaceFingerprint;
        const parseLedger = (
          ledgerText: string | null,
        ): {
          vouched: boolean;
          routeGate: PreviewRouteGate | null;
        } => ({
          vouched: fenceLedgerVouchesFor(ledgerText, committedFingerprint),
          routeGate: fenceLedgerRouteGate(ledgerText, committedFingerprint),
        });
        if (claim) {
          const ledger = parseLedger(preloadedLedgerText ?? null);
          markerVouched = ledger.vouched;
          vouchedRouteGate = ledger.routeGate;
          preloadedManifest = shouldPreloadManifest
            ? parseWorkspaceManifest(preloadedManifestText ?? null)
            : undefined;
        } else if (shouldPreloadManifest) {
          const [ledgerText, manifestText] = await Promise.all([
            readUtf8File(PREVIEW_FENCE_LEDGER_PATH),
            readUtf8File(THEME_PREVIEW_WORKSPACE_MANIFEST_PATH),
          ]);
          const ledger = parseLedger(ledgerText);
          markerVouched = ledger.vouched;
          vouchedRouteGate = ledger.routeGate;
          preloadedManifest = parseWorkspaceManifest(manifestText);
        } else {
          const ledger = parseLedger(
            await readUtf8File(PREVIEW_FENCE_LEDGER_PATH),
          );
          markerVouched = ledger.vouched;
          vouchedRouteGate = ledger.routeGate;
        }
      }
      const trustedWorkspaceFingerprint = markerVouched
        ? existingWorkspaceFingerprint
        : null;
      const workspaceFingerprintReadMs =
        Date.now() - workspaceFingerprintReadStartedAt;
      // Also true once this start finds, at the lock, that another start
      // committed its very plan after it read the marker (below).
      let workspaceReused =
        trustedWorkspaceFingerprint === prepared.workspaceFingerprint;
      observation.workspace = {
        reused: workspaceReused,
        fingerprint: prepared.workspaceFingerprint.slice(0, 12),
        previous: shortMarker(existingWorkspaceFingerprint),
        ...(existingWorkspaceFingerprint !== null &&
        !isDirtyWorkspaceMarker(existingWorkspaceFingerprint) &&
        !markerVouched
          ? { unvouched: true }
          : {}),
      };

      // Process state answers a separate question: whether the matching (or
      // newly materialized) files already have a Vite server watching them.
      const running = processLookup.list;
      const processLookupMs = processLookup.ms;
      const alreadyServing = (running ?? []).find(
        (process) =>
          isPreviewViteCommand(process.command) &&
          (process.status === "running" || process.status === "starting"),
      );
      // Another start was to replace it and may be about to stop it, so it is
      // not one to answer with, whatever the marker says of the files.
      const servingIsStale =
        Boolean(claim && alreadyServing?.id) &&
        fenceLedgerStaleServer(preloadedLedgerText ?? null) ===
          alreadyServing?.id;

      let workspaceMaterializeMs = 0;
      let recoveredFromLostResponse = false;
      let workspaceUpdate: "none" | "content-only" | "route-delta" | "full" =
        workspaceReused ? "none" : "full";
      // The check a route delta of this start leaves pending until it passes.
      let routeGate: Omit<PreviewRouteGate, "marker"> | null = null;
      let stagedStart: StagedStart = { staging: null, files: [], prune: [] };
      let requireExpectedMarker = false;
      let startCommit: {
        marker: string;
        manifest: { path: string; content: string };
      } | null = null;
      if (workspaceReused && input.warmRouteDeltaOnly) {
        return {
          ok: false,
          stage: "preview-warm-fallback",
          errorMessage: "Warm route-delta ineligible (workspace-already-reused)",
          logs,
        };
      }
      if (!workspaceReused) {
        const nextDigests = workspaceFileDigests(prepared.workspaceFiles);
        const themeSourcePaths = new Set(input.files.map((file) => file.path));

        // What the disk holds, known one of two ways or not at all.
        let change: WorkspaceChange;
        let diskIsKnown: boolean;
        let knownDisk: WorkspaceFileDigests | null;
        if (isDirtyWorkspaceMarker(existingWorkspaceFingerprint)) {
          // Something wrote here after the last complete write, so neither
          // the marker nor the manifest describes the disk. Read it instead.
          const verification = await verifyWorkspaceOnDisk(
            {
              readFile: session.readFile
                ? (path, options) =>
                    recordFilesystemCall(
                      () => session!.readFile!(path, options),
                      "read",
                    )
                : undefined,
              listFiles: session.listFiles
                ? (path, options) => session!.listFiles!(path, options)
                : undefined,
            },
            prepared.workspaceFiles,
          );
          observation.workspace.verification = verification.ok
            ? { read: verification.read }
            : { failed: verification.reason };
          change = diffWorkspaceFileDigests(
            verification.ok ? verification.onDisk : null,
            nextDigests,
            themeSourcePaths,
          );
          diskIsKnown = verification.ok;
          knownDisk = verification.ok ? verification.onDisk : null;
        } else {
          let previousManifest: WorkspaceManifest | null = null;
          if (preloadedManifest !== undefined) {
            previousManifest =
              trustedWorkspaceFingerprint !== null ? preloadedManifest : null;
          } else if (trustedWorkspaceFingerprint !== null && session.readFile) {
            try {
              const value = await recordFilesystemCall(
                () =>
                  session!.readFile!(THEME_PREVIEW_WORKSPACE_MANIFEST_PATH, {
                    encoding: "utf-8",
                  }),
                "read",
              );
              previousManifest = parseWorkspaceManifest(
                typeof value === "string"
                  ? value
                  : typeof value.content === "string"
                    ? value.content
                    : null,
              );
            } catch {
              previousManifest = null;
            }
          }
          change = diffWorkspaceFileDigests(
            previousManifest?.files ?? null,
            nextDigests,
            themeSourcePaths,
          );
          // The manifest describes the disk only while the marker names the
          // same workspace: one start wrote every file, then the manifest,
          // then the marker. A missing or mismatched one says nothing.
          diskIsKnown =
            previousManifest !== null &&
            trustedWorkspaceFingerprint !== null &&
            previousManifest.fingerprint === trustedWorkspaceFingerprint;
          knownDisk = previousManifest?.files ?? null;
        }
        observation.workspace.change = change;

        // A known disk that already matches needs nothing written; one that
        // differs only in the content snapshot needs only that; anything else
        // — or a disk that could not be known — is written whole, and Vite
        // restarted, as before.
        workspaceUpdate = !diskIsKnown
          ? "full"
          : change.paths.length === 0
            ? "none"
            : isContentOnlyChange(change)
              ? "content-only"
              : "full";

        // A full Start preview that is already serving, on a known disk that
        // differs from the plan only in route files (and the content
        // snapshot): Start's own router plugin regenerates the route tree
        // when a route file is added or removed, so the files are laid out
        // under the running server instead of replacing it. Only for added
        // and removed files that are a page of their own, which the start can
        // then ask the server for (`awaitRouteGate`); a layout, a piece or a
        // dynamic route keeps the restart. So does every other preview: the
        // client-only one, a framework's own dev server, a server that was
        // not launched with the route record's capture.
        if (
          workspaceUpdate === "full" &&
          diskIsKnown &&
          knownDisk &&
          input.previewRuntime === "start" &&
          !launchedDevServer &&
          alreadyServing?.id &&
          plansRouteManifestCapture(
            prepared.workspaceFiles,
            prepared.workspaceRoot,
          )
        ) {
          const delta = routeDeltaBetween(
            knownDisk,
            nextDigests,
            new Set(
              prepared.workspaceFiles
                .filter(isBinaryWorkspaceFile)
                .map((file) => file.path),
            ),
          );
          if (
            delta &&
            [...delta.added, ...delta.removed].every(
              (file) => routeGatePagePath(file) !== null,
            )
          ) {
            // A check the same server still owes for the marker this start
            // read is carried over, for the files this plan still agrees on.
            const owed =
              vouchedRouteGate?.processId === alreadyServing.id
                ? vouchedRouteGate
                : null;
            const planned = new Set(
              prepared.workspaceFiles.map((file) =>
                workspaceRelative(file.path),
              ),
            );
            workspaceUpdate = "route-delta";
            // The id each file about to be removed has in the previous
            // plan's record, read while the disk is still that plan's: the
            // running router is asked about that id once the file is gone.
            const removedIds = {
              ...Object.fromEntries(
                Object.entries(owed?.removedIds ?? {}).filter(
                  ([file]) => owed!.removed.includes(file) && !planned.has(file),
                ),
              ),
              ...(delta.removed.length > 0
                ? await readPreviousPlanRouteIds(
                    session,
                    prepared,
                    knownDisk,
                    delta,
                  )
                : {}),
            };
            routeGate = {
              id: crypto.randomUUID(),
              processId: alreadyServing.id,
              ...(Object.keys(removedIds).length > 0 ? { removedIds } : {}),
              added: [
                ...new Set([
                  ...delta.added,
                  ...(owed?.added.filter((file) => planned.has(file)) ?? []),
                ]),
              ],
              removed: [
                ...new Set([
                  ...delta.removed,
                  ...(owed?.removed.filter((file) => !planned.has(file)) ??
                    []),
                ]),
              ],
            };
          }
        }

        if (input.warmRouteDeltaOnly) {
          const eligible =
            input.previewRuntime === "start" &&
            !launchedDevServer &&
            alreadyServing?.status === "running" &&
            Boolean(alreadyServing.id) &&
            !servingIsStale &&
            diskIsKnown &&
            Boolean(knownDisk) &&
            workspaceUpdate === "route-delta" &&
            routeGate !== null &&
            routeGate.added.length === 1 &&
            routeGate.removed.length === 0 &&
            routeGate.added[0] === input.warmRouteDeltaOnly.addedSourcePath;
          if (!eligible) {
            return {
              ok: false,
              stage: "preview-warm-fallback",
              errorMessage: `Warm route-delta ineligible (runtime=${input.previewRuntime ?? "client"}, serving=${alreadyServing?.status ?? "none"}, disk=${diskIsKnown}, update=${workspaceUpdate})`,
              logs,
            };
          }
        }

        // The files are staged, not written: where they land, and whether
        // they land at all, is decided in the container under the lock every
        // sync takes, together with the version check (below).
        const workspaceMaterializeStartedAt = Date.now();
        requireExpectedMarker =
          workspaceUpdate === "full" && diskIsKnown && change.paths.length > 0;
        if (coldStaged) {
          stagedStart = coldStaged;
          workspaceMaterializeMs = coldStageMs;
        } else if (workspaceUpdate !== "none") {
          // One of the start's own steps: an interruption here may be
          // retried (preview-start-retry.ts).
          observation.step = "stage";
          stagedStart = await this.stageStart(
            session,
            measuredWriter,
            prepared.workspaceFiles,
            workspaceUpdate,
            new Set(change.paths),
            input.loadBinary,
            requireExpectedMarker,
          );
          pendingStaging = stagedStart.staging;
          observation.step = undefined;
          workspaceMaterializeMs = Date.now() - workspaceMaterializeStartedAt;
        } else {
          workspaceMaterializeMs = Date.now() - workspaceMaterializeStartedAt;
        }
        startCommit = {
          marker: prepared.workspaceFingerprint,
          manifest: {
            path: THEME_PREVIEW_WORKSPACE_MANIFEST_PATH,
            content: serializeWorkspaceManifest(
              prepared.workspaceFingerprint,
              nextDigests,
            ),
          },
        };
      }
      observation.workspace.update = workspaceUpdate;

      // One step in the container, under the lock every sync takes: judge
      // this start's versions against what has been written, and only then
      // lay out its files, record its versions and — if no other writer has
      // marked the workspace since it read the marker — commit the manifest
      // and the marker. A start read before a newer save is refused whole
      // and leaves the workspace as it was, whichever of the two arrived
      // first. Equal versions pass: the later write wins, as for a sync.
      //
      // A route delta is laid over the disk this start read, so it also
      // requires the marker it read, inside the lock, before anything is
      // applied, and leaves its readiness check in the ledger with its
      // commit (`gate`).
      const applyStaged = (
        staged: StagedStart,
        gate: Omit<PreviewRouteGate, "marker"> | null,
        requireExpected = Boolean(gate),
      ) =>
        runFencedWriteInSandbox(session as unknown as FenceSandbox, {
          op: "start",
          root: "/workspace",
          staging: staged.staging,
          files: staged.files,
          ...(staged.inlineFiles?.length
            ? { inlineFiles: staged.inlineFiles }
            : {}),
          prune: staged.prune,
          versions: input.fileVersions ?? {},
          generation: input.sourceGeneration ?? null,
          // What this workspace is laid out for: a sync naming another
          // config identity is not written into it.
          ...(typeof input.previewConfig === "string"
            ? { config: input.previewConfig }
            : {}),
          marker: {
            path: THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
            dirty: newDirtyWorkspaceMarker(),
            expected: existingWorkspaceFingerprint,
            ...(requireExpected ? { requireExpected: true } : {}),
          },
          commit: startCommit,
          ...(gate ? { gate } : {}),
          // With the commit, so whoever finds this plan laid out also finds
          // that the server running is not the one for it.
          ...(workspaceUpdate === "full" && alreadyServing?.id
            ? { replaces: alreadyServing.id }
            : {}),
          // Registered as the owner in the same locked step that lays the
          // files out; refused whole, writing nothing, once a higher claim
          // is registered.
          ...(claim ? { claim } : {}),
          // The toolchain link, made in that same step (rm + ln before).
          link: {
            path: "node_modules",
            target: `${packagesRoot}/node_modules`,
          },
          // Content syncs reach a preview whose Worker reads the snapshot
          // (6.5), so only there is a newer snapshot kept and the server
          // stamped.
          ...(confirmsContent
            ? {
                content: {
                  path: THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH,
                  instancePath: PREVIEW_INSTANCE_PATH,
                },
              }
            : {}),
        }).catch(async (error: unknown) => {
          pendingStaging = null;
          // Not after a container that failed to start: its /tmp is gone, and
          // the call would start another container.
          if (!isContainerStartFailure(error)) {
            await this.discardStaging(session!, staged.staging);
          }
          throw error;
        });
      await beforeContainerStep();
      observation.step = "fence";
      const applyStagedStartedAt = Date.now();
      let applied: Awaited<ReturnType<typeof applyStaged>>;
      try {
        applied = await applyStaged(
          stagedStart,
          routeGate,
          Boolean(routeGate) || requireExpectedMarker,
        );
      } catch (error) {
        if (
          workspaceUpdate === "route-delta" &&
          !isContainerStartFailure(error)
        ) {
          const recovered = await this.readSamePlanCommit(
            session,
            prepared.workspaceFingerprint,
            alreadyServing?.id,
          ).catch(() => null);
          if (recovered) {
            recoveredFromLostResponse = true;
            routeGate = null;
            vouchedRouteGate = recovered.gate;
            workspaceReused = true;
            workspaceUpdate = "none";
            observation.workspace.reused = true;
            observation.workspace.update = workspaceUpdate;
            observation.workspace.joined = true;
            observation.workspace.committed = true;
            applied = {
              committed: true,
              ownership: "owner",
              refused: [],
              changed: [],
              unchanged: [],
            };
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }
      let applyStagedMs = Date.now() - applyStagedStartedAt;
      // Trace point: the files are applied in the container from here.
      const appliedAtMs = Date.now();
      pendingStaging = null;
      // Another writer marked the workspace after this start read it: the
      // delta applied nothing. When that writer was a start of this same
      // plan, its commit is this start's too: nothing is written, the server
      // it kept is kept, and its readiness check, if still owed, is waited
      // on like any same-plan start's.
      const joined = applied.markerMismatch
        ? await this.readSamePlanCommit(
            session,
            prepared.workspaceFingerprint,
            alreadyServing?.id,
          )
        : null;
      if (joined) {
        routeGate = null;
        vouchedRouteGate = joined.gate;
        workspaceReused = true;
        workspaceUpdate = "none";
        observation.workspace.reused = true;
        observation.workspace.update = workspaceUpdate;
        observation.workspace.joined = true;
      } else if (applied.markerMismatch && input.warmRouteDeltaOnly) {
        return {
          ok: false,
          stage: "preview-warm-fallback",
          errorMessage: "Warm route-delta ineligible (marker-mismatch)",
          logs,
        };
      } else if (applied.markerMismatch) {
        // Any other marker: the whole workspace is laid out instead, and
        // Vite replaced, as for any disk that is not known.
        routeGate = null;
        workspaceUpdate = "full";
        observation.workspace.update = workspaceUpdate;
        observation.routeGate = { outcome: "marker-mismatch" };
        observation.step = "stage";
        stagedStart = await this.stageStart(
          session,
          measuredWriter,
          prepared.workspaceFiles,
          workspaceUpdate,
          new Set(),
          input.loadBinary,
          false,
        );
        pendingStaging = stagedStart.staging;
        await beforeContainerStep();
        observation.step = "fence";
        const retryApplyStartedAt = Date.now();
        applied = await applyStaged(stagedStart, null, false);
        applyStagedMs += Date.now() - retryApplyStartedAt;
        pendingStaging = null;
      }
      observation.step = undefined;
      if (applied.ownership !== undefined && applied.ownership !== "owner") {
        // Another start owns the workspace (or none can be proven): this one
        // wrote nothing, and its staging is gone with the request.
        return { ok: false, ...notOwner(applied.ownership), logs };
      }
      if (applied.staleGeneration) {
        observation.workspace.refused = applied.refused.length;
        return {
          ok: false,
          stage: "preview-start-stale",
          errorMessage: `PREVIEW_START_STALE: the workspace was already laid out from source generation ${applied.staleGeneration.laidOut}; this start was read at ${applied.staleGeneration.generation}.`,
          logs,
        };
      }
      if (applied.refused.length > 0) {
        observation.workspace.refused = applied.refused.length;
        return {
          ok: false,
          stage: "preview-start-stale",
          errorMessage: `PREVIEW_START_STALE: a newer version of ${applied.refused
            .slice(0, 3)
            .join(
              ", ",
            )}${applied.refused.length > 3 ? ", …" : ""} is already laid out.`,
          logs,
        };
      }
      if (!workspaceReused) {
        observation.workspace.committed = applied.committed === true;
        if (!observation.workspace.committed) {
          addLog(
            "Another writer marked the Live Preview workspace; not committing.",
          );
        }
      }
      // Which bridge is on disk is known only for a workspace this start
      // committed, or one whose marker already named this plan. The container's
      // Vite names no instance on its responses, so the instance stays unknown.
      const servingBridge =
        workspaceReused || applied.committed === true
          ? (prepared.previewBridge ?? null)
          : null;
      const serving: PreviewServing | null = servingBridge
        ? { bridge: servingBridge, instance: null }
        : null;
      const workspaceMs = Date.now() - workspaceStartedAt;

      const pendingGate = servingIsStale
        ? null
        : workspaceUpdate === "route-delta"
          ? routeGate
          : workspaceReused &&
              vouchedRouteGate !== null &&
              vouchedRouteGate.processId === alreadyServing?.id
            ? vouchedRouteGate
            : null;
      const resolveAddress = async () => {
        let portMs = 0;
        let resolvedUrl: string;
        const existingPorts =
          typeof session!.getExposedPorts === "function"
            ? await session!.getExposedPorts(previewHost).catch(() => [])
            : [];
        const active = existingPorts.find(
          (entry) =>
            entry.port === THEME_PREVIEW_SERVER_PORT && entry.status === "active",
        );
        if (active) {
          resolvedUrl = active.url;
        } else {
          await beforeContainerStep();
          const exposePortStartedAt = Date.now();
          const exposed = await session!.exposePort(THEME_PREVIEW_SERVER_PORT, {
            hostname: previewHost,
            name: "live-preview",
          });
          portMs = Date.now() - exposePortStartedAt;
          resolvedUrl = exposed.url;
        }
        return {
          exposePortMs: portMs,
          exposedUrl: resolvedUrl,
          reusedAddress: Boolean(active),
        };
      };
      const configureLifecycle = async () => {
        if (session!.setSleepAfter) await beforeContainerStep();
        const startedAt = Date.now();
        if (session!.setSleepAfter) {
          await session!.setSleepAfter(this.sleepAfter);
        }
        return Date.now() - startedAt;
      };
      const waitUntilServing = (
        server: PreviewServerProcess,
      ): Promise<"ready" | "exited"> | null =>
        server.waitForPort
          ? server
              .waitForPort(THEME_PREVIEW_SERVER_PORT, {
                // Readiness is platform-owned and never runs a Theme loader.
                // A Worker-served preview (Start's, or a framework's own dev
                // server) answers the address probe itself.
                path:
                  input.previewRuntime === "start" || devServer
                    ? START_PREVIEW_ADDRESS_PROBE_PATH
                    : THEME_PREVIEW_SERVER_BASE_PATH,
              })
              .then(() => "ready" as const)
              .catch((error: unknown) => {
                addLog(
                  error instanceof Error
                    ? error.message
                    : "Preview server port check failed.",
                );
                return "exited" as const;
              })
          : null;
      const notReadyMessage = (outcome: "exited" | "timeout") =>
        outcome === "timeout"
          ? `PREVIEW_SERVER_TIMEOUT: Vite did not report itself ready within ${limits.readyTimeoutMs}ms.`
          : "PREVIEW_SERVER_EXITED: Vite exited before it was ready to serve.";

      const gateBudgetMs =
        alreadyServing && pendingGate
          ? Math.max(
              0,
              Math.min(
                this.routeGateTimeoutMs,
                Math.floor(
                  (limits.readyTimeoutMs - (Date.now() - requestStartedAt)) / 2,
                ),
              ),
            )
          : 0;
      let addressResolution: {
        exposePortMs: number;
        exposedUrl: string;
        reusedAddress: boolean;
      };
      let configureLifecycleMs: number;
      let gateResult:
        | Awaited<ReturnType<CloudflareSandboxVitePreviewServer["awaitRouteGate"]>>
        | null = null;
      let updateCheckSeeded = false;
      const shouldSeedUpdateCheck = !alreadyServing || !workspaceReused;
      if (alreadyServing && pendingGate) {
        [addressResolution, configureLifecycleMs, gateResult] =
          await Promise.all([
            resolveAddress(),
            configureLifecycle(),
            this.awaitRouteGate(
              session,
              prepared,
              pendingGate,
              gateBudgetMs,
              alreadyServing.status === "starting",
            ),
            ...(shouldSeedUpdateCheck
              ? [
                  this.seedOfflineUpdateCheckCache(session).then(() => {
                    updateCheckSeeded = true;
                  }),
                ]
              : []),
          ]);
      } else {
        [addressResolution, configureLifecycleMs] = await Promise.all([
          resolveAddress(),
          configureLifecycle(),
          ...(shouldSeedUpdateCheck
            ? [
                this.seedOfflineUpdateCheckCache(session).then(() => {
                  updateCheckSeeded = true;
                }),
              ]
            : []),
        ]);
      }
      const { exposePortMs, exposedUrl, reusedAddress } = addressResolution;
      const previewUrl = withPreviewServerBase(
        exposedUrl,
        framework,
        input.previewRuntime,
      );
      observation.address = {
        reused: reusedAddress,
        digest: previewAddressDigest(exposedUrl),
      };

      // Asking twice for the exact same workspace must not start a second
      // server. A changed full plan is different: Vite can still hold the old
      // transformed route graph until its polling watcher notices the writes.
      // Framing it in that window loads a route tree that cannot reach a page
      // just created. Restart on a fingerprint change so the first request is
      // compiled from the complete new plan; incremental source edits continue
      // to use the live process and React Refresh.
      //
      // A route delta is the exception that is checked: the files changed
      // under the running server, so this start answers ready only once
      // that server serves the new plan (`awaitRouteGate`). So does a start
      // that finds the marker already naming its plan while another start's
      // check for it is still pending in the ledger: it waits on the same
      // check instead of framing a route tree that may not have caught up.
      // When the check fails, the server is replaced as before, and only by
      // the start that still owns the workspace.
      let gateCapture: RouteManifestCapture | null = null;
      let restartAfterGate = false;
      let clearPendingGate: Promise<unknown> | null = null;
      if (alreadyServing && pendingGate && gateResult) {
        const gate = gateResult;
        observation.routeGate = {
          outcome: gate.outcome,
          ...(workspaceUpdate === "route-delta" ? {} : { waited: true }),
          budgetMs: gateBudgetMs,
          waitedMs: gate.waitedMs,
          recordMs: gate.recordMs,
          appliedAtMs,
          startedAtMs: gate.startedAtMs,
          endedAtMs: gate.endedAtMs,
          passingProbeStartMs: gate.passingProbeStartMs,
          probes: gate.probes,
          ...(gate.lastProbeTiming
            ? { lastProbeTiming: gate.lastProbeTiming }
            : {}),
          ...(gate.evidence ? { evidence: gate.evidence } : {}),
          ...(gate.evidenceReason
            ? { evidenceReason: gate.evidenceReason }
            : {}),
        };
        if (gate.outcome === "passed") {
          gateCapture = gate.capture;
          await beforeContainerStep();
          // Best effort: a check left in the ledger is only asked again.
          clearPendingGate = runFencedWriteInSandbox(
            session as unknown as FenceSandbox,
            {
              op: "gate-passed",
              id: pendingGate.id,
            },
          ).catch(() => undefined);
        } else {
          if (input.warmRouteDeltaOnly) {
            return {
              ok: false,
              stage: "preview-warm-fallback",
              errorMessage: `Warm route-delta gate failed (${gate.outcome})`,
              logs,
            };
          }
          // Only the owner replaces the server. A start another one has
          // superseded leaves it, and the files, to that one.
          if (claim) {
            const standing = await runFencedWriteInSandbox(
              session as unknown as FenceSandbox,
              {
                op: "serve",
                claim,
                ...(alreadyServing.id ? { replaces: alreadyServing.id } : {}),
              },
            );
            if (standing.ownership !== "owner") {
              return {
                ok: false,
                ...notOwner(
                  standing.ownership === "superseded"
                    ? "superseded"
                    : "unknown",
                ),
                logs,
              };
            }
          }
          restartAfterGate = true;
        }
      }
      if (
        alreadyServing &&
        workspaceUpdate !== "full" &&
        !restartAfterGate &&
        !servingIsStale
      ) {
        observation.vite = {
          action: "reused",
          runningProcessId: alreadyServing.id ?? null,
          processId: alreadyServing.id ?? null,
        };
        // Listed is not serving: another start's server may still be
        // booting (two-tab race, 2026-11-24, where the frame got "Container
        // is not listening"). Wait for the launch path's own port check,
        // within the same limit. When `awaitRouteGate` just proved this
        // running process answered HTTP on the preview port in this request,
        // skip the redundant `getProcess` + `waitForPort` round-trip.
        const reuseWaitStartedAt = Date.now();
        let reusedWaited = false;
        const skipPortCheck =
          gateCapture !== null && alreadyServing.status === "running";
        if (!skipPortCheck) {
          const listed =
            alreadyServing.id && session.getProcess
              ? await session.getProcess(alreadyServing.id).catch(
                  (error: unknown) => {
                    addLog(
                      error instanceof Error
                        ? error.message
                        : "Preview server process lookup failed.",
                    );
                    return null;
                  },
                )
              : undefined;
          const portCheck = listed ? waitUntilServing(listed) : null;
          if (listed === null || portCheck) {
            reusedWaited = true;
            const reusedOutcome = portCheck
              ? await withReadyTimeout(portCheck, limits.readyTimeoutMs)
              : ("exited" as const);
            if (reusedOutcome !== "ready") {
              if (clearPendingGate) await clearPendingGate;
              await explainNotServing(alreadyServing.id, listed, reusedOutcome);
              const closed = await failClosed(`vite-${reusedOutcome}`);
              if (closed === "another-owner") {
                return { ok: false, ...NOT_CURRENT_START.superseded, logs };
              }
              // Not this start's process: it is never killed here.
              return {
                ok: false,
                stage: "preview-server-start",
                errorMessage: notReadyMessage(reusedOutcome),
                logs,
              };
            }
          }
        }
        if (clearPendingGate) await clearPendingGate;
        const reusedReadyMs = reusedWaited
          ? Date.now() - reuseWaitStartedAt
          : 0;
        const totalMs = Date.now() - requestStartedAt;
        return {
          ok: true,
          url: previewUrl,
          processId: alreadyServing.id,
          readyMs: reusedReadyMs,
          timings: {
            totalMs,
            sandboxHandleMs,
            workspaceMs,
            workspacePlanMs,
            workspaceFingerprintReadMs,
            workspaceMaterializeMs,
            workspaceReused,
            firstFilesystemCallMs,
            mkdirCalls,
            mkdirCumulativeMs,
            writeCalls,
            writeCumulativeMs,
            readCalls,
            readCumulativeMs,
            exposePortMs,
            configureLifecycleMs,
            processLookupMs,
            viteReadyMs: reusedReadyMs,
            claimMs,
            applyStagedMs,
            reusedProcess: true,
          },
          hoistedContentFields: prepared.hoistedContentFields,
          warnings: prepared.previewWarnings,
          logs,
          serving,
          verifiedFixedPage:
            (workspaceUpdate === "route-delta" || recoveredFromLostResponse) &&
            gateCapture &&
            pendingGate
              ? verifiedFixedPageDelta(pendingGate)
              : undefined,
          routeManifest:
            gateCapture ?? (await readPreviewRouteManifest(session, prepared)),
        };
      }

      if (clearPendingGate) await clearPendingGate;
      if (alreadyServing) {
        if (!session.killProcess) {
          if ((await failClosed("restart-unavailable")) === "another-owner") {
            return { ok: false, ...NOT_CURRENT_START.superseded, logs };
          }
          return {
            ok: false,
            stage: "preview-server-restart",
            errorMessage:
              "PREVIEW_SERVER_RESTART_UNAVAILABLE: The changed workspace could not replace its stale Vite process.",
            logs,
          };
        }
        // The process found earlier is not this start's. Another request may
        // have replaced it since, and stopping that one would take down a
        // server someone else just started — so ask again, and stop only the
        // one found, only if it is still running. Starting a second server
        // beside another request's would only fail on the pinned port, so
        // that request is left to finish. (A request can still step in
        // between this check and the kill; closing that needs one owner for
        // starts, which this does not add.)
        const current = await session.listProcesses?.().catch(() => null);
        const isRunningVite = (process: {
          command?: string;
          status?: string;
        }) =>
          isPreviewViteCommand(process.command) &&
          (process.status === "running" || process.status === "starting");
        const replacement = current?.find(
          (process) =>
            process.id !== alreadyServing.id && isRunningVite(process),
        );
        if (replacement) {
          return {
            ok: false,
            stage: "preview-server-restart",
            errorMessage:
              "PREVIEW_SERVER_BUSY: Another start replaced the Vite process while this one was preparing.",
            logs,
          };
        }
        // An unreadable list says nothing, so the process found earlier is
        // still assumed to be running and is stopped as before.
        const stillRunning = current
          ? current.some(
              (process) =>
                process.id === alreadyServing.id && isRunningVite(process),
            )
          : true;
        if (stillRunning) {
          await beforeContainerStep();
          let killError: unknown;
          try {
            await session.killProcess(alreadyServing.id);
          } catch (error) {
            if (isContainerStartFailure(error)) throw error;
            // Another start may have stopped it first: what counts is
            // whether it is gone.
            killError = error;
          }
          // `killProcess()` requests termination, but a completed RPC does
          // not guarantee that the OS has released Vite's listening socket.
          // Starting the replacement immediately can make `--strictPort` exit
          // even though the old process disappears a moment later. Confirm
          // the process is gone before binding the same port again.
          if (
            !(await waitForProcessToStop(
              session,
              alreadyServing.id,
              this.stopTimeoutMs,
            ))
          ) {
            if (killError !== undefined) throw killError;
            if (
              (await failClosed("stale-vite-did-not-stop")) === "another-owner"
            ) {
              return { ok: false, ...NOT_CURRENT_START.superseded, logs };
            }
            return {
              ok: false,
              stage: "preview-server-restart",
              errorMessage:
                "PREVIEW_SERVER_STOP_TIMEOUT: The stale Vite process did not stop before its replacement was due to start.",
              logs,
            };
          }
        }
      }

      const startedAt = Date.now();

      observation.vite = {
        action: restartAfterGate
          ? "restarted-after-gate"
          : alreadyServing
            ? "restarted"
            : "started",
        runningProcessId: alreadyServing?.id ?? null,
        processId: null,
        ...(this.requestTrace ? { requestTrace: true as const } : {}),
      };
      // Stamped before the server starts, so its Worker names this server
      // and no earlier one on the address probe (docs/astro-theme-plan.md
      // 6.6); kept in /tmp, which a restarted container does not keep. Only
      // a preview whose Worker reads the snapshot takes content syncs to
      // confirm.
      if (confirmsContent) {
        await beforeContainerStep();
        const stamped = await runPreviewContentRequestInSandbox(
          session as unknown as FenceSandbox,
          {
            op: "stamp",
            path: `${prepared.workspaceRoot}/${THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH}`,
            instancePath: PREVIEW_INSTANCE_PATH,
            instance: crypto.randomUUID(),
            // Stamped only while this claim owns the workspace.
            ...(claim ? { claim } : {}),
          },
        );
        if (stamped.outcome === "not-owner") {
          return { ok: false, ...notOwner("superseded"), logs };
        }
      }
      await beforeContainerStep();
      // Theme code runs from here on, in this container: it reads nothing
      // more through a transfer. A start that cannot be sure does not go on.
      await session.sealFileTransfers?.();
      const viteCacheDirectory = `${prepared.workspaceRoot}/${launchedDevServer?.viteCacheDirectory}`;
      let restoredViteCache: string | null = null;
      if (viteCache?.unpacked) {
        const placeStartedAt = Date.now();
        const placed = await session.exec(
          placePreviewViteCacheCommand({
            unpacked: viteCache.unpacked,
            directory: viteCacheDirectory,
          }),
        );
        const ok = placed.success ?? placed.exitCode === 0;
        if (ok) restoredViteCache = (placed.stdout ?? "").trim() || null;
        console.info(
          JSON.stringify({
            scope: "storefront.theme.preview.vite-cache",
            action: ok ? "placed" : "not-placed",
            ms: Date.now() - placeStartedAt,
            ...(ok ? {} : { reason: (placed.stderr ?? "").trim().slice(-200) }),
          }),
        );
        await beforeContainerStep();
      }
      if (viteCache && restoredViteCache === null) {
        // A failed start can leave a cache of another config in a container
        // without a workspace marker. Vite judges that one, as before; it is
        // never stored under this key.
        const looked = await session.exec(
          noPreviewViteCacheCommand(viteCacheDirectory),
        );
        if (!(looked.success ?? looked.exitCode === 0)) viteCache = null;
        await beforeContainerStep();
      }
      if (dependencyInstall && (dependencyInstall.rootScripts.length > 0 || dependencyInstall.assetScripts?.includes("predev"))) {
        // The Theme's own install scripts, in the workspace they were written
        // for, before the server that reads what they write.
        const scripted = await runThemeRootInstallScripts(
          session as unknown as SandboxDependencySession,
          dependencyInstall,
          {
            assetPhase: "predev",
            cwd: prepared.workspaceRoot,
            addLog: (_level, message) => addLog(message),
          },
        );
        if (!scripted.ok) {
          return {
            ok: false,
            stage: THEME_DEPENDENCY_PREVIEW_STAGE,
            errorMessage: scripted.message,
            logs,
          };
        }
      }
      // An existing predev lifecycle owns generation when present. Run only
      // on a fresh Astro launch, never on save, route delta or process reuse.
      // The author's own `astro dev` never runs `prebuild`, so a form Morph
      // does not run, or a script that fails, is logged and the preview still
      // opens. A build refuses both.
      if (launchedDevServer?.kind === "astro-dev" && !dependencyInstall?.assetScripts?.includes("predev")) {
        const prebuild = planAstroPrebuildScripts(input.files.filter(
          (file): file is ThemeWorkspaceTextFile => !isBinaryWorkspaceFile(file),
        ));
        if (prebuild.kind === "refused") {
          addLog(`PREVIEW_PREBUILD_SKIPPED: ${prebuild.refusal.message}`);
        }
        const prebuildSteps =
          prebuild.kind === "steps" ? previewPrebuildSteps(prebuild.steps) : [];
        if (prebuildSteps.length > 0) {
          await beforeContainerStep();
          const end = Date.now() + 120_000;
          const prebuilt = await runPreviewContainerAstroPrebuild(
            session as unknown as SandboxDependencySession,
            prepared.workspaceRoot,
            prebuildSteps,
            {
              binRoot: packagesRoot,
              configPath: launchedDevServer.configPath,
              env: {
                ...input.siteEnv,
                NODE_ENV: "development",
                ...launchedDevServer.env,
              },
            },
            () => end - Date.now(),
          );
          if (!prebuilt.ok) {
            const reason = `PREVIEW_PREBUILD_SKIPPED: ${prebuilt.reason}`;
            if ("unusable" in prebuilt) {
              return {
                ok: false,
                stage: "preview-prebuild",
                errorMessage: `${reason}. The workspace could not be put back; open the preview again.`,
                logs,
              };
            }
            addLog(
              `${reason}. Files scripts.prebuild generates are missing from the preview.`,
            );
          }
          await beforeContainerStep();
        }
      }
      // A strict port so the server cannot quietly land on another one and
      // leave the exposed URL pointing at nothing (`--strictPort` for
      // Vite; the Astro wrapper config sets `server.strictPort`). A Start
      // Theme previewed with its own configuration runs Vite with Morph's
      // wrapper around it (`vite-dev`), in the workspace root.
      const devServerCommand =
        launchedDevServer?.kind === "astro-dev"
          ? `${packagesRoot}/node_modules/.bin/astro dev --config ${launchedDevServer.configPath} --host 0.0.0.0 --port ${THEME_PREVIEW_SERVER_PORT}`
          : launchedDevServer?.kind === "vite-dev"
            ? `${packagesRoot}/node_modules/.bin/vite --config ${launchedDevServer.configPath} --host 0.0.0.0 --port ${THEME_PREVIEW_SERVER_PORT} --strictPort`
            : `${toolchain.root}/node_modules/.bin/vite --config ${prepared.workspaceRoot}/vite.config.ts --host 0.0.0.0 --port ${THEME_PREVIEW_SERVER_PORT} --strictPort`;
      // The route manifest's capture hook, for a launch whose Vite runs
      // Start's route generator and whose plan laid the hook out
      // (route-manifest-container.ts), by absolute path; composed with the
      // dev server's own hook, never replaced by it.
      const nodeOptions = composeNodeOptions(
        plansRouteManifestCapture(
          prepared.workspaceFiles,
          prepared.workspaceRoot,
        )
          ? routeManifestNodeOption(prepared.workspaceRoot)
          : null,
        launchedDevServer?.env.NODE_OPTIONS,
      );
      // Guarded, the dev server is launched through the serve gate (user,
      // 2026-11-24): one shell runs the fence script, which reads the ledger
      // under the lock, and execs the dev server only if this claim is
      // still the owner. Check and launch are one step in the container: a
      // newer start that registers before the gate refuses this launch, and
      // one that registers after it finds this server running and replaces
      // or reuses it as its own. A refused gate exits, and the exit below
      // answers it.
      const launchCommand = claim
        ? gatedServeCommand(
            await writePreviewServeGate(
              session as unknown as FenceSandbox,
              claim,
            ),
            devServerCommand,
          )
        : devServerCommand;
      if (!updateCheckSeeded) {
        await this.seedOfflineUpdateCheckCache(session);
        updateCheckSeeded = true;
      }
      const launchStartedAt = Date.now();
      const process = await session.startProcess(
        launchCommand,
        {
          // Nothing from Morph's own environment. The preview holds no
          // credential of Morph's, and its capability is the preview URL
          // alone; a framework's dev server gets only what its adapter
          // declares, after the site's own secrets as `siteEnv` gives them.
          env: {
            ...input.siteEnv,
            NODE_ENV: "development",
            CLOUDFLARE_CF_FETCH_ENABLED: "false",
            WRANGLER_SEND_METRICS: "false",
            WRANGLER_HIDE_BANNER: "true",
            ...(this.requestTrace ? { [PREVIEW_REQUEST_TRACE_ENV]: "1" } : {}),
            ...launchedDevServer?.env,
            // Flags for Node, never a credential: set after the dev
            // server's own env, so its hook is composed in, not spread over
            // the capture's.
            ...(nodeOptions ? { NODE_OPTIONS: nodeOptions } : {}),
          },
          ...(launchedDevServer ? { cwd: prepared.workspaceRoot } : {}),
        },
      );

      // Readiness is checked via `waitForPort` (`waitUntilServing`) without
      // attaching `onOutput`/`onExit` streaming callbacks. Failure diagnostics
      // read logs on demand via `getProcessLogs`.
      observation.vite.processId = process.id ?? null;
      const portStartedAt = Date.now();
      const portReady = waitUntilServing(process);
      // A server started because a route check failed has the ready limit
      // less what that check already took of it: the two together stay
      // within the limit the request was given.
      const readyWaitMs = restartAfterGate
        ? Math.max(
            0,
            limits.readyTimeoutMs - (observation.routeGate?.waitedMs ?? 0),
          )
        : limits.readyTimeoutMs;
      if (restartAfterGate) observation.vite.readyWaitMs = readyWaitMs;
      if (!portReady) {
        addLog(
          "Preview server provider does not support waitForPort readiness checks.",
        );
      }
      const outcome = portReady
        ? await withReadyTimeout(portReady, readyWaitMs)
        : ("exited" as const);
      if (outcome !== "ready") {
        await explainNotServing(process.id, process, outcome);
        const closed = await failClosed(`vite-${outcome}`);
        if (closed === "another-owner") {
          // Another start owns the workspace now (or the gate refused this
          // launch): it decides what runs in the container. Its process is
          // left to it, nothing is marked, and the answer says so.
          return { ok: false, ...NOT_CURRENT_START.superseded, logs };
        }
        // This start's own process, by the id it was given: never one that
        // another request started.
        await session.killProcess?.(process.id).catch(() => {});
        return {
          ok: false,
          stage: "preview-server-start",
          errorMessage: notReadyMessage(outcome),
          logs,
        };
      }

      const viteReadyMs = Date.now() - startedAt;
      if (viteCache) {
        // For the next cold start; this one is served whatever comes of it.
        await session
          .savePreviewViteCacheSoon?.({
            scope: input.previewId,
            key: viteCache.key,
            directory: viteCacheDirectory,
            fingerprintPath: THEME_PREVIEW_WORKSPACE_FINGERPRINT_PATH,
            fingerprint: prepared.workspaceFingerprint,
            restored: restoredViteCache,
          })
          .catch(() => undefined);
      }
      if (coldStaged && dependencyInstall && this.sourceBlobKey) {
        const { sourceBlobKey } = this;
        await session
          .keepSiteSoon?.({
            format: 1,
            installKey: dependencyInstall.installKey,
            files: prepared.workspaceFiles
              .filter(isBinaryWorkspaceFile)
              .map(({ binary }) => ({
                key: sourceBlobKey(binary.digest),
                sizeBytes: binary.sizeBytes,
                sha256: binary.digest,
              })),
            viteCache: viteCache
              ? { scope: input.previewId, key: viteCache.key }
              : null,
          })
          .catch(() => undefined);
      }
      return {
        ok: true,
        url: previewUrl,
        processId: process.id,
        readyMs: viteReadyMs,
        timings: {
          totalMs: Date.now() - requestStartedAt,
          sandboxHandleMs,
          workspaceMs,
          workspacePlanMs,
          workspaceFingerprintReadMs,
          workspaceMaterializeMs,
          workspaceReused,
          firstFilesystemCallMs,
          mkdirCalls,
          mkdirCumulativeMs,
          writeCalls,
          writeCumulativeMs,
          readCalls,
          readCumulativeMs,
          exposePortMs,
          configureLifecycleMs,
          processLookupMs,
          viteReadyMs,
          ...(dependencyRestoreMs === undefined ? {} : { dependencyRestoreMs }),
          processLaunchMs: portStartedAt - launchStartedAt,
          portReadyMs: Date.now() - portStartedAt,
          claimMs,
          applyStagedMs,
          reusedProcess: false,
        },
        hoistedContentFields: prepared.hoistedContentFields,
        warnings: prepared.previewWarnings,
        logs,
        serving,
        routeManifest: await readPreviewRouteManifest(session, prepared),
      };
    } catch (error) {
      // No longer the current start: answered as such. Not a thrown step
      // failure, so never classified. Superseded or stopped, nothing more
      // is done in the container (no fail-closed marker over the newer
      // start's workspace, nothing that wakes a stopped one); refused for
      // its deadline or an unconfirmed check, the workspace is still this
      // start's, and is marked untrusted as after any failed start.
      if (error instanceof PreviewStartNotCurrentError) {
        observation.step = undefined;
        // Its own staging, unless the stop took the container (and its /tmp)
        // away: a call would only wake it.
        if (session && error.refusal.stage !== NOT_CURRENT_START.stopped.stage) {
          await this.discardStaging(session, pendingStaging);
        }
        if (session && !refusalLeavesWorkspace(error.refusal)) {
          observation.failedClosed = "start-not-current";
          logPreviewServerEvent("fail-closed", {
            attemptId: observation.attemptId,
            previewId: input.previewId,
            reason: "start-not-current",
            stage: error.refusal.stage,
          });
          if ((await markUntrusted()) === "another-owner") {
            return { ok: false, ...NOT_CURRENT_START.superseded, logs };
          }
        }
        return { ok: false, ...error.refusal, logs };
      }
      const thrown = {
        message: error instanceof Error ? error.message : String(error),
        step: observation.step ?? null,
      };
      observation.step = undefined;
      // The container failed to start: any call now would start another
      // one, holding nothing of this start (round 3, formal 1c). Its own
      // staging went with the old container's /tmp, and the next start
      // trusts a workspace only where the fence ledger proves a commit, so
      // neither the clean-up nor the marker is needed. The same once the
      // platform refused a container (`CONTAINER_ADMISSION_REFUSED`).
      const goneBecause = containerStartFailure(error);
      const containerGone = goneBecause !== null;
      if (session && !containerGone) {
        await this.discardStaging(session, pendingStaging);
      }
      if (session) {
        observation.failedClosed = "start-error";
        logPreviewServerEvent("fail-closed", {
          attemptId: observation.attemptId,
          previewId: input.previewId,
          reason: "start-error",
          error: (error instanceof Error ? error.message : String(error)).slice(
            0,
            200,
          ),
        });
        if (containerGone) {
          logPreviewServerEvent("post-failure-container-call-skipped", {
            attemptId: observation.attemptId,
            previewId: input.previewId,
            reason: goneBecause,
            step: thrown.step,
            skipped: ["own-staging-clean-up", "fail-closed-marker"],
          });
        } else if (
          (await stillCurrent()) &&
          (await markUntrusted()) === "another-owner"
        ) {
          // Not this start's workspace any more: its failure is not the
          // preview's, and is never retried.
          return { ok: false, ...NOT_CURRENT_START.superseded, logs };
        }
      }
      // Kept with the step it came from: only the start's own steps may be
      // retried, and only by `start`, which reads it.
      observation.thrown = thrown;
      return {
        ok: false,
        stage: "preview-server-start",
        errorMessage:
          error instanceof Error ? error.message : "Failed to start preview",
        logs,
      };
    }
  }

  /**
   * Tears a preview down.
   *
   * Revokes the URL before killing the process, so the window where the URL
   * resolves to something no longer being supervised stays closed.
   */
  /**
   * Whether the sandbox is still serving this preview, and a renewal of its
   * idle deadline in the same breath.
   *
   * The container sleeps on an idle timer that only sandbox calls postpone.
   * An open editor does not postpone it — the preview page holds its own
   * connection, not one the sandbox counts — so a Theme left on screen while
   * its author reads or steps away is put to sleep underneath them. Asking
   * this question is itself the answer to that: the call renews the deadline,
   * so a preview someone is still looking at stays alive, and an editor that
   * stops asking lets it sleep on schedule rather than pinning it awake for
   * nobody.
   *
   * The answer matters as much as the renewal. A dead sandbox leaves the
   * already-loaded preview page running in the browser, still replying to the
   * editor's heartbeat, so nothing on that side can notice: the heartbeat
   * proves the document is alive, never that the sandbox behind it is. This
   * asks the sandbox.
   */
  async isServing(input: {
    previewId: string;
    previewHostname: string;
    /** The address the editor is framing, if it said which. */
    expectedOrigin?: string | null;
  }): Promise<boolean> {
    const serving = await this.isServingUnobserved(input);
    logPreviewServerEvent("renew", {
      previewId: input.previewId,
      serving,
      framedAddress: previewAddressDigest(input.expectedOrigin),
    });
    return serving;
  }

  private async isServingUnobserved(input: {
    previewId: string;
    previewHostname: string;
    expectedOrigin?: string | null;
  }): Promise<boolean> {
    try {
      const session = await this.acquire(input.previewId);
      const running = await session.listProcesses?.();
      if (!running) return false;
      const viteRunning = running.some(
        (process) =>
          isPreviewViteCommand(process.command) &&
          (process.status === "running" || process.status === "starting"),
      );
      if (!viteRunning) return false;

      // A running dev server is not a reachable one: the address in front of
      // it can be replaced while the process keeps running. What can be
      // concluded from that, though, is narrower than it looks.
      //
      // An empty list is not evidence of absence. Measured against a local
      // sandbox whose preview URL answered 200 throughout, this returns no
      // entries at all — so treating empty as unreachable reconnects a working
      // preview once per renewal, which is worse than the stale frame this
      // was added to catch. Only a list that names other addresses and not
      // this one proves anything, and that is the case it answers.
      if (!session.getExposedPorts || !input.expectedOrigin) return viteRunning;
      const exposed = await session.getExposedPorts(input.previewHostname);
      const active = exposed.filter(
        (entry) =>
          entry.port === THEME_PREVIEW_SERVER_PORT && entry.status === "active",
      );
      if (active.length === 0) return viteRunning;

      // Re-exposing mints a new address. The old one stops resolving even
      // though a port is active again, so the question is not whether some
      // preview is reachable but whether the one being framed is.
      //
      // Compared by hostname, never by origin. A developer's editor reaches
      // the sandbox through loopback, which rewrites the scheme and port of
      // the URL it was given and leaves the host alone — so origins never
      // match locally, while the host still carries the token that changes
      // when a port is exposed again.
      const expectedHost = safeHostname(input.expectedOrigin);
      if (!expectedHost) return false;
      return active.some((entry) => safeHostname(entry.url) === expectedHost);
    } catch {
      return false;
    }
  }

  async stop(previewId: string, processId?: string): Promise<void> {
    logPreviewServerEvent("stop", { previewId, processId: processId ?? null });
    const session = await this.acquire(previewId);
    // First, so a start still running (or pausing before its retry) learns
    // it was stopped and does not bring the container back.
    await session.endPreviewStarts?.().catch(() => {});
    await session.unexposePort?.(THEME_PREVIEW_SERVER_PORT).catch(() => {});
    await session.killProcess?.(processId).catch(() => {});
    await session.destroy();
  }
}
