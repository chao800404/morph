import { rasterOutputMime } from "./build-public-files";
import { withAuthorSiteOutput } from "./site-author-output";
import { runLocalAuthorSteps, runLocalAstroPrebuildStep } from "./local-astro-prebuild-step";
import { planThemeDependencyInstall } from "./theme-dependency-install";
import {
  listStaticFiles,
  staticCollectionFailure,
  staticScan,
} from "./astro-static-scan";
import { staticAstroConfig } from "../theme-framework/astro-static-output";
import {
  ASTRO_PREBUILD_OFFLINE_PRELOAD_PATH,
  astroPrebuildStepLabel,
  prebuildOfflinePreloadSource,
} from "../theme-framework/astro-prebuild-scripts";
import { TAILWIND_VERSION } from "./tailwind-builtin-stylesheets";
import {
  themeMorphSdkAliases,
  themeMorphSdkFiles,
  withThemeManagedStartBuildIdentity,
} from "./theme-morph-sdk";
import fs from "node:fs/promises";
import nodeFs, { existsSync } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Plugin, InlineConfig } from "vite";
import {
  loadLocalStartToolchain,
  localThemeToolchainModules,
  localThemeToolchainProblem,
  localThemeToolchainRoot,
} from "./local-theme-toolchain";
import {
  DEFAULT_APPROVED_DEPENDENCIES,
  THEME_BUILD_MAX_INLINE_SOURCE_BYTES,
  THEME_BUILD_OUTPUT_LIMITS,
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
import { listLocalFiles } from "./local-workspace-listing";
import { calculateThemeSourceSha256 } from "../storage/cloudflare-r2-theme-source-blob-store";
import {
  EXTERNAL_ASSET_BLOBS_DIR,
  EXTERNAL_ASSET_MANIFEST_PATH,
  EXTERNAL_ASSET_PRELOAD_PATH,
  externalAssetPreloadSource,
  serializeOfflineExternalAssetsManifest,
} from "../external-assets/external-asset-offline-replay";
import {
  outputLimitExceeded,
  releaseOnce,
  themeBuildOutputs,
  type ThemeBuildOutputFile,
} from "./theme-build-outputs";
import { createThemeBuildBootstrap } from "./theme-router-build-bootstrap";
import { createThemePreviewServerStubPlugin } from "./theme-preview-server-stub";
import { createThemeStartStaticPreviewPlugin } from "./theme-start-static-preview";
import { collectThemeImportProtectionDiagnosticsForBuild } from "./theme-import-protection";
import {
  createThemeViteAliases,
  readThemePathAliases,
} from "./theme-path-aliases";
import { refuseThemeWorkspacePath } from "./theme-workspace-path";
import { isIgnoredNativeProjectFile } from "../theme-framework/cloudflare-native-build";
import {
  themePublicDocumentMimeType,
  themePublicTextMimeType,
} from "../theme-public-files";
import { resolveThemeStartServerEntry } from "./theme-start-toolchain";
import { createThemeWorkerBundleGuard } from "./theme-worker-graph-guard";
import { randomBytes } from "node:crypto";
import {
  nativeBuildFailureMessage,
  nativeBuildResult,
  runNativeBuildPasses,
} from "./native-build-result";
import { themePrerenderOptions } from "./theme-prerender";
import {
  resolveThemeFramework,
  themeFramework,
  type ThemeFrameworkOptions,
} from "../theme-framework";
import {
  themeToolchainById,
  unregisteredToolchainRefusal,
} from "../theme-framework/theme-toolchains";
import {
  createThemePrerenderContent,
  MAX_PRERENDER_RECORD_BYTES,
  NATIVE_PRERENDER_REFUSED_READS_PATH,
  platformPrerenderFailure,
  PRERENDER_RECORD_UNREADABLE,
  THEME_PRERENDER_CONTENT_FILE,
  type NativePrerenderContent,
} from "./theme-prerender-content";

/** A platform build whose prerender read content it has not sealed. */
class PlatformPrerenderContentError extends Error {
  readonly code: string;
  readonly refusedReads: ReadonlyArray<{ path: string; reason: string }>;
  constructor(
    failure: NonNullable<ReturnType<typeof platformPrerenderFailure>>,
  ) {
    super(failure.message);
    this.code = failure.code;
    this.refusedReads = failure.refusedReads;
  }
}

/**
 * Runs the platform prerender build. A read its content endpoint refused
 * (theme-prerender-content.ts) fails it, named: when the build failed on the
 * read, and when the Theme caught it and the build exited 0 having
 * prerendered component defaults. Thrown before the caller collects any
 * artifact.
 */
async function runPlatformPrerenderBuild(
  workspace: string,
  build: () => Promise<unknown>,
): Promise<void> {
  const recordPath = path.join(workspace, NATIVE_PRERENDER_REFUSED_READS_PATH);
  // Only this build's endpoint writes it, never the Theme's files.
  await fs.rm(recordPath, { force: true });
  // No record: no read was refused. A record that exists but cannot be
  // read still says one was.
  const readRecord = async (): Promise<
    Uint8Array | typeof PRERENDER_RECORD_UNREADABLE | undefined
  > => {
    const size = await fs
      .stat(recordPath)
      .then((stat) => stat.size)
      .catch(() => undefined);
    if (size === undefined) return undefined;
    if (size > MAX_PRERENDER_RECORD_BYTES) return PRERENDER_RECORD_UNREADABLE;
    try {
      return await fs.readFile(recordPath);
    } catch {
      return PRERENDER_RECORD_UNREADABLE;
    }
  };
  try {
    await build();
  } catch (error) {
    const refused = platformPrerenderFailure(
      error instanceof Error ? error.message : String(error),
      await readRecord(),
    );
    if (refused) throw new PlatformPrerenderContentError(refused);
    throw error;
  }
  const refused = platformPrerenderFailure("", await readRecord());
  if (refused) throw new PlatformPrerenderContentError(refused);
}

function getMimeType(filePath: string): string {
  const publicTextType =
    themePublicTextMimeType(filePath) ?? themePublicDocumentMimeType(filePath);
  if (publicTextType) return publicTextType;
  const ext = path.extname(filePath).toLowerCase();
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

/**
 * Local in-process Vite Theme Build Runner.
 * Primarily used for local unit/integration tests and local development.
 *
 * Security Invariants & Protections:
 * 1. Compiler identity match enforcement (rejects mismatched compiler version).
 * 2. Strict Workspace Containment Check (blocks relative path escape attempts ../).
 * 3. Approved dependency whitelist enforcement (blocks unapproved bare imports).
 * 4. True binary preservation for dist assets (PNG, WOFF2, TTF kept as Uint8Array).
 * 5. Temp workspace cleanup in finally block.
 */
export class LocalViteThemeBuildRunner implements ThemeBuildRunner {
  readonly id: string;
  readonly version: string;
  readonly isolation = "local-in-process" as const;

  readonly compilerId = "tailwind-v4-build";
  /** Tailwind plus the injected Morph SDK; see theme-morph-sdk.ts. */
  readonly compilerVersion =
    withThemeManagedStartBuildIdentity(TAILWIND_VERSION);

  private readonly maxDurationMs: number;
  private readonly maxSourceFiles: number;
  private readonly maxSourceSizeBytes: number;
  private readonly maxOutputFiles: number;
  private readonly maxOutputSizeBytes: number;
  private readonly maxOutputFileBytes: number;
  private readonly maxLogLines: number;
  private readonly approvedDependencies: Set<string>;
  private readonly workDirPrefix: string;
  private readonly frameworks: ThemeFrameworkOptions;

  constructor(options: SandboxViteThemeBuildRunnerOptions = {}) {
    this.id = options.id ?? "local-vite-theme-build-runner";
    this.version = options.version ?? "1.0.0";
    // Tighter than the container runner's 120s on purpose, not by oversight.
    //
    // That one is a hang detector guarding a real deployment path, where a build
    // that stops progressing holds a container and a number close to the observed
    // distribution turns a loaded machine into a refused publish. This runner has
    // no non-test importer: it is exercised by its own tests, which state their
    // own budget (`BUILD_BUDGET_MS`) and drive the guard with `maxDurationMs: 1`.
    // Matching the two numbers would erase that difference and tell the next
    // reader this is a deployment path too.
    this.maxDurationMs = options.maxDurationMs ?? 30_000;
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
    this.workDirPrefix = options.workDirPrefix ?? ".morph-builds";
    this.frameworks = { astroThemes: options.astroThemes === true };
    this.approvedDependencies = new Set(
      options.approvedDependencies ?? DEFAULT_APPROVED_DEPENDENCIES,
    );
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

    addLog("info", `Starting local theme build for buildId: ${input.buildId}`);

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

    // Guard 0b: Verify Compiler Identity
    // A native build is the project's own toolchain run at its framework's
    // pinned version; a platform build is this runner's.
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

    // Guard 0c: the toolchain the build records must be a registered one, for
    // its framework; a build without one is refused, as in the Sandbox. This
    // runner builds with the checkout's own packages, not the Sandbox
    // toolchain, so it checks no manifest: a local build says nothing about
    // the toolchain identity it records. It is for development, not a sandbox.
    const toolchainMessage = !input.toolchainId
      ? "THEME_TOOLCHAIN_MISSING: The build records no toolchain, so it is not built with any."
      : !themeToolchainById(input.toolchainId)
        ? `${unregisteredToolchainRefusal(input.toolchainId).code}: The build cannot run: ${unregisteredToolchainRefusal(input.toolchainId).detail}`
        : themeToolchainById(input.toolchainId)!.framework !==
            recordedFramework.framework.id
          ? `THEME_TOOLCHAIN_FRAMEWORK_MISMATCH: Toolchain ${input.toolchainId} is not for "${recordedFramework.framework.id}".`
          : null;
    if (toolchainMessage) {
      addLog("error", toolchainMessage);
      return {
        success: false,
        errorMessage: toolchainMessage,
        diagnosticsJson: {
          stage: "toolchain",
          errors: [{ severity: "error", message: toolchainMessage }],
        },
        logs,
        durationMs: Date.now() - startTime,
      };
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
      totalSourceBytes += Buffer.byteLength(f.content, "utf8");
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

    // Guard 3: Validate Path Containment and Reserved Paths on all virtual files
    // Every path is judged, ignored files included: an ignored name never
    // excuses a path that escapes the workspace. Ignored files are skipped
    // only where files are written.
    for (const file of input.files) {
      const refusal = refuseThemeWorkspacePath(file.path, {
        ownStartConfig: input.buildMode === "native",
      });
      if (refusal) {
        const msg = refusal.replace("sandbox workspace root", "workspace root");
        addLog("error", msg);
        return {
          success: false,
          errorMessage: msg,
          diagnosticsJson: {
            stage: "security-containment",
            errors: [{ severity: "error", message: msg }],
          },
          logs,
          durationMs: Date.now() - startTime,
        };
      }
    }

    // Create isolated temporary workspace inside project builds hierarchy
    const buildsBaseDir = path.resolve(process.cwd(), this.workDirPrefix);
    await fs.mkdir(buildsBaseDir, { recursive: true });
    const tempDir = await fs.mkdtemp(
      path.join(await fs.realpath(buildsBaseDir), `${input.buildId}-`),
    );
    // A successful build's files are read from the workspace after this
    // returns, so the workspace outlives it: the result's `release` deletes
    // it. Every other way out deletes it here.
    let handedOver = false;
    const deleteWorkspace = () =>
      fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    const keepUntilReleased = (
      result: ThemeBuildRunnerResult,
    ): ThemeBuildRunnerResult => {
      if (!result.success) return result;
      const releaseInner = result.release;
      handedOver = true;
      return {
        ...result,
        release: releaseOnce(async () => {
          await releaseInner?.().catch(() => {});
          await deleteWorkspace();
        }),
      };
    };

    try {
      // The framework's pinned toolchain, installed from the Sandbox image's
      // lockfile (local-theme-toolchain.ts). The workspace links it as its
      // own node_modules, as a container's workspace does, so the Theme and
      // every plugin resolve one tree and never the Morph app's packages.
      // Guard 0c proved the record names a registered toolchain of this
      // framework: its directory here is the registry's, by name.
      const toolchainFramework = themeToolchainById(input.toolchainId!)!;
      const toolchainProblem = localThemeToolchainProblem(toolchainFramework);
      if (toolchainProblem) {
        const message = `LOCAL_TOOLCHAIN_MISSING: ${toolchainProblem}`;
        addLog("error", message);
        return {
          success: false,
          errorMessage: message,
          diagnosticsJson: {
            stage: "toolchain",
            errors: [{ severity: "error", message }],
          },
          logs,
          durationMs: Date.now() - startTime,
        };
      }
      const toolchainModules = localThemeToolchainModules(toolchainFramework);
      await fs.symlink(toolchainModules, path.join(tempDir, "node_modules"));

      // Write virtual files into temp workspace
      let hasCustomIndexHtml = false;
      const cssFiles: string[] = [];

      let routeRegistry: ReturnType<
        typeof createThemeBuildBootstrap
      >["routeRegistry"] = null;

      for (const file of input.files) {
        if (isIgnoredNativeProjectFile(file.path)) {
          continue;
        }
        const fullPath = path.resolve(tempDir, file.path);
        const rel = path.relative(tempDir, fullPath);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          throw new Error(
            `WORKSPACE_PATH_ESCAPE: File path "${file.path}" escapes workspace root`,
          );
        }

        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, file.content);

        if (file.path === "index.html") {
          hasCustomIndexHtml = true;
        }
        if (file.path.endsWith(".css")) {
          cssFiles.push(file.path);
        }
      }

      // Binary and large UTF-8 text-blob files, one at a time: read, checked,
      // written, released, so a build never holds more than one file's bytes.
      const binaryFiles = input.binaryFiles ?? [];
      const textBlobFiles = input.textBlobFiles ?? [];
      const blobBackedFiles = [...binaryFiles, ...textBlobFiles];
      if (blobBackedFiles.length > 0 && !input.readBinaryFile) {
        throw new Error(
          "BINARY_LOADER_MISSING: The build holds blob-backed files but nothing can read their bytes.",
        );
      }
      for (const file of blobBackedFiles) {
        const refusal = refuseThemeWorkspacePath(file.path);
        if (refusal) throw new Error(refusal);
        const fullPath = path.resolve(tempDir, file.path);
        const rel = path.relative(tempDir, fullPath);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          throw new Error(
            `WORKSPACE_PATH_ESCAPE: File path "${file.path}" escapes workspace root`,
          );
        }
        let bytes: Uint8Array | null = await input.readBinaryFile!(file.digest);
        if (bytes.byteLength !== file.sizeBytes) {
          throw new Error(
            `BINARY_SIZE_MISMATCH: "${file.path}" read ${bytes.byteLength} bytes, expected ${file.sizeBytes}.`,
          );
        }
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, bytes);
        bytes = null;
      }

      if (input.buildMode === "native") {
        // This runner builds on the host, linked to the checkout's toolchain;
        // it installs nothing. A Theme that brings its own lockfile is built
        // by the Sandbox runner (theme-dependency-install.ts).
        const recorded = input.toolchainId
          ? themeToolchainById(input.toolchainId)
          : null;
        const dependencies = recorded
          ? planThemeDependencyInstall(input.files, recorded)
          : null;
        if (dependencies && (!dependencies.ok || dependencies.install)) {
          const msg = dependencies.ok
            ? "THEME_DEPS_INSTALL_UNAVAILABLE: This Theme installs its own packages from package-lock.json, which the local build runner does not do; build it in a Sandbox container."
            : dependencies.message;
          addLog("error", msg);
          return {
            success: false,
            errorMessage: msg,
            diagnosticsJson: {
              stage: "theme-dependencies",
              errors: [{ severity: "error", message: msg }],
            },
            logs,
            durationMs: Date.now() - startTime,
          };
        }
        return keepUntilReleased(
          await this.runNativeBuild(input, {
            tempDir,
            addLog,
            logs,
            startTime,
          }),
        );
      }

      // Vite and the plugins of the Start toolchain, never the Morph app's.
      const {
        vite: { build: viteBuild, createBuilder },
        cloudflare,
        tailwindcss,
        tanstackStart,
        viteReact,
      } = await loadLocalStartToolchain();

      const bootstrap = createThemeBuildBootstrap({
        files: input.files,
        entry: input.entry,
        cssFiles,
      });
      routeRegistry = bootstrap.routeRegistry;

      // The Morph SDK and its Start thin entry, as the platform workspace plan
      // writes them (theme-sandbox-workspace.ts): Start Themes only, after the
      // Theme's files so a Theme file at the same path is replaced, never used.
      // The configs below alias `@morph/sdk` and `@morph/sdk/start` to it.
      if (routeRegistry) {
        for (const module of themeMorphSdkFiles()) {
          const fullPath = path.join(tempDir, module.path);
          await fs.mkdir(path.dirname(fullPath), { recursive: true });
          await fs.writeFile(fullPath, module.content, "utf8");
        }
      }
      const morphSdkAliases = routeRegistry
        ? themeMorphSdkAliases((file) => path.join(tempDir, file))
        : [];

      const pathAliasConfig = readThemePathAliases(
        input.files.map((file) => ({
          path: file.path,
          content: typeof file.content === "string" ? file.content : "",
        })),
      );
      if (pathAliasConfig.diagnostics.length > 0) {
        const errors: ThemeBuildDiagnostic[] = pathAliasConfig.diagnostics.map(
          (diagnostic) => ({
            severity: "error",
            message: diagnostic.message,
            file: diagnostic.filePath,
            line: diagnostic.line,
            column: diagnostic.column,
            code: diagnostic.code,
          }),
        );
        const firstError =
          errors[0]?.message ?? "Theme path alias configuration is invalid.";
        addLog("error", firstError);
        return {
          success: false,
          errorMessage: firstError,
          diagnosticsJson: {
            stage: "path-aliases",
            errors,
          },
          logs,
          durationMs: Date.now() - startTime,
        };
      }

      const importProtectionDiagnostics =
        collectThemeImportProtectionDiagnosticsForBuild(
          input.files.map((file) => ({
            path: file.path,
            content: typeof file.content === "string" ? file.content : "",
          })),
          {
            entry: input.entry,
            hasStartRuntime: Boolean(routeRegistry),
            nativeStartCompilation: Boolean(routeRegistry),
          },
        );
      if (importProtectionDiagnostics.length > 0) {
        const errors: ThemeBuildDiagnostic[] = importProtectionDiagnostics.map(
          (diagnostic) => ({
            severity: "error",
            message: diagnostic.message,
            file: diagnostic.filePath,
            line: diagnostic.line,
            column: diagnostic.column,
            code: diagnostic.code,
          }),
        );
        const firstError =
          errors[0]?.message ?? "Theme import protection failed.";
        addLog("error", firstError);
        return {
          success: false,
          errorMessage: firstError,
          diagnosticsJson: {
            stage: "import-protection",
            errors,
          },
          logs,
          durationMs: Date.now() - startTime,
        };
      }
      if (hasCustomIndexHtml && routeRegistry) {
        throw new Error(
          "CUSTOM_INDEX_HTML_UNSUPPORTED: TanStack Start Theme routes use the platform-owned preview document.",
        );
      }

      if (routeRegistry) {
        const routerFile = input.files.find(
          (file) => file.path.replace(/\\/g, "/") === "src/router.tsx",
        );
        if (!routerFile) {
          throw new Error(
            "MISSING_START_ROUTER: TanStack Start Theme requires src/router.tsx exporting getRouter().",
          );
        }
        await fs.writeFile(
          path.join(tempDir, "wrangler.json"),
          JSON.stringify(
            {
              name: `morph-theme-${input.buildId}`
                .toLowerCase()
                .replace(/[^a-z0-9-]/g, "-")
                .slice(0, 63),
              compatibility_date: "2025-09-02",
              compatibility_flags: ["nodejs_compat"],
              main: resolveThemeStartServerEntry(input.files),
            },
            null,
            2,
          ),
          "utf8",
        );
      }

      // Generate root entry and index.html if needed
      if (!hasCustomIndexHtml) {
        // Create client bootstrap entry
        const bootstrapPath = path.join(tempDir, "__entry.tsx");
        await fs.writeFile(bootstrapPath, bootstrap.content, "utf8");

        // Create index.html
        const indexPath = path.join(tempDir, "index.html");
        const indexHtml = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Storefront Theme</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/__entry.tsx"></script>
  </body>
</html>
`;
        await fs.writeFile(indexPath, indexHtml, "utf8");
      }

      // Rollup plugin to enforce path containment & approved dependency whitelist
      const approvedSet = this.approvedDependencies;
      const workspaceRoot = path.resolve(tempDir);
      const themeAliases = createThemeViteAliases(
        pathAliasConfig,
        workspaceRoot,
      );
      const resolveThemeBaseUrl = (source: string): string | null => {
        if (!pathAliasConfig.baseUrl) return null;
        if (source.startsWith(".") || source.startsWith("/")) return null;
        const candidateRoot = path.resolve(
          workspaceRoot,
          pathAliasConfig.baseUrl,
          source,
        );
        const relative = path.relative(workspaceRoot, candidateRoot);
        if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
        const candidates = [
          candidateRoot,
          ...[".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs"].map(
            (extension) => `${candidateRoot}${extension}`,
          ),
          ...[".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs"].map(
            (extension) => `${candidateRoot}/index${extension}`,
          ),
        ];
        return candidates.find((candidate) => existsSync(candidate)) ?? null;
      };
      const themeBaseUrlPlugin: Plugin | null = pathAliasConfig.baseUrl
        ? {
            name: "morph-theme-base-url",
            enforce: "pre",
            resolveId: (source) => resolveThemeBaseUrl(source),
          }
        : null;
      const isThemeAliasSource = (source: string): boolean =>
        pathAliasConfig.aliases.some((alias) =>
          alias.wildcard
            ? source === alias.key || source.startsWith(`${alias.key}/`)
            : source === alias.key,
        );

      const securityPlugin: Plugin = {
        name: "morph-security-enforcer",
        enforce: "pre",
        resolveId(source, importer) {
          // If importer is already inside node_modules, allow approved package internal imports
          if (
            importer &&
            importer.replace(/\\/g, "/").includes("/node_modules/")
          ) {
            return null;
          }

          // Check relative and absolute workspace filesystem imports for escape
          if (
            source.startsWith("./") ||
            source.startsWith("../") ||
            source.startsWith("/") ||
            path.isAbsolute(source)
          ) {
            let resolved: string;
            if (source.startsWith("/")) {
              // Vite web-root absolute path (e.g. /__entry.tsx)
              resolved = path.resolve(workspaceRoot, source.slice(1));
            } else if (path.isAbsolute(source)) {
              resolved = path.resolve(source);
            } else {
              const importerDir = importer
                ? path.dirname(importer)
                : workspaceRoot;
              resolved = path.resolve(importerDir, source);
            }

            const rel = path.relative(workspaceRoot, resolved);
            const normalizedResolved = resolved
              .replace(/\\/g, "/")
              .toLowerCase();
            const normalizedWorkspace = workspaceRoot
              .replace(/\\/g, "/")
              .toLowerCase();
            const isNodeModulesPath =
              normalizedResolved.includes("/node_modules");

            if (
              !isNodeModulesPath &&
              (rel.startsWith("..") ||
                !normalizedResolved.startsWith(normalizedWorkspace))
            ) {
              throw new Error(
                `WORKSPACE_PATH_ESCAPE: Import "${source}" in "${importer ?? "root"}" resolves outside workspace root: "${resolved}"`,
              );
            }

            if (isNodeModulesPath) {
              const normalizedImporter = importer
                ?.replace(/\\/g, "/")
                .toLowerCase();
              if (
                !normalizedImporter ||
                !normalizedImporter.startsWith(normalizedWorkspace)
              ) {
                return null;
              }
              throw new Error(
                `UNAPPROVED_DEPENDENCY_PATH: Direct filesystem imports from node_modules are forbidden in theme source files. Use approved bare module specifiers instead (attempted to import "${source}").`,
              );
            }

            return null;
          }

          if (source.startsWith("\0")) {
            return null;
          }

          if (
            source.startsWith("virtual:") ||
            source.startsWith("cloudflare:")
          ) {
            const normalizedImporter = importer?.replace(/\\/g, "/");
            if (
              !normalizedImporter ||
              normalizedImporter.startsWith("\0") ||
              normalizedImporter.includes("/node_modules/") ||
              normalizedImporter.startsWith("virtual:")
            ) {
              return null;
            }
          }

          // Check bare module against approved list
          if (isThemeAliasSource(source)) {
            return null;
          }
          // Answered by the base-URL plugin, which the main graphs list
          // first; a worker lists this enforcer first (see workerPlugins).
          if (resolveThemeBaseUrl(source)) {
            return null;
          }
          const basePkg = source.startsWith("@")
            ? source.split("/").slice(0, 2).join("/")
            : source.split("/")[0];

          if (!approvedSet.has(source) && !approvedSet.has(basePkg)) {
            throw new Error(
              `UNAPPROVED_DEPENDENCY: Theme imports unapproved module "${source}". Themes may only import approved dependencies: [${Array.from(approvedSet).join(", ")}]`,
            );
          }

          return null;
        },
      };

      // A Vite Web Worker is its own bundle, built with worker.plugins only:
      // the same enforcer, first and ordered "pre", the base-URL resolution,
      // then Morph's worker bundle guard (theme-worker-graph-guard.ts), as the
      // generated config gives the Sandbox build.
      const workerPlugins = (): Plugin[] => [
        {
          ...securityPlugin,
          resolveId: {
            order: "pre",
            handler: securityPlugin.resolveId as (
              source: string,
              importer: string | undefined,
            ) => null,
          },
        } as Plugin,
        ...(themeBaseUrlPlugin ? [themeBaseUrlPlugin] : []),
        createThemeWorkerBundleGuard({
          fs: nodeFs,
          path,
          allowedPackages: approvedSet,
          workspaceRoot,
          dependencyRoots: [
            path.join(workspaceRoot, "node_modules"),
            toolchainModules,
          ],
        }) as unknown as Plugin,
      ];

      addLog("info", `Executing Vite build with Tailwind CSS v4...`);

      // Execute Vite build with timeout guard
      const outDir = path.join(tempDir, "dist");

      // Content reaches a platform build only as the frozen prerender
      // content below; without it the build never holds any.
      let sealedContentGiven = false;
      if (routeRegistry) {
        addLog(
          "info",
          "Executing platform-owned TanStack Start Cloudflare build...",
        );
        const startOutDir = path.join(outDir, "runtime");
        const startBuildPromise = (async () => {
          const prerenderContent = await createThemePrerenderContent(
            input.contentSnapshot,
            routeRegistry,
          );
          sealedContentGiven = prerenderContent !== undefined;
          const prerenderOptions = themePrerenderOptions(
            input.contentSnapshot,
            routeRegistry,
            Boolean(prerenderContent),
          );
          if (prerenderOptions) {
            // Native Start reopens this config in vite.preview(). Use the same
            // platform-owned configuration as Sandbox, never customer config.
            const plan = themeFramework(input.framework).planWorkspace({
              files: input.files,
              entry: input.entry,
              buildId: input.buildId,
              dependencies: input.dependencies,
              approvedDependencies: this.approvedDependencies,
              mode: "build",
              buildTarget: "runtime",
              contentSnapshot: input.contentSnapshot,
              prerenderContent,
              hostWorkspaceRoot: tempDir,
              toolchainRoot: localThemeToolchainRoot("tanstack-start"),
            });
            if (!plan.ok) throw new Error(plan.errorMessage);
            const config = plan.workspaceFiles.find(
              (file) => file.path === "/workspace/vite.config.ts",
            );
            if (!config || !("content" in config))
              throw new Error("SSG_CONFIG_MISSING");
            const configPath = path.join(tempDir, "vite.config.ts");
            await fs.writeFile(configPath, config.content);
            const contentFile = plan.workspaceFiles.find(
              (file) =>
                file.path === `/workspace/${THEME_PRERENDER_CONTENT_FILE}`,
            );
            if (!contentFile || !("content" in contentFile))
              throw new Error("SSG_CONTENT_MISSING");
            await fs.writeFile(
              path.join(tempDir, THEME_PRERENDER_CONTENT_FILE),
              contentFile.content,
            );
            // Native prerender can reject a queue task after buildApp resolves.
            // Keep that failure in a build process, not the calling server, and
            // require its successful exit before accepting any artifacts.
            const viteCli = path.join(toolchainModules, "vite/bin/vite.js");
            await runPlatformPrerenderBuild(tempDir, () =>
              promisify(execFile)(
                process.execPath,
                [
                  "--unhandled-rejections=strict",
                  viteCli,
                  "build",
                  "--app",
                  "--config",
                  configPath,
                  "--logLevel",
                  "error",
                ],
                {
                  cwd: tempDir,
                  env: {
                    PATH: process.env.PATH,
                    HOME: tempDir,
                    NODE_ENV: "production",
                    WRANGLER_SEND_METRICS: "false",
                    ...(process.platform === "win32"
                      ? { SystemRoot: process.env.SystemRoot }
                      : {}),
                  },
                  timeout: Math.max(
                    1,
                    this.maxDurationMs - (Date.now() - startTime),
                  ),
                  maxBuffer: 1024 * 1024,
                },
              ),
            );
            return;
          }
          const builder = await createBuilder({
            root: tempDir,
            base: "/",
            configFile: false,
            plugins: [
              cloudflare({ viteEnvironment: { name: "ssr" } }),
              tailwindcss(),
              tanstackStart(),
              viteReact(),
              ...(themeBaseUrlPlugin ? [themeBaseUrlPlugin] : []),
              securityPlugin,
            ],
            worker: { plugins: workerPlugins },
            // As the generated config: no PostCSS config is looked for or run.
            css: { postcss: { plugins: [] } },
            resolve: {
              alias: [...morphSdkAliases, ...themeAliases],
            },
            build: {
              outDir: startOutDir,
              emptyOutDir: true,
              minify: true,
              cssMinify: true,
              sourcemap: false,
            },
            logLevel: "silent",
          });
          await builder.buildApp();
        })();
        let startTimeoutTimer: NodeJS.Timeout | null = null;
        const startTimeoutPromise = new Promise((_, reject) => {
          startTimeoutTimer = setTimeout(() => {
            reject(
              new Error(
                `TIMEOUT: TanStack Start Theme build exceeded maximum allowed duration of ${this.maxDurationMs}ms`,
              ),
            );
          }, this.maxDurationMs);
        });
        try {
          await Promise.race([startBuildPromise, startTimeoutPromise]);
        } finally {
          if (startTimeoutTimer) clearTimeout(startTimeoutTimer);
        }
      }

      const previewOutDir = routeRegistry
        ? path.join(outDir, "preview")
        : outDir;

      const previewConfig: InlineConfig = {
        root: tempDir,
        base: "./",
        configFile: false,
        plugins: [
          // Eliminate server implementations from BOTH browser artifacts.
          ...(routeRegistry
            ? [tanstackStart({ router: { basepath: "/" } })]
            : [createThemePreviewServerStubPlugin()]),
          tailwindcss(),
          viteReact(),
          ...(themeBaseUrlPlugin ? [themeBaseUrlPlugin] : []),
          securityPlugin,
          ...(routeRegistry
            ? [
                createThemeStartStaticPreviewPlugin({
                  indexHtml: path.join(tempDir, "index.html"),
                  outDir: previewOutDir,
                }),
              ]
            : []),
        ],
        worker: { plugins: workerPlugins },
        // As the generated config: no PostCSS config is looked for or run.
        css: { postcss: { plugins: [] } },
        resolve: {
          alias: [...morphSdkAliases, ...themeAliases],
        },
        build: {
          outDir: previewOutDir,
          emptyOutDir: true,
          minify: true,
          cssMinify: true,
          sourcemap: false,
          rollupOptions: {
            onwarn(warning, defaultHandler) {
              addLog("warn", warning.message);
              if (process.env.NODE_ENV !== "test") {
                defaultHandler(warning);
              }
            },
          },
        },
        logLevel: "silent" as const,
      };
      const buildPromise = routeRegistry
        ? createBuilder(previewConfig).then((builder) =>
            builder.build(builder.environments.client!),
          )
        : viteBuild(previewConfig);

      let timeoutTimer: NodeJS.Timeout | null = null;
      const timeoutPromise = new Promise((_, reject) => {
        timeoutTimer = setTimeout(() => {
          reject(
            new Error(
              `TIMEOUT: Theme build exceeded maximum allowed duration of ${this.maxDurationMs}ms`,
            ),
          );
        }, this.maxDurationMs);
      });

      try {
        await Promise.race([buildPromise, timeoutPromise]);
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
      }

      // The dist output as a listing: each file's size and sha256 taken from
      // the disk, nothing held. The limits are checked from the listing, and
      // a file is read only when the store asks for it.
      const listed = await listLocalFiles(outDir);

      if (listed.length === 0) {
        const msg =
          "DIST_NOT_FOUND: Vite build did not produce any output files";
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

      const limitExceeded = outputLimitExceeded(
        listed,
        {
          maxOutputFiles: this.maxOutputFiles,
          maxOutputSizeBytes: this.maxOutputSizeBytes,
          maxOutputFileBytes: this.maxOutputFileBytes,
        },
        // A copy of a binary input (public/) is not the output's to pay for.
        input.binaryFiles ?? [],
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

      const outputMime = rasterOutputMime(input.binaryFiles, getMimeType);
      const artifacts: ThemeBuildArtifactFile[] = listed.map((file) => ({
        ...file,
        mimeType: outputMime(file.path, file.sha256),
      }));

      // One rule with the sandbox runner. That runner checks prerendered pages
      // first; this test-only runner used to check them last, so a build
      // missing both now reports the pages, as production always did.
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
        `Build completed successfully with ${artifacts.length} dist files.`,
      );

      return keepUntilReleased({
        success: true,
        artifacts,
        manifestJson: manifest,
        diagnosticsJson: { warnings: [] },
        logs,
        durationMs: Date.now() - startTime,
        contentDependency: sealedContentGiven ? "dependent" : "independent",
      });
    } catch (err) {
      const errMessage = err instanceof Error ? err.message : String(err);
      addLog("error", `Build failed: ${errMessage}`);

      const diagnostic: ThemeBuildDiagnostic = {
        severity: "error",
        message: errMessage,
      };

      // Extract location metadata if available on Rollup/Vite error
      if (err && typeof err === "object") {
        const anyErr = err as any;
        if (anyErr.id) diagnostic.file = String(anyErr.id);
        if (anyErr.loc?.line) diagnostic.line = Number(anyErr.loc.line);
        if (anyErr.loc?.column) diagnostic.column = Number(anyErr.loc.column);
        if (anyErr.code) diagnostic.code = String(anyErr.code);
      }

      return {
        success: false,
        errorMessage: errMessage,
        diagnosticsJson: {
          stage: "compiler",
          errors: [diagnostic],
          ...(err instanceof PlatformPrerenderContentError
            ? { refusedReads: err.refusedReads }
            : {}),
        },
        logs,
        durationMs: Date.now() - startTime,
      };
    } finally {
      // Securely delete isolated temp workspace directory, unless a
      // successful result now owns it (deleted by its `release`).
      if (!handedOver) await deleteWorkspace();
    }
  }

  /**
   * A native Start build: the project's own configuration, through Morph's
   * wrapper (import guard, and the frozen content for prerendering), with the
   * pinned toolchain's packages and nothing of this process's environment
   * but what Vite needs to run. The output is then held to the same limits
   * as a platform build and verified by the native artifact rule.
   *
   * It runs the project's `vite.config.*` in Node on this machine, as the
   * local Live Preview sidecar runs a Theme's dev server: a development and
   * test path only, behind the native-build switch.
   */
  private async runNativeBuild(
    input: ThemeBuildRunnerInput,
    context: {
      tempDir: string;
      addLog: (level: "info" | "warn" | "error", message: string) => void;
      logs: ThemeBuildRunnerLog[];
      startTime: number;
    },
  ): Promise<ThemeBuildRunnerResult> {
    const native = themeFramework(input.framework, this.frameworks).build
      .native;
    return runNativeBuildPasses({
      input,
      routeRegistry: native.routeRegistry(input.files),
      addLog: context.addLog,
      // Each pass builds in its own copy of the sources: nothing a pass
      // writes, its record of refused reads included, reaches the next.
      pass: async (prerenderContent) => {
        const workDir = await fs.mkdtemp(`${context.tempDir}-pass-`);
        const deletePass = () =>
          fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
        // A pass that succeeded is read from its own copy afterwards: the
        // copy is deleted by the result's `release`. A pass that failed or
        // threw deletes it here, before the next pass or the way out.
        let kept = false;
        try {
          await fs.cp(context.tempDir, workDir, { recursive: true });
          const result = await this.runNativeBuildPass(
            input,
            { ...context, tempDir: workDir },
            prerenderContent,
          );
          if (!result.success) return result;
          kept = true;
          return { ...result, release: releaseOnce(deletePass) };
        } finally {
          if (!kept) await deletePass();
        }
      },
    });
  }

  /** One native build in `context.tempDir`, with what its prerender may read. */
  private async runNativeBuildPass(
    input: ThemeBuildRunnerInput,
    context: {
      tempDir: string;
      addLog: (level: "info" | "warn" | "error", message: string) => void;
      logs: ThemeBuildRunnerLog[];
      startTime: number;
    },
    prerenderContent: NativePrerenderContent,
  ): Promise<ThemeBuildRunnerResult> {
    const { tempDir, addLog, logs, startTime } = context;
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
    const nonce = randomBytes(16).toString("hex");
    const externalAssets = input.externalAssets ?? [];
    if (externalAssets.length > 0 && !input.readBinaryFile) {
      return fail(
        "external-assets",
        "EXTERNAL_ASSET_LOADER_MISSING: The build holds cached external assets but nothing can read their bytes.",
      );
    }
    const recordedToolchain = themeToolchainById(input.toolchainId!)!;
    const plan = native.plan(input.files, {
      allowedPackages: native.allowedPackages(
        this.approvedDependencies,
        recordedToolchain,
      ),
      prerenderContent,
      nonce,
      toolchain: recordedToolchain,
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

    // Over what the shared loop wrote: the plan's files are the sources with
    // the editor's markers removed, plus Morph's config copy and wrapper.
    for (const file of plan.workspaceFiles) {
      const fullPath = path.resolve(tempDir, file.path);
      const rel = path.relative(tempDir, fullPath);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        return fail(
          "security-containment",
          `WORKSPACE_PATH_ESCAPE: File path "${file.path}" escapes workspace root`,
        );
      }
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, file.content);
    }
    if (externalAssets.length > 0) {
      const writtenDigests = new Set<string>();
      const blobsRoot = path.join(tempDir, EXTERNAL_ASSET_BLOBS_DIR);
      await fs.mkdir(blobsRoot, { recursive: true });
      for (const asset of externalAssets) {
        if (writtenDigests.has(asset.digest)) continue;
        let bytes: Uint8Array | null;
        try {
          bytes = await input.readBinaryFile!(asset.digest);
        } catch {
          return fail(
            "external-assets",
            `EXTERNAL_ASSET_INTEGRITY_FAILED: Cached external asset blob "${asset.digest}" could not be read.`,
          );
        }
        if (
          !bytes ||
          bytes.byteLength !== asset.sizeBytes ||
          calculateThemeSourceSha256(bytes) !== asset.digest
        ) {
          return fail(
            "external-assets",
            `EXTERNAL_ASSET_INTEGRITY_FAILED: Cached external asset blob "${asset.digest}" failed size or SHA-256 verification.`,
          );
        }
        await fs.writeFile(path.join(blobsRoot, asset.digest), bytes);
        bytes = null;
        writtenDigests.add(asset.digest);
      }
      const manifestTarget = path.join(tempDir, EXTERNAL_ASSET_MANIFEST_PATH);
      await fs.mkdir(path.dirname(manifestTarget), { recursive: true });
      await fs.writeFile(
        manifestTarget,
        serializeOfflineExternalAssetsManifest(nonce, externalAssets),
        "utf8",
      );
      const preloadTarget = path.join(tempDir, EXTERNAL_ASSET_PRELOAD_PATH);
      await fs.mkdir(path.dirname(preloadTarget), { recursive: true });
      await fs.writeFile(
        preloadTarget,
        externalAssetPreloadSource({ workspaceRoot: tempDir, nonce }),
        "utf8",
      );
    }
    // The pinned toolchain, linked as the workspace's node_modules when the
    // workspace was laid out; each pass's copy carries the link.
    const toolchainModules = localThemeToolchainModules(recordedToolchain);

    const [command, ...args] = plan.command;
    const cli =
      command === "vite"
        ? [
            path.join(toolchainModules, "vite/bin/vite.js"),
            ...args,
            "--logLevel",
            "error",
          ]
        : command === "astro"
          ? [path.join(toolchainModules, "astro/bin/astro.mjs"), ...args]
          : null;
    if (!cli) {
      return fail("native-plan", `NATIVE_COMMAND: unexpected "${command}".`);
    }
    addLog(
      "info",
      `Executing native ${framework.id} build: ${command} ${args.join(" ")}`,
    );
    let buildFailure: { stage: string; message: string } | undefined;
    try {
      if (plan.prebuildSteps && plan.prebuildSteps.length > 0) {
        const preloadPath = path.join(
          tempDir,
          ASTRO_PREBUILD_OFFLINE_PRELOAD_PATH,
        );
        await fs.mkdir(path.dirname(preloadPath), { recursive: true });
        await fs.writeFile(preloadPath, prebuildOfflinePreloadSource(), "utf8");
        for (const step of plan.prebuildSteps) {
          if (step.kind !== "script") {
            addLog("info", `Executing prebuild step: ${astroPrebuildStepLabel(step)}`);
            await runLocalAstroPrebuildStep(
              step,
              tempDir,
              {
                modules: toolchainModules,
                configPath: args[args.indexOf("--config") + 1]!,
                env: {
                  NODE_ENV: "production",
                  ...plan.env,
                  ...(externalAssets.length > 0
                    ? {
                        NODE_OPTIONS: [
                          plan.env.NODE_OPTIONS,
                          `--import ./${EXTERNAL_ASSET_PRELOAD_PATH}`,
                        ]
                          .filter(Boolean)
                          .join(" "),
                      }
                    : {}),
                },
              },
              this.maxDurationMs - (Date.now() - startTime),
            );
            continue;
          }
          const scriptPath = step.path;
          const resolvedScript = path.resolve(tempDir, scriptPath);
          const relScript = path.relative(tempDir, resolvedScript);
          if (relScript.startsWith("..") || path.isAbsolute(relScript)) {
            throw new Error(
              `NATIVE_PREBUILD_UNSUPPORTED: Script path "${scriptPath}" escapes workspace root.`,
            );
          }
          addLog("info", `Executing controlled offline prebuild: node ${scriptPath}`);
          await promisify(execFile)(
            process.execPath,
            [
              "--unhandled-rejections=strict",
              "--import",
              preloadPath,
              scriptPath,
            ],
            {
              cwd: tempDir,
              env: {
                PATH: process.env.PATH,
                HOME: tempDir,
                NODE_ENV: "production",
                WRANGLER_SEND_METRICS: "false",
                ASTRO_TELEMETRY_DISABLED: "1",
                ...(process.platform === "win32"
                  ? { SystemRoot: process.env.SystemRoot }
                  : {}),
              },
              timeout: Math.max(1, this.maxDurationMs - (Date.now() - startTime)),
              maxBuffer: 16 * 1024 * 1024,
            },
          );
        }
      }
      if (plan.authorSteps) {
        await runLocalAuthorSteps(plan.authorSteps.before, tempDir, toolchainModules, () =>
          this.maxDurationMs - (Date.now() - startTime));
      }
      await promisify(execFile)(
        process.execPath,
        ["--unhandled-rejections=strict", ...cli],
        {
          cwd: tempDir,
          env: {
            PATH: process.env.PATH,
            HOME: tempDir,
            NODE_ENV: "production",
            WRANGLER_SEND_METRICS: "false",
            ...plan.env,
            ...(externalAssets.length > 0
              ? {
                  NODE_OPTIONS: [
                    plan.env.NODE_OPTIONS,
                    `--import ./${EXTERNAL_ASSET_PRELOAD_PATH}`,
                  ]
                    .filter(Boolean)
                    .join(" "),
                }
              : {}),
            ...(process.platform === "win32"
              ? { SystemRoot: process.env.SystemRoot }
              : {}),
          },
          timeout: Math.max(1, this.maxDurationMs - (Date.now() - startTime)),
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      if (plan.authorSteps) {
        const { after } = plan.authorSteps;
        const placed = after.length === 0 ? { ok: true as const } : await withAuthorSiteOutput(
          (command) => promisify(execFile)("sh", ["-c", command], { cwd: tempDir }).then(
            ({ stdout }) => ({ ok: true, stdout }),
            () => ({ ok: false }),
          ),
          async () => {
            await runLocalAuthorSteps(after, tempDir, toolchainModules, () =>
              this.maxDurationMs - (Date.now() - startTime));
            return { ok: true };
          },
        );
        if (!placed.ok) throw new Error("NATIVE_COMMAND: " + placed.reason);
      }
      if (plan.pagesFunctionsCompile) {
        await fs.mkdir(path.join(tempDir, ".morph"), { recursive: true });
        const wranglerEntry = path.join(
          path.resolve(process.cwd(), "node_modules/wrangler/bin/wrangler.js"),
        );
        addLog("info", "Compiling Cloudflare Pages Functions with official Wrangler.");
        await promisify(execFile)(
          process.execPath,
          [wranglerEntry, ...plan.pagesFunctionsCompile.args],
          {
            cwd: tempDir,
            env: {
              PATH: process.env.PATH,
              HOME: tempDir,
              CI: "true",
              WRANGLER_SEND_METRICS: "false",
              WRANGLER_HIDE_BANNER: "true",
              ...(process.platform === "win32"
                ? { SystemRoot: process.env.SystemRoot }
                : {}),
            },
            timeout: Math.max(1, this.maxDurationMs - (Date.now() - startTime)),
            maxBuffer: 16 * 1024 * 1024,
          },
        );
      }
    } catch (error) {
      const detail = error as {
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      // The workspace is read anyway: its records may say why, as a refused
      // content read does when the build stops on it.
      buildFailure = {
        stage: "compiler",
        message: nativeBuildFailureMessage(
          [detail.stderr, detail.stdout].filter(Boolean).join("\n") ||
            detail.message ||
            String(error),
        ),
      };
    }

    // The workspace as a listing: each file's size and sha256 taken from the
    // disk, nothing held. The checks read what they scan, one file at a
    // time; the artifact's files are read when they are stored.
    let listed: ThemeBuildOutputFile[];
    if (input.framework === "astro" && staticAstroConfig(input.files)) {
      try {
        listed = await listStaticFiles({
          ...this.nativeWorkspaceBudget(input),
          scan: async () =>
            (
              await promisify(execFile)(
                process.execPath,
                ["-e", staticScan, tempDir],
                { cwd: tempDir, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
              )
            ).stdout,
          read: async (relative) =>
            new Uint8Array(await fs.readFile(path.join(tempDir, relative))),
        });
      } catch (error) {
        const failure = staticCollectionFailure(error);
        return fail(failure.stage, failure.message);
      }
    } else {
      listed = await listLocalFiles(tempDir, {
        skipDirectories: ["node_modules"],
      });
    }
    // A build that succeeded is held to the per-file limit over everything
    // it left, before anything is read. Exact admitted binary source inputs
    // under `src/` (e.g., high-res images resized into smaller outputs) are
    // not build outputs and are exempt; all outputs remain strictly bounded.
    if (!buildFailure) {
      const admittedSourceInputs = new Set(
        (input.binaryFiles ?? [])
          .filter((file) => file.path.startsWith("src/"))
          .map((file) => `${file.path}\0${file.sizeBytes}\0${file.digest}`),
      );
      const oversized = listed.find(
        (file) =>
          file.size > this.maxOutputFileBytes &&
          !admittedSourceInputs.has(
            `${file.path}\0${file.size}\0${file.sha256}`,
          ),
      );
      if (oversized) {
        return fail(
          "output-limits",
          `LIMIT_EXCEEDED: The native build left ${oversized.path} (${oversized.size} bytes) in the workspace, over the limit of ${this.maxOutputFileBytes} bytes for one file.`,
        );
      }
    }
    const outputs = themeBuildOutputs(listed, {
      maxReadBytes: this.maxOutputFileBytes,
    });

    return nativeBuildResult({
      input,
      outputs,
      routeRegistry,
      nonce,
      frameworks: this.frameworks,
      buildFailure,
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
  }

  /**
   * How much a native build may leave in its workspace, toolchain aside:
   * what was laid out (the sources, the binary files) and at most the
   * output limits again. A bound on the listing, checked before any read.
   */
  private nativeWorkspaceBudget(input: ThemeBuildRunnerInput): {
    maxFiles: number;
    maxBytes: number;
  } {
    const binaryFiles = input.binaryFiles ?? [];
    const textBlobFiles = input.textBlobFiles ?? [];
    const externalAssetBlobs = [
      ...new Map(
        (input.externalAssets ?? []).map((asset) => [asset.digest, asset]),
      ).values(),
    ];
    return {
      maxFiles:
        this.maxSourceFiles +
        binaryFiles.length +
        textBlobFiles.length +
        (externalAssetBlobs.length > 0 ? externalAssetBlobs.length + 2 : 0) +
        2 * this.maxOutputFiles,
      maxBytes:
        this.maxSourceSizeBytes +
        binaryFiles.reduce((sum, file) => sum + file.sizeBytes, 0) +
        textBlobFiles.reduce((sum, file) => sum + file.sizeBytes, 0) +
        externalAssetBlobs.reduce((sum, asset) => sum + asset.sizeBytes, 0) +
        (externalAssetBlobs.length > 0 ? 512 * 1024 : 0) +
        this.maxOutputSizeBytes,
    };
  }
}
