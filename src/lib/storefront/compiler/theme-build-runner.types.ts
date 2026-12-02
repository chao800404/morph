import type { StorefrontThemeBuildContentDependency } from "@/db/storefront.schema";
import type {
  StorefrontThemeBuildInput,
  ThemeBuildBinaryFile,
} from "@/lib/storefront/dto/storefront-theme-build.dto";

export type ThemeBuildDiagnosticSeverity = "info" | "warning" | "error";

export type ThemeBuildDiagnostic = {
  severity: ThemeBuildDiagnosticSeverity;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  code?: string;
};

export type ThemeBuildRunnerLog = {
  timestamp: string;
  level: "info" | "warn" | "error";
  message: string;
};

export type ThemeBuildArtifactFile = {
  /** Relative path in dist bundle, e.g. "index.html", "assets/index.js", "assets/index.css" */
  path: string;
  /** File contents in raw string or binary buffer */
  content: string | Uint8Array;
  /** Standard MIME type (e.g. "text/html", "application/javascript", "text/css") */
  mimeType: string;
  /** Size in bytes */
  sizeBytes?: number;
};

export type ThemeBuildArtifactManifest = {
  entry: string;
  filesCount: number;
  inputHash: string;
  bundleFiles?: Array<{
    path: string;
    sizeBytes: number;
    mimeType: string;
  }>;
  cssChunks?: string[];
  jsChunks?: string[];
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
};

/**
 * The route manifest of a build: the record the build's own generator run
 * wrote (design-route-manifest.md section 1), as Core read and accepted it.
 * `json` is the record's text, byte for byte; `digest` is Core's digest of
 * the route files the build laid out.
 */
export type ThemeBuildRouteManifest = Readonly<{
  json: string;
  digest: string;
}>;

export type ThemeBuildRunnerSuccessResult = {
  success: true;
  artifacts: ThemeBuildArtifactFile[];
  manifestJson: ThemeBuildArtifactManifest;
  diagnosticsJson?: {
    errors?: ThemeBuildDiagnostic[];
    warnings?: ThemeBuildDiagnostic[];
    diagnostics?: ThemeBuildDiagnostic[];
    stage?: string;
    [key: string]: unknown;
  };
  logs?: ThemeBuildRunnerLog[];
  durationMs: number;
  /**
   * Whether the artifact carries CMS content, as this run proved it: the
   * content never entered the build (`independent`), or it was given to the
   * build (`dependent`). Omitted when the runner cannot prove either, which
   * is recorded as unknown.
   */
  contentDependency?: StorefrontThemeBuildContentDependency;
  /**
   * The same-run route manifest, when the build recorded one Core accepts.
   * Null or omitted: the build has none (not a Start build, a source no
   * manifest stands for, or a record Core refused).
   */
  routeManifest?: ThemeBuildRouteManifest | null;
};

export type ThemeBuildRunnerFailureResult = {
  success: false;
  errorMessage: string;
  diagnosticsJson?: {
    errors?: ThemeBuildDiagnostic[];
    warnings?: ThemeBuildDiagnostic[];
    diagnostics?: ThemeBuildDiagnostic[];
    stage?: string;
    [key: string]: unknown;
  };
  logs?: ThemeBuildRunnerLog[];
  durationMs?: number;
};

/**
 * Discriminated union for theme build runner results.
 *
 * Separation of Responsibility:
 * - Runner = Compile & Bundle (produces dist artifacts, manifest, diagnostics, logs)
 * - Artifact Storage (Phase 4B-6) = Persist artifacts to R2 (produces immutable artifactPrefix)
 */
export type ThemeBuildRunnerResult =
  ThemeBuildRunnerSuccessResult | ThemeBuildRunnerFailureResult;

/**
 * Immutable, deep readonly input passed to the runner.
 * The runner must never mutate the canonical build input.
 */
export type ThemeBuildRunnerInput = Readonly<{
  buildId: string;
  storefrontId: string;
  themeId: string;
  sourceRevisionId: string;
  revisionNumber: number;
  entry: string;
  inputHash: string;
  compilerId: string;
  compilerVersion: string;
  dependencies?: Readonly<Record<string, string>>;
  contentSnapshot?: StorefrontThemeBuildInput["contentSnapshot"];
  files: ReadonlyArray<Readonly<StorefrontThemeBuildInput["files"][number]>>;
  binaryFiles?: ReadonlyArray<Readonly<ThemeBuildBinaryFile>>;
  /**
   * Reads a binary file's bytes by digest, checked against it, as the runner
   * writes the file. Required whenever `binaryFiles` is not empty.
   */
  readBinaryFile?: (digest: string) => Promise<Uint8Array>;
  /** See `StorefrontThemeBuildInput.buildMode`. */
  buildMode?: StorefrontThemeBuildInput["buildMode"];
  /** See `StorefrontThemeBuildInput.framework`; absent reads as TanStack Start. */
  framework?: StorefrontThemeBuildInput["framework"];
  /** See `StorefrontThemeBuildInput.inputHashFormat`. */
  inputHashFormat?: StorefrontThemeBuildInput["inputHashFormat"];
  /** See `StorefrontThemeBuildInput.toolchainId`. */
  toolchainId?: StorefrontThemeBuildInput["toolchainId"];
  /**
   * Whether the build is still this run's to finish: its row is still
   * `building`. A runner asks before it retries anything, so a build that was
   * cancelled or taken over meanwhile is not started again. Absent, nothing
   * is retried on that basis.
   */
  stillRunning?: () => Promise<boolean>;
}>;

/**
 * Formal contract for theme build runners (e.g. SandboxViteThemeBuildRunner in Phase 4B-5).
 *
 * Security Invariant:
 * Theme and customer source files MUST NOT be evaluated (via eval, new Function, dynamic import,
 * or direct worker execution) in the Morph Core request runtime.
 * Execution must remain isolated within a sandbox process or container without access
 * to Morph Core secrets, database bindings, or production credentials.
 */
export interface ThemeBuildRunner {
  readonly id: string;
  readonly version: string;
  readonly isolation: "local-in-process" | "sandbox-container" | "fake-mock";
  run(input: ThemeBuildRunnerInput): Promise<ThemeBuildRunnerResult>;
}
