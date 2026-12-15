import {
  collectStaticFiles,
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
  workspaceRouteSource,
} from "../theme-framework/route-manifest-container";
import type { ThemeBuildRouteManifest } from "./theme-build-runner.types";
import { themeBuildArtifactFromBytes } from "./theme-build-artifact-file";
import { TAILWIND_VERSION } from "./tailwind-builtin-stylesheets";
import { withThemeManagedStartBuildIdentity } from "./theme-morph-sdk";
import type { Sandbox } from "@cloudflare/sandbox";
import {
  NATIVE_PRERENDER_REFUSED_READS_PATH,
  createThemePrerenderContent,
  MAX_PRERENDER_RECORD_BYTES,
  platformPrerenderFailure,
  PRERENDER_RECORD_UNREADABLE,
  type NativePrerenderContent,
} from "./theme-prerender-content";
import { buildThemeRouteRegistry } from "./theme-route-registry";
import { themePublicTextMimeType } from "../theme-public-files";
import {
  DEFAULT_APPROVED_DEPENDENCIES,
  type SandboxViteThemeBuildRunnerOptions,
} from "./sandbox-vite-theme-build-runner.types";
import type {
  ThemeBuildArtifactFile,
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
  themeToolchainById,
  unregisteredToolchainRefusal,
  type ThemeToolchain,
} from "../theme-framework/theme-toolchains";
import { prepareSandboxToolchain } from "./sandbox-toolchain";
import {
  materializeThemeSandboxWorkspace,
  PINNED_SANDBOX_DEPENDENCIES,
  type ThemeWorkspaceBinaryLoader,
} from "./theme-sandbox-workspace";
import { writeSandboxWorkspaceFile } from "./sandbox-file-writer";
import type { ThemeBuildBinaryFile } from "@/lib/storefront/dto/storefront-theme-build.dto";
import {
  SANDBOX_START_BUDGET_MS,
  SandboxStartProbeError,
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

export type CloudflareSandboxExecResult = {
  exitCode?: number;
  success?: boolean;
  stdout: string;
  stderr: string;
};

export type CloudflareSandboxReadFileOptions = {
  encoding?: "utf-8" | "none" | "utf8" | "binary";
};

export type CloudflareSandboxReadFileResult = {
  content:
    | string
    | Uint8Array
    | ReadableStream<Uint8Array>
    | AsyncIterable<Uint8Array>;
};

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
  destroy(): Promise<void>;
  /**
   * The start probe, run inside the build Sandbox's Durable Object
   * (src/server/build-sandbox.ts) so a start failure keeps its structured
   * fields. A session without it is probed with `exec`.
   */
  probeStart?(timeoutMs: number): Promise<SandboxStartProbeResult>;
}

export interface CloudflareSandboxProvider {
  getSandbox(
    binding: unknown,
    sandboxId: string,
  ): Promise<CloudflareSandboxSession>;
}

export type CloudflareSandboxViteRunnerOptions =
  SandboxViteThemeBuildRunnerOptions & {
    sandboxBinding?: unknown;
    sandboxProvider?: CloudflareSandboxProvider;
  };

function getMimeType(filePath: string): string {
  const publicTextType = themePublicTextMimeType(filePath);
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
 * 7. True binary asset preservation for dist files (PNG, WOFF2, TTF kept as Uint8Array).
 */
export class CloudflareSandboxViteThemeBuildRunner implements ThemeBuildRunner {
  readonly id: string;
  readonly version: string;
  readonly isolation = "sandbox-container" as const;

  readonly compilerId = "tailwind-v4-build";
  /** Tailwind plus the injected Morph SDK; see theme-morph-sdk.ts. */
  readonly compilerVersion = withThemeManagedStartBuildIdentity(TAILWIND_VERSION);

  private readonly maxDurationMs: number;
  private readonly maxSourceFiles: number;
  private readonly maxSourceSizeBytes: number;
  private readonly maxOutputFiles: number;
  private readonly maxOutputSizeBytes: number;
  private readonly maxLogLines: number;
  private readonly approvedDependencies: Set<string>;
  private readonly sandboxBinding?: unknown;
  private readonly sandboxProvider?: CloudflareSandboxProvider;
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
    this.maxDurationMs = options.maxDurationMs ?? 120_000;
    this.maxSourceFiles = options.maxSourceFiles ?? 200;
    this.maxSourceSizeBytes = options.maxSourceSizeBytes ?? 5 * 1024 * 1024; // 5 MB
    this.maxOutputFiles = options.maxOutputFiles ?? 200;
    this.maxOutputSizeBytes = options.maxOutputSizeBytes ?? 20 * 1024 * 1024; // 20 MB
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
    this.sandboxBinding = options.sandboxBinding;
    this.sandboxProvider = options.sandboxProvider;
    this.frameworks = { astroThemes: options.astroThemes === true };
  }

  async run(input: ThemeBuildRunnerInput): Promise<ThemeBuildRunnerResult> {
    const startTime = Date.now();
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
    const nativeIdentity =
      input.buildMode === "native"
        ? recordedFramework.framework.build.native.compilerIdentity()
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

    // Binary files: the same containment, and something to read them with.
    const binaryFiles = input.binaryFiles ?? [];
    for (const file of binaryFiles) {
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
    if (binaryFiles.length > 0 && !readBinaryFile) {
      const msg =
        "BINARY_LOADER_MISSING: The build holds binary files but nothing can read their bytes.";
      addLog("error", msg);
      return {
        success: false,
        errorMessage: msg,
        diagnosticsJson: {
          stage: "binary-files",
          errors: [{ severity: "error", message: msg }],
        },
        logs,
        durationMs: Date.now() - startTime,
      };
    }

    let sandbox: CloudflareSandboxSession | null = null;

    try {
      addLog(
        "info",
        "Acquiring isolated Cloudflare Sandbox container session...",
      );

      let acquire: (() => Promise<CloudflareSandboxSession>) | null = null;
      if (this.sandboxProvider) {
        const provider = this.sandboxProvider;
        acquire = () => provider.getSandbox(this.sandboxBinding, input.buildId);
      } else if (this.sandboxBinding) {
        const { getSandbox } = await import("@cloudflare/sandbox");
        const binding = this.sandboxBinding as DurableObjectNamespace<Sandbox>;
        acquire = async () => getSandbox(binding, input.buildId) as any;
      }
      if (acquire) {
        // The start phase alone may be retried; see sandbox-build-start.ts.
        // Nothing of the Theme is written before it returns. It has its own
        // budget from the start of the run; the build commands after it keep
        // their own bound (`maxDurationMs` each), exactly as before.
        const startDeadline = startTime + SANDBOX_START_BUDGET_MS;
        sandbox = await startBuildSandbox({
          acquire,
          probe: async (session) => {
            const timeout = Math.max(
              1,
              Math.min(60_000, startDeadline - Date.now()),
            );
            if (!session.probeStart) {
              return session.exec("true", {
                cwd: "/",
                timeout,
                timeoutMs: timeout,
              });
            }
            const probed = await session.probeStart(timeout);
            if (!probed.ok) throw new SandboxStartProbeError(probed);
            return probed;
          },
          destroy: (session) => session.destroy(),
          stillRunning: input.stillRunning,
          deadline: startDeadline,
          log: addLog,
        });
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
      const toolchainReady = await prepareSandboxToolchain(
        sandboxSession,
        toolchain,
        addLog,
      );
      if (!toolchainReady.ok) {
        return toolchainRefusal(toolchainReady.code, toolchainReady.message);
      }
      // Each read as it is written, a bounded number at a time.
      const loadBinary: ThemeWorkspaceBinaryLoader | undefined = readBinaryFile
        ? (ref) => readBinaryFile(ref.digest)
        : undefined;
      // A native Start build records no route manifest yet: its launch loads
      // only the native build hook, and the capture below is the managed
      // lane's. Native Start capture is deferred to the PR that wires the
      // native lane (with the fixture's own router pair under the contract
      // test); until then it stores NULL in both route manifest columns. An
      // Astro build records from its own astro:routes:resolved hook
      // (runNativeBuildPass).
      if (input.buildMode === "native") {
        return await this.runNativeBuild(input, {
          toolchain,
          sandbox: sandboxSession,
          loadBinary,
          binaryFiles,
          addLog,
          logs,
          startTime,
        });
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
          ...binaryFiles.map((file) => ({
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
      await materializeThemeSandboxWorkspace(
        {
          writeFile: (filePath, content) =>
            writeSandboxWorkspaceFile(sandboxSession, filePath, content),
          mkdir: async (dirPath, options) => {
            await sandboxSession.mkdir(dirPath, options);
          },
        },
        prepared.workspaceFiles,
        { loadBinary },
      );
      const { workspaceRoot, routeRegistry } = prepared;
      /** The same-run route manifest Core accepted, for the build's record. */
      let routeManifest: ThemeBuildRouteManifest | null = null;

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
        const captureRoutes = plansRouteManifestCapture(
          prepared.workspaceFiles,
          workspaceRoot,
        );
        const routeRecord = `${workspaceRoot}/${ROUTE_MANIFEST_RECORD_PATH}`;
        const prepassRecord = `/tmp/morph-route-manifest-${passNonce()}.json`;
        // Reading evidence is not building: nothing in this block or in the
        // read after the build can fail the build. A step the sandbox could
        // not do is named by a fixed code and the build goes on without a
        // manifest.
        let prepassRead: RouteRecordRead = { kind: "absent" };
        let prepassCode: string | null = null;
        let clearFailed = false;
        if (captureRoutes) {
          try {
            // No record of an earlier run can be read as this build's.
            const cleared = await sandbox.exec(
              `rm -f ${routeRecord} ${prepassRecord}`,
              { timeout: 10_000, timeoutMs: 10_000 },
            );
            clearFailed = !(cleared.success ?? cleared.exitCode === 0);
          } catch {
            clearFailed = true;
          }
          try {
            const prepass = await sandbox.exec(
              routeManifestPrepassCommand(workspaceRoot, prepassRecord),
              {
                cwd: workspaceRoot,
                timeout: this.maxDurationMs,
                timeoutMs: this.maxDurationMs,
                env: { NODE_ENV: "production" },
              },
            );
            if (prepass.success ?? prepass.exitCode === 0) {
              prepassRead = await readRouteManifestRecord(
                sandboxSession,
                prepassRecord,
              );
              prepassCode = routeEvidenceCode("PREPASS", prepassRead);
            } else {
              // It ran and refused the source, or failed on it.
              prepassCode = "ROUTE_MANIFEST_PREPASS_REFUSED";
            }
          } catch {
            // The sandbox could not run it at all.
            prepassCode = "ROUTE_MANIFEST_PREPASS_FAILED";
          }
        }
        const startExecResult = await sandbox.exec(
          `${toolchain.root}/node_modules/.bin/vite build --config ${workspaceRoot}/vite.config.ts`,
          {
            timeout: this.maxDurationMs,
            timeoutMs: this.maxDurationMs,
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
        if (captureRoutes) {
          const recordedRead: RouteRecordRead = clearFailed
            ? { kind: "absent" }
            : await readRouteManifestRecord(sandboxSession, routeRecord);
          // The same generator on the same files gives the same routes. Only
          // a confirmed disagreement fails the build: both records were read,
          // and their bytes differ. Then the routes this artifact was built
          // from are not the ones a manifest would name.
          if (
            prepassRead.kind === "text" &&
            recordedRead.kind === "text" &&
            recordedRead.text !== prepassRead.text
          ) {
            const message = `${ROUTE_MANIFEST_UNSTABLE}: The route generator gave different routes in the build than in the pass before it (a manifest of ${prepassRead.text.length} characters before, one of ${recordedRead.text.length} in the build). Build again; if it repeats, a route file or the route config changes while the build runs.`;
            addLog("error", message);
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
              logs,
              durationMs: Date.now() - startTime,
            };
          }
          // Anything short of two records read is evidence Morph could not
          // collect, never a reason to fail a build that built: the columns
          // stay NULL and the log names which side, and whether it was not
          // there or could not be read.
          const missing = clearFailed
            ? "ROUTE_MANIFEST_CLEAR_FAILED"
            : [prepassCode, routeEvidenceCode("RECORD", recordedRead)]
                .filter((code) => code !== null)
                .join(", ");
          const recorded =
            missing === "" && recordedRead.kind === "text"
              ? recordedRead.text
              : null;
          // Judged against the files this build laid out, with Core's own
          // config and version. Shadow mode: a manifest Core does not accept
          // is not stored, and the build is what it was without one.
          const judged =
            recorded === null
              ? null
              : judgeStartRouteManifest({
                  text: recorded,
                  files: workspaceRouteSource(
                    prepared.workspaceFiles,
                    workspaceRoot,
                  ),
                });
          if (judged?.status === "ok") {
            routeManifest = {
              json: judged.manifestJson,
              digest: judged.inputDigest,
            };
            addLog("info", "Route manifest recorded for this build.");
          } else {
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
          }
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
          timeout: this.maxDurationMs,
          timeoutMs: this.maxDurationMs,
          // Zero Morph server secrets passed into container
          env: {
            NODE_ENV: "production",
            MORPH_THEME_BUILD_TARGET: "preview",
          },
        },
      );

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

      // Discover dist artifacts dynamically from container filesystem using find with stat
      const findResult = await sandbox.exec(
        `find ${workspaceRoot}/dist -type f -exec stat -c "%s %n" {} +`,
        {
          timeout: 10_000,
          timeoutMs: 10_000,
        },
      );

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

      const rawListing = (findResult.stdout || "").trim();
      const distDir = `${workspaceRoot}/dist`;

      // Parse metadata (size + path) from listing
      const metadataList: Array<{
        fullPath: string;
        relPath: string;
        sizeBytes: number;
        mimeType: string;
        isText: boolean;
      }> = [];

      for (const line of rawListing.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const match = trimmed.match(/^(\d+)\s+(.+)$/);
        let size = 0;
        let fullFilePath = trimmed;
        if (match) {
          size = parseInt(match[1], 10);
          fullFilePath = match[2].trim();
        } else if (trimmed.startsWith(distDir) || trimmed.startsWith("/")) {
          fullFilePath = trimmed;
        }

        const relPath = fullFilePath.startsWith(distDir)
          ? fullFilePath.slice(distDir.length).replace(/^\/+/, "")
          : fullFilePath;

        const mimeType = getMimeType(relPath);
        const isText = isTextMimeType(mimeType);

        metadataList.push({
          fullPath: fullFilePath,
          relPath,
          sizeBytes: size,
          mimeType,
          isText,
        });
      }

      if (metadataList.length === 0) {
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

      // PREFLIGHT GUARD 1: Max output files limit
      if (metadataList.length > this.maxOutputFiles) {
        const msg = `LIMIT_EXCEEDED: Theme dist output file count (${metadataList.length}) exceeds limit of ${this.maxOutputFiles}`;
        addLog("error", msg);
        return {
          success: false,
          errorMessage: msg,
          diagnosticsJson: {
            stage: "output-limits",
            errors: [{ severity: "error", message: msg }],
          },
          logs,
          durationMs: Date.now() - startTime,
        };
      }

      // PREFLIGHT GUARD 2: Max output total size limit BEFORE reading bodies
      let totalEstimatedBytes = 0;
      for (const item of metadataList) {
        totalEstimatedBytes += item.sizeBytes;
      }

      if (totalEstimatedBytes > this.maxOutputSizeBytes) {
        const msg = `LIMIT_EXCEEDED: Theme dist output (${totalEstimatedBytes} bytes) exceeds limit of ${this.maxOutputSizeBytes} bytes`;
        addLog("error", msg);
        return {
          success: false,
          errorMessage: msg,
          diagnosticsJson: {
            stage: "output-limits",
            errors: [{ severity: "error", message: msg }],
          },
          logs,
          durationMs: Date.now() - startTime,
        };
      }

      // Only read file bodies after preflight checks pass
      const artifacts: ThemeBuildArtifactFile[] = [];
      let totalOutputBytes = 0;

      for (const item of metadataList) {
        let content: string | Uint8Array;
        let sizeBytes = item.sizeBytes;

        if (item.isText) {
          const readResult = await sandbox.readFile(item.fullPath, {
            encoding: "utf-8",
          });
          const raw =
            readResult &&
            typeof readResult === "object" &&
            "content" in readResult
              ? readResult.content
              : readResult;
          content =
            typeof raw === "string"
              ? raw
              : new TextDecoder().decode(await fileContentToUint8Array(raw));
          sizeBytes = Buffer.byteLength(content, "utf8");
        } else {
          const readResult = await sandbox.readFile(item.fullPath, {
            encoding: "none",
          });
          const raw =
            readResult &&
            typeof readResult === "object" &&
            "content" in readResult
              ? readResult.content
              : readResult;
          content = await fileContentToUint8Array(raw);
          sizeBytes = content.byteLength;
        }

        totalOutputBytes += sizeBytes;

        if (totalOutputBytes > this.maxOutputSizeBytes) {
          const msg = `LIMIT_EXCEEDED: Theme dist output (${totalOutputBytes} bytes) exceeds limit of ${this.maxOutputSizeBytes} bytes`;
          addLog("error", msg);
          return {
            success: false,
            errorMessage: msg,
            diagnosticsJson: {
              stage: "output-limits",
              errors: [{ severity: "error", message: msg }],
            },
            logs,
            durationMs: Date.now() - startTime,
          };
        }

        artifacts.push(
          themeBuildArtifactFromBytes({
            path: item.relPath,
            content,
            mimeType: item.mimeType,
          }),
        );
      }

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
        metadata: themeFramework(input.framework).build.manifestMetadata(
          routeRegistry ?? null,
        ),
      };

      addLog(
        "info",
        `Cloudflare Sandbox build completed with ${artifacts.length} dist files.`,
      );

      return {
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
      };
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
      // Strictly destroy sandbox container session. Bounded, and recorded
      // when it cannot be confirmed: a timed-out command is not proof that its
      // process stopped, and an unconfirmed teardown is not reported as done.
      if (sandbox) {
        const session = sandbox;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            session.destroy(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("did not finish within 30000 ms")),
                30_000,
              );
            }),
          ]);
        } catch (destroyError) {
          addLog(
            "warn",
            `Sandbox teardown could not be confirmed: ${destroyError instanceof Error ? destroyError.message : String(destroyError)}`,
          );
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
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
      sandbox: CloudflareSandboxSession;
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
      sandbox: CloudflareSandboxSession;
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
    const plan = native.plan(input.files, {
      allowedPackages: native.allowedPackages(this.approvedDependencies),
      prerenderContent,
      nonce,
    });
    if (!plan.ok) return fail("native-plan", plan.message);
    const planWarnings = plan.warnings ?? [];
    for (const warning of planWarnings) addLog("warn", warning.message);
    const [command, ...args] = plan.command;
    // The command is a binary of the recorded toolchain, never a path the
    // plan names; Vite's own log level is the runner's.
    const commandLine =
      command === "vite"
        ? `${context.toolchain.root}/node_modules/.bin/vite ${args.join(" ")} --logLevel error`
        : command === "astro"
          ? `${context.toolchain.root}/node_modules/.bin/astro ${args.join(" ")}`
          : null;
    if (!commandLine) {
      return fail("native-plan", `NATIVE_COMMAND: unexpected "${command}".`);
    }

    await materializeThemeSandboxWorkspace(
      {
        writeFile: (filePath, content) =>
          writeSandboxWorkspaceFile(sandbox, filePath, content),
        mkdir: async (dirPath, options) => {
          await sandbox.mkdir(dirPath, options);
        },
      },
      [
        ...plan.workspaceFiles.map((file) => ({
          path: `${root}/${file.path}`,
          content: file.content,
        })),
        ...binaryFiles.map((file) => ({
          path: `${root}/${file.path}`,
          binary: { digest: file.digest, sizeBytes: file.sizeBytes },
        })),
      ],
      { loadBinary },
    );

    // The route manifest of an Astro build (design-route-manifest.md,
    // Astro): its plan lays out the capture, and the build's own
    // astro:routes:resolved hook records it. No record of an earlier run can
    // be read as this pass's. Evidence only: nothing here fails the build.
    const captureRoutes =
      framework.id === "astro" &&
      plannedRouteManifestCapture(
        plan.workspaceFiles.map((file) => ({ path: `${root}/${file.path}` })),
        root,
      ) === "astro";
    const routeRecord = `${root}/${ROUTE_MANIFEST_RECORD_PATH}`;
    let routeRecordCleared = false;
    if (captureRoutes) {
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

    addLog(
      "info",
      `Executing native ${framework.id} build in Sandbox: ${command} ${args.join(" ")}`,
    );
    const built = await sandbox.exec(commandLine, {
      cwd: root,
      timeout: this.maxDurationMs,
      timeoutMs: this.maxDurationMs,
      // Zero Morph server secrets: only what the build itself needs.
      env: {
        NODE_ENV: "production",
        ...plan.env,
        // The plan's options (its module hook) and this runner's own.
        NODE_OPTIONS: ["--unhandled-rejections=strict", plan.env.NODE_OPTIONS]
          .filter(Boolean)
          .join(" "),
      },
    });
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
      return nativeBuildResult({
        input,
        outputs: records,
        routeRegistry,
        limits: {
          maxOutputFiles: this.maxOutputFiles,
          maxOutputSizeBytes: this.maxOutputSizeBytes,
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

    // Everything the build left in the workspace but the toolchain, bounded
    // before any body is read: the sources plus at most the output limit.
    const outputs = new Map<string, Uint8Array>();
    if (input.framework === "astro" && staticAstroConfig(input.files)) {
      try {
        const files = await collectStaticFiles({
          maxBytes: this.maxSourceSizeBytes + this.maxOutputSizeBytes,
          maxFiles: this.maxSourceFiles + 2 * this.maxOutputFiles,
          exclude: ROUTE_MANIFEST_RECORD_PATH,
          scan: async () => {
            const result = await sandbox.exec(
              `cd ${root} && node -e '${staticScan}' ${root}`,
              { timeout: 10000, timeoutMs: 10000 },
            );
            if (!(result.success ?? result.exitCode === 0))
              throw Error("workspace scan failed");
            return result.stdout || "";
          },
          read: async (relative) => {
            const read = await sandbox.readFile(`${root}/${relative}`, {
              encoding: "none",
            });
            return fileContentToUint8Array(
              read && typeof read === "object" && "content" in read
                ? read.content
                : read,
            );
          },
        });
        for (const [key, value] of files) outputs.set(key, value);
      } catch (error) {
        const failure = staticCollectionFailure(error);
        return fail(failure.stage, failure.message);
      }
    } else {
      const listed = await sandbox.exec(
        `find ${root} -path ${root}/node_modules -prune -o -type f -exec stat -c "%s %n" {} +`,
        { timeout: 10_000, timeoutMs: 10_000 },
      );
      if (!(listed.success ?? listed.exitCode === 0)) {
        return fail(
          "output-collection",
          `DIST_SCAN_FAILED: ${listed.stderr || listed.stdout || "could not list the workspace"}`,
        );
      }
      const entries: Array<{
        fullPath: string;
        relPath: string;
        size: number;
      }> = [];
      for (const line of (listed.stdout || "").split("\n")) {
        const match = line.trim().match(/^(\d+)\s+(.+)$/);
        if (!match) continue;
        const fullPath = match[2]!.trim();
        if (!fullPath.startsWith(`${root}/`)) continue;
        // The route manifest record is shadow evidence, read only by its own
        // bounded read below: never build output, so it never counts toward
        // the limits and its read never fails the build. Only that one file:
        // the native build's own proof records beside it are collected.
        if (fullPath.slice(root.length + 1) === ROUTE_MANIFEST_RECORD_PATH) {
          continue;
        }
        entries.push({
          fullPath,
          relPath: fullPath.slice(root.length + 1),
          size: Number.parseInt(match[1]!, 10),
        });
      }
      const readBudget = this.maxSourceSizeBytes + this.maxOutputSizeBytes;
      const listedBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
      if (
        entries.length > this.maxSourceFiles + 2 * this.maxOutputFiles ||
        listedBytes > readBudget
      ) {
        return fail(
          "output-limits",
          `LIMIT_EXCEEDED: The native build left ${entries.length} files (${listedBytes} bytes) in the workspace.`,
        );
      }
      for (const entry of entries) {
        const read = await sandbox.readFile(entry.fullPath, {
          encoding: "none",
        });
        const raw =
          read && typeof read === "object" && "content" in read
            ? read.content
            : read;
        outputs.set(entry.relPath, await fileContentToUint8Array(raw));
      }
    }
    // Read by the bounded read, never from the outputs above, and judged
    // against the files this pass laid out, with Core's own Astro version.
    // Shadow mode: a record Core does not accept is not stored, and the
    // build is what it was without one.
    let routeManifest: ThemeBuildRouteManifest | null = null;
    if (captureRoutes) {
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
    }

    const result = nativeBuildResult({
      input,
      outputs,
      routeRegistry,
      nonce,
      frameworks: this.frameworks,
      warnings: planWarnings,
      limits: {
        maxOutputFiles: this.maxOutputFiles,
        maxOutputSizeBytes: this.maxOutputSizeBytes,
      },
      mimeType: getMimeType,
      isText: isTextMimeType,
      logs,
      addLog,
      startTime,
    });
    // Only a build that succeeded carries its route manifest.
    return result.success && routeManifest
      ? { ...result, routeManifest }
      : result;
  }
}

/**
 * A build's record at `fullPath`: `undefined` when there is none,
 * `PRERENDER_RECORD_UNREADABLE` when it is larger than
 * `MAX_PRERENDER_RECORD_BYTES` — its size is checked before its body is
 * read. A failed body read throws.
 */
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
