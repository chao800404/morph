import { rasterOutputMime } from "./build-public-files";
import { startBuildNeedsSeal } from "../theme-framework/native-start-ssg";
import type { NativeBuildWarning } from "../theme-framework/cloudflare-native-build";
import { staticAstroConfig } from "../theme-framework/astro-static-output";
import { astroStaticPagePaths } from "./astro-static-page-paths";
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
import { siteMigrationArtifactFiles } from "../site-bindings/site-migration-artifact";
import type {
  ThemeBuildArtifactFile,
  ThemeBuildArtifactManifest,
  ThemeBuildRunnerInput,
  ThemeBuildRunnerLog,
  ThemeBuildRunnerResult,
} from "./theme-build-runner.types";
import {
  asThemeBuildOutputs,
  heldThemeBuildOutputFile,
  outputLimitExceeded,
  type ThemeBuildOutputsInput,
} from "./theme-build-outputs";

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
      if (staticAstro) astroStaticPagePaths(input.files, snapshot.collections ?? {});
    } catch (error) {
      return {
        success: false,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
    const sealed = await options.pass(
      await createNativePrerenderContent(snapshot, options.routeRegistry, {
        files: input.files,
      }),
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
      { files: input.files },
    ),
  );
  return second.success
    ? { ...second, contentDependency: "dependent" }
    : second;
}

const FAILURE_HEAD_CHARS = 6_000;
const FAILURE_TAIL_CHARS = 2_000;

const UNSAVED_EXTERNAL_ASSET_RE =
  /EXTERNAL_ASSET_NOT_CACHED|FailedToFetchRemoteImageDimensions/;
const UNSAVED_EXTERNAL_ASSET_HINT =
  "The build needs an external image or font that is not saved with this site. Open Code, choose External build assets, and save them.\n";

/**
 * A failed native build's message, from what the build printed. The first
 * error printed is usually the cause and the last its consequence — the
 * prerender server's stack, then the Response Start threw on seeing a 500 —
 * so a long output keeps both ends, not just the tail. A build reads external
 * files only from what the author saved, which the framework's own error
 * cannot say, so that comes first.
 */
export function nativeBuildFailureMessage(output: string): string {
  const hint = UNSAVED_EXTERNAL_ASSET_RE.test(output)
    ? UNSAVED_EXTERNAL_ASSET_HINT
    : "";
  if (output.length <= FAILURE_HEAD_CHARS + FAILURE_TAIL_CHARS) {
    return `NATIVE_BUILD_FAILED: ${hint}${output}`;
  }
  const omitted = output.length - FAILURE_HEAD_CHARS - FAILURE_TAIL_CHARS;
  return `NATIVE_BUILD_FAILED: ${hint}${output.slice(0, FAILURE_HEAD_CHARS)}\n… ${omitted} characters omitted …\n${output.slice(-FAILURE_TAIL_CHARS)}`;
}

/**
 * A native build's result from the files it wrote, the same for every
 * runner: collected into Morph's artifact layout, held to the runner's
 * output limits, verified by the native artifact rule, and described by the
 * native manifest. Where the files lie — a temporary directory, a
 * container — is the runner's; what counts as a native artifact is not.
 *
 * The workspace is a listing, never the files' bytes. The checks read the
 * records and the text they scan, one file at a time; the limits are held
 * from the listing's sizes; and each artifact is the listed file itself,
 * described by the size and sha256 taken where it was written and read only
 * when it is stored.
 */
export async function nativeBuildResult(options: {
  input: ThemeBuildRunnerInput;
  /** The workspace after the build, by workspace-relative path. */
  outputs: ThemeBuildOutputsInput;
  routeRegistry: ThemeRouteRegistry | null;
  limits: Readonly<{
    maxOutputFiles: number;
    maxOutputSizeBytes: number;
    /** The most bytes one artifact file may be; absent, no such limit. */
    maxOutputFileBytes?: number;
  }>;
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
}): Promise<ThemeBuildRunnerResult> {
  const { input, routeRegistry, limits, logs, addLog, startTime } = options;
  const outputs = asThemeBuildOutputs(options.outputs);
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
    // A record that cannot be read as listed says nothing: the build's own
    // failure stands.
    const cause = await Promise.resolve(
      native.failedBuildCause?.(outputs, nonce),
    ).catch(() => null);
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
    let records: Awaited<ReturnType<typeof native.prerenderRecordsFailure>>;
    try {
      records = await native.prerenderRecordsFailure(outputs, nonce);
    } catch (error) {
      // A record that could not be read as listed is no proof of anything.
      return fail(
        "prerender-records",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (records) return fail(records.stage, records.message);
  } else {
    // A page that read Morph content while prerendering, and was refused,
    // holds component defaults where the author's content belongs; Start
    // reports it as built. The read is the evidence, not the HTML.
    let refused: Uint8Array | undefined;
    try {
      refused = await outputs.read(NATIVE_PRERENDER_REFUSED_READS_PATH);
    } catch (error) {
      // The record exists but is not what the listing says: a read may have
      // been refused, so the build is not taken as one that read nothing.
      return fail(
        "prerender-records",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (refused !== undefined) {
      return fail("prerender-content", nativeRefusedReadsMessage(refused));
    }
  }

  let collected: Awaited<ReturnType<typeof native.collect>>;
  try {
    collected = await native.collect(
      outputs,
      nonce,
      input.files.map((file) => ({ path: file.path, content: file.content })),
      input.contentSnapshot?.collections,
    );
  } catch (error) {
    return fail(
      "output-collection",
      error instanceof Error ? error.message : String(error),
    );
  }

  // Each artifact is the listed file under its artifact path: the size and
  // sha256 taken where the build wrote it, and a read that fetches the bytes
  // when the store asks. Nothing is read here, so the limits are held from
  // the listing alone.
  const outputMime = rasterOutputMime(input.binaryFiles, options.mimeType);
  const artifacts: ThemeBuildArtifactFile[] = [...collected.files].map(
    ([relPath, file]) => ({
      path: relPath,
      mimeType: outputMime(relPath, file.sha256),
      size: file.size,
      sha256: file.sha256,
      read: file.read,
    }),
  );
  // The site's D1 migrations, copied from its sources beside the Worker
  // (`site-migrations/`) for Build Preview's local database. Publish reads
  // the build's source revision instead, so a copy never decides a deploy.
  const siteBindings =
    "metadata" in collected ? collected.metadata?.siteBindings : undefined;
  for (const migration of await siteMigrationArtifactFiles(
    siteBindings,
    input.files.map((file) => ({ path: file.path, content: file.content })),
  )) {
    if (collected.files.has(migration.path)) continue;
    const held = heldThemeBuildOutputFile(migration.path, migration.content);
    artifacts.push({
      path: migration.path,
      mimeType: options.mimeType(migration.path),
      size: held.size,
      sha256: held.sha256,
      read: held.read,
    });
  }
  // A copy of a binary input the build was given does not spend the
  // output's allowance: those bytes were admitted with the Theme's files.
  const limitExceeded = outputLimitExceeded(
    artifacts,
    limits,
    input.binaryFiles ?? [],
  );
  if (limitExceeded) return fail("output-limits", limitExceeded);

  // What the collector noticed in the build's own output (an ignored
  // routing setting) joins the plan's notices.
  if ("warnings" in collected && collected.warnings) {
    for (const warning of collected.warnings) {
      diagnosticWarnings.push({
        severity: "warning" as const,
        message: warning.message,
        ...(warning.code ? { code: warning.code } : {}),
        ...(warning.path ? { file: warning.path } : {}),
      });
    }
  }

  const staticEntry =
    "staticEntry" in collected ? collected.staticEntry : undefined;
  // The collector read it from the Worker config the build wrote and checked
  // it: Nitro names `index.mjs` where the Cloudflare plugin names `index.js`.
  const workerEntry = collected.workerEntry;
  try {
    native.verifyArtifact({
      staticEntry,
      workerEntry,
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
    artifactEntry: staticEntry ?? workerEntry ?? native.artifactEntry,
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
        ? {
            ...native.manifestMetadata(routeRegistry, undefined, workerEntry),
            ...collected.metadata,
          }
        : native.manifestMetadata(routeRegistry, staticEntry, workerEntry),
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
