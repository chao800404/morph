import { startBuildNeedsSeal } from "../theme-framework/native-start-ssg";
import type { NativeBuildWarning } from "../theme-framework/cloudflare-native-build";
import { staticAstroConfig } from "../theme-framework/astro-static-output";
import { astroStaticPagePaths } from "./astro-route-registry";
import {
  resolveThemeFramework,
  type ThemeFrameworkOptions,
} from "../theme-framework";
import {
  NATIVE_PRERENDER_REFUSED_READS_PATH,
  NATIVE_PRERENDER_WITHOUT_SNAPSHOT,
  createNativePrerenderContent,
  nativeRefusedReadsMessage,
  type NativePrerenderContent,
} from "./theme-prerender-content";
import type { ThemeRouteRegistry } from "./theme-route-registry";
import type {
  ThemeBuildArtifactFile,
  ThemeBuildArtifactManifest,
  ThemeBuildRunnerInput,
  ThemeBuildRunnerLog,
  ThemeBuildRunnerResult,
} from "./theme-build-runner.types";
import { themeBuildArtifactFromBytes } from "./theme-build-artifact-file";

/**
 * A native build, run so that its result says whether the artifact carries
 * CMS content — proven by the build, not declared by the Theme.
 *
 * Static Astro and fixed Start pages with a publication bind to the
 * snapshot immediately, even when a component does not read it. Unsealed
 * Start builds can still preview content-free pages. Registration requires
 * the snapshot, so those outputs cannot become published static pages.
 *
 * For other builds the first pass gets no content at all: the sealed snapshot is not in the
 * build's process, so whatever it produces cannot contain it, whatever the
 * project's own config does at build time. If that pass succeeds the
 * artifact is `independent`. If its prerender read Morph content (refused,
 * and recorded), the build is run again from a clean workspace with the
 * sealed content, and that artifact is `dependent`. Any other failure is the
 * build's own and is returned as it is.
 *
 * `pass` runs one complete build in a workspace holding nothing of an
 * earlier pass.
 */
export async function runNativeBuildPasses(options: {
  input: ThemeBuildRunnerInput;
  routeRegistry: ThemeRouteRegistry | null;
  addLog(level: "info" | "warn" | "error", message: string): void;
  pass(
    prerenderContent: NativePrerenderContent,
  ): Promise<ThemeBuildRunnerResult>;
}): Promise<ThemeBuildRunnerResult> {
  const { input } = options;
  const staticAstro =
    input.framework === "astro" && staticAstroConfig(input.files);
  const staticStart =
    (input.framework ?? "tanstack-start") === "tanstack-start" &&
    startBuildNeedsSeal(input.files);
  if (staticAstro || (staticStart && input.contentSnapshot)) {
    const snapshot = input.contentSnapshot;
    if (
      !snapshot?.publicationId ||
      snapshot.storefrontId !== input.storefrontId ||
      snapshot.themeId !== input.themeId
    ) {
      return {
        success: false,
        errorMessage: staticAstro
          ? "ASTRO_STATIC_SNAPSHOT_REQUIRED: Seal the site before building."
          : "START_STATIC_SNAPSHOT_REQUIRED: Seal the site before building.",
      };
    }
    try {
      if (staticAstro) astroStaticPagePaths(input.files);
    } catch (error) {
      return {
        success: false,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
    const sealed = await options.pass(
      await createNativePrerenderContent(snapshot, options.routeRegistry),
    );
    return sealed.success
      ? { ...sealed, contentDependency: "dependent" }
      : sealed;
  }
  const first = await options.pass(NATIVE_PRERENDER_WITHOUT_SNAPSHOT);
  if (first.success) return { ...first, contentDependency: "independent" };
  if (
    !options.input.contentSnapshot ||
    first.diagnosticsJson?.stage !== "prerender-content"
  ) {
    return first;
  }
  options.addLog(
    "info",
    "Prerendering read Morph content: building again with this build's sealed content.",
  );
  const second = await options.pass(
    await createNativePrerenderContent(
      options.input.contentSnapshot,
      options.routeRegistry,
    ),
  );
  return second.success
    ? { ...second, contentDependency: "dependent" }
    : second;
}

const FAILURE_HEAD_CHARS = 6_000;
const FAILURE_TAIL_CHARS = 2_000;

/**
 * A failed native build's message, from what the build printed. The first
 * error printed is usually the cause and the last its consequence — the
 * prerender server's stack, then the Response Start threw on seeing a 500 —
 * so a long output keeps both ends, not just the tail.
 */
export function nativeBuildFailureMessage(output: string): string {
  if (output.length <= FAILURE_HEAD_CHARS + FAILURE_TAIL_CHARS) {
    return `NATIVE_BUILD_FAILED: ${output}`;
  }
  const omitted = output.length - FAILURE_HEAD_CHARS - FAILURE_TAIL_CHARS;
  return `NATIVE_BUILD_FAILED: ${output.slice(0, FAILURE_HEAD_CHARS)}\n… ${omitted} characters omitted …\n${output.slice(-FAILURE_TAIL_CHARS)}`;
}

/**
 * A native build's result from the files it wrote, the same for every
 * runner: collected into Morph's artifact layout, held to the runner's
 * output limits, verified by the native artifact rule, and described by the
 * native manifest. Where the files were read from — a temporary directory,
 * a container — is the runner's; what counts as a native artifact is not.
 */
export function nativeBuildResult(options: {
  input: ThemeBuildRunnerInput;
  /** The workspace's files after the build, by workspace-relative path. */
  outputs: ReadonlyMap<string, Uint8Array | string>;
  routeRegistry: ThemeRouteRegistry | null;
  limits: Readonly<{ maxOutputFiles: number; maxOutputSizeBytes: number }>;
  mimeType(path: string): string;
  isText(mimeType: string): boolean;
  logs: ThemeBuildRunnerLog[];
  addLog(level: "info" | "warn" | "error", message: string): void;
  startTime: number;
  /** The pass's nonce, for frameworks whose prerender records carry one. */
  nonce?: string;
  /** Non-blocking notices from the plan: ignored files or inactive proxies. */
  warnings?: readonly NativeBuildWarning[];
  /** The server's framework switches this runner was given. */
  frameworks?: ThemeFrameworkOptions;
  /**
   * The build's own command failed, with this stage and message. Its records
   * may still say why — a refused content read, which the passes act on.
   */
  buildFailure?: Readonly<{ stage: string; message: string }>;
}): ThemeBuildRunnerResult {
  const { input, routeRegistry, limits, logs, addLog, startTime } = options;
  const diagnosticWarnings = (options.warnings ?? []).map((warning) => ({
    severity: "warning" as const,
    message: warning.message,
    ...(warning.code ? { code: warning.code } : {}),
    ...(warning.path ? { file: warning.path } : {}),
  }));
  const fail = (stage: string, msg: string): ThemeBuildRunnerResult => {
    addLog("error", msg);
    return {
      success: false,
      errorMessage: msg,
      diagnosticsJson: {
        stage,
        errors: [{ severity: "error", message: msg }],
        ...(diagnosticWarnings.length > 0
          ? { warnings: diagnosticWarnings }
          : {}),
      },
      logs,
      durationMs: Date.now() - startTime,
    };
  };

  // The framework the build records, not whichever one is the default: an
  // artifact is collected, verified and described by the rules of the
  // framework that built it.
  const framework = resolveThemeFramework(input.framework, options.frameworks);
  if (!framework.ok) return fail("framework", framework.message);
  const native = framework.framework.build.native;
  // A framework that binds its records to the pass gets nothing it can
  // accept without the pass's nonce.
  const nonce = options.nonce ?? "";

  if (options.buildFailure) {
    const cause = native.failedBuildCause?.(options.outputs, nonce);
    // The records decide the stage — a refused read is what the passes act
    // on — but the build's own output stays in the message: a build can both
    // refuse a read and fail to compile, and the compile error must not be
    // dropped for the record.
    return cause
      ? fail(
          cause.stage,
          `${cause.message}\nThe build's own output: ${options.buildFailure.message}`,
        )
      : fail(options.buildFailure.stage, options.buildFailure.message);
  }

  if (native.prerenderRecordsFailure) {
    // Decided from the records, not from the build's exit code or the HTML:
    // a Theme that catches a failed read renders its defaults and the build
    // still succeeds.
    const records = native.prerenderRecordsFailure(options.outputs, nonce);
    if (records) return fail(records.stage, records.message);
  } else {
    // A page that read Morph content while prerendering, and was refused,
    // holds component defaults where the author's content belongs; Start
    // reports it as built. The read is the evidence, not the HTML.
    const refused = options.outputs.get(NATIVE_PRERENDER_REFUSED_READS_PATH);
    if (refused !== undefined) {
      return fail("prerender-content", nativeRefusedReadsMessage(refused));
    }
  }

  let collected: ReturnType<typeof native.collect>;
  try {
    collected = native.collect(
      options.outputs,
      nonce,
      input.files.map((file) => ({ path: file.path, content: file.content })),
    );
  } catch (error) {
    return fail(
      "output-collection",
      error instanceof Error ? error.message : String(error),
    );
  }

  const files = [...collected.files];
  if (files.length > limits.maxOutputFiles) {
    return fail(
      "output-limits",
      `LIMIT_EXCEEDED: Theme dist output file count (${files.length}) exceeds limit of ${limits.maxOutputFiles}`,
    );
  }
  // The collector still works on outputs held whole in memory, so each file
  // is described from the bytes in hand and stored as those bytes. Until the
  // runners stop holding their outputs, this is where the build's size is
  // bounded by memory, not by the limits below.
  const artifacts: ThemeBuildArtifactFile[] = files.map(([relPath, content]) =>
    themeBuildArtifactFromBytes({
      path: relPath,
      content,
      mimeType: options.mimeType(relPath),
    }),
  );
  const totalBytes = artifacts.reduce(
    (sum, artifact) => sum + artifact.size,
    0,
  );
  if (totalBytes > limits.maxOutputSizeBytes) {
    return fail(
      "output-limits",
      `LIMIT_EXCEEDED: Theme dist output (${totalBytes} bytes) exceeds limit of ${limits.maxOutputSizeBytes} bytes`,
    );
  }

  const staticEntry =
    "staticEntry" in collected ? collected.staticEntry : undefined;
  try {
    native.verifyArtifact({
      staticEntry,
      artifactPaths: new Set(artifacts.map((artifact) => artifact.path)),
      routeRegistry,
      contentSnapshot: input.contentSnapshot,
    });
  } catch (error) {
    return fail(
      "artifact-verification",
      error instanceof Error ? error.message : String(error),
    );
  }

  const manifest: ThemeBuildArtifactManifest = {
    entry: input.entry,
    artifactEntry: staticEntry ?? native.artifactEntry,
    filesCount: input.files.length,
    inputHash: input.inputHash,
    bundleFiles: artifacts.map((artifact) => ({
      path: artifact.path,
      sizeBytes: artifact.size,
      mimeType: artifact.mimeType,
    })),
    cssChunks: artifacts
      .filter((artifact) => artifact.mimeType === "text/css")
      .map((artifact) => artifact.path),
    jsChunks: artifacts
      .filter((artifact) => artifact.mimeType === "application/javascript")
      .map((artifact) => artifact.path),
    // What the collector proved (a native Start build's `nativeProof`) joins
    // the framework's description; a collector that adds nothing leaves the
    // manifest as it was.
    metadata:
      "metadata" in collected && collected.metadata
        ? { ...native.manifestMetadata(routeRegistry), ...collected.metadata }
        : native.manifestMetadata(routeRegistry, staticEntry),
  };
  addLog(
    "info",
    `Native build completed with ${artifacts.length} artifact files.`,
  );
  return {
    success: true,
    artifacts,
    manifestJson: manifest,
    diagnosticsJson: { warnings: diagnosticWarnings },
    logs,
    durationMs: Date.now() - startTime,
  };
}
