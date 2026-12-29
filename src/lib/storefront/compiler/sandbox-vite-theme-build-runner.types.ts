import { GENERATED_THEME_DEPENDENCY_VERSIONS } from "./theme-sandbox-dependencies.generated";

export type SandboxViteThemeBuildRunnerOptions = {
  id?: string;
  version?: string;
  /**
   * Maximum execution time before aborting build in milliseconds.
   *
   * A hang detector rather than a performance bound: it exists so a build that
   * has stopped progressing cannot hold a container indefinitely. See the default
   * in `cloudflare-sandbox-vite-theme-build-runner` for why it sits far above
   * measured build times instead of near them.
   */
  maxDurationMs?: number;
  /**
   * The whole time of one build, from the runner's start to its result
   * (default: `THEME_BUILD_DEADLINE_MS`, theme-build-deadline.ts, which sits
   * under the platform's limit on the Queue consumer a build runs in). Every
   * step gets the lesser of its own timeout and what is left.
   */
  deadlineMs?: number;
  /** Maximum number of virtual source files allowed (default: 200) */
  maxSourceFiles?: number;
  /** Maximum total size of input source files in bytes (default: 5MB) */
  maxSourceSizeBytes?: number;
  /** Maximum number of output dist files allowed (default: 5000) */
  maxOutputFiles?: number;
  /** Maximum total size of output dist artifacts in bytes (default: 300MB) */
  maxOutputSizeBytes?: number;
  /** Maximum size of one output dist file in bytes (default: 25MiB) */
  maxOutputFileBytes?: number;

  /** Maximum number of log lines captured (default: 500) */
  maxLogLines?: number;
  /** Custom directory prefix for temp build workspaces */
  workDirPrefix?: string;
  /** Whitelist of approved module names that themes are permitted to import */
  approvedDependencies?: readonly string[];
  /**
   * The server's Astro switch (`MORPH_ASTRO_THEMES`, never in production):
   * whether a build recorded as Astro is built. Off, it is refused before any
   * workspace exists, as before Astro had an adapter.
   */
  astroThemes?: boolean;
};

/**
 * The most text a build takes inline. An import keeps up to
 * `IMPORT_INLINE_TOTAL_TEXT_JSON_BYTES` (6 MiB) of a site inline, so a lower
 * limit here refuses to build a site Morph has just accepted. The rest is for
 * edits made since and the files Morph adds. Text stored as blobs is counted
 * with the binary input.
 */
export const THEME_BUILD_MAX_INLINE_SOURCE_BYTES = 8 * 1024 * 1024;

/**
 * What a build may leave as its artifact, for every runner. The limits are
 * held from the listing of the outputs (file count, each file's size, their
 * sum) before any file is read. No file is ever held with another: Core
 * reads one, checks it against the listing, stores it and lets it go, so the
 * per-file limit is what bounds memory, and it sits well inside a Worker
 * isolate's 128 MB.
 */
export const THEME_BUILD_OUTPUT_LIMITS = Object.freeze({
  maxFiles: 5000,
  maxTotalBytes: 300 * 1024 * 1024,
  maxFileBytes: 25 * 1024 * 1024,
});

/**
 * The most binary input a Theme holds (`THEME_PUBLIC_LIMITS.maxTotalBytes`,
 * theme-public-files.ts; held equal by theme-build-outputs.test.ts). Kept
 * here as a number so what reads a build's artifact in a container need not
 * load the upload rules.
 */
const THEME_BINARY_INPUT_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * The most a build's artifact can be: its output, and one copy of each
 * binary input the build copied into it (`admittedInputCopies`,
 * theme-build-outputs.ts). The runner holds a build to its own inputs
 * exactly; this is the bound for a reader that does not know them.
 */
export const THEME_BUILD_ARTIFACT_MAX_BYTES =
  THEME_BUILD_OUTPUT_LIMITS.maxTotalBytes + THEME_BINARY_INPUT_MAX_BYTES;

/**
 * Default allowlist for local builds and isolated runner callers. It is
 * generated from cms.config.ts so tests and development use the same policy
 * as the server-side Theme build factory.
 */
export const DEFAULT_APPROVED_DEPENDENCIES: readonly string[] = Object.freeze(
  Object.keys(GENERATED_THEME_DEPENDENCY_VERSIONS),
);
