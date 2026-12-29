import type { StorefrontThemeBuildContentDependency } from "@/db/storefront.schema";
import type {
  StorefrontThemeBuildInput,
  ThemeBuildBinaryFile,
  ThemeBuildTextBlobFile,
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

/**
 * One file of a build's output, described without its bytes.
 *
 * A build may leave thousands of files and hundreds of megabytes; Core runs
 * in 128 MB. So a file says what it is — where it goes, how many bytes, and
 * their sha256 — and gives its bytes only when asked, one file at a time.
 * Whoever reads a file checks the bytes against `size` and `sha256`
 * (`readVerifiedThemeBuildArtifact`) and lets go of them before reading the
 * next.
 */
export type ThemeBuildArtifactFile = {
  /** Relative path in dist bundle, e.g. "index.html", "assets/index.js", "assets/index.css" */
  path: string;
  /** Standard MIME type (e.g. "text/html", "application/javascript", "text/css") */
  mimeType: string;
  /** The exact byte count of what `read` returns. */
  size: number;
  /**
   * Lowercase hex SHA-256 of what `read` returns, taken where the bytes were
   * produced (the build's container, or the local build's disk), not from a
   * copy Core was handed.
   */
  sha256: string;
  /**
   * The file's bytes, exactly as produced, fetched when called. Each call is
   * a fresh read and the file keeps no copy, so the caller alone decides how
   * long the bytes live. May reject; never resolves to other bytes silently —
   * the reader's check against `sha256` is what makes that true.
   */
  read(): Promise<Uint8Array>;
  /**
   * The build only copied this file from the `public/` file at the same path
   * and read it for nothing else (build-public-files.ts).
   */
  publicCopy?: true;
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
  /**
   * Lets go of whatever the artifacts' `read` needs: the build's container,
   * its temporary directory. A runner that lists its outputs where they were
   * written keeps that place alive after `run` returns, so whoever holds the
   * result calls this exactly when it is done reading — after the artifacts
   * are stored, or as soon as it decides not to store them — on success,
   * failure and a thrown error alike. Never rejects for the caller to act
   * on, and calling it again does nothing. Absent when nothing is held.
   * After it, no artifact can be read.
   */
  release?(): Promise<void>;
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
 * - Runner = Compile & Bundle (lists dist artifacts where they were built; produces manifest, diagnostics, logs)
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
  textBlobFiles?: ReadonlyArray<Readonly<ThemeBuildTextBlobFile>>;
  externalAssets?: StorefrontThemeBuildInput["externalAssets"];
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
  /**
   * The files to build in place of `files`: the same paths, some with their
   * Hide guards, still being planned. Given only to a runner that
   * `takesPendingFiles`, which waits for them before it lays out any of the
   * Theme's files and fails where they cannot be had. Never rejects.
   */
  guardedFiles?: Promise<ThemeBuildGuardedFiles>;
}>;

export type ThemeBuildGuardedFiles =
  | Readonly<{ ok: true; files: StorefrontThemeBuildInput["files"] }>
  | Readonly<{ ok: false; message: string }>;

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
  /** Its container is prepared while `guardedFiles` are still planned. */
  readonly takesPendingFiles?: boolean;
  run(input: ThemeBuildRunnerInput): Promise<ThemeBuildRunnerResult>;
}
