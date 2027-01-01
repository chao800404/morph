import { SITE_SECRET_PLACEHOLDERS_ENV } from "../theme-framework/astro-native-prerender";
import { EXTERNAL_HOST_GATEWAY } from "../external-hosts/external-host-gateway";
import { withAuthorSiteOutput } from "./site-author-output";
import { runContainerAuthorSteps, runContainerAstroPrebuild } from "./container-astro-prebuild";
import type { ContainerTransferFile } from "@/lib/storefront/service/container-file-transfer";
import { readBuildBinaries, type SandboxBuildBinaries } from "./sandbox-build-binaries";
import {
  EXTERNAL_ASSET_BLOBS_DIR,
  EXTERNAL_ASSET_MANIFEST_PATH,
  EXTERNAL_ASSET_PRELOAD_PATH,
  externalAssetPreloadSource,
  serializeOfflineExternalAssetsManifest,
} from "../external-assets/external-asset-offline-replay";
import { pullSandboxFiles } from "./sandbox-file-pull";
import {
  BUILD_PUBLIC_FILES_NODE_OPTION,
  markPublicFiles,
  publicCopyDirectories,
  readUnreadFiles,
  rasterOutputMime,
  withPublicCopies,
} from "./build-public-files";
import {
  listStaticFiles,
  staticCollectionFailure,
  staticScan,
} from "./astro-static-scan";
import { staticAstroConfig } from "../theme-framework/astro-static-output";
import {
  boundRouteRecordRead,
  judgeRouteRecordRead,
  judgeStartRouteManifest,
  parseRouteRecordRead,
  plannedRouteManifestCapture,
  plansRouteManifestCapture,
  ROUTE_MANIFEST_BUILD_READ_TIMEOUT_MS,
  routeRecordReadCommand,
  type RouteRecordRead,
  ROUTE_MANIFEST_RECORD_PATH,
  ROUTE_MANIFEST_UNSTABLE,
  routeManifestNodeOption,
  routeManifestPrepassCommand,
  type RouteSourceFile,
  startRouteRecordDifference,
  workspaceRouteSource,
} from "../theme-framework/route-manifest-container";
import type { ThemeBuildRouteManifest } from "./theme-build-runner.types";
import {
  outputLimitExceeded,
  workspaceBudgetExceeded,
  parseSandboxListing,
  releaseOnce,
  sandboxListingCommand,
  themeBuildOutputs,
  type ThemeBuildOutputFile,
} from "./theme-build-outputs";
import { TAILWIND_VERSION } from "./tailwind-builtin-stylesheets";
import { withThemeManagedStartBuildIdentity } from "./theme-morph-sdk";
import {
  NATIVE_PRERENDER_REFUSED_READS_PATH,
  createThemePrerenderContent,
  MAX_PRERENDER_RECORD_BYTES,
  platformPrerenderFailure,
  PRERENDER_RECORD_UNREADABLE,
  type NativePrerenderContent,
} from "./theme-prerender-content";
import { buildThemeRouteRegistry } from "./theme-route-registry";
import {
  themePublicDocumentMimeType,
  themePublicTextMimeType,
} from "../theme-public-files";
import {
  DEFAULT_APPROVED_DEPENDENCIES,
  type SandboxViteThemeBuildRunnerOptions,
  THEME_BUILD_MAX_INLINE_SOURCE_BYTES,
  THEME_BUILD_OUTPUT_LIMITS,
} from "./sandbox-vite-theme-build-runner.types";
import type {
  ThemeBuildArtifactManifest,
  ThemeBuildDiagnostic,
  ThemeBuildRunner,
  ThemeBuildRunnerInput,
  ThemeBuildRunnerLog,
  ThemeBuildRunnerResult,
} from "./theme-build-runner.types";
import { refuseThemeWorkspacePath } from "./theme-workspace-path";
import { themePackageRoot } from "./theme-dependency-policy";
import {
  resolveThemeFramework,
  themeFramework,
  type ThemeFrameworkOptions,
} from "../theme-framework";
import {
  shortToolchainId,
  QUIET_CLOUDFLARE_TOOLS_ENV,
  SANDBOX_PLATFORM_WRANGLER_BIN,
  themeToolchainById,
  unregisteredToolchainRefusal,
  type ThemeToolchain,
} from "../theme-framework/theme-toolchains";
import {
  installThemeDependencies,
  type ThemeDependencyArchiveInProgress,
  prepareSandboxToolchain,
  runThemeRootInstallScripts,
  type ThemeDependencyArchiveStore,
} from "./sandbox-toolchain";
import {
  THEME_BUILD_DEADLINE_EXCEEDED,
  THEME_BUILD_DEADLINE_MS,
  themeBuildDeadline,
  themeBuildDeadlineMessage,
  type ThemeBuildDeadline,
} from "./theme-build-deadline";
import {
  THEME_BUILD_DEPENDENCY_ROOT,
  planThemeDependencyInstall,
  type ThemeDependencyInstall,
} from "./theme-dependency-install";
import {
  isBinaryWorkspaceFile,
  materializeThemeSandboxWorkspace,
  type ThemeWorkspacePlanFile,
  PINNED_SANDBOX_DEPENDENCIES,
  type ThemeWorkspaceBinaryLoader,
} from "./theme-sandbox-workspace";
import {
  sandboxBulkWriter,
  writeSandboxWorkspaceFile,
} from "./sandbox-file-writer";
import {
  sandboxCheckReader,
  sandboxPackedReader,
  type SandboxListedFile,
  type SandboxPackedReadSession,
} from "./sandbox-packed-reader";
import type { ThemeBuildBinaryFile } from "@/lib/storefront/dto/storefront-theme-build.dto";
import {
  SANDBOX_START_BUDGET_MS,
  destroyBuildSandbox,
  probeBuildSandbox,
  startBuildSandbox,
  type SandboxStartProbeResult,
} from "./sandbox-build-start";
import {
  nativeBuildFailureMessage,
  nativeBuildResult,
  runNativeBuildPasses,
} from "./native-build-result";

/** The image's pinned Vite, the same binary the platform build runs. */
/** Where a native build lays out the project, beside the image's toolchain link. */
const NATIVE_WORKSPACE_ROOT = "/workspace";

/**
 * How long the container may take to list a build's outputs. The listing
 * hashes every file there (up to the output limit, hundreds of megabytes),
 * so it is given far longer than a bare `find` needed.
 */
const OUTPUT_LISTING_TIMEOUT_MS = 120_000;
/**
 * How long one build command in the container may run before it is taken for
 * hung, where the runner is given no `maxDurationMs` (production gives none:
 * theme-build-service.factory.ts). Every lane's build command and the steps
 * bounded with it. One number, pinned in sandbox-build-timeouts.test.ts.
 */
export const SANDBOX_BUILD_TIMEOUT_MS = 600_000;

export type CloudflareSandboxExecResult = {
  exitCode?: number;
  success?: boolean;
  stdout: string;
  stderr: string;
};

export type CloudflareSandboxReadFileOptions = {
  encoding?: "utf-8" | "none" | "utf8" | "binary";
  /** A session `createSession` made; the container's default one without. */
  sessionId?: string;
};

export type CloudflareSandboxReadFileResult = {
  content:
    | string
    | Uint8Array
    | ReadableStream<Uint8Array>
    | AsyncIterable<Uint8Array>;
};

/** The session the packages' archive is read through while the build runs. */
const ARCHIVE_SESSION_ID = "morph-packages-archive";

/**
 * Formal contract for Cloudflare Sandbox container sessions.
 * Matches official @cloudflare/sandbox SandboxClient API.
 */
export interface CloudflareSandboxSession {
  /** Text only, as the SDK takes it; bytes go through `writeSandboxWorkspaceFile`. */
  writeFile(
    filePath: string,
    content: string,
    options?: { encoding?: string },
  ): Promise<unknown>;
  mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<void>;
  readFile(
    filePath: string,
    options?: CloudflareSandboxReadFileOptions | "utf8" | "binary",
  ): Promise<CloudflareSandboxReadFileResult | string | Uint8Array>;
  exec(
    command: string,
    options?: {
      timeout?: number;
      timeoutMs?: number;
      /** Working directory; the SDK's default is `/workspace`. */
      cwd?: string;
      env?: Record<string, string>;
    },
  ): Promise<CloudflareSandboxExecResult>;
  killProcess?(pid?: number): Promise<void>;
  /**
   * A second session of the container. One session does one thing at a time:
   * a file read in the build's own waits for the command running there
   * (measured on the image: 8.7 s behind a `sleep 10`, 0.3 s beside it).
   */
  createSession?(options: { id: string }): Promise<unknown>;
  destroy(): Promise<void>;
  /**
   * The start probe, run inside the build Sandbox's Durable Object
   * (src/server/build-sandbox.ts) so a start failure keeps its structured
   * fields. A session without it is probed with `exec`.
   */
  probeStart?(timeoutMs: number): Promise<SandboxStartProbeResult>;
  /** The build container's own file reads (sandbox-build-binaries.ts). */
  openFileTransfer?(
    files: readonly ContainerTransferFile[],
  ): Promise<string | null>;
  sealFileTransfers?(): Promise<void>;
  /**
   * Whose site the container builds, which decides the hosts it may read
   * through Morph. A session without it reads none.
   */
  setSite?(storefrontId: string): Promise<void>;
}

/** The container of one job, by its id. */
export interface CloudflareSandboxProvider {
  getSandbox(sandboxId: string): Promise<CloudflareSandboxSession>;
}

export type CloudflareSandboxViteRunnerOptions =
  SandboxViteThemeBuildRunnerOptions & {
    sandboxProvider?: CloudflareSandboxProvider;
    /**
     * What stands for the site's secrets in a build's environment
     * (`siteSecretEnvironment`): placeholders, never a value.
     */
    siteSecrets?: (storefrontId: string) => Promise<Record<string, string>>;
    /**
     * Where a Theme's installed packages are kept for later containers
     * (sandbox-toolchain.ts). Without one a build still installs; a Live
     * Preview then has no set to restore.
     */
    dependencyArchiveStore?: ThemeDependencyArchiveStore;
    /**
     * Where a binary file's bytes are stored, by digest, in the bucket the
     * build container class reads. With it, the container reads them itself.
     */
    sourceBlobKey?: (digest: string) => string;
  };

function getMimeType(filePath: string): string {
  const publicTextType =
    themePublicTextMimeType(filePath) ?? themePublicDocumentMimeType(filePath);
  if (publicTextType) return publicTextType;
  const ext = filePath.includes(".")
    ? filePath.slice(filePath.lastIndexOf(".")).toLowerCase()
    : "";
  switch (ext) {
    case ".html":
      return "text/html";
    case ".js":
    case ".mjs":
      return "application/javascript";
    case ".css":
      return "text/css";
    case ".json":
      return "application/json";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".ico":
      return "image/x-icon";
    case ".woff2":
      return "font/woff2";
    case ".woff":
      return "font/woff";
    case ".ttf":
      return "font/ttf";
    case ".wasm":
      return "application/wasm";
    case ".glb":
      return "model/gltf-binary";
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".webm":
      return "video/webm";
    case ".ogg":
      return "audio/ogg";
    case ".m4a":
      return "audio/mp4";
    case ".aac":
      return "audio/aac";
    default:
      return "application/octet-stream";
  }
}

function isTextMimeType(mime: string): boolean {
  return (
    mime.startsWith("text/") ||
    mime === "application/javascript" ||
    mime === "application/json" ||
    mime === "image/svg+xml"
  );
}

function concatUint8Arrays(arrays: Uint8Array[]): Uint8Array {
  let totalLength = 0;
  for (const arr of arrays) {
    totalLength += arr.length;
  }
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
}

/**
 * Converts any stream, buffer, or string payload into a pure Uint8Array.
 */
async function fileContentToUint8Array(content: unknown): Promise<Uint8Array> {
  if (content instanceof Uint8Array) {
    return content;
  }
  if (typeof content === "string") {
    return new TextEncoder().encode(content);
  }
  if (content && typeof (content as any)[Symbol.asyncIterator] === "function") {
    const chunks: Uint8Array[] = [];
    for await (const chunk of content as AsyncIterable<Uint8Array>) {
      chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
    }
    return concatUint8Arrays(chunks);
  }
  if (content && typeof (content as any).getReader === "function") {
    const reader = (content as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(
          value instanceof Uint8Array ? value : new Uint8Array(value),
        );
      }
    }
    return concatUint8Arrays(chunks);
  }
  return new Uint8Array(0);
}

export { PINNED_SANDBOX_DEPENDENCIES };

function packageRoot(specifier: string): string {
  return themePackageRoot(specifier);
}

/**
 * Cloudflare Sandbox Vite Theme Build Runner.
 * Executes untrusted customer theme compilation inside an isolated Cloudflare Sandbox container.
 *
 * Security Invariants & Isolation Boundaries:
 * 1. Theme code executes strictly inside a dedicated Cloudflare Sandbox container session.
 * 2. Morph server runtime secrets (D1, R2 credentials, BetterAuth secrets) are NEVER passed into the container.
 * 3. Strict containment check prevents path traversal (e.g. `../../`) before files are transmitted.
 * 4. Pinned approved dependencies ensure deterministic builds with no wildcard npm downloads.
 * 5. Injected dependency allowlist and /workspace containment plugin blocks unapproved package imports and path escapes inside container Vite.
 * 6. On timeout, container process is killed and the sandbox session is immediately destroyed.
 * 7. Dist files are listed in the container (size and sha256 taken there) and read
 *    one at a time, as bytes, only when stored; a successful result keeps the
 *    session until its `release` is called.
 */
export class CloudflareSandboxViteThemeBuildRunner implements ThemeBuildRunner {
  readonly id: string;
  readonly version: string;
  readonly isolation = "sandbox-container" as const;
  readonly takesPendingFiles = true;

  readonly compilerId = "tailwind-v4-build";
  /** Tailwind plus the injected Morph SDK; see theme-morph-sdk.ts. */
  readonly compilerVersion = withThemeManagedStartBuildIdentity(TAILWIND_VERSION);

  private readonly maxDurationMs: number;
  private readonly deadlineMs: number;
  private readonly maxSourceFiles: number;
  private readonly maxSourceSizeBytes: number;
  private readonly maxOutputFiles: number;
  private readonly maxOutputSizeBytes: number;
  private readonly maxOutputFileBytes: number;
  private readonly maxLogLines: number;
  private readonly approvedDependencies: Set<string>;
  private readonly sandboxProvider?: CloudflareSandboxProvider;
  private readonly siteSecrets: CloudflareSandboxViteRunnerOptions["siteSecrets"];
  private readonly dependencyArchiveStore?: ThemeDependencyArchiveStore;
  private readonly sourceBlobKey?: (digest: string) => string;
  private readonly frameworks: ThemeFrameworkOptions;

  constructor(options: CloudflareSandboxViteRunnerOptions = {}) {
    this.id = options.id ?? "cloudflare-sandbox-vite-theme-build-runner";
    this.version = options.version ?? "1.0.0";
    // A hang detector, not a performance bound.
    //
    // This is the command timeout for the in-container build, so what it has to
    // catch is a build that has stopped making progress — not one that is merely
    // slow. A hung process never finishes, so any number far above the real
    // distribution catches it, while the cost of the number being too small is a
    // *rejected publish*, which is the customer-visible direction to be wrong in.
    // Measured in the local sandbox container — the same runner a deployment
    // uses — 16.2-17.4s typical, and 2 runs in 10 crossed 30s while ten leaked
    // containers competed for the machine. Tuning a kill threshold towards the
    // observed distribution buys nothing for hang detection and keeps that
    // failure class alive, so this sits well clear of it. Build *cost* is
    // measured by `durationMs` on the build timing line; this only reaps hangs.
    //
    // 2026-12-17: a real Astro site's `astro build` took about 75 s in a local
    // container with no resource limit, too near the 120 s this was, so it is
    // `SANDBOX_BUILD_TIMEOUT_MS` now.
    this.maxDurationMs = options.maxDurationMs ?? SANDBOX_BUILD_TIMEOUT_MS;
    this.deadlineMs = options.deadlineMs ?? THEME_BUILD_DEADLINE_MS;
    this.maxSourceFiles = options.maxSourceFiles ?? 5000;
    this.maxSourceSizeBytes =
      options.maxSourceSizeBytes ?? THEME_BUILD_MAX_INLINE_SOURCE_BYTES;
    this.maxOutputFiles =
      options.maxOutputFiles ?? THEME_BUILD_OUTPUT_LIMITS.maxFiles;
    this.maxOutputSizeBytes =
      options.maxOutputSizeBytes ?? THEME_BUILD_OUTPUT_LIMITS.maxTotalBytes;
    this.maxOutputFileBytes =
      options.maxOutputFileBytes ?? THEME_BUILD_OUTPUT_LIMITS.maxFileBytes;
    this.maxLogLines = options.maxLogLines ?? 500;
    this.approvedDependencies = new Set(
      options.approvedDependencies ?? DEFAULT_APPROVED_DEPENDENCIES,
    );
    const missingVersions = [...this.approvedDependencies].filter(
      (specifier) =>
        !PINNED_SANDBOX_DEPENDENCIES[specifier] &&
        !PINNED_SANDBOX_DEPENDENCIES[packageRoot(specifier)],
    );
    if (missingVersions.length > 0) {
      throw new Error(
        `THEME_DEPENDENCY_VERSION_MISSING: ${missingVersions.join(", ")}`,
      );
    }
    this.sandboxProvider = options.sandboxProvider;
    this.siteSecrets = options.siteSecrets;
    this.dependencyArchiveStore = options.dependencyArchiveStore;
    this.sourceBlobKey = options.sourceBlobKey;
    this.frameworks = { astroThemes: options.astroThemes === true };
  }

  /** This build's deadline: one for the whole run, from when it started. */
  private deadlineOf(startTime: number): ThemeBuildDeadline {
    return themeBuildDeadline(startTime + this.deadlineMs);
  }

  /**
   * One build, inside its deadline. A build that failed with its time spent
   * failed because of it (each step was given no more than what was left),
   * and says so under `THEME_BUILD_DEADLINE_EXCEEDED`: the build ends itself
   * and is marked failed, rather than being cut by the platform with its row
   * left as it was (theme-build-deadline.ts).
   */
  async run(input: ThemeBuildRunnerInput): Promise<ThemeBuildRunnerResult> {
    const startTime = Date.now();
    let result = await this.runWithin(input, startTime);
    if (result === "packages-superseded") {
      // Another build of the same lockfile stored its set while this one was
      // building on its own. What is published stands on the stored set, so
      // it is built again, on that one, and stores nothing beside it.
      result = await this.runWithin(input, startTime, { storeFirst: true });
    }
    if (result === "packages-superseded") {
      throw new Error("a build that stores its packages first was superseded");
    }
    if (result.success || !this.deadlineOf(startTime).exceeded()) return result;
    const message = themeBuildDeadlineMessage(this.deadlineMs);
    return {
      ...result,
      errorMessage: message,
      diagnosticsJson: {
        stage: "build-deadline",
        errors: [
          {
            severity: "error",
            message,
            code: THEME_BUILD_DEADLINE_EXCEEDED,
          },
          // What the step that ran out of time said, for whoever reads the
          // diagnostics.
          { severity: "error", message: result.errorMessage },
        ],
      },
    };
  }

  private async runWithin(
    input: ThemeBuildRunnerInput,
    startTime: number,
    /** Whether the packages' archive is stored before the build starts. */
    { storeFirst = false }: { storeFirst?: boolean } = {},
  ): Promise<ThemeBuildRunnerResult | "packages-superseded"> {
    const logs: ThemeBuildRunnerLog[] = [];

    const addLog = (level: "info" | "warn" | "error", message: string) => {
      if (logs.length < this.maxLogLines) {
        logs.push({
          timestamp: new Date().toISOString(),
          level,
          message,
        });
      }
    };

    addLog(
      "info",
      `Starting Cloudflare Sandbox theme build for buildId: ${input.buildId}`,
    );

    // Guard 0: the framework the build records. One Morph cannot build — or
    // one this runner was not given the switch for — is refused here, before
    // any workspace exists, and never built as another.
    const recordedFramework = resolveThemeFramework(
      input.framework,
      this.frameworks,
    );
    if (!recordedFramework.ok) {
      addLog("error", recordedFramework.message);
      return {
        success: false,
        errorMessage: recordedFramework.message,
        diagnosticsJson: {
          stage: "framework",
          errors: [{ severity: "error", message: recordedFramework.message }],
        },
        logs,
        durationMs: Date.now() - startTime,
      };
    }
    // A framework with no platform build is built natively or not at all.
    if (
      input.buildMode !== "native" &&
      recordedFramework.framework.id === "astro"
    ) {
      const msg =
        "THEME_FRAMEWORK_UNAVAILABLE: An Astro Theme is built with its own configuration only; it has no platform build.";
      addLog("error", msg);
      return {
        success: false,
        errorMessage: msg,
        diagnosticsJson: {
          stage: "framework",
          errors: [{ severity: "error", message: msg }],
        },
        logs,
        durationMs: Date.now() - startTime,
      };
    }

    // Guard 0b: Verify Compiler Identity. A native build is the project's own
    // toolchain at its framework's pinned version; a platform build is this
    // runner's.
    // ...on the toolchain the build records (judged in full by Guard 0c).
    const identityToolchain = input.toolchainId
      ? themeToolchainById(input.toolchainId)
      : null;
    const nativeIdentity =
      input.buildMode === "native"
        ? recordedFramework.framework.build.native.compilerIdentity(
            identityToolchain?.framework === recordedFramework.framework.id
              ? identityToolchain
              : undefined,
          )
        : null;
    const expectedCompilerId = nativeIdentity?.id ?? this.compilerId;
    const expectedCompilerVersion =
      nativeIdentity?.version ?? this.compilerVersion;
    if (
      input.compilerId !== expectedCompilerId ||
      input.compilerVersion !== expectedCompilerVersion
    ) {
      const msg = `COMPILER_IDENTITY_MISMATCH: Runner toolchain is ${expectedCompilerId}@${expectedCompilerVersion}, but input requested ${input.compilerId}@${input.compilerVersion}`;
      addLog("error", msg);
      return {
        success: false,
        errorMessage: msg,
        diagnosticsJson: {
          stage: "compiler-identity",
          errors: [{ severity: "error", message: msg }],
        },
        logs,
        durationMs: Date.now() - startTime,
      };
    }

    // Guard 0c: the toolchain the build records, found in the registry. The
    // directory comes from the registry alone, never from the input. A build
    // without a recorded toolchain (a legacy record still queued) is refused
    // rather than built with whatever is installed now.
    const toolchainRefusal = (code: string, message: string) => {
      const msg = `${code}: ${message}`;
      addLog("error", msg);
      return {
        success: false as const,
        errorMessage: msg,
        diagnosticsJson: {
          stage: "toolchain",
          errors: [{ severity: "error" as const, message: msg }],
        },
        logs,
        durationMs: Date.now() - startTime,
      };
    };
    if (!input.toolchainId) {
      return toolchainRefusal(
        "THEME_TOOLCHAIN_MISSING",
        "The build records no toolchain, so it is not built with any.",
      );
    }
    const toolchain = themeToolchainById(input.toolchainId);
    if (!toolchain) {
      const refusal = unregisteredToolchainRefusal(input.toolchainId);
      return toolchainRefusal(
        refusal.code,
        `The build cannot run: ${refusal.detail}`,
      );
    }
    if (toolchain.framework !== recordedFramework.framework.id) {
      return toolchainRefusal(
        "THEME_TOOLCHAIN_FRAMEWORK_MISMATCH",
        `Toolchain ${shortToolchainId(toolchain.id)} is for "${toolchain.framework}", but the build records "${recordedFramework.framework.id}".`,
      );
    }

    // Guard 1: Check source files count limit
    if (input.files.length > this.maxSourceFiles) {
      const msg = `LIMIT_EXCEEDED: Theme exceeds max source files limit of ${this.maxSourceFiles} (received ${input.files.length})`;
      addLog("error", msg);
      return {
        success: false,
        errorMessage: msg,
        diagnosticsJson: {
          stage: "resource-limits",
          errors: [{ severity: "error", message: msg }],
        },
        logs,
        durationMs: Date.now() - startTime,
      };
    }

    // Guard 2: Check total source size limit
    let totalSourceBytes = 0;
    for (const f of input.files) {
      totalSourceBytes += Buffer.byteLength(String(f.content), "utf8");
    }

    if (totalSourceBytes > this.maxSourceSizeBytes) {
      const msg = `LIMIT_EXCEEDED: Theme total source size (${totalSourceBytes} bytes) exceeds limit of ${this.maxSourceSizeBytes} bytes`;
      addLog("error", msg);
      return {
        success: false,
        errorMessage: msg,
        diagnosticsJson: {
          stage: "resource-limits",
          errors: [{ severity: "error", message: msg }],
        },
        logs,
        durationMs: Date.now() - startTime,
      };
    }

    // Guard 3: Path containment and reserved paths, by the same rule a Live
    // Preview update is held to.
    // Every path is judged, ignored files included: an ignored name never
    // excuses a path that escapes the workspace. Ignored files are skipped
    // only where files are written.
    for (const file of input.files) {
      const refusal = refuseThemeWorkspacePath(file.path, {
        ownStartConfig: input.buildMode === "native",
      });
      if (refusal) {
        addLog("error", refusal);
        return {
          success: false,
          errorMessage: refusal,
          diagnosticsJson: {
            stage: "security-containment",
            errors: [{ severity: "error", message: refusal }],
          },
          logs,
          durationMs: Date.now() - startTime,
        };
      }
    }

    // Binary and large UTF-8 text-blob files: the same containment, and something to read them with.
    const binaryFiles = input.binaryFiles ?? [];
    const textBlobFiles = input.textBlobFiles ?? [];
    const externalAssets = input.externalAssets ?? [];
    const externalAssetBlobs = [
      ...new Map(
        externalAssets.map((asset) => [
          asset.digest,
          { digest: asset.digest, sizeBytes: asset.sizeBytes },
        ]),
      ).values(),
    ];
    const blobBackedFiles = [...binaryFiles, ...textBlobFiles];
    for (const file of blobBackedFiles) {
      const refusal = refuseThemeWorkspacePath(file.path);
      if (refusal) {
        addLog("error", refusal);
        return {
          success: false,
          errorMessage: refusal,
          diagnosticsJson: {
            stage: "security-containment",
            errors: [{ severity: "error", message: refusal }],
          },
          logs,
          durationMs: Date.now() - startTime,
        };
      }
    }
    const readBinaryFile = input.readBinaryFile;
    if (
      (blobBackedFiles.length > 0 || externalAssets.length > 0) &&
      !readBinaryFile
    ) {
      const msg =
        externalAssets.length > 0 && blobBackedFiles.length === 0
          ? "EXTERNAL_ASSET_LOADER_MISSING: The build holds cached external assets but nothing can read their bytes."
          : "BINARY_LOADER_MISSING: The build holds blob-backed files but nothing can read their bytes.";
      addLog("error", msg);
      return {
        success: false,
        errorMessage: msg,
        diagnosticsJson: {
          stage:
            externalAssets.length > 0 && blobBackedFiles.length === 0
              ? "external-assets"
              : "binary-files",
          errors: [{ severity: "error", message: msg }],
        },
        logs,
        durationMs: Date.now() - startTime,
      };
    }

    // The Theme's own packages (theme-dependency-install.ts): decided from
    // its files and the recorded toolchain, as the materializer decided it,
    // and refused here too before any container starts.
    const dependencyPlan =
      input.buildMode === "native"
        ? planThemeDependencyInstall(input.files, toolchain)
        : null;
    if (dependencyPlan && !dependencyPlan.ok) {
      addLog("error", dependencyPlan.message);
      return {
        success: false,
        errorMessage: dependencyPlan.message,
        diagnosticsJson: {
          stage: "theme-dependencies",
          errors: [
            {
              severity: "error",
              message: dependencyPlan.message,
              code: dependencyPlan.code,
            },
          ],
        },
        logs,
        durationMs: Date.now() - startTime,
      };
    }
    const dependencyInstall =
      dependencyPlan?.ok && dependencyPlan.install
        ? { ...dependencyPlan.install, root: THEME_BUILD_DEPENDENCY_ROOT }
        : null;
    // Built on the toolchain although it declares packages of its own: said
    // before the build, and again by a build that then fails.
    const ownPackagesNotUsed =
      dependencyPlan?.ok && !dependencyPlan.install && dependencyPlan.notUsed
        ? `The Theme's own packages are not installed; it is built with Morph's. ${dependencyPlan.notUsed.message}`
        : null;
    if (ownPackagesNotUsed) addLog("warn", ownPackagesNotUsed);

    let sandbox: CloudflareSandboxSession | null = null;
    let sandboxAcquireMs = 0;
    let toolchainMs = 0;
    // A successful build's files are read from the container after this
    // returns, so the session outlives it: the result's `release` destroys
    // it. Every other way out destroys it here.
    let handedOver = false;
    // The archive of packages just installed, while it is being stored.
    let archive: ThemeDependencyArchiveInProgress | null = null;
    const destroySession = (session: CloudflareSandboxSession) =>
      destroyBuildSandbox(session, addLog);
    const keepUntilReleased = (
      result: ThemeBuildRunnerResult,
    ): ThemeBuildRunnerResult => {
      if (!result.success || !sandbox) return result;
      const session = sandbox;
      handedOver = true;
      return { ...result, release: releaseOnce(() => destroySession(session)) };
    };

    try {
      addLog(
        "info",
        "Acquiring isolated Cloudflare Sandbox container session...",
      );

      let acquire: (() => Promise<CloudflareSandboxSession>) | null = null;
      if (this.sandboxProvider) {
        const provider = this.sandboxProvider;
        acquire = () => provider.getSandbox(input.buildId);
      }
      if (acquire) {
        const acquireStartedAt = Date.now();
        // The start phase alone may be retried; see sandbox-build-start.ts.
        // Nothing of the Theme is written before it returns. It has its own
        // budget from the start of the run; the build commands after it keep
        // their own bound (`maxDurationMs` each), exactly as before.
        const startDeadline = startTime + SANDBOX_START_BUDGET_MS;
        sandbox = await startBuildSandbox({
          acquire,
          probe: (session) => probeBuildSandbox(session, startDeadline),
          destroy: (session) => session.destroy(),
          stillRunning: input.stillRunning,
          deadline: startDeadline,
          log: addLog,
        });
        sandboxAcquireMs = Date.now() - acquireStartedAt;
      } else {
        const msg =
          "SANDBOX_UNAVAILABLE: Cloudflare Sandbox binding or provider is not configured in current environment";
        addLog("error", msg);
        return {
          success: false,
          errorMessage: msg,
          diagnosticsJson: {
            stage: "sandbox-init",
            errors: [{ severity: "error", message: msg }],
          },
          logs,
          durationMs: Date.now() - startTime,
        };
      }

      if (!sandbox) {
        throw new Error("Failed to initialize Cloudflare Sandbox session");
      }

      const sandboxSession = sandbox;
      // Said before any of the Theme's code runs. A build that cannot say it
      // is built as before, with every other host refused while prerendering.
      const externalHosts = sandboxSession.setSite
        ? await sandboxSession.setSite(input.storefrontId).then(
            () => true,
            () => false,
          )
        : false;
      const toolchainStartedAt = Date.now();
      const toolchainReady = await prepareSandboxToolchain(
        sandboxSession,
        toolchain,
        addLog,
        // A Theme that installs its own packages is linked to those, below.
        dependencyInstall ? { link: false } : {},
      );
      toolchainMs = Date.now() - toolchainStartedAt;
      if (!toolchainReady.ok) {
        return toolchainRefusal(toolchainReady.code, toolchainReady.message);
      }
      const dependencyStart = Date.now();
      const binaries = readBuildBinaries(
        sandboxSession,
        [...blobBackedFiles, ...externalAssetBlobs],
        this.sourceBlobKey,
      );
      if (dependencyInstall) {
        if (dependencyInstall.npmFlags.length > 0) {
          addLog(
            "info",
            `The Theme's .npmrc asks for ${dependencyInstall.npmFlags.join(" ")}; the install runs with it.`,
          );
        }
        if (dependencyInstall.ignoredNpmrcKeys.length > 0) {
          addLog(
            "warn",
            `The Theme's package settings name ${dependencyInstall.ignoredNpmrcKeys.join(", ")}, which Morph does not use for its install.`,
          );
        }
        // What the plan allowed and the author should know of: a package's
        // own nested Vite at another version than the toolchain's.
        for (const warning of dependencyInstall.warnings) addLog("warn", warning);
        // In this build's own container: it has a network and holds no
        // platform credential (a deployment runs in another container).
        const installed = await installThemeDependencies(
          sandboxSession,
          dependencyInstall,
          {
            install: true,
            store: this.dependencyArchiveStore,
            addLog,
            deadline: this.deadlineOf(startTime),
            pullArchive: (archive) =>
              pullSandboxFiles(sandboxSession, { archive }),
            beforeInstall: () => binaries.seal(),
            stillRunning: input.stillRunning,
            openSecondReader:
              sandboxSession.createSession && !storeFirst
                ? async () => {
                    await sandboxSession.createSession!({ id: ARCHIVE_SESSION_ID });
                    return {
                      readFile: (path) =>
                        sandboxSession.readFile(path, {
                          encoding: "none",
                          sessionId: ARCHIVE_SESSION_ID,
                        }),
                    };
                  }
                : undefined,
            onTimings: (timings) => {
              console.info(JSON.stringify({
                scope: "storefront.theme.dependencies.timings",
                buildId: input.buildId,
                ...timings,
              }));
            },
          },
        ).finally(() => binaries.settled());
        if (!installed.ok) {
          return {
            success: false,
            errorMessage: installed.message,
            diagnosticsJson: {
              stage: "theme-dependencies",
              errors: [
                {
                  severity: "error",
                  message: installed.message,
                  code: installed.code,
                },
              ],
            },
            logs,
            durationMs: Date.now() - startTime,
          };
        }
        archive = installed.archive ?? null;
      }
      // Packages are in place and the Theme's own code runs next: this
      // container reads nothing more through a transfer.
      await binaries.seal();
      const dependencyMs = Date.now() - dependencyStart;
      console.info(JSON.stringify({
        scope: "storefront.theme.runner.timings",
        buildId: input.buildId,
        sandboxAcquireMs,
        toolchainMs,
        dependencyMs,
      }));
      // Each read as it is written, a bounded number at a time.
      const loadBinary: ThemeWorkspaceBinaryLoader | undefined = readBinaryFile
        ? (ref) => readBinaryFile(ref.digest)
        : undefined;
      // A native build records its route manifest in its own pass
      // (runNativeBuildPass): Start with the same pre-pass and capture hook
      // as the managed lane below (`beginStartRouteManifestCapture`), Astro
      // from its own astro:routes:resolved hook.
      if (input.guardedFiles) {
        const guarded = await input.guardedFiles;
        if (!guarded.ok) {
          addLog("error", guarded.message);
          return {
            success: false,
            errorMessage: guarded.message,
            diagnosticsJson: {
              stage: "astro-hide-plan",
              error: guarded.message,
            },
            logs,
            durationMs: Date.now() - startTime,
          };
        }
        input = { ...input, files: guarded.files, guardedFiles: undefined };
      }
      if (input.buildMode === "native") {
        const result = await this.runNativeBuild(input, {
          toolchain,
          dependencyInstall,
          externalHosts,
          sandbox: sandboxSession,
          dependencyMs,
          binaries,
          loadBinary,
          binaryFiles,
          addLog,
          logs,
          startTime,
        });
        // A build ends only with its packages' archive: a success stands on it,
        // and after a failure of the Theme's own the next build restores it.
        const archived = await archive?.settled;
        archive = null;
        if (result.success && archived && !archived.ok) {
          if (archived.superseded) return "packages-superseded";
          return {
            success: false,
            errorMessage: archived.message,
            diagnosticsJson: {
              stage: "theme-dependencies",
              errors: [
                { severity: "error", message: archived.message, code: archived.code },
              ],
            },
            logs,
            durationMs: Date.now() - startTime,
          };
        }
        const built = keepUntilReleased(result);
        return ownPackagesNotUsed && !built.success
          ? {
              ...built,
              errorMessage: `${built.errorMessage}\n${ownPackagesNotUsed}`,
            }
          : built;
      }
      const prerenderContent = input.contentSnapshot
        ? await createThemePrerenderContent(
            input.contentSnapshot,
            buildThemeRouteRegistry(input.files),
          )
        : undefined;
      const prepared = themeFramework(input.framework).planWorkspace({
        files: [
          ...input.files,
          ...blobBackedFiles.map((file) => ({
            path: file.path,
            binary: { digest: file.digest, sizeBytes: file.sizeBytes },
          })),
        ],
        loadBinary,
        entry: input.entry,
        buildId: input.buildId,
        dependencies: input.dependencies,
        approvedDependencies: this.approvedDependencies,
        mode: "build",
        contentSnapshot: input.contentSnapshot,
        prerenderContent,
        toolchainRoot: toolchain.root,
      });
      if (!prepared.ok) {
        addLog("error", prepared.errorMessage);
        return {
          success: false,
          errorMessage: prepared.errorMessage,
          diagnosticsJson: {
            stage: prepared.stage,
            errors: prepared.errors,
          },
          logs,
          durationMs: Date.now() - startTime,
        };
      }
      const workspaceStart = Date.now();
      await layOutBuildWorkspace(
        sandboxSession,
        prepared.workspaceFiles,
        binaries,
        loadBinary,
      );
      console.info(JSON.stringify({
        scope: "storefront.theme.workspace.timings", buildId: input.buildId,
        sandboxAcquireMs, toolchainMs,
        dependencyMs, workspaceMs: Date.now() - workspaceStart,
      }));
      const { workspaceRoot, routeRegistry } = prepared;
      /** The same-run route manifest Core accepted, for the build's record. */
      let routeManifest: ThemeBuildRouteManifest | null = null;
      // Marked before the first of the two builds below and read after the
      // second: either may have looked at a file.
      let publicFilesMarked = false;

      if (routeRegistry) {
        addLog(
          "info",
          "Executing platform-owned TanStack Start Cloudflare build inside Sandbox...",
        );
        const refusedReadsRecord = `${workspaceRoot}/${NATIVE_PRERENDER_REFUSED_READS_PATH}`;
        if (prerenderContent) {
          // Only this build's content endpoint writes it, never the Theme's
          // files: a record is read below as this prerender's.
          await sandbox.exec(`rm -f ${refusedReadsRecord}`, {
            timeout: 10_000,
            timeoutMs: 10_000,
          });
        }
        // The route manifest (design-route-manifest.md C1). First the
        // pre-pass: the workspace's own generator on a temporary copy,
        // writing outside the workspace. Then the runtime build below runs
        // that generator for real, started with the hook that records it.
        const startRoutes = plansRouteManifestCapture(
          prepared.workspaceFiles,
          workspaceRoot,
        )
          ? await beginStartRouteManifestCapture(sandboxSession, {
              root: workspaceRoot,
              timeoutMs: this.deadlineOf(startTime).bound(this.maxDurationMs),
              build: "managed",
              addLog,
            })
          : null;
        const captureRoutes = startRoutes !== null;
        publicFilesMarked =
          binaryFiles.length > 0 &&
          (await markPublicFiles(sandboxSession, workspaceRoot));
        const startExecResult = await sandbox.exec(
          `${toolchain.root}/node_modules/.bin/vite build --config ${workspaceRoot}/vite.config.ts`,
          {
            timeout: this.deadlineOf(startTime).bound(this.maxDurationMs),
            timeoutMs: this.deadlineOf(startTime).bound(this.maxDurationMs),
            // The working directory is stated, not inherited: the hook is
            // named by absolute path, and the generator resolves its own
            // temp directory against it.
            ...(captureRoutes ? { cwd: workspaceRoot } : {}),
            env: {
              NODE_ENV: "production",
              MORPH_THEME_BUILD_TARGET: "runtime",
              NODE_OPTIONS: [
                "--unhandled-rejections=strict",
                ...(captureRoutes
                  ? [routeManifestNodeOption(workspaceRoot)]
                  : []),
                ...(publicFilesMarked ? [BUILD_PUBLIC_FILES_NODE_OPTION] : []),
              ].join(" "),
            },
          },
        );
        if (startExecResult.stdout) addLog("info", startExecResult.stdout);
        const startSuccess =
          startExecResult.success ?? startExecResult.exitCode === 0;
        const errorMsg = startSuccess
          ? ""
          : startExecResult.stderr ||
            startExecResult.stdout ||
            "TanStack Start build exited with non-zero status code";
        // A read the content endpoint refused (theme-prerender-content.ts)
        // fails the build, named, whether the build failed on it ("Failed to
        // fetch <page>") or the Theme caught it and prerendered defaults.
        // Only a build that prerendered has that endpoint, so only its record
        // is read; on a refused read nothing past this point runs, and no
        // artifact is read or returned.
        const refused = prerenderContent
          ? platformPrerenderFailure(
              errorMsg,
              await readPlatformPrerenderRecord(
                sandboxSession,
                refusedReadsRecord,
              ),
            )
          : undefined;
        if (!startSuccess || refused) {
          if (refused) addLog("error", refused.message);
          return {
            success: false,
            errorMessage: refused?.message ?? errorMsg,
            diagnosticsJson: {
              stage: "sandbox-start-compiler",
              errors: [
                refused
                  ? {
                      severity: "error",
                      message: refused.message,
                      code: refused.code,
                    }
                  : { severity: "error", message: errorMsg },
              ],
              ...(refused ? { refusedReads: refused.refusedReads } : {}),
            },
            logs,
            durationMs: Date.now() - startTime,
          };
        }
        if (startRoutes) {
          // Judged against the files this build laid out, with Core's own
          // config and version.
          const settled = await startRoutes.settle(
            workspaceRouteSource(prepared.workspaceFiles, workspaceRoot),
          );
          if (settled.unstable !== undefined) {
            return routeManifestUnstableResult(settled.unstable, {
              logs,
              startTime,
            });
          }
          routeManifest = settled.routeManifest;
        }
      }

      addLog(
        "info",
        "Executing Vite build inside Cloudflare Sandbox container...",
      );

      // Execute build inside container with exact pinned Vite binary and timeout guard
      const execResult = await sandbox.exec(
        `${toolchain.root}/node_modules/.bin/vite build --config ${workspaceRoot}/vite.config.ts`,
        {
          timeout: this.deadlineOf(startTime).bound(this.maxDurationMs),
          timeoutMs: this.deadlineOf(startTime).bound(this.maxDurationMs),
          // Zero Morph server secrets passed into container
          env: {
            NODE_ENV: "production",
            MORPH_THEME_BUILD_TARGET: "preview",
            ...(publicFilesMarked
              ? { NODE_OPTIONS: BUILD_PUBLIC_FILES_NODE_OPTION }
              : {}),
          },
        },
      );
      const unreadFiles = publicFilesMarked
        ? await readUnreadFiles(sandboxSession, workspaceRoot)
        : new Set<string>();

      if (execResult.stdout) {
        addLog("info", execResult.stdout);
      }

      const isSuccess = execResult.success ?? execResult.exitCode === 0;
      if (!isSuccess) {
        const errorMsg =
          execResult.stderr ||
          execResult.stdout ||
          "Vite build exited with non-zero status code";
        addLog("error", errorMsg);

        const diagnostic: ThemeBuildDiagnostic = {
          severity: "error",
          message: errorMsg,
        };

        return {
          success: false,
          errorMessage: errorMsg,
          diagnosticsJson: {
            stage: "sandbox-compiler",
            errors: [diagnostic],
          },
          logs,
          durationMs: Date.now() - startTime,
        };
      }

      // The dist output as a listing: each file's size and sha256 taken in
      // the container, where the build wrote it. No file is read here.
      const distDir = `${workspaceRoot}/dist`;
      const findResult = await sandbox.exec(sandboxListingCommand(distDir), {
        timeout: OUTPUT_LISTING_TIMEOUT_MS,
        timeoutMs: OUTPUT_LISTING_TIMEOUT_MS,
      });

      const isFindSuccess = findResult.success ?? findResult.exitCode === 0;
      if (!isFindSuccess) {
        const errorMsg =
          findResult.stderr ||
          findResult.stdout ||
          "Failed to scan /workspace/dist output directory";
        addLog("error", errorMsg);
        return {
          success: false,
          errorMessage: `DIST_SCAN_FAILED: ${errorMsg}`,
          diagnosticsJson: {
            stage: "output-collection",
            errors: [{ severity: "error", message: errorMsg }],
          },
          logs,
          durationMs: Date.now() - startTime,
        };
      }

      let listed: ReturnType<typeof parseSandboxListing>;
      try {
        listed = parseSandboxListing(findResult.stdout || "", distDir);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        addLog("error", msg);
        return {
          success: false,
          errorMessage: msg,
          diagnosticsJson: {
            stage: "output-collection",
            errors: [{ severity: "error", message: msg }],
          },
          logs,
          durationMs: Date.now() - startTime,
        };
      }

      if (listed.length === 0) {
        const msg =
          "DIST_NOT_FOUND: Vite build did not produce any output files in /workspace/dist";
        addLog("error", msg);
        return {
          success: false,
          errorMessage: msg,
          diagnosticsJson: {
            stage: "output-collection",
            errors: [{ severity: "error", message: msg }],
          },
          logs,
          durationMs: Date.now() - startTime,
        };
      }

      // PREFLIGHT GUARD: file count, each file's size and their sum, from
      // the listing alone, before any body is read.
      const limitExceeded = outputLimitExceeded(
        listed,
        {
          maxOutputFiles: this.maxOutputFiles,
          maxOutputSizeBytes: this.maxOutputSizeBytes,
          maxOutputFileBytes: this.maxOutputFileBytes,
        },
        // A copy of a binary input (public/) is not the output's to pay for.
        binaryFiles,
      );
      if (limitExceeded) {
        addLog("error", limitExceeded);
        return {
          success: false,
          errorMessage: limitExceeded,
          diagnosticsJson: {
            stage: "output-limits",
            errors: [{ severity: "error", message: limitExceeded }],
          },
          logs,
          durationMs: Date.now() - startTime,
        };
      }

      // Each artifact is the listed file: read from the container only when
      // the store asks, and held there to the listing's size and sha256.
      // Small files come several to a call (`outputReader`).
      const readOutput = outputReader(sandboxSession, distDir, listed);
      const metadata = themeFramework(input.framework).build.manifestMetadata(
        routeRegistry ?? null,
      );
      const outputMime = rasterOutputMime(input.binaryFiles, getMimeType);
      const artifacts = withPublicCopies(
        listed.map((file) => ({
          path: file.path,
          mimeType: outputMime(file.path, file.sha256),
          size: file.size,
          sha256: file.sha256,
          read: () => readOutput(file.path),
        })),
        {
          unread: unreadFiles,
          outputPath: (artifact) => `dist/${artifact.path}`,
          copyDirectories: publicCopyDirectories(metadata),
          binaryFiles,
        },
      );

      themeFramework(input.framework).build.verifyArtifact({
        artifactPaths: new Set(artifacts.map((artifact) => artifact.path)),
        routeRegistry: routeRegistry ?? null,
        contentSnapshot: input.contentSnapshot,
      });

      const cssChunks = artifacts
        .filter((a) => a.mimeType === "text/css")
        .map((a) => a.path);
      const jsChunks = artifacts
        .filter((a) => a.mimeType === "application/javascript")
        .map((a) => a.path);

      const manifest: ThemeBuildArtifactManifest = {
        entry: input.entry,
        artifactEntry: themeFramework(input.framework).build.artifactEntry(
          routeRegistry ?? null,
        ),
        filesCount: input.files.length,
        inputHash: input.inputHash,
        bundleFiles: artifacts.map((a) => ({
          path: a.path,
          sizeBytes: a.size,
          mimeType: a.mimeType,
        })),
        cssChunks,
        jsChunks,
        metadata,
      };

      addLog(
        "info",
        `Cloudflare Sandbox build completed with ${artifacts.length} dist files.`,
      );

      return keepUntilReleased({
        success: true,
        artifacts,
        manifestJson: manifest,
        diagnosticsJson: { warnings: [] },
        logs,
        durationMs: Date.now() - startTime,
        routeManifest,
        // Content reaches a platform build only as the frozen prerender
        // content; without it the build never held any.
        contentDependency: prerenderContent ? "dependent" : "independent",
      });
    } catch (err) {
      const errMessage = err instanceof Error ? err.message : String(err);
      addLog("error", `Sandbox build error: ${errMessage}`);

      // Ensure timeout destroys container process immediately
      if (sandbox && errMessage.includes("TIMEOUT") && sandbox.killProcess) {
        try {
          await sandbox.killProcess();
        } catch {}
      }

      return {
        success: false,
        errorMessage: errMessage,
        diagnosticsJson: {
          stage: "sandbox-runtime",
          errors: [{ severity: "error", message: errMessage }],
        },
        logs,
        durationMs: Date.now() - startTime,
      };
    } finally {
      // Nothing may still be reading a container that is destroyed.
      archive?.abandon();
      await archive?.settled;
      // Unless a successful result now owns the session (destroyed by its
      // `release`), it ends here.
      if (sandbox && !handedOver) await destroySession(sandbox);
    }
  }

  /**
   * A native Start build in the container: the project's own configuration,
   * through Morph's wrapper (import guard, and the frozen content for
   * prerendering), with the toolchain the build records — `/workspace/node_modules`
   * is linked to it for this build — and no Morph environment beyond what Vite
   * needs. The result is the shared native one (`nativeBuildResult`).
   */
  private async runNativeBuild(
    input: ThemeBuildRunnerInput,
    context: {
      toolchain: ThemeToolchain;
      dependencyInstall: ThemeDependencyInstall | null;
      externalHosts: boolean;
      sandbox: CloudflareSandboxSession;
      dependencyMs: number;
      binaries: SandboxBuildBinaries;
      loadBinary: ThemeWorkspaceBinaryLoader | undefined;
      binaryFiles: ReadonlyArray<Readonly<ThemeBuildBinaryFile>>;
      addLog: (level: "info" | "warn" | "error", message: string) => void;
      logs: ThemeBuildRunnerLog[];
      startTime: number;
    },
  ): Promise<ThemeBuildRunnerResult> {
    const native = themeFramework(input.framework, this.frameworks).build
      .native;
    let passes = 0;
    return runNativeBuildPasses({
      input,
      routeRegistry: native.routeRegistry(input.files),
      addLog: context.addLog,
      pass: async (prerenderContent) => {
        // A later pass starts from an empty workspace: nothing the earlier
        // one wrote, its record of refused reads included, may remain. The
        // toolchain link is this build's and stays.
        if (passes++ > 0) {
          const cleared = await context.sandbox.exec(
            `find ${NATIVE_WORKSPACE_ROOT} -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} +`,
            { timeout: 30_000, timeoutMs: 30_000 },
          );
          if (!(cleared.success ?? cleared.exitCode === 0)) {
            context.addLog(
              "error",
              "Could not clear the workspace for the next pass.",
            );
            return {
              success: false,
              errorMessage: `WORKSPACE_RESET_FAILED: ${cleared.stderr || cleared.stdout || "could not clear the workspace"}`,
              diagnosticsJson: { stage: "native-workspace" },
              logs: context.logs,
              durationMs: Date.now() - context.startTime,
            };
          }
        }
        return this.runNativeBuildPass(input, context, prerenderContent);
      },
    });
  }

  /** One native build in the workspace, with what its prerender may read. */
  private async runNativeBuildPass(
    input: ThemeBuildRunnerInput,
    context: {
      toolchain: ThemeToolchain;
      dependencyInstall: ThemeDependencyInstall | null;
      externalHosts: boolean;
      sandbox: CloudflareSandboxSession;
      dependencyMs: number;
      binaries: SandboxBuildBinaries;
      loadBinary: ThemeWorkspaceBinaryLoader | undefined;
      binaryFiles: ReadonlyArray<Readonly<ThemeBuildBinaryFile>>;
      addLog: (level: "info" | "warn" | "error", message: string) => void;
      logs: ThemeBuildRunnerLog[];
      startTime: number;
    },
    prerenderContent: NativePrerenderContent,
  ): Promise<ThemeBuildRunnerResult> {
    const { sandbox, loadBinary, binaryFiles, addLog, logs, startTime } =
      context;
    const root = NATIVE_WORKSPACE_ROOT;
    const fail = (stage: string, msg: string): ThemeBuildRunnerResult => {
      addLog("error", msg);
      return {
        success: false,
        errorMessage: msg,
        diagnosticsJson: {
          stage,
          errors: [{ severity: "error", message: msg }],
        },
        logs,
        durationMs: Date.now() - startTime,
      };
    };

    const framework = themeFramework(input.framework, this.frameworks);
    const native = framework.build.native;
    const routeRegistry = native.routeRegistry(input.files);
    // This pass's own: records the build leaves are accepted only with it.
    const nonce = passNonce();
    const externalAssets = input.externalAssets ?? [];
    const externalAssetBlobs = [
      ...new Map(
        externalAssets.map((asset) => [
          asset.digest,
          { digest: asset.digest, sizeBytes: asset.sizeBytes },
        ]),
      ).values(),
    ];
    const plan = native.plan(input.files, {
      // A Theme that installs its own packages may import what its lockfile
      // installs; one linked to the toolchain, what the platform approved.
      allowedPackages: native.allowedPackages(
        context.dependencyInstall
          ? context.dependencyInstall.packageNames
          : this.approvedDependencies,
        context.toolchain,
      ),
      prerenderContent,
      nonce,
      toolchain: context.toolchain,
      ...(context.externalHosts
        ? { externalGateway: EXTERNAL_HOST_GATEWAY }
        : {}),
      ...(externalAssets.length > 0
        ? {
            externalAssets: {
              manifestFile: EXTERNAL_ASSET_MANIFEST_PATH,
              blobsDir: EXTERNAL_ASSET_BLOBS_DIR,
            },
          }
        : {}),
    });
    if (!plan.ok) return fail("native-plan", plan.message);
    const planWarnings = plan.warnings ?? [];
    for (const warning of planWarnings) addLog("warn", warning.message);
    const [command, ...args] = plan.command;
    // The command is a binary of the recorded toolchain, never a path the
    // plan names; Vite's own log level is the runner's.
    // ...or, for a Theme that installs its own packages, of that installed
    // set, whose copy of the framework Core proved to be the toolchain's
    // version before the install (theme-dependency-install.ts).
    const binRoot = context.dependencyInstall?.root ?? context.toolchain.root;
    const commandLine =
      command === "vite"
        ? `${binRoot}/node_modules/.bin/vite ${args.join(" ")} --logLevel error`
        : command === "astro"
          ? `${binRoot}/node_modules/.bin/astro ${args.join(" ")}`
          : null;
    if (!commandLine) {
      return fail("native-plan", `NATIVE_COMMAND: unexpected "${command}".`);
    }

    const workspaceStart = Date.now();
    await layOutBuildWorkspace(
      sandbox,
      [
        ...plan.workspaceFiles.map((file) => ({
          path: `${root}/${file.path}`,
          content: file.content,
        })),
        ...binaryFiles.map((file) => ({
          path: `${root}/${file.path}`,
          binary: { digest: file.digest, sizeBytes: file.sizeBytes },
        })),
        ...(input.textBlobFiles ?? []).map((file) => ({
          path: `${root}/${file.path}`,
          binary: { digest: file.digest, sizeBytes: file.sizeBytes },
        })),
        ...(externalAssets.length > 0
          ? [
              ...externalAssetBlobs.map((asset) => ({
                path: `${root}/${EXTERNAL_ASSET_BLOBS_DIR}/${asset.digest}`,
                binary: { digest: asset.digest, sizeBytes: asset.sizeBytes },
              })),
              {
                path: `${root}/${EXTERNAL_ASSET_MANIFEST_PATH}`,
                content: serializeOfflineExternalAssetsManifest(
                  nonce,
                  externalAssets,
                ),
              },
              {
                path: `${root}/${EXTERNAL_ASSET_PRELOAD_PATH}`,
                content: externalAssetPreloadSource({
                  workspaceRoot: root,
                  nonce,
                }),
              },
            ]
          : []),
      ],
      context.binaries,
      loadBinary,
    );

    const publicFilesMarked =
      binaryFiles.length > 0 && (await markPublicFiles(sandbox, root));
    const workspaceMs = Date.now() - workspaceStart;
    // The Theme's own root lifecycle scripts, in the workspace just laid out
    // (each pass lays it out again, so each pass runs them).
    if (context.dependencyInstall) {
      const scripts = await runThemeRootInstallScripts(
        sandbox,
        context.dependencyInstall,
        { assetPhase: plan.prebuildSteps?.length ? undefined : "prebuild", cwd: root, addLog, deadline: this.deadlineOf(startTime) },
      );
      if (!scripts.ok) return fail("theme-dependencies", scripts.message);
    }

    // The route manifest of a native build (design-route-manifest.md):
    // - Astro: its plan lays out the capture, and the build's own
    //   `astro:routes:resolved` hook records it.
    // - TanStack Start: its plan lays out the generator hook and pre-pass,
    //   and the build's own `@tanstack/router-generator` run records it.
    // No record of an earlier run can be read as this pass's.
    const plannedCapture = plannedRouteManifestCapture(
      plan.workspaceFiles.map((file) => ({ path: `${root}/${file.path}` })),
      root,
    );
    const captureRoutes =
      plannedCapture === framework.id ? plannedCapture : null;
    const routeRecord = `${root}/${ROUTE_MANIFEST_RECORD_PATH}`;
    let routeRecordCleared = false;
    if (captureRoutes === "astro") {
      try {
        const cleared = await sandbox.exec(`rm -f ${routeRecord}`, {
          timeout: 10_000,
          timeoutMs: 10_000,
        });
        routeRecordCleared = cleared.success ?? cleared.exitCode === 0;
      } catch {
        routeRecordCleared = false;
      }
    }
    // The managed lane's own steps, with the native rule for two records
    // that differ: the Theme's config is not the pre-pass's to know.
    const startRoutes =
      captureRoutes === "tanstack-start"
        ? await beginStartRouteManifestCapture(sandbox, {
            root,
            timeoutMs: this.deadlineOf(startTime).bound(this.maxDurationMs),
            build: "native",
            addLog,
          })
        : null;

    addLog(
      "info",
      `Executing native ${framework.id} build in Sandbox: ${command} ${args.join(" ")}`,
    );
    const compileStart = Date.now();
    // Run the checked steps only inside the installed workspace, with the
    // same deadline, credential-free environment and offline asset replay.
    if (plan.prebuildSteps?.length) {
      const configAt = args.indexOf("--config");
      const prebuilt = await runContainerAstroPrebuild(
        sandbox,
        root,
        plan.prebuildSteps,
        {
          binRoot,
          configPath: args[configAt + 1]!,
          env: {
            NODE_ENV: "production",
            ...QUIET_CLOUDFLARE_TOOLS_ENV,
            ...plan.env,
            NODE_OPTIONS: [
              "--unhandled-rejections=strict",
              plan.env.NODE_OPTIONS,
              ...(externalAssets.length > 0
                ? [`--import ./${EXTERNAL_ASSET_PRELOAD_PATH}`]
                : []),
            ]
              .filter(Boolean)
              .join(" "),
          },
        },
        () => this.deadlineOf(startTime).bound(this.maxDurationMs),
      );
      if (!prebuilt.ok) {
        return fail(
          "native-prebuild",
          `NATIVE_PREBUILD_FAILED: scripts.prebuild step ${prebuilt.reason}`,
        );
      }
      // A sync resolves the routes too: only the build's own record counts.
      if (captureRoutes === "astro" && plan.prebuildSteps.some((step) => step.kind === "sync" || step.kind === "check")) {
        const cleared = await sandbox.exec(`rm -f ${routeRecord}`, {
          timeout: 10_000,
          timeoutMs: 10_000,
        });
        routeRecordCleared = cleared.success ?? cleared.exitCode === 0;
      }
    }
    let buildCommand = commandLine;
    if (plan.assetScript) {
      if (!context.dependencyInstall?.packageNames.includes("tsx") ||
          !/^scripts\/[\w-]+\.[cm]?[jt]sx?$/.test(plan.assetScript)) {
        return fail("native-plan", "NATIVE_COMMAND: missing locked tsx or invalid asset script.");
      }
      if (!externalAssets.length) {
        return fail("external-assets", "EXTERNAL_ASSET_APPROVAL_REQUIRED: confirm the build script's font assets before building.");
      }
      buildCommand = `${binRoot}/node_modules/.bin/tsx '${plan.assetScript}' && ${commandLine}`;
    }
    const ranAuthorStep = (step: string, durationMs: number) => {
      addLog("info", `Ran "${step}" from the build script in ${durationMs} ms.`);
      console.info("[build-author-step]", JSON.stringify({ step, durationMs }));
    };
    if (plan.authorSteps) {
      const before = await runContainerAuthorSteps(sandbox, root, plan.authorSteps.before, binRoot,
        () => this.deadlineOf(startTime).bound(this.maxDurationMs), ranAuthorStep);
      if (!before.ok) return fail("native-prebuild", "NATIVE_COMMAND: " + before.reason);
    }
    const siteSecrets =
      (context.externalHosts &&
        (await this.siteSecrets?.(input.storefrontId).catch(() => {
          addLog("warn", "The site's secrets could not be read; its pages are built without them.");
          return null;
        }))) ||
      {};
    let built = await sandbox.exec(buildCommand, {
      cwd: root,
      timeout: this.deadlineOf(startTime).bound(this.maxDurationMs),
      timeoutMs: this.deadlineOf(startTime).bound(this.maxDurationMs),
      // Zero Morph server secrets: only what the build itself needs, and
      // what stands for the site's own.
      env: {
        ...siteSecrets,
        ...(Object.keys(siteSecrets).length > 0
          ? { [SITE_SECRET_PLACEHOLDERS_ENV]: JSON.stringify(siteSecrets) }
          : {}),
        NODE_ENV: "production",
        ...QUIET_CLOUDFLARE_TOOLS_ENV,
        ...plan.env,
        // The plan's options (its module hook) and this runner's own.
        NODE_OPTIONS: [
          "--unhandled-rejections=strict",
          plan.env.NODE_OPTIONS,
          ...(externalAssets.length > 0
            ? [`--import ./${EXTERNAL_ASSET_PRELOAD_PATH}`]
            : []),
          ...(startRoutes ? [routeManifestNodeOption(root)] : []),
          ...(publicFilesMarked ? [BUILD_PUBLIC_FILES_NODE_OPTION] : []),
        ]
          .filter(Boolean)
          .join(" "),
      },
    });
    if ((built.success ?? built.exitCode === 0) && plan.authorSteps) {
      const { after: steps } = plan.authorSteps;
      const after = steps.length === 0 ? { ok: true as const } : await withAuthorSiteOutput(
        async (command) => {
          const timeout = this.deadlineOf(startTime).bound(60_000);
          const done = await sandbox.exec(command, { cwd: root, timeout, timeoutMs: timeout });
          return { ok: done.success ?? done.exitCode === 0, stdout: done.stdout };
        },
        () => runContainerAuthorSteps(sandbox, root, steps, binRoot,
          () => this.deadlineOf(startTime).bound(this.maxDurationMs), ranAuthorStep),
      );
      if (!after.ok) return fail("native-postbuild", "NATIVE_COMMAND: " + after.reason);
    }
    if ((built.success ?? built.exitCode === 0) && plan.pagesFunctionsCompile) {
      addLog("info", "Compiling Cloudflare Pages Functions with platform Wrangler in Sandbox.");
      const wranglerArgs = plan.pagesFunctionsCompile.args
        .map((arg) => `'${arg.replace(/'/g, "'\\''")}'`)
        .join(" ");
      const pagesCmd = `mkdir -p .morph && ${SANDBOX_PLATFORM_WRANGLER_BIN} ${wranglerArgs}`;
      const pagesBuilt = await sandbox.exec(pagesCmd, {
        cwd: root,
        timeout: this.deadlineOf(startTime).bound(this.maxDurationMs),
        timeoutMs: this.deadlineOf(startTime).bound(this.maxDurationMs),
        env: {
          CI: "true",
          ...QUIET_CLOUDFLARE_TOOLS_ENV,
        },
      });
      if (pagesBuilt.stdout) addLog("info", pagesBuilt.stdout);
      if (!(pagesBuilt.success ?? pagesBuilt.exitCode === 0)) {
        built = pagesBuilt;
      }
    }
    const unreadFiles = publicFilesMarked
      ? await readUnreadFiles(sandbox, root)
      : new Set<string>();
    console.info(JSON.stringify({
      scope: "storefront.theme.workspace.timings", buildId: input.buildId,
      dependencyMs: context.dependencyMs, workspaceMs, compileMs: Date.now() - compileStart,
      publicFilesMarked, unreadFiles: unreadFiles.size,
    }));
    if (built.stdout) addLog("info", built.stdout);
    if (!(built.success ?? built.exitCode === 0)) {
      const buildFailure = {
        stage: "sandbox-native-compiler",
        message: nativeBuildFailureMessage(
          built.stderr ||
            built.stdout ||
            `${command} build exited with a non-zero status`,
        ),
      };
      // A framework whose prerender stops the build on a refused read says so
      // in its records: read that one record (bounded), not the workspace.
      const records = new Map<string, Uint8Array>();
      if (native.failedBuildCause) {
        // The framework names the records its cause reads; by default the
        // prerender's refused reads, the only one there was.
        for (const recordPath of native.failedBuildRecordPaths ?? [
          NATIVE_PRERENDER_REFUSED_READS_PATH,
        ]) {
          const record = await readFailedBuildRecord(
            sandbox,
            `${root}/${recordPath}`,
          );
          if (record) records.set(recordPath, record);
        }
      }
      return await nativeBuildResult({
        input,
        outputs: records,
        routeRegistry,
        limits: {
          maxOutputFiles: this.maxOutputFiles,
          maxOutputSizeBytes: this.maxOutputSizeBytes,
          maxOutputFileBytes: this.maxOutputFileBytes,
        },
        mimeType: getMimeType,
        isText: isTextMimeType,
        logs,
        addLog,
        startTime,
        nonce,
        frameworks: this.frameworks,
        warnings: planWarnings,
        buildFailure,
      });
    }

    // Everything the build left in the workspace but the toolchain, as a
    // listing: each file's size and sha256 taken in the container, bounded
    // before any body is read. The checks then read what they scan, one file
    // at a time, and the artifact's files are read when they are stored.
    const budget = {
      maxFiles:
        this.maxSourceFiles +
        binaryFiles.length +
        (input.textBlobFiles?.length ?? 0) +
        (externalAssetBlobs.length > 0 ? externalAssetBlobs.length + 2 : 0) +
        2 * this.maxOutputFiles,
      maxBytes:
        this.maxSourceSizeBytes +
        binaryFiles.reduce((sum, file) => sum + file.sizeBytes, 0) +
        (input.textBlobFiles ?? []).reduce((sum, file) => sum + file.sizeBytes, 0) +
        externalAssetBlobs.reduce((sum, asset) => sum + asset.sizeBytes, 0) +
        (externalAssetBlobs.length > 0 ? 512 * 1024 : 0) +
        this.maxOutputSizeBytes,
    };
    let readListed: ((relative: string) => Promise<Uint8Array>) | null = null;
    const read = (relative: string) =>
      readListed?.(relative) ?? readSandboxFile(sandbox, `${root}/${relative}`);
    let listed: ThemeBuildOutputFile[];
    if (input.framework === "astro" && staticAstroConfig(input.files)) {
      try {
        listed = await listStaticFiles({
          ...budget,
          admittedInputs: binaryFiles,
          exclude: ROUTE_MANIFEST_RECORD_PATH,
          scan: async () => {
            const result = await sandbox.exec(
              `cd ${root} && node -e '${staticScan}' ${root}`,
              {
                timeout: OUTPUT_LISTING_TIMEOUT_MS,
                timeoutMs: OUTPUT_LISTING_TIMEOUT_MS,
              },
            );
            if (!(result.success ?? result.exitCode === 0))
              throw Error("workspace scan failed");
            return result.stdout || "";
          },
          read,
        });
      } catch (error) {
        const failure = staticCollectionFailure(error);
        return fail(failure.stage, failure.message);
      }
    } else {
      const answered = await sandbox.exec(
        sandboxListingCommand(root, `${root}/node_modules`),
        {
          timeout: OUTPUT_LISTING_TIMEOUT_MS,
          timeoutMs: OUTPUT_LISTING_TIMEOUT_MS,
        },
      );
      if (!(answered.success ?? answered.exitCode === 0)) {
        return fail(
          "output-collection",
          `DIST_SCAN_FAILED: ${answered.stderr || answered.stdout || "could not list the workspace"}`,
        );
      }
      let entries: ReturnType<typeof parseSandboxListing>;
      try {
        entries = parseSandboxListing(answered.stdout || "", root);
      } catch (error) {
        return fail(
          "output-collection",
          error instanceof Error ? error.message : String(error),
        );
      }
      // The route manifest record is shadow evidence, read only by its own
      // bounded read below: never build output, so it never counts toward
      // the limits and its read never fails the build. Only that one file:
      // the native build's own proof records beside it are collected.
      entries = entries.filter(
        (entry) => entry.path !== ROUTE_MANIFEST_RECORD_PATH,
      );
      // The budget holds the binary inputs once; the copy of each that the
      // build made into its output is not counted a second time.
      const over = workspaceBudgetExceeded(entries, budget, binaryFiles);
      if (over) {
        return fail(
          "output-limits",
          `LIMIT_EXCEEDED: The native build left ${over.files} files (${over.bytes} bytes) in the workspace.`,
        );
      }
      listed = entries.map((entry) => ({
        ...entry,
        read: () => read(entry.path),
      }));
    }
    // No file the build left may be larger than one read is allowed to be:
    // refused from the listing, before anything is read. Exact admitted binary
    // source inputs under `src/` (e.g., high-res images resized into smaller
    // outputs) are not build outputs; every output stays strictly bounded.
    const admittedSourceInputs = new Set(
      binaryFiles
        .filter((file) => file.path.startsWith("src/"))
        .map((file) => `${file.path}\0${file.sizeBytes}\0${file.digest}`),
    );
    const oversized = listed.find(
      (file) =>
        file.size > this.maxOutputFileBytes &&
        !admittedSourceInputs.has(`${file.path}\0${file.size}\0${file.sha256}`),
    );
    if (oversized) {
      return fail(
        "output-limits",
        `LIMIT_EXCEEDED: The native build left ${oversized.path} (${oversized.size} bytes) in the workspace, over the limit of ${this.maxOutputFileBytes} bytes for one file.`,
      );
    }
    readListed = sandboxCheckReader(packedReadSession(sandbox), {
      root,
      files: listed,
      packPath: `/tmp/morph-check-pack-${crypto.randomUUID()}`,
    });
    const checksStart = Date.now();
    const outputs = themeBuildOutputs(listed, {
      maxReadBytes: this.maxOutputFileBytes,
    });
    // Read by the bounded read, never from the outputs above, and judged
    // against the files this pass laid out, with Core's own framework version.
    // Shadow mode: a record Core does not accept is not stored, and the
    // build is what it was without one (except a Start build whose route
    // files changed between its two generator runs, which fails with
    // ROUTE_MANIFEST_UNSTABLE: `beginStartRouteManifestCapture`).
    // A native manifest is asserted by the Theme, whose own code runs in the
    // build that records it: safety rests on the consumer guards in
    // subdomain-mapping.ts and storefront-production.service.ts, not on the
    // judge.
    let routeManifest: ThemeBuildRouteManifest | null = null;
    if (captureRoutes === "astro") {
      let outcome: string;
      try {
        const judged = routeRecordCleared
          ? judgeRouteRecordRead(
              await readRouteManifestRecord(sandbox, routeRecord),
              [
                ...plan.workspaceFiles.map((file) => ({
                  path: file.path,
                  content: file.content,
                })),
                ...binaryFiles.map((file) => ({
                  path: file.path,
                  binary: true,
                })),
              ],
              "astro",
            )
          : null;
        if (judged?.status === "ok") {
          routeManifest = {
            json: judged.manifestJson,
            digest: judged.inputDigest,
          };
        }
        outcome =
          judged === null
            ? "ROUTE_MANIFEST_CLEAR_FAILED"
            : judged.status === "ok"
              ? "ok"
              : judged.status === "refused"
                ? judged.code
                : judged.reason;
      } catch {
        outcome = "ROUTE_MANIFEST_JUDGE_FAILED";
      }
      addLog(
        outcome === "ok" ? "info" : "warn",
        outcome === "ok"
          ? "Route manifest recorded for this build."
          : `Route manifest not stored for this build: ${outcome}`,
      );
    } else if (startRoutes) {
      const settled = await startRoutes.settle([
        ...plan.workspaceFiles.map((file) => ({
          path: file.path,
          content: file.content,
        })),
        ...binaryFiles.map((file) => ({ path: file.path, binary: true })),
      ]);
      if (settled.unstable !== undefined) {
        return routeManifestUnstableResult(settled.unstable, {
          logs,
          startTime,
        });
      }
      routeManifest = settled.routeManifest;
    }

    const result = await nativeBuildResult({
      input,
      outputs,
      routeRegistry,
      nonce,
      frameworks: this.frameworks,
      warnings: planWarnings,
      limits: {
        maxOutputFiles: this.maxOutputFiles,
        maxOutputSizeBytes: this.maxOutputSizeBytes,
        maxOutputFileBytes: this.maxOutputFileBytes,
      },
      mimeType: getMimeType,
      isText: isTextMimeType,
      logs,
      addLog,
      startTime,
    });
    console.info(JSON.stringify({
      scope: "storefront.theme.output-checks.timings", buildId: input.buildId,
      files: listed.length, checksMs: Date.now() - checksStart,
    }));
    if (!result.success) return result;
    // What is stored is every artifact, in order: those that are listed files
    // are read several to a call from here on (`outputReader`), each still
    // held to the listing's size and sha256 by whoever stores it.
    const listedByRead = new Map(listed.map((file) => [file.read, file]));
    const stored = result.artifacts.flatMap((artifact) => {
      const file = listedByRead.get(artifact.read);
      return file ? [file] : [];
    });
    const readStored = outputReader(sandbox, root, stored);
    const artifacts = withPublicCopies(result.artifacts, {
      unread: unreadFiles,
      outputPath: (artifact) => listedByRead.get(artifact.read)?.path,
      copyDirectories: publicCopyDirectories(result.manifestJson.metadata),
      binaryFiles,
    }).map((artifact) => {
      const file = listedByRead.get(artifact.read);
      return file ? { ...artifact, read: () => readStored(file.path) } : artifact;
    });
    // Only a build that succeeded carries its route manifest.
    return {
      ...result,
      artifacts,
      ...(routeManifest ? { routeManifest } : {}),
    };
  }
}

/**
 * A build's record at `fullPath`: `undefined` when there is none,
 * `PRERENDER_RECORD_UNREADABLE` when it is larger than
 * `MAX_PRERENDER_RECORD_BYTES` — its size is checked before its body is
 * read. A failed body read throws.
 */
// A build can also hold revision metadata and compiler output. Limit the
// input window separately from the two 3 MiB packs being transferred.
// A file over the window is loaded alone by the workspace scheduler.
const BUILD_BINARY_WINDOW = {
  binaryByteBudget: 4 * 1024 * 1024,
  maxBinaryConcurrency: 4,
};

/** Writes a pass's workspace; the container copies the binaries it holds. */
async function layOutBuildWorkspace(
  sandbox: CloudflareSandboxSession,
  files: readonly ThemeWorkspacePlanFile[],
  binaries: SandboxBuildBinaries,
  loadBinary: ThemeWorkspaceBinaryLoader | undefined,
): Promise<void> {
  const placed = await binaries.place(files.filter(isBinaryWorkspaceFile));
  await materializeThemeSandboxWorkspace(
    {
      writeFile: (filePath, content) =>
        writeSandboxWorkspaceFile(sandbox, filePath, content),
      mkdir: async (dirPath, options) => {
        await sandbox.mkdir(dirPath, options);
      },
      openBulk: () => workspaceBulkWriter(sandbox),
    },
    placed ? files.filter((file) => !isBinaryWorkspaceFile(file)) : files,
    { loadBinary, ...BUILD_BINARY_WINDOW },
  );
}

/** Where a workspace's packs and parts wait: this layout's own, outside it. */
function workspaceBulkWriter(sandbox: CloudflareSandboxSession) {
  return sandboxBulkWriter(sandbox, {
    flushConcurrency: 2,
    partsDirectory: `/tmp/morph-workspace-parts-${crypto.randomUUID()}`,
  });
}

/**
 * Reads a build's listed files out of the container, small ones several to
 * a call (`sandboxPackedReader`): a call per file, beside a put per file,
 * is all the requests one invocation may make for the largest build.
 */
function outputReader(
  sandbox: CloudflareSandboxSession,
  root: string,
  files: readonly SandboxListedFile[],
): (path: string) => Promise<Uint8Array> {
  return sandboxPackedReader(packedReadSession(sandbox), {
    root,
    files,
    overlapPacks: true,
    packPath: `/tmp/morph-output-pack-${crypto.randomUUID()}`,
  });
}

function packedReadSession(
  sandbox: CloudflareSandboxSession,
): SandboxPackedReadSession {
  return {
    exec: (command) =>
      sandbox.exec(command, {
        timeout: OUTPUT_LISTING_TIMEOUT_MS,
        timeoutMs: OUTPUT_LISTING_TIMEOUT_MS,
      }),
    readBytes: (fullPath) => readSandboxFile(sandbox, fullPath),
  };
}

/** One file of the container, as its bytes exactly as they lie there. */
export async function readSandboxFile(
  sandbox: CloudflareSandboxSession,
  fullPath: string,
): Promise<Uint8Array> {
  const read = await sandbox.readFile(fullPath, { encoding: "none" });
  const raw =
    read && typeof read === "object" && "content" in read ? read.content : read;
  return fileContentToUint8Array(raw);
}

async function readBuildRecord(
  sandbox: CloudflareSandboxSession,
  fullPath: string,
): Promise<Uint8Array | typeof PRERENDER_RECORD_UNREADABLE | undefined> {
  const sized = await sandbox.exec(`stat -c %s ${fullPath}`, {
    timeout: 10_000,
    timeoutMs: 10_000,
  });
  const size = Number.parseInt((sized.stdout ?? "").trim(), 10);
  if (!(sized.success ?? sized.exitCode === 0) || !Number.isInteger(size)) {
    return undefined;
  }
  if (size > MAX_PRERENDER_RECORD_BYTES) return PRERENDER_RECORD_UNREADABLE;
  const read = await sandbox.readFile(fullPath, { encoding: "none" });
  const raw =
    read && typeof read === "object" && "content" in read ? read.content : read;
  return fileContentToUint8Array(raw);
}

/** What a Start build's two generator runs came to. */
type StartRouteManifestOutcome =
  /** The build fails with this `ROUTE_MANIFEST_UNSTABLE` message, already logged. */
  | Readonly<{ unstable: string }>
  /** The build stands; `null` when no manifest is stored (the log says why). */
  | Readonly<{
      unstable?: undefined;
      routeManifest: ThemeBuildRouteManifest | null;
    }>;

/** The log's fixed codes for two native records that differ and fail no build. */
const NATIVE_ROUTE_RECORDS_DIFFER = {
  config: "ROUTE_MANIFEST_NATIVE_CONFIG_DIFFERS",
  generator: "ROUTE_MANIFEST_NATIVE_GENERATOR_DIFFERS",
  routes: "ROUTE_MANIFEST_NATIVE_ROUTES_DIFFER",
  uncomparable: "ROUTE_MANIFEST_NATIVE_RECORD_UNCOMPARABLE",
} as const;

/**
 * The route manifest of a Start build (design-route-manifest.md C1), for the
 * managed lane and the native one alike: every step but the build itself.
 *
 * Called before the build, it clears both records, so none of an earlier run
 * can be read as this build's, and runs the pre-pass: the workspace's own
 * generator on a temporary copy, writing outside the workspace. The caller
 * then runs its build with `routeManifestNodeOption(root)`, and calls
 * `settle` with the files it laid out, by workspace-relative path.
 *
 * Reading evidence is not building: a step the sandbox could not do is named
 * by a fixed code, the build goes on, and nothing is stored. Only a confirmed
 * disagreement of two records read whole fails a build:
 *
 * - `managed`: any difference. Both runs are the same generator on the same
 *   files under Core's own config, so differing bytes mean the routes this
 *   artifact was built from are not the ones a manifest would name.
 * - `native`: only route files that changed between the runs, which the two
 *   records prove by declaring the same config and generator and another
 *   digest of the files under it. The build runs under the Theme's own
 *   config (`tanstackStart({ router })`, `tsr.config.json`, `srcDirectory`)
 *   and the pre-pass under the managed one, so any other difference is no
 *   fault of the build's: it is not stored, by code.
 *
 * A manifest is stored only when both records agree and Core's judge, with
 * its own config and version, accepts the build's.
 */
async function beginStartRouteManifestCapture(
  sandbox: CloudflareSandboxSession,
  options: Readonly<{
    root: string;
    /** The pre-pass's time limit: the build's own. */
    timeoutMs: number;
    build: "managed" | "native";
    addLog: (level: "info" | "warn" | "error", message: string) => void;
  }>,
): Promise<{
  settle(files: readonly RouteSourceFile[]): Promise<StartRouteManifestOutcome>;
}> {
  const { root, addLog } = options;
  const routeRecord = `${root}/${ROUTE_MANIFEST_RECORD_PATH}`;
  const prepassRecord = `/tmp/morph-route-manifest-${passNonce()}.json`;
  let prepassRead: RouteRecordRead = { kind: "absent" };
  let prepassCode: string | null = null;
  let clearFailed = false;
  try {
    const cleared = await sandbox.exec(`rm -f ${routeRecord} ${prepassRecord}`, {
      timeout: 10_000,
      timeoutMs: 10_000,
    });
    clearFailed = !(cleared.success ?? cleared.exitCode === 0);
  } catch {
    clearFailed = true;
  }
  try {
    const prepass = await sandbox.exec(
      routeManifestPrepassCommand(root, prepassRecord),
      {
        cwd: root,
        timeout: options.timeoutMs,
        timeoutMs: options.timeoutMs,
        env: { NODE_ENV: "production" },
      },
    );
    if (prepass.success ?? prepass.exitCode === 0) {
      prepassRead = await readRouteManifestRecord(sandbox, prepassRecord);
      prepassCode = routeEvidenceCode("PREPASS", prepassRead);
    } else {
      // It ran and refused the source, or failed on it.
      prepassCode = "ROUTE_MANIFEST_PREPASS_REFUSED";
    }
  } catch {
    // The sandbox could not run it at all.
    prepassCode = "ROUTE_MANIFEST_PREPASS_FAILED";
  }

  const settle = async (
    files: readonly RouteSourceFile[],
  ): Promise<StartRouteManifestOutcome> => {
    const recordedRead: RouteRecordRead = clearFailed
      ? { kind: "absent" }
      : await readRouteManifestRecord(sandbox, routeRecord);
    /** Two native records that differ without failing the build, by code. */
    let differs: string | null = null;
    if (
      prepassRead.kind === "text" &&
      recordedRead.kind === "text" &&
      recordedRead.text !== prepassRead.text
    ) {
      const sizes = `a manifest of ${prepassRead.text.length} characters before, one of ${recordedRead.text.length} in the build`;
      let message: string | null = null;
      if (options.build === "managed") {
        message = `${ROUTE_MANIFEST_UNSTABLE}: The route generator gave different routes in the build than in the pass before it (${sizes}). Build again; if it repeats, a route file or the route config changes while the build runs.`;
      } else {
        const difference = startRouteRecordDifference(
          prepassRead.text,
          recordedRead.text,
        );
        if (difference === "inputs") {
          message = `${ROUTE_MANIFEST_UNSTABLE}: The route files the build's route generator read are not the ones read in the pass just before it, under the same generator config (${sizes}). Build again; if it repeats, something writes route files while the build runs.`;
        } else {
          differs = NATIVE_ROUTE_RECORDS_DIFFER[difference];
        }
      }
      if (message !== null) {
        addLog("error", message);
        return { unstable: message };
      }
    }
    // Anything short of two records read is evidence Morph could not
    // collect, never a reason to fail a build that built: the columns stay
    // NULL and the log names which side, and whether it was not there or
    // could not be read.
    const missing = clearFailed
      ? "ROUTE_MANIFEST_CLEAR_FAILED"
      : [prepassCode, routeEvidenceCode("RECORD", recordedRead), differs]
          .filter((code) => code !== null)
          .join(", ");
    const recorded =
      missing === "" && recordedRead.kind === "text" ? recordedRead.text : null;
    // Shadow mode: a manifest Core does not accept is not stored, and the
    // build is what it was without one.
    const judged =
      recorded === null
        ? null
        : judgeStartRouteManifest({ text: recorded, files });
    if (judged?.status === "ok") {
      addLog("info", "Route manifest recorded for this build.");
      return {
        routeManifest: {
          json: judged.manifestJson,
          digest: judged.inputDigest,
        },
      };
    }
    addLog(
      "warn",
      `Route manifest not stored for this build: ${
        judged === null
          ? missing
          : judged.status === "refused"
            ? judged.code
            : judged.reason
      }`,
    );
    return { routeManifest: null };
  };
  return { settle };
}

/** The failed build of a `ROUTE_MANIFEST_UNSTABLE` outcome. */
function routeManifestUnstableResult(
  message: string,
  context: Readonly<{ logs: ThemeBuildRunnerLog[]; startTime: number }>,
): ThemeBuildRunnerResult {
  return {
    success: false,
    errorMessage: message,
    diagnosticsJson: {
      stage: "sandbox-route-manifest",
      errors: [
        {
          severity: "error",
          message,
          code: ROUTE_MANIFEST_UNSTABLE,
        },
      ],
    },
    logs: context.logs,
    durationMs: Date.now() - context.startTime,
  };
}

/** The log's fixed code for a record that was not read; null for one that was. */
function routeEvidenceCode(
  side: "PREPASS" | "RECORD",
  read: RouteRecordRead,
): string | null {
  switch (read.kind) {
    case "text":
      return null;
    case "absent":
      return `ROUTE_MANIFEST_${side}_ABSENT`;
    case "too-large":
      return `ROUTE_MANIFEST_${side}_TOO_LARGE`;
    case "symlink":
      return `ROUTE_MANIFEST_${side}_SYMLINK`;
    case "not-regular":
      return `ROUTE_MANIFEST_${side}_NOT_REGULAR`;
    case "timeout":
      return `ROUTE_MANIFEST_${side}_TIMEOUT`;
    case "failed":
      return `ROUTE_MANIFEST_${side}_UNREADABLE`;
  }
}

/**
 * Reads one of a build's two route manifest records, and never throws. One
 * command in the container decides what is at the path and hands back at
 * most one byte past the cap (`routeRecordReadCommand`): the record is the
 * Theme's to write, so it never travels through `readFile`, and a symbolic
 * link or a special file there is named, not read. The whole read has a time
 * limit; one that runs out is `timeout`, which, like every other answer that
 * is not a record, is no manifest and no disagreement.
 */
function readRouteManifestRecord(
  sandbox: CloudflareSandboxSession,
  fullPath: string,
): Promise<RouteRecordRead> {
  const read = async (): Promise<RouteRecordRead> => {
    const answered = await sandbox.exec(routeRecordReadCommand(fullPath), {
      timeout: 10_000,
      timeoutMs: 10_000,
    });
    // The script's exit is part of its answer: only a record read whole
    // exits 0, so a read that broke part-way is never a record.
    return parseRouteRecordRead({
      stdout: answered.stdout ?? "",
      exitCode:
        typeof answered.exitCode === "number"
          ? answered.exitCode
          : answered.success
            ? 0
            : -1,
    });
  };
  return boundRouteRecordRead(read(), ROUTE_MANIFEST_BUILD_READ_TIMEOUT_MS);
}

/** A native build's record, or `undefined` for none or one too large. */
async function readFailedBuildRecord(
  sandbox: CloudflareSandboxSession,
  fullPath: string,
): Promise<Uint8Array | undefined> {
  const record = await readBuildRecord(sandbox, fullPath);
  return record === PRERENDER_RECORD_UNREADABLE ? undefined : record;
}

/**
 * A platform build's refused-read record. One that exists but cannot be
 * read still says a read was refused, so it fails the build too.
 */
async function readPlatformPrerenderRecord(
  sandbox: CloudflareSandboxSession,
  fullPath: string,
): Promise<Uint8Array | typeof PRERENDER_RECORD_UNREADABLE | undefined> {
  try {
    return await readBuildRecord(sandbox, fullPath);
  } catch {
    return PRERENDER_RECORD_UNREADABLE;
  }
}

/** A build pass's nonce, from the Worker's own random source. */
function passNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
