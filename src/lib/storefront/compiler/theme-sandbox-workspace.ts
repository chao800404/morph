import { runWithConcurrency } from "./run-with-concurrency";
import {
  plannedRouteManifestCapture,
  ROUTE_MANIFEST_RECORD_PATH,
  routeManifestWorkspaceFiles,
} from "../theme-framework/route-manifest-container";
import { nativeProjectFileWarnings } from "../theme-framework/cloudflare-native-build";
import {
  isIgnoredThemeProjectFile,
  isMorphWorkspaceStatePath,
  THEME_WORKSPACE_VITE_CACHE_RELATIVE_DIRECTORY,
} from "./theme-workspace-path";
import { ATOMIC_WRITE_TEMP_PATTERN } from "./atomic-write-temp";
import { svgIsolationVitePluginSource } from "../theme-svg-isolation";
import {
  PREVIEW_ADDRESS_PROBE_BODY,
  PREVIEW_ADDRESS_PROBE_PATH,
  START_PREVIEW_ID_HEADER,
} from "../service/preview-address-probe";
import { themePreviewRootPublicPluginSource } from "./theme-preview-root-public";
import { themePreviewDiagnosticScriptSource } from "./theme-preview-diagnostic-script";
import { createThemeBuildBootstrap } from "./theme-router-build-bootstrap";
import {
  isPlatformOwnedThemeBuildPath,
  isThemeSourceOnlyPath,
} from "./theme-start-toolchain";
import { themePreviewServerStubPluginSource } from "./theme-preview-server-stub";
import { themeStartStaticPreviewPluginSource } from "./theme-start-static-preview";
import { themePreviewKeepIdleConnectionsPluginSource } from "./theme-preview-keep-idle-connections";
import { themePreviewRequestTracePluginSource } from "./theme-preview-request-trace";
import {
  previewDevInfrastructureGuardSource,
  SANDBOX_TOOLCHAIN_ROOT,
  THEME_PREVIEW_DEP_OPTIMIZE_EXCLUDES,
  THEME_PREVIEW_DEP_OPTIMIZE_INCLUDES,
  THEME_PREVIEW_SERVER_BASE_PATH,
  THEME_PREVIEW_SERVER_HMR_PATH,
  previewHttpHmrPluginSource,
  themePreviewContentWritePluginSource,
  themePreviewFsAllowRoots,
  themePreviewServerSourcePluginSource,
  themePreviewSsrRouteDeletePluginSource,
  themePreviewStartOptimizeDepsPluginSource,
} from "./theme-preview-dev-server";
import { GENERATED_SANDBOX_DEPENDENCY_VERSIONS } from "./theme-sandbox-dependencies.generated";
import { themePackageRoot } from "./theme-dependency-policy";
import { themeWorkerBundleGuardPluginSource } from "./theme-worker-graph-guard";
import { sha256 } from "./theme-compiler-hasher";
import { collectThemeImportProtectionDiagnosticsForBuild } from "./theme-import-protection";
import {
  THEME_PREVIEW_WORKSPACE_FINGERPRINT_RELATIVE_PATH,
  THEME_PREVIEW_WORKSPACE_MANIFEST_RELATIVE_PATH,
} from "./theme-workspace-path";
import {
  readThemePathAliases,
  renderThemeViteAliases,
} from "./theme-path-aliases";
import {
  prepareSourcesForBuild,
  prepareSourcesForLivePreview,
} from "@/lib/storefront/source-language/tsx-source-language";
import { GENERATED_PREVIEW_BRIDGE_SOURCES } from "./preview-bridge-sources.generated";
import { previewBridgeIdentity } from "./preview-bridge-identity";
import type { PreviewBridgeIdentity } from "../editor/preview-serving";
import type { ThemePreviewDevServer } from "../theme-framework/theme-framework.types";
import {
  THEME_MORPH_SDK_MODULES,
  themeMorphSdkAliasesSource,
  themeMorphSdkFiles,
} from "./theme-morph-sdk";
import {
  themePreviewBridgeEntrySource,
  THEME_PREVIEW_BRIDGE_PATH,
} from "./theme-preview-bridge-entry";
import type { ThemeBuildDiagnostic } from "./theme-build-runner.types";
import {
  THEME_PREVIEW_START_CLIENT_PATH,
  THEME_PREVIEW_START_WORKER_PATH,
  themePreviewStartClientSource,
  themePreviewStartWorkerSource,
} from "./theme-preview-start-runtime";
import {
  THEME_PREVIEW_ROUTE_EVIDENCE_PATH,
  previewRouteEvidenceTokenPluginSource,
  themePreviewRouteEvidenceSource,
} from "./theme-preview-route-evidence";
import { resolveThemeStartServerEntry } from "./theme-start-toolchain";
import { themePrerenderOptions } from "./theme-prerender";
import {
  NATIVE_PRERENDER_REFUSED_READS_PATH,
  THEME_PRERENDER_CONTENT_FILE,
  themePrerenderContentPluginSource,
  type ThemePrerenderContent,
} from "./theme-prerender-content";
import type { ThemeBuildContentSnapshot } from "../dto/storefront-theme-build.dto";
import type { AstroHidePreviewPlan } from "../theme-framework/astro-hide-plan";
import {
  THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH,
  THEME_PREVIEW_CONTENT_FILE_PATHS,
  THEME_PREVIEW_CONTENT_MODULE_PATH,
  THEME_PREVIEW_CONTENT_SNAPSHOT_MODULE_PATH,
  themePreviewContentDataSource,
  themePreviewContentModuleSource,
  themePreviewContentPluginSource,
  themePreviewContentSnapshotModuleSource,
  previewContentWithoutTicket,
  type ThemePreviewContentSnapshot,
} from "./theme-preview-content";

/**
 * Lays out the container workspace a Theme is compiled or served from.
 *
 * A build and the Live Preview dev server need the same workspace: the same
 * Theme files, the same generated entry, the same pinned `package.json` and
 * the same `vite.config.ts` carrying the dependency allowlist and path
 * containment. Two copies of that would drift, and the preview is exactly
 * where a drift stays invisible until a customer's build disagrees with what
 * they were shown.
 */

/**
 * The part of a sandbox session this needs.
 *
 * Narrower than the full session on purpose: laying out a workspace is
 * writing files, and nothing here should be able to execute anything.
 */

/** `.morph/records`: where a workspace's own runs leave records for Morph. */
const ROUTE_MANIFEST_RECORDS_DIRECTORY = ROUTE_MANIFEST_RECORD_PATH.slice(
  0,
  ROUTE_MANIFEST_RECORD_PATH.lastIndexOf("/"),
);

export type ThemeWorkspaceWriter = {
  writeFile(filePath: string, content: string | Uint8Array): Promise<void>;
  mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<void>;
  /**
   * Present on persistent Sandbox sessions. Together these let a complete
   * materialization remove files that belonged to an older Theme plan.
   * Fresh, one-shot build writers may omit them because they have no prior
   * workspace to reconcile.
   */
  listFiles?(
    dirPath: string,
    options?: { recursive?: boolean; includeHidden?: boolean },
  ): Promise<{
    success: boolean;
    files: ReadonlyArray<{
      absolutePath: string;
      type: "file" | "directory" | "symlink" | "other";
    }>;
  }>;
  deleteFile?(filePath: string): Promise<unknown>;
  /**
   * Present on a writer that can lay files out several to a call (a
   * Sandbox session, through `sandboxBulkWriter`). A full materialization
   * then goes through it: one call per file and per directory is more than
   * an invocation may make for the largest Theme.
   */
  openBulk?(): ThemeWorkspaceBulkWriter;
};

/** See `SandboxBulkWriter` (sandbox-file-writer.ts), which this mirrors. */
export type ThemeWorkspaceBulkWriter = Readonly<{
  mkdirs(directories: readonly string[]): Promise<void>;
  write(file: {
    path: string;
    content: string | Uint8Array;
    sha256?: string;
  }): Promise<void>;
  flush(): Promise<void>;
  close(): Promise<void>;
}>;

/**
 * A binary file by reference: its bytes stay in the immutable blob store
 * until the moment they are written.
 *
 * A plan holds only this. Holding the bytes would keep every image of a
 * Theme in memory for the length of a start — up to the whole `public/`
 * quota, several times over once encoded for transport — inside a Worker
 * that has 128 MB in all.
 */
export type ThemeWorkspaceBinaryRef = Readonly<{
  /** SHA-256 of the bytes; their address in the blob store. */
  digest: string;
  sizeBytes: number;
}>;

export type ThemeWorkspaceTextFile = Readonly<{
  path: string;
  content: string;
}>;
export type ThemeWorkspaceBinaryFile = Readonly<{
  path: string;
  binary: ThemeWorkspaceBinaryRef;
}>;
export type ThemeWorkspaceFile =
  ThemeWorkspaceTextFile | ThemeWorkspaceBinaryFile;

export function isBinaryWorkspaceFile(
  file: ThemeWorkspaceFile,
): file is ThemeWorkspaceBinaryFile {
  return "binary" in file;
}

/**
 * Reads one binary file's bytes when it is about to be written.
 *
 * The caller vouches for them: it reads them from the blob store, whose read
 * checks them against the digest. The size is checked again here.
 */
export type ThemeWorkspaceBinaryLoader = (
  ref: ThemeWorkspaceBinaryRef,
  path: string,
) => Promise<Uint8Array>;

const WORKSPACE_WRITE_CONCURRENCY = 8;

/**
 * Default number of binary loads. Each is held from the moment its load starts
 * until its write returns, so at most this many files' bytes — each at most
 * the per-file quota, plus whatever the writer encodes them into — are ever
 * in memory together.
 */
export const WORKSPACE_BINARY_CONCURRENCY = 2;

export { runWithConcurrency };

/**
 * Why the workspace is being written.
 *
 * `build` produces an artifact and keeps the Theme's source exactly as
 * authored. `preview-server` feeds a dev server, where a module that exports
 * anything but components drops out of React Fast Refresh — so the
 * co-located `contentFields` declaration, which has no runtime role, is
 * lifted out of the copy that is served.
 */
export type ThemeWorkspaceMode = "build" | "preview-server";

export type PrepareThemeWorkspaceInput = Readonly<{
  session: ThemeWorkspaceWriter;
  files: readonly ThemeWorkspaceFile[];
  /** Reads a binary file when it is written; see `materializeThemeSandboxWorkspace`. */
  loadBinary?: ThemeWorkspaceBinaryLoader;
  entry: string;
  buildId: string;
  dependencies?: Readonly<Record<string, string>>;
  approvedDependencies: ReadonlySet<string>;
  mode: ThemeWorkspaceMode;
  contentSnapshot?: ThemeBuildContentSnapshot;
  prerenderContent?: ThemePrerenderContent;
  /** Platform-only local builder target; Sandbox retains its existing env selection. */
  buildTarget?: "runtime";
  /** Render-only draft data, available solely to a preview workspace. */
  previewContent?: ThemePreviewContentSnapshot;
  /**
   * An Astro Live Preview's Hide plan (D3), made by Core with the `.astro`
   * parser from these same files (`planAstroHidePreviewGuards`). Absent, the
   * Astro planner lays out every page unguarded, which fails a page whose
   * Document hides a section. Ignored by every other framework.
   */
  astroHidePlan?: AstroHidePreviewPlan;
  /**
   * What serves a preview workspace (PROTOTYPE, `preview-server` only).
   *
   * `client`, the default, is today's browser-only Vite app under
   * `THEME_PREVIEW_SERVER_BASE_PATH`. `start` runs the Start server itself
   * in workerd, at the root path, the way the runtime build is configured;
   * see `theme-preview-start-runtime.ts`. Ignored for a Theme without Start
   * routes and for a build.
   */
  previewRuntime?: ThemePreviewRuntime;
}>;

export type ThemePreviewRuntime = "client" | "start";

export type PlanThemeWorkspaceInput = Omit<
  PrepareThemeWorkspaceInput,
  "session" | "entry"
> &
  Readonly<{
    /**
     * The Theme's entry file. `null` only for a preview of a framework whose
     * adapter says its preview does not use one (`preview.entryFile`); a
     * planner that needs one refuses `null` rather than guessing a file.
     */
    entry: string | null;
    /**
     * Filesystem root the generated `vite.config.ts` names.
     *
     * File paths in the plan stay in the workspace vocabulary — `/workspace/...`
     * — because a `ThemeWorkspaceWriter` translates them to wherever the
     * workspace really is. The generated config is different: it is source a
     * *toolchain* reads, and every path in it is resolved by that toolchain
     * against the real filesystem. In a container the two happen to be the same
     * string; a server running out of a checkout has them differ, and a config
     * still naming `/workspace` there fails its own containment check on the
     * first import.
     *
     * Defaults to the container's root, so the container's workspace is
     * unchanged.
     */
    hostWorkspaceRoot?: string;
    /**
     * Where the pinned toolchain's `node_modules` is, for the same config.
     *
     * Names a namespace, not a dependency list: the package allowlist is
     * separate and does not move with it.
     */
    toolchainRoot?: string;
    /**
     * The packages the Theme's source may import, when they are the ones its
     * own lockfile installs (theme-dependency-install.ts) and not the
     * framework's fixed list. Read by the Astro preview plan only.
     */
    allowedPackages?: readonly string[];
    /**
     * Packages the install plan added that the lockfile does not install
     * (`suppliedPackages`): importable by Morph's own preview Worker entry
     * and by nothing of the Theme's. Read by the Astro preview plan only.
     */
    platformPackages?: readonly string[];
    /**
     * Whether a TanStack Start Theme that carries its own build
     * configuration (`vite.config.*`, `wrangler.json(c)`) is previewed with
     * it (`MORPH_NATIVE_START_BUILD`, `nativeStartBuildEnabled`; decided by
     * the Worker that starts the preview). Absent or false, such a Theme's
     * Live Preview is refused (`NATIVE_START_BUILD_UNAVAILABLE`), as its
     * build is, rather than served with the platform's configuration.
     * Read only by the Start adapter's planner
     * (tanstack-start-native-preview.ts); this planner ignores it.
     */
    nativeStartBuild?: boolean;
  }>;

export type ThemeWorkspacePlanFile = ThemeWorkspaceFile;

export type PrepareThemeWorkspaceResult =
  | Readonly<{
      ok: true;
      workspaceRoot: string;
      routeRegistry: ReturnType<
        typeof createThemeBuildBootstrap
      >["routeRegistry"];
      /** Modules whose `contentFields` export was lifted, preview only. */
      hoistedContentFields: readonly string[];
      /** Elements given editor identity per file, preview only. */
      annotatedElements: Readonly<Record<string, number>>;
      /** Content slots given a section wrapper, per file. */
      previewSections: Readonly<Record<string, readonly string[]>>;
      /** Editor attributes removed per file, build only. */
      strippedEditorMarkers: Readonly<Record<string, number>>;
      /** Preview behaviour that will differ from the build, and why. */
      previewWarnings: ReadonlyArray<{ path: string; message: string }>;
      /** Exact final workspace bytes, before the cache marker is added. */
      workspaceFiles: readonly ThemeWorkspacePlanFile[];
      /** Changes whenever any generated or authored workspace byte changes. */
      workspaceFingerprint: string;
      /**
       * The preview bridge these files lay out, read from them: null for a
       * build, and for a plan whose bridge cannot be read (unknown). Absent
       * from a planner that does not lay one out.
       */
      previewBridge?: PreviewBridgeIdentity | null;
      /**
       * How this workspace's dev server is started, when the plan says so
       * itself rather than its framework (`preview.devServer`): a Start
       * Theme previewed with its own configuration (`vite-dev`). Absent, the
       * framework's answer stands. Both transports read it.
       */
      devServer?: ThemePreviewDevServer;
    }>
  | Readonly<{
      ok: false;
      stage: string;
      errorMessage: string;
      errors: ThemeBuildDiagnostic[];
    }>;

/**
 * Pinned exact toolchain versions for deterministic sandbox workspaces. The
 * generator derives this root-package map from cms.config.ts and the same
 * manifest is copied into Dockerfile.sandbox at image-build time.
 */
export const PINNED_SANDBOX_DEPENDENCIES: Readonly<Record<string, string>> =
  GENERATED_SANDBOX_DEPENDENCY_VERSIONS;

function packageRoot(specifier: string): string {
  if (specifier.startsWith("@")) {
    return specifier.split("/").slice(0, 2).join("/");
  }
  return specifier.split("/")[0] ?? specifier;
}

/**
 * Changes whenever any byte of a planned workspace changes. A binary file
 * counts by its digest: the same bytes have the same one, and spelling them
 * out here would put every image into the fingerprint. Every framework's
 * preview workspace is fingerprinted by this one rule.
 */
export function themeWorkspaceFingerprint(
  workspaceFiles: readonly ThemeWorkspacePlanFile[],
): string {
  const contentPath = `/workspace/${THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH}`;
  return sha256(
    JSON.stringify({
      format: 1,
      files: [...workspaceFiles]
        .sort((left, right) => left.path.localeCompare(right.path))
        .map((file) => ({
          path: file.path,
          content: isBinaryWorkspaceFile(file)
            ? {
                type: "blob",
                digest: file.binary.digest,
                sizeBytes: file.binary.sizeBytes,
              }
            : {
                type: "text",
                // A snapshot's ticket orders writes; it is not content.
                value:
                  file.path === contentPath
                    ? previewContentWithoutTicket(file.content)
                    : file.content,
              },
        })),
    }),
  );
}

/**
 * The Theme file that would configure PostCSS for a build rooted at the
 * workspace, if any: the files PostCSS's config loader looks for at the root,
 * and a `postcss` field in the root package.json.
 */
function themePostcssConfigFile(
  files: readonly ThemeWorkspaceFile[],
): string | null {
  for (const file of files) {
    const path = file.path.replace(/\\/g, "/").replace(/^\.\//, "");
    if (
      /^postcss\.config\.(?:[cm]?[jt]s|json)$/.test(path) ||
      /^\.postcssrc(?:\.(?:json|ya?ml|[cm]?[jt]s))?$/.test(path)
    ) {
      return path;
    }
    if (path === "package.json" && !isBinaryWorkspaceFile(file)) {
      try {
        const parsed: unknown = JSON.parse(file.content);
        if (parsed && typeof parsed === "object" && "postcss" in parsed) {
          return "the postcss field of package.json";
        }
      } catch {
        // Not JSON: not a PostCSS config either.
      }
    }
  }
  return null;
}

export function planThemeSandboxWorkspace(
  input: PlanThemeWorkspaceInput,
): PrepareThemeWorkspaceResult {
  return planThemeWorkspace(input, null);
}

/**
 * What a Start Live Preview that runs the Theme's own build configuration
 * takes from Morph's side of the workspace (tanstack-start-native-preview.ts).
 */
export type OwnStartConfigPreview = Readonly<{
  /**
   * The Theme's server entry as the preview Worker at the workspace root
   * imports it: the `main` of the project's checked Wrangler config.
   */
  serverEntry: string;
  /**
   * Apply the site's D1 migrations to the dev server's local database at the
   * first request (site-binding-live-preview.ts); the config's plugin serves
   * the virtual module the preview Worker imports.
   */
  siteD1Migrations?: boolean;
}>;

/**
 * The editor's part of a full Start Live Preview, for a Theme that brings
 * its own `vite.config.*` and `wrangler.json(c)`: the file-language passes
 * (editor identity, `contentFields` lift), the import protection, the
 * bridge, the draft content, the Morph SDK copy, the route manifest's
 * capture and the preview Worker around the Theme's own entry.
 *
 * None of the managed build's own configuration: no generated
 * `vite.config.ts`, `wrangler.json` or pinned `package.json` (the Theme's own
 * `package.json` is kept as written), and none of the managed pipeline's
 * refusals that the Theme's own configuration answers for itself — a PostCSS
 * config, a `tsconfig.json` path shape the managed aliases cannot express, an
 * `index.html`. The caller lays the Theme's configuration and Morph's wrapper
 * around it out beside these files, and has already run the native build's
 * own checks (`planNativeStartBuild`). The Theme's configuration files are
 * not among the files returned.
 */
export function planOwnConfigStartPreviewWorkspace(
  input: PlanThemeWorkspaceInput,
  own: OwnStartConfigPreview,
): PrepareThemeWorkspaceResult {
  return planThemeWorkspace(
    { ...input, mode: "preview-server", previewRuntime: "start" },
    own,
  );
}

function planThemeWorkspace(
  {
    files: authoredFiles,
    entry,
    buildId,
    dependencies,
    approvedDependencies,
    mode,
    contentSnapshot,
    prerenderContent,
    buildTarget,
    previewContent,
    previewRuntime,
    hostWorkspaceRoot: requestedHostWorkspaceRoot,
    toolchainRoot: requestedToolchainRoot,
  }: PlanThemeWorkspaceInput,
  own: OwnStartConfigPreview | null,
): PrepareThemeWorkspaceResult {
  if (entry === null) {
    const errorMessage =
      "THEME_ENTRY_MISSING: This Theme has no entry file to start from.";
    return {
      ok: false,
      stage: "entry",
      errorMessage,
      errors: [{ severity: "error", message: errorMessage }],
    };
  }
  // A PostCSS config is refused, not left out: the platform's CSS pipeline
  // (Tailwind through @tailwindcss/vite, PostCSS options inline in the
  // generated config) never runs it, so leaving it out would build and show
  // a Theme styled differently from what its author wrote.
  // A Theme with its own build configuration runs its own CSS pipeline.
  const postcssConfig = own ? null : themePostcssConfigFile(authoredFiles);
  if (postcssConfig) {
    const errorMessage = `THEME_POSTCSS_CONFIG_UNSUPPORTED: Managed builds use Morph's CSS pipeline (Tailwind via @tailwindcss/vite) and do not run a Theme's PostCSS configuration; remove ${postcssConfig} or move the Theme to a native build.`;
    return {
      ok: false,
      stage: "build-config",
      errorMessage,
      errors: [{ severity: "error", message: errorMessage }],
    };
  }
  // The project's own build configuration and committed route tree stay in
  // the Theme's source; this workspace uses the platform's configuration and
  // regenerates the route tree, so they are left out rather than refused.
  // Nor is a Theme's own file under `.morph/records` or `.morph/vite-cache`:
  // those directories are Morph's in every workspace
  // (`isMorphWorkspaceStatePath`).
  const requestedFiles = authoredFiles.filter(
    (file) =>
      !isThemeSourceOnlyPath(file.path) &&
      !isMorphWorkspaceStatePath(file.path) &&
      !isIgnoredThemeProjectFile(file.path),
  );
  // A build ships none of the editor's attributes. The Theme's stored source
  // keeps them — that is where a hand-written marker is doing its job — but a
  // shopper has no use for them, and they describe the Theme's own source on
  // every page.
  const textOf = (file: ThemeWorkspaceFile) =>
    isBinaryWorkspaceFile(file) ? "" : file.content;
  const { bindings, hoist, strippedEditorMarkers, files } = (() => {
    const textFiles = requestedFiles.map((file) => ({
      path: file.path,
      content: textOf(file),
    }));
    const strip = mode === "build" ? prepareSourcesForBuild(textFiles) : null;
    const strippedByPath = new Map(
      (strip?.files ?? []).map((file) => [file.path, file.content]),
    );
    const sourceFiles: readonly ThemeWorkspaceFile[] = requestedFiles.map(
      (file) =>
        !isBinaryWorkspaceFile(file) && strippedByPath.has(file.path)
          ? { path: file.path, content: strippedByPath.get(file.path)! }
          : file,
    );

    // The file-language passes, in the order they must run (identity first,
    // then the lift; see prepareSourcesForLivePreview).
    const livePreview =
      mode === "preview-server"
        ? prepareSourcesForLivePreview(
            sourceFiles.map((file) => ({
              path: file.path,
              content: textOf(file),
            })),
          )
        : null;
    const previewBindings = livePreview?.bindings ?? null;
    const boundFiles: readonly ThemeWorkspaceFile[] = sourceFiles.map(
      (file, index) =>
        !isBinaryWorkspaceFile(file) && previewBindings
          ? { path: file.path, content: previewBindings.files[index]!.content }
          : file,
    );

    const previewHoist = livePreview?.hoist ?? null;
    const hoistedByPath = new Map(
      (previewHoist?.hoisted ?? []).map((path) => [
        path,
        previewHoist!.files.find((file) => file.path === path)!.content,
      ]),
    );
    const preparedFiles: readonly ThemeWorkspaceFile[] = boundFiles.map(
      (file) =>
        hoistedByPath.has(file.path)
          ? { path: file.path, content: hoistedByPath.get(file.path)! }
          : file,
    );
    return {
      bindings: previewBindings
        ? {
            annotated: previewBindings.annotated,
            hideGuarded: previewBindings.hideGuarded,
            sections: previewBindings.sections,
            skipped: previewBindings.skipped,
            warnings: previewBindings.warnings,
          }
        : null,
      hoist: previewHoist
        ? {
            hoisted: previewHoist.hoisted,
            skipped: previewHoist.skipped,
          }
        : null,
      strippedEditorMarkers: strip?.stripped ?? {},
      files: preparedFiles,
    };
  })();

  // Where the plan's file paths live. Always the container vocabulary, because
  // a writer is what turns it into a real location.
  const workspaceRoot = "/workspace";
  // Where the *toolchain* that reads the generated config will run. The same
  // place as the container's workspace, unless a caller says otherwise.
  const hostWorkspaceRoot = requestedHostWorkspaceRoot ?? workspaceRoot;
  const toolchainRoot = requestedToolchainRoot ?? SANDBOX_TOOLCHAIN_ROOT;
  // Interpolated into the generated config as strings rather than spliced in as
  // text: a host path can contain anything a path can, including a quote.
  const hostRootLiteral = JSON.stringify(hostWorkspaceRoot);
  const hostPathLiteral = (suffix: string) =>
    JSON.stringify(`${hostWorkspaceRoot}${suffix}`);
  // Assemble the complete workspace before touching the container. Besides
  // avoiding a partially-written workspace when validation fails, this lets
  // independent directory and file operations share a bounded number of
  // Sandbox RPCs instead of paying one round trip at a time.
  const pendingWrites = new Map<string, string | ThemeWorkspaceBinaryRef>();
  const queueWorkspaceFile = (
    filePath: string,
    content: string | ThemeWorkspaceBinaryRef,
  ) => {
    pendingWrites.set(filePath, content);
  };

  // Write virtual files into container workspace
  let hasCustomIndexHtml = false;
  const cssFiles: string[] = [];
  let routeRegistry: ReturnType<
    typeof createThemeBuildBootstrap
  >["routeRegistry"] = null;

  for (const file of files) {
    const fullPath = `${workspaceRoot}/${file.path.replace(/\\/g, "/")}`;
    queueWorkspaceFile(
      fullPath,
      isBinaryWorkspaceFile(file) ? file.binary : file.content,
    );

    if (file.path === "index.html") {
      hasCustomIndexHtml = true;
    }
    if (file.path.endsWith(".css")) {
      cssFiles.push(file.path);
    }
  }

  const bootstrap = createThemeBuildBootstrap({
    files: files.map((file) => ({
      path: file.path,
      content: textOf(file),
    })),
    entry: entry,
    cssFiles,
    exposeRouterForPreview: mode === "preview-server",
  });
  routeRegistry = bootstrap.routeRegistry;

  const pathAliasConfig = readThemePathAliases(
    files.map((file) => ({
      path: file.path,
      content: textOf(file),
    })),
  );
  // The managed config renders these aliases; a Theme with its own config
  // resolves its imports with it, so a shape the managed aliases cannot
  // express is not this preview's to refuse.
  if (!own && pathAliasConfig.diagnostics.length > 0) {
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
    return {
      ok: false,
      stage: "path-aliases",
      errorMessage: firstError,
      errors,
    };
  }

  const importProtectionDiagnostics =
    collectThemeImportProtectionDiagnosticsForBuild(
      files.map((file) => ({
        path: file.path,
        content: textOf(file),
      })),
      {
        entry: entry,
        hasStartRuntime: Boolean(routeRegistry),
        nativeStartCompilation:
          Boolean(routeRegistry) &&
          (mode === "build" || previewRuntime === "start"),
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
    const firstError = errors[0]?.message ?? "Theme import protection failed.";
    return {
      ok: false,
      stage: "import-protection",
      errorMessage: firstError,
      errors,
    };
  }
  if (hasCustomIndexHtml && routeRegistry && !own) {
    throw new Error(
      "CUSTOM_INDEX_HTML_UNSUPPORTED: TanStack Start Theme routes use the platform-owned preview document.",
    );
  }

  // The Start server itself serves this preview, in workerd, at the root.
  const startPreview =
    mode === "preview-server" &&
    previewRuntime === "start" &&
    Boolean(routeRegistry);

  if (routeRegistry) {
    const routerFile = files.find(
      (file) => file.path.replace(/\\/g, "/") === "src/router.tsx",
    );
    if (!routerFile) {
      throw new Error(
        "MISSING_START_ROUTER: TanStack Start Theme requires src/router.tsx exporting getRouter().",
      );
    }
  }
  // The platform's Wrangler config; a Theme with its own has Morph's checked
  // copy of that one instead (tanstack-start-native-preview.ts).
  if (routeRegistry && !own) {
    queueWorkspaceFile(
      `${workspaceRoot}/wrangler.json`,
      JSON.stringify(
        {
          name: `morph-theme-${buildId}`
            .toLowerCase()
            .replace(/[^a-z0-9-]/g, "-")
            .slice(0, 63),
          compatibility_date: "2025-09-02",
          compatibility_flags: ["nodejs_compat"],
          // A Start preview enters through the platform's wrapper, which
          // decides what Theme server code may reach. No bindings either way.
          main: startPreview
            ? `./${THEME_PREVIEW_START_WORKER_PATH}`
            : resolveThemeStartServerEntry(files),
        },
        null,
        2,
      ),
    );
  }

  // The Morph SDK and its Start thin entry, which the config below resolves
  // `@morph/sdk` and `@morph/sdk/start` to (theme-morph-sdk.ts). Written after
  // the Theme's files, so a Theme file at the same path is replaced, never
  // used. Start Themes only: the thin entry wraps Start's request.
  if (routeRegistry) {
    for (const module of themeMorphSdkFiles()) {
      queueWorkspaceFile(`${workspaceRoot}/${module.path}`, module.content);
    }
  }

  // The route manifest's capture (route-manifest-container.ts), only
  // where this workspace's Vite runs Start's route generator and is started
  // with the hook: the runtime build and the Start Live Preview. The
  // client-only preview mounts a synthesized tree and runs no generator.
  if (routeRegistry && (mode === "build" || startPreview)) {
    for (const file of routeManifestWorkspaceFiles(
      mode === "build" ? "build" : "dev",
    )) {
      queueWorkspaceFile(`${workspaceRoot}/${file.path}`, file.content);
    }
  }

  if (startPreview) {
    queueWorkspaceFile(
      `${workspaceRoot}/${THEME_PREVIEW_START_WORKER_PATH}`,
      // One content snapshot per request, as the Astro preview pins it: a
      // render's reads (merged, page-only, layout) never mix two snapshots.
      themePreviewStartWorkerSource(
        buildId,
        own ? own.serverEntry : resolveThemeStartServerEntry(files),
        // No stamp: the Start editor reads none, and the Worker's own
        // Server-Timing would replace the dev server's morph-instance.
        {
          pinRequestSnapshot: true,
          stampServedContent: false,
          preloadBridge: true,
          routeEvidence: true,
          ...(own?.siteD1Migrations ? { siteD1Migrations: true } : {}),
        },
      ),
    );
    // What the running server's own router says about a route delta, for
    // the start that laid it out (theme-preview-route-evidence.ts).
    queueWorkspaceFile(
      `${workspaceRoot}/${THEME_PREVIEW_ROUTE_EVIDENCE_PATH}`,
      themePreviewRouteEvidenceSource(),
    );
    queueWorkspaceFile(
      `${workspaceRoot}/${THEME_PREVIEW_START_CLIENT_PATH}`,
      themePreviewStartClientSource(),
    );
  }

  // Generate bootstrap entry and index.html if needed. A Start preview has
  // neither: Start renders the document, and the Worker entry adds the
  // preview's scripts to it.
  if (!hasCustomIndexHtml && !startPreview) {
    const bootstrapPath = `${workspaceRoot}/__entry.tsx`;
    queueWorkspaceFile(bootstrapPath, bootstrap.content);

    const indexPath = `${workspaceRoot}/index.html`;
    const indexHtml = `<!DOCTYPE html>
<html lang="en">
  <head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Storefront Theme</title>${
      mode === "preview-server"
        ? `\n<script>${themePreviewDiagnosticScriptSource()}</script>`
        : ""
    }
  </head>
  <body>
<div id="root"${mode === "preview-server" ? ' data-storefront-preview-root="true"' : ""}></div>
<script type="module" src="/__entry.tsx"></script>${
      mode === "preview-server"
        ? `\n<script type="module" src="/${THEME_PREVIEW_BRIDGE_PATH}"></script>`
        : ""
    }
  </body>
</html>
`;
    queueWorkspaceFile(indexPath, indexHtml);
  }

  if (mode === "preview-server") {
    // The container holds no Morph code, so the protocol the bridge speaks
    // travels with the Theme. Written under src/morph/preview/ rather than
    // beside the author's components, so it is obvious this is platform code
    // and not something they wrote.
    for (const module of GENERATED_PREVIEW_BRIDGE_SOURCES) {
      queueWorkspaceFile(`${workspaceRoot}/${module.path}`, module.content);
    }
    queueWorkspaceFile(
      `${workspaceRoot}/${THEME_PREVIEW_BRIDGE_PATH}`,
      themePreviewBridgeEntrySource(),
    );
    queueWorkspaceFile(
      `${workspaceRoot}/${THEME_PREVIEW_CONTENT_MODULE_PATH}`,
      themePreviewContentModuleSource(),
    );
    queueWorkspaceFile(
      `${workspaceRoot}/${THEME_PREVIEW_CONTENT_SNAPSHOT_MODULE_PATH}`,
      themePreviewContentSnapshotModuleSource(previewContent),
    );
    queueWorkspaceFile(
      `${workspaceRoot}/${THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH}`,
      themePreviewContentDataSource(previewContent),
    );
  }

  // Write controlled package.json with exact pinned dependencies (deterministic toolchain)
  const dependenciesObj: Record<string, string> = {};
  for (const dep of approvedDependencies) {
    const root = packageRoot(dep);
    const version =
      PINNED_SANDBOX_DEPENDENCIES[dep] ?? PINNED_SANDBOX_DEPENDENCIES[root];
    if (version) dependenciesObj[root] = version;
  }
  // The selected map is frozen into the build input by the server.  It is
  // still checked against the platform allowlist before reaching here;
  // keeping it explicit in package.json makes the artifact reproducible
  // and lets a newly-approved package be used after the sandbox image is
  // rebuilt from cms.config.
  for (const [specifier, version] of Object.entries(dependencies ?? {})) {
    dependenciesObj[themePackageRoot(specifier)] = version;
  }
  const packageJson = JSON.stringify(
    {
      name: "storefront-theme-build",
      private: true,
      type: "module",
      dependencies: dependenciesObj,
    },
    null,
    2,
  );
  // A Theme with its own configuration keeps its own package.json, as its
  // native build does.
  if (!own) queueWorkspaceFile(`${workspaceRoot}/package.json`, packageJson);

  // Write controlled vite.config.ts with Morph dependency enforcer AND host
  // filesystem containment for the toolchain that reads it
  const approvedArrayJson = JSON.stringify(Array.from(approvedDependencies));
  const themeAliasDefinitionsJson = renderThemeViteAliases(
    pathAliasConfig,
    hostWorkspaceRoot,
  );
  if (mode === "build" && prerenderContent)
    queueWorkspaceFile(
      `${workspaceRoot}/${THEME_PRERENDER_CONTENT_FILE}`,
      JSON.stringify(prerenderContent),
    );
  const viteConfigContent = `
import path from "node:path";
import fs from "node:fs";
import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";

const approvedSet = new Set(${approvedArrayJson});
const themeAliasDefinitions = ${themeAliasDefinitionsJson};
const escapeAliasRegex = (value) => value.replace(/[\\^$.*+?()[\\]{}|]/g, "\\\\$&");
const themeAliases = themeAliasDefinitions.map(({ key, target, wildcard }) => ({
  find: wildcard ? key : new RegExp("^" + escapeAliasRegex(key) + "$"),
  replacement: target,
}));
// The platform's SDK copy in this workspace (theme-morph-sdk.ts). Listed
// before the Theme's own aliases, so a Theme alias cannot claim these names.
const morphSdkAliases = ${
    routeRegistry ? themeMorphSdkAliasesSource(hostRootLiteral) : "[]"
  };
const morphSdkModuleNames = new Set(${JSON.stringify(
    routeRegistry ? Object.keys(THEME_MORPH_SDK_MODULES) : [],
  )});
// Route modules export TanStack Route objects, which are intentionally not a
// React Fast Refresh boundary. The generated preview entry accepts those
// modules and updates the existing router without replacing the iframe.
// The full Start preview's viteReact() takes no exclude, so its config leaves
// the list out: a page add or delete then changes no config byte, which would
// otherwise make Vite restart itself.
const previewRouteSourcePatterns = ${JSON.stringify(
    (startPreview ? undefined : routeRegistry)?.routes
      .filter((route) => !route.isVirtual)
      .map(
        (route) =>
          `${hostWorkspaceRoot}/${route.sourcePath.replace(/\\/g, "/")}`,
      ) ?? [],
  )}.map((file) => new RegExp("^" + escapeAliasRegex(file) + "$"));
const previewReactExcludePatterns = [
  /\\/node_modules\\//,
  ...previewRouteSourcePatterns,
];
const themeBaseUrlRoot = path.resolve(${hostRootLiteral}, ${JSON.stringify(pathAliasConfig.baseUrl)});
const themeBaseUrlPlugin = ${
    pathAliasConfig.baseUrl
      ? `{
  name: "morph-theme-base-url",
  enforce: "pre",
  resolveId(source) {
if (source.startsWith(".") || source.startsWith("/")) return null;
const candidateRoot = path.resolve(themeBaseUrlRoot, source);
const relative = path.relative(${hostRootLiteral}, candidateRoot);
if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
const candidates = [
  candidateRoot,
  ...[".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs"].map((extension) => candidateRoot + extension),
  ...[".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs"].map((extension) => candidateRoot + "/index" + extension),
];
return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
  },
}`
      : `null`
  };
const hasStartRuntime = ${routeRegistry ? "true" : "false"};
const isLivePreview = ${mode === "preview-server" ? "true" : "false"};
const isStartStaticPreview = hasStartRuntime && !isLivePreview && ${buildTarget === "runtime" ? "false" : 'process.env.MORPH_THEME_BUILD_TARGET !== "runtime"'};
// The Start server itself serves this preview, in workerd, at the root path;
// see theme-preview-start-runtime.ts.
const isStartPreview = ${startPreview ? "true" : "false"};
// Start's Worker entry owns this endpoint in Start mode. The client-only
// runtime answers it here before Vite's base/HTML middleware, without running
// Theme code. Both carry the identity of the workspace actually started.
const previewHealthPlugin = isLivePreview && !isStartPreview ? {
  name: "morph-preview-health",
  enforce: "pre",
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const url = new URL(req.url || "/", "http://preview.invalid");
      if (url.pathname !== ${JSON.stringify(PREVIEW_ADDRESS_PROBE_PATH)}) return next();
      res.setHeader("cache-control", "no-store");
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.statusCode = 405;
        res.setHeader("Allow", "GET, HEAD");
        res.end();
        return;
      }
      // A body, never an empty 204; see PREVIEW_ADDRESS_PROBE_BODY.
      res.statusCode = 200;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.setHeader(${JSON.stringify(START_PREVIEW_ID_HEADER)}, ${JSON.stringify(buildId)});
      res.end(req.method === "GET" ? ${JSON.stringify(PREVIEW_ADDRESS_PROBE_BODY)} : undefined);
    });
  },
} : null;
const previewContentPlugin = ${
    mode === "preview-server" ? themePreviewContentPluginSource() : "null"
  };
const previewServerSourcePlugin = ${
    mode === "preview-server" ? themePreviewServerSourcePluginSource() : "null"
  };
// Every SVG the dev server sends — public/ or a Theme's own source — carries
// the platform's isolation headers; see theme-svg-isolation.ts.
const previewSvgIsolationPlugin = ${
    mode === "preview-server" ? svgIsolationVitePluginSource() : "null"
  };
// Inert unless the container acceptance job turns it on; see
// theme-preview-request-trace.ts.
const previewRequestTracePlugin = ${
    mode === "preview-server" ? themePreviewRequestTracePluginSource() : "null"
  };
// The dev server never closes an idle connection the Worker's container
// connection pool may reuse; see theme-preview-keep-idle-connections.ts.
const previewKeepIdleConnectionsPlugin = ${
    mode === "preview-server" ? themePreviewKeepIdleConnectionsPluginSource() : "null"
  };
// A Theme's root-path public/ URL (\`/images/hero.png\`) served from under the
// preview's base, as the storefront serves it at the root; see
// theme-preview-root-public.ts. Preview only: builds keep Vite's own serving.
const previewRootPublicPlugin = ${
    mode === "preview-server" && !startPreview
      ? themePreviewRootPublicPluginSource(hostRootLiteral)
      : "null"
  };
const isStartRuntimeBuild =
  hasStartRuntime && ${buildTarget === "runtime" ? "true" : 'process.env.MORPH_THEME_BUILD_TARGET === "runtime"'};

// Cloudflare's local preview-port bridge currently cannot carry Vite's HMR
// WebSocket reliably. Keep Vite's own update calculation and browser handler,
// but move the payload across an HTTP request on the already-isolated preview
// origin. The browser still applies the native Vite/React Refresh payload, so
// component state survives source edits.
const previewHttpHmrPlugin = isLivePreview ? ${previewHttpHmrPluginSource()} : null;
const previewStartOptimizeDepsPlugin = ${
    mode === "preview-server" && startPreview
      ? themePreviewStartOptimizeDepsPluginSource({
          toolchainRoot,
          hostWorkspaceRootExpr: hostRootLiteral,
        })
      : "null"
  };
const previewSsrRouteDeletePlugin = ${
    mode === "preview-server" && startPreview
      ? themePreviewSsrRouteDeletePluginSource(hostWorkspaceRoot)
      : "null"
  };
const previewContentWritePlugin = ${
    mode === "preview-server" && startPreview
      ? themePreviewContentWritePluginSource(
          hostWorkspaceRoot,
          THEME_PREVIEW_CONTENT_FILE_PATHS,
        )
      : "null"
  };
// The dev server's token for its route evidence, kept outside this workspace
// and handed to the server graph only; see theme-preview-route-evidence.ts.
const previewRouteEvidenceTokenPlugin = ${
    startPreview ? previewRouteEvidenceTokenPluginSource(hostWorkspaceRoot) : "null"
  };

// Vite's own HMR client and Refresh runtime, which only a dev server asks for.
// Allowed while serving the Live Preview and refused during a build, so the
// containment rule a build enforces is never relaxed by this file.
const isPreviewDevInfrastructure = ${previewDevInfrastructureGuardSource(toolchainRoot)};
let viteCommand = null;

const dependencyEnforcerPlugin = {
  name: "morph-dependency-enforcer",
  enforce: "pre",
  configResolved(config) {
viteCommand = config.command;
  },
  resolveId(source, importer, options) {
if (viteCommand === "serve" && isPreviewDevInfrastructure(source)) {
  return null;
}

if (importer && importer.includes("/node_modules/")) {
  return null;
}

// Enforce ${hostWorkspaceRoot} filesystem containment for relative and absolute imports
if (
  source.startsWith("./") ||
  source.startsWith("../") ||
  source.startsWith("/") ||
  path.isAbsolute(source)
) {
  let resolved;
  if (source.startsWith("/")) {
    resolved = path.resolve(${hostRootLiteral}, source.slice(1));
  } else if (path.isAbsolute(source)) {
    resolved = path.resolve(source);
  } else {
    const importerDir = importer ? path.dirname(importer) : ${hostRootLiteral};
    resolved = path.resolve(importerDir, source);
  }

  const rel = path.relative(${hostRootLiteral}, resolved);
  const normalizedResolved = resolved.replace(/\\\\/g, "/");

  if (
    !normalizedResolved.includes("/node_modules") &&
    (rel.startsWith("..") || !normalizedResolved.startsWith(${hostRootLiteral}))
  ) {
    throw new Error(
      'WORKSPACE_PATH_ESCAPE: Import "' + source + '" resolves outside workspace root: "' + resolved + '"'
    );
  }

  if (normalizedResolved.includes("/node_modules")) {
    const normalizedImporter = typeof importer === "string"
      ? importer.replace(/\\\\/g, "/")
      : "";
    if (!normalizedImporter.startsWith(${hostRootLiteral})) {
      return null;
    }
    if (viteCommand === "serve" && normalizedResolved.includes("/node_modules/.vite/")) {
      return null;
    }
    // Start's dev server resolves the package a server function or
    // middleware comes from by absolute path, tagged with this query, to
    // find the function's id. The package itself was imported by name and
    // judged above; this is Start looking it up again, never a Theme.
    if (
      isStartPreview &&
      viteCommand === "serve" &&
      /[?&]server-fn-module-lookup(?:&|$)/.test(source) &&
      path.resolve(source.split("?")[0]).replace(/\\\\/g, "/").startsWith(${JSON.stringify(`${toolchainRoot}/node_modules/`)})
    ) {
      return null;
    }
    // Vite's dependency scanner resolves TanStack Start's default entries by
    // absolute path with no importer (which Vite defaults to
    // \`<root>/index.html\`, a file a Start preview refuses to have). Allow only
    // those exact Start default entries during a dev-server dep scan when
    // \`@tanstack/react-start\` is approved, verified by canonical realpath so
    // symlinks or \`..\` segments cannot escape that directory.
    if (
      isStartPreview &&
      viteCommand === "serve" &&
      options?.scan === true &&
      path.isAbsolute(source) &&
      importer === ${hostPathLiteral("/index.html")} &&
      approvedSet.has("@tanstack/react-start")
    ) {
      const startDefaultEntryDir = path.join(
        ${JSON.stringify(toolchainRoot)},
        "node_modules/@tanstack/react-start/dist/plugin/default-entry",
      );
      let canonicalEntryDir = null;
      let canonicalCandidate = null;
      try {
        canonicalEntryDir = fs.realpathSync(startDefaultEntryDir).replace(/\\\\/g, "/") + "/";
        canonicalCandidate = fs.realpathSync(path.resolve(source.split("?")[0])).replace(/\\\\/g, "/");
      } catch {}
      if (
        canonicalEntryDir &&
        canonicalCandidate &&
        canonicalCandidate.startsWith(canonicalEntryDir)
      ) {
        return null;
      }
    }
    throw new Error(
      'UNAPPROVED_DEPENDENCY_PATH: Direct filesystem imports from node_modules are forbidden in theme source files. Use approved bare module specifiers instead (attempted: "' + source + '").'
    );
  }

  return null;
}


if (typeof source === "string" && source.startsWith("\\0")) {
  return null;
}

// The Cloudflare plugin's dev runner imports its own entry modules by name.
// Vite reports a top-level import as coming from \`<root>/index.html\`, a file
// a Start preview never has (the planner refuses one), so this matches the
// runner and no Theme module. Serving a Start preview only.
if (
  isStartPreview &&
  viteCommand === "serve" &&
  typeof source === "string" &&
  source.startsWith("virtual:cloudflare/") &&
  importer === ${hostPathLiteral("/index.html")}
) {
  return null;
}
// Start's dev-style collector looks modules up by URL, which Vite reports as
// imported from \`<root>/index.html\` (see above); a Node built-in the Worker
// graph already holds (Start's storage context) is one of them.
if (
  isStartPreview &&
  viteCommand === "serve" &&
  (!importer || importer === ${hostPathLiteral("/index.html")}) &&
  typeof source === "string" &&
  source.startsWith("node:")
) {
  return null;
}
// ...and the modules those entries import (Node.js globals, the user entry).
// Their importer is the plugin's own \`\\0virtual:cloudflare/\` module, which no
// Theme file can be.
if (
  isStartPreview &&
  viteCommand === "serve" &&
  typeof importer === "string" &&
  importer.startsWith("\\0virtual:cloudflare/")
) {
  return null;
}

if (
  typeof source === "string" &&
  (source.startsWith("virtual:") || source.startsWith("cloudflare:"))
) {
  const normalizedImporter = typeof importer === "string"
    ? importer.replace(/\\\\/g, "/")
    : "";
  if (
    !normalizedImporter ||
    normalizedImporter.startsWith("\\0") ||
    normalizedImporter.includes("/node_modules/") ||
    normalizedImporter.startsWith("virtual:")
  ) {
    return null;
  }
}

if (themeAliasDefinitions.some(({ key, wildcard }) =>
  wildcard ? source === key || source.startsWith(key + "/") : source === key
)) {
  return null;
}
// Resolved by morphSdkAliases to the workspace's own copy, whose path the
// containment check above judges once the alias has run.
if (morphSdkModuleNames.has(source)) {
  return null;
}
// A baseUrl import resolves to a Theme file the base-URL plugin finds inside
// the workspace. In the main graphs that plugin answers first and this is
// never reached; in a worker this enforcer answers first (see below), so it
// leaves the import to that plugin rather than calling it a package.
if (themeBaseUrlPlugin && themeBaseUrlPlugin.resolveId(source)) {
  return null;
}

const basePkg = source.startsWith("@")
  ? source.split("/").slice(0, 2).join("/")
  : source.split("/")[0];

if (!approvedSet.has(source) && !approvedSet.has(basePkg)) {
  throw new Error(
    "UNAPPROVED_DEPENDENCY: Theme imports unapproved module \\"" + source + "\\". Approved dependencies: " + Array.from(approvedSet).join(", ")
  );
}
return null;
  }
};

// A Vite Web Worker (\`?worker\`, \`new Worker(new URL(...))\`) is its own
// bundle, built with \`worker.plugins\` only: none of the plugins above see its
// imports. The same enforcer runs there, with the same handler (not a copy),
// listed first and with its resolveId ordered "pre", so no other resolver in
// a worker bundle answers an import before it does.
const workerDependencyEnforcerPlugin = {
  ...dependencyEnforcerPlugin,
  resolveId: { order: "pre", handler: dependencyEnforcerPlugin.resolveId },
};
// What reaches a worker bundle without passing through the enforcer (its
// entry, an id another resolver returned, a file Vite reads itself) is held
// to the same rules (theme-worker-graph-guard.ts).
const workerBundleGuardPlugin = ${themeWorkerBundleGuardPluginSource({
    allowedPackages: "approvedSet",
    workspaceRoot: hostRootLiteral,
    dependencyRoots: JSON.stringify([
      `${hostWorkspaceRoot}/node_modules`,
      `${toolchainRoot}/node_modules`,
    ]),
  })};

export default defineConfig({
  root: ${hostRootLiteral},
  // True only in the full Start Live Preview: Starter 32's client loader lays
  // the page's unsaved edits over its read there; everywhere else that branch
  // is dead code (theme-preview-start-runtime.ts).
  define: { __MORPH_START_LIVE_PREVIEW__: ${JSON.stringify(startPreview ? "true" : "false")} },
  base: isStartRuntimeBuild || isStartPreview
? "/"
: isLivePreview
  ? ${JSON.stringify(THEME_PREVIEW_SERVER_BASE_PATH)}
  : "./",
  plugins: isStartRuntimeBuild
? [
    ${prerenderContent ? `${themePrerenderContentPluginSource(hostWorkspaceRoot, { refusedReadsPath: NATIVE_PRERENDER_REFUSED_READS_PATH, platform: true })},` : ""}
    // No debugger port for the server Start prerenders through. The plugin
    // picks the first free port from 9229 and Miniflare binds it later; a
    // build or dev server taking it in between fails every prerendered page
    // with EADDRINUSE.
    cloudflare({ viteEnvironment: { name: "ssr" }, inspectorPort: false }),
    tailwindcss(),
    tanstackStart(${JSON.stringify(mode === "build" && routeRegistry ? (themePrerenderOptions(contentSnapshot, routeRegistry, Boolean(prerenderContent)) ?? {}) : {})}),
    viteReact(),
    ...(themeBaseUrlPlugin ? [themeBaseUrlPlugin] : []),
    dependencyEnforcerPlugin,
  ]
: isStartPreview
? [
    // The runtime build's plugins, served: Start's server runs in workerd
    // through the Cloudflare plugin, as it does once published. The
    // preview's own middleware comes first so its endpoints answer before
    // the Worker does. No debugger port, no persisted state: the Worker has
    // no bindings to persist.
    ...(previewRequestTracePlugin ? [previewRequestTracePlugin] : []),
    ...(previewKeepIdleConnectionsPlugin ? [previewKeepIdleConnectionsPlugin] : []),
    ...(previewServerSourcePlugin ? [previewServerSourcePlugin] : []),
    ...(previewSvgIsolationPlugin ? [previewSvgIsolationPlugin] : []),
    ...(previewContentPlugin ? [previewContentPlugin] : []),
    ...(previewHttpHmrPlugin ? [previewHttpHmrPlugin] : []),
    ...(previewSsrRouteDeletePlugin ? [previewSsrRouteDeletePlugin] : []),
    ...(previewContentWritePlugin ? [previewContentWritePlugin] : []),
    ...(previewRouteEvidenceTokenPlugin ? [previewRouteEvidenceTokenPlugin] : []),
    cloudflare({
      viteEnvironment: { name: "ssr" },
      inspectorPort: false,
      persistState: false,
    }),
    tailwindcss(),
    tanstackStart(),
    viteReact(),
    ...(themeBaseUrlPlugin ? [themeBaseUrlPlugin] : []),
    dependencyEnforcerPlugin,
    ...(previewStartOptimizeDepsPlugin ? [previewStartOptimizeDepsPlugin] : []),
  ]
: [
    // Static Start artifacts use the native client compiler too, so local
    // .server implementations are removed. Only the legacy live preview
    // and non-Start Themes retain the shared server-module stubs.
    ...(previewRequestTracePlugin ? [previewRequestTracePlugin] : []),
    ...(previewKeepIdleConnectionsPlugin ? [previewKeepIdleConnectionsPlugin] : []),
    ...(previewServerSourcePlugin ? [previewServerSourcePlugin] : []),
    ...(previewHealthPlugin ? [previewHealthPlugin] : []),
    ...(previewSvgIsolationPlugin ? [previewSvgIsolationPlugin] : []),
    ...(previewRootPublicPlugin ? [previewRootPublicPlugin] : []),
    ...(isStartStaticPreview
      ? [tanstackStart({ router: { basepath: "/" } })]
      : [${themePreviewServerStubPluginSource()}]),
    ...(previewContentPlugin ? [previewContentPlugin] : []),
    ...(previewHttpHmrPlugin ? [previewHttpHmrPlugin] : []),
    tailwindcss(),
    viteReact({ exclude: previewReactExcludePatterns }),
    ...(themeBaseUrlPlugin ? [themeBaseUrlPlugin] : []),
    dependencyEnforcerPlugin,
    ...(isStartStaticPreview ? [${themeStartStaticPreviewPluginSource({
      indexHtml: `${hostWorkspaceRoot}/index.html`,
      outDir: `${hostWorkspaceRoot}/dist/preview`,
    })}] : []),
  ],
  // Every worker bundle, in every target: the enforcer first, then the
  // Theme's baseUrl resolution the main graphs have, then the bundle guard.
  // Vite gives a worker the aliases above itself.
  worker: {
    plugins: () => [
      workerDependencyEnforcerPlugin,
      ...(themeBaseUrlPlugin ? [themeBaseUrlPlugin] : []),
      workerBundleGuardPlugin,
    ],
  },
  // The platform's PostCSS options, inline, so Vite never looks for a
  // PostCSS config (a Theme's postcss.config.* or .postcssrc, or one above
  // the workspace) and never runs one: that would be Theme code in the build
  // process, outside the import guard. Tailwind is the Vite plugin above.
  // An explicit Tailwind @config or @plugin in a Theme stylesheet is
  // different: it is the author's own source, and runs Theme code inside the
  // Sandbox container, the build's security boundary, by design (decision A).
  css: { postcss: { plugins: [] } },
  resolve: {
    alias: [...morphSdkAliases, ...themeAliases],
    dedupe: ["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime"],
  },
  // Keep these off esbuild's pre-bundling path so the preview's server-API
  // stubs, which are Rollup plugins, are what answers for them.
  optimizeDeps: isStartPreview ? undefined : {
    include: ${JSON.stringify([
      "react",
      "react-dom",
      "react/jsx-runtime",
      "react/jsx-dev-runtime",
      ...THEME_PREVIEW_DEP_OPTIMIZE_INCLUDES,
    ])},
    exclude: ${JSON.stringify(THEME_PREVIEW_DEP_OPTIMIZE_EXCLUDES)},
  },
  // Which files a dev server may read off disk. Unset, Vite guesses a root;
  // the Live Preview states it instead, so nothing outside the workspace and
  // the pinned toolchain is reachable over HTTP.
  server: {
fs: {
  strict: true,
  allow: ${JSON.stringify(themePreviewFsAllowRoots({ hostWorkspaceRoot, toolchainRoot }))},
},
// Sandbox writes arrive through the container API rather than a local inotify
// stream. Polling is required for Vite to observe those writes and deliver HMR
// updates to the real React preview; it is enabled only for the dev server.
// Polling sees every file, a save's temporary file too (chokidar's own "~"
// filter is its native watcher's, with "atomic"): ignored, as none of the
// Theme's (ATOMIC_WRITE_TEMP_PATTERN).
watch: isLivePreview
  ? { usePolling: true, interval: 100, ignored: [${ATOMIC_WRITE_TEMP_PATTERN}] }
  : undefined,
hmr: isLivePreview
  ? { path: ${JSON.stringify(THEME_PREVIEW_SERVER_HMR_PATH)} }
  : undefined,
  },
  // Start prerenders by fetching a Vite preview server it starts on
  // "localhost". In the build container that name binds one loopback family
  // while the fetch connects to the other (ECONNREFUSED), so the runtime
  // build puts it on one address both sides agree on, as the native wrapper
  // does (tanstack-start-native-wrapper.ts). Only that build's own prerender
  // server listens here.
  preview: isStartRuntimeBuild ? { host: "127.0.0.1" } : undefined,
  build: {
outDir: isStartRuntimeBuild
  ? ${hostPathLiteral("/dist/runtime")}
  : hasStartRuntime
    ? ${hostPathLiteral("/dist/preview")}
    : ${hostPathLiteral("/dist")},
emptyOutDir: true,
minify: true,
cssMinify: true,
sourcemap: false,
  },
});

`;
  // The managed config; a Theme with its own runs that one, wrapped by Morph
  // (tanstack-start-native-preview.ts).
  if (!own) {
    queueWorkspaceFile(`${workspaceRoot}/vite.config.ts`, viteConfigContent);
  }

  const workspaceFiles = Array.from(
    pendingWrites,
    ([path, content]): ThemeWorkspacePlanFile =>
      typeof content === "string"
        ? { path, content }
        : { path, binary: content },
  );
  const workspaceFingerprint = themeWorkspaceFingerprint(workspaceFiles);
  // Read back from the very files returned, so what a transport reports is
  // the bridge it is about to lay out.
  const previewBridge =
    mode === "preview-server"
      ? previewBridgeIdentity(workspaceFiles, workspaceRoot, { startPreview })
      : null;

  return {
    ok: true,
    workspaceRoot,
    routeRegistry,
    hoistedContentFields: hoist?.hoisted ?? [],
    annotatedElements: bindings?.annotated ?? {},
    previewSections: bindings?.sections ?? {},
    strippedEditorMarkers,
    previewWarnings: [
      ...nativeProjectFileWarnings(authoredFiles.map((file) => file.path)).map(
        (warning) => ({
          path: warning.path ?? "",
          message: warning.message,
        }),
      ),
      ...(bindings?.warnings ?? []),
    ],
    workspaceFiles,
    workspaceFingerprint,
    previewBridge,
  };
}

/**
 * A Theme's own build configuration under a name only a Theme writes: the
 * platform's own workspace has `vite.config.ts` and `wrangler.json`, never
 * these. Only a preview of a Theme with its own configuration puts them in a
 * workspace, so no Starter workspace plans one.
 */
const OWN_CONFIG_ONLY_NAMES: ReadonlySet<string> = new Set([
  "vite.config.js",
  "vite.config.mjs",
  "wrangler.jsonc",
]);

/**
 * Regular files in a workspace listing that a plan does not account for.
 *
 * Symlinks, directories, the toolchain, Vite's caches (the toolchain's, and a
 * local dev server's under `.morph/vite-cache`), build output, platform
 * files and the preview's own markers are never counted. Shared by the full
 * write, which deletes what this returns, and by a start checking a workspace
 * in place, which cannot trust one that has any.
 */
export function unplannedWorkspaceFiles(
  listed: ReadonlyArray<{ absolutePath: string; type: string }>,
  workspaceFiles: readonly ThemeWorkspacePlanFile[],
): string[] {
  const workspaceRoot = "/workspace";
  const expectedPaths = new Set(workspaceFiles.map((file) => file.path));
  const keepsRecords =
    plannedRouteManifestCapture(workspaceFiles, workspaceRoot) !== null;
  const fingerprintPath = `${workspaceRoot}/${THEME_PREVIEW_WORKSPACE_FINGERPRINT_RELATIVE_PATH}`;
  const manifestPath = `${workspaceRoot}/${THEME_PREVIEW_WORKSPACE_MANIFEST_RELATIVE_PATH}`;
  return listed
    .filter((entry) => entry.type === "file")
    .map((entry) => entry.absolutePath.replace(/\\/g, "/"))
    .filter(
      (filePath) =>
        filePath.startsWith(`${workspaceRoot}/`) &&
        !filePath.includes("/../") &&
        !filePath.startsWith(`${workspaceRoot}/node_modules/`) &&
        // The Astro preview's dependency cache (`depsCacheDir`,
        // astro-preview-workspace.ts).
        !filePath.startsWith(`${workspaceRoot}/.vite/`) &&
        // A local Start dev server's own Vite cache, and a legacy
        // `node_modules` moved aside there (local-vite-preview-server.ts):
        // Morph's, never a Theme's file (theme-workspace-path.ts).
        !filePath.startsWith(
          `${workspaceRoot}/${THEME_WORKSPACE_VITE_CACHE_RELATIVE_DIRECTORY}/`,
        ) &&
        // The Cloudflare plugin's scratch space, in a Start preview.
        !filePath.startsWith(`${workspaceRoot}/.wrangler/`) &&
        // ...and of `@cloudflare/vite-plugin` 2, in an Astro 7.5 preview.
        !filePath.startsWith(`${workspaceRoot}/.cloudflare/`) &&
        !filePath.startsWith(`${workspaceRoot}/dist/`) &&
        // What a run records for Morph (the route manifest), written by
        // Morph's own code in the workspace, never planned and never a
        // Theme's file. Kept only for a plan that captures (Start's or
        // Astro's): in any other workspace (the client-only preview after a
        // Start one) a record is stale, and is removed like any file the
        // plan does not account for.
        !(
          keepsRecords &&
          filePath.startsWith(`${workspaceRoot}/${ROUTE_MANIFEST_RECORDS_DIRECTORY}/`)
        ) &&
        (!isPlatformOwnedThemeBuildPath(
          filePath.slice(workspaceRoot.length + 1),
        ) ||
          // A Theme's own config under a name the platform never writes,
          // left by a preview that ran with it (tanstack-start-native-preview.ts).
          // Once it is no longer planned it is a removed file, and the
          // Cloudflare plugin would still find it at the root.
          OWN_CONFIG_ONLY_NAMES.has(filePath.slice(workspaceRoot.length + 1))) &&
        filePath !== fingerprintPath &&
        filePath !== manifestPath &&
        !expectedPaths.has(filePath),
    );
}

export type MaterializeThemeWorkspaceOptions = Readonly<{
  /** Required whenever the plan holds a binary file. */
  loadBinary?: ThemeWorkspaceBinaryLoader;
  /**
   * Optional total byte budget for concurrent binary loads into a bulk writer.
   * When omitted, concurrency stays fixed at `WORKSPACE_BINARY_CONCURRENCY`.
   */
  binaryByteBudget?: number;
  /** Maximum concurrent binary loads when `binaryByteBudget` is set. */
  maxBinaryConcurrency?: number;
  /**
   * Told how many binary files are held each time that changes — from the
   * start of a load to the end of its write. For proving the bound, not for
   * behaviour.
   */
  onBinaryHeld?: (held: number) => void;
}>;

export async function materializeThemeSandboxWorkspace(
  session: ThemeWorkspaceWriter,
  workspaceFiles: readonly ThemeWorkspacePlanFile[],
  options: MaterializeThemeWorkspaceOptions = {},
): Promise<void> {
  const workspaceRoot = "/workspace";
  await session.mkdir(workspaceRoot, { recursive: true });

  // A warm Sandbox persists between preview restarts. Writing the new plan on
  // top of it is insufficient: a deleted component can still satisfy an old
  // import, so the preview keeps rendering source the editor no longer owns.
  // Reconcile regular files before writing and leave symlinks/directories
  // alone — notably /workspace/node_modules, which points at the image's
  // pinned toolchain. The fingerprint is committed by the preview server only
  // after this whole materialization succeeds, so it is platform metadata and
  // not part of the Theme file set.
  if (session.listFiles && session.deleteFile) {
    const listed = await session.listFiles(workspaceRoot, {
      recursive: true,
      includeHidden: true,
    });
    if (!listed.success) {
      // Deliberately fatal. Continuing would write the new plan over a
      // workspace nobody can describe, and the fingerprint committed
      // afterwards would then promise a reconciliation that never happened.
      throw new Error("Could not list the existing Theme preview workspace.");
    }
    const staleFiles = unplannedWorkspaceFiles(listed.files, workspaceFiles);
    await runWithConcurrency(
      staleFiles,
      WORKSPACE_WRITE_CONCURRENCY,
      async (filePath) =>
        session.deleteFile!(filePath)
          .then(() => undefined)
          .catch((error) => {
            const message =
              error instanceof Error ? error.message : String(error);
            const name = error instanceof Error ? error.name : "";
            if (
              name === "FileNotFoundError" ||
              message.toLowerCase().includes("not found") ||
              message.toLowerCase().includes("enoent")
            ) {
              return undefined;
            }
            throw error;
          }),
    );
  }

  const directories = Array.from(
    new Set(
      workspaceFiles
        .map((file) => file.path.substring(0, file.path.lastIndexOf("/")))
        .filter((dirPath) => dirPath && dirPath !== workspaceRoot),
    ),
  );
  const textFiles = workspaceFiles.filter(
    (file): file is ThemeWorkspaceTextFile => !isBinaryWorkspaceFile(file),
  );
  const binaryFiles = workspaceFiles.filter(isBinaryWorkspaceFile);
  if (binaryFiles.length > 0 && !options.loadBinary) {
    throw new Error(
      "BINARY_LOADER_MISSING: The Theme workspace holds binary files but nothing can read their bytes.",
    );
  }
  if (session.openBulk) {
    // Several directories to a command and several files to a call. A
    // binary file is still loaded only when it is about to be written, at
    // most the selected load count and byte budget at once. Hand files to
    // the writer in turn. Its in-flight packs have a separate limit.
    const bulk = session.openBulk();
    try {
      await bulk.mkdirs(directories);
      for (const file of textFiles) await bulk.write(file);
      let held = 0;
      let turn: Promise<void> = Promise.resolve();
      const loadAndWrite = async (file: (typeof binaryFiles)[number]) => {
        held += 1;
        options.onBinaryHeld?.(held);
        try {
          const bytes = await options.loadBinary!(file.binary, file.path);
          if (bytes.byteLength !== file.binary.sizeBytes) {
            throw new Error(
              `BINARY_SIZE_MISMATCH: "${file.path}" read ${bytes.byteLength} bytes, expected ${file.binary.sizeBytes}.`,
            );
          }
          const mine = turn.then(() =>
            bulk.write({
              path: file.path,
              content: bytes,
              sha256: file.binary.digest,
            }),
          );
          turn = mine.catch(() => undefined);
          await mine;
        } finally {
          held -= 1;
          options.onBinaryHeld?.(held);
        }
      };
      if (options.binaryByteBudget === undefined) {
        await runWithConcurrency(
          binaryFiles,
          WORKSPACE_BINARY_CONCURRENCY,
          loadAndWrite,
        );
      } else {
        const byteBudget = Math.max(1, options.binaryByteBudget);
        const maxConcurrency = Math.max(
          1,
          Math.floor(
            options.maxBinaryConcurrency ?? WORKSPACE_BINARY_CONCURRENCY,
          ),
        );
        let nextIndex = 0;
        let inFlightCount = 0;
        let inFlightBytes = 0;
        let failed: { error: unknown } | undefined;
        await new Promise<void>((resolve, reject) => {
          const pump = () => {
            while (
              !failed &&
              nextIndex < binaryFiles.length &&
              inFlightCount < maxConcurrency &&
              (inFlightCount === 0 ||
                inFlightBytes + binaryFiles[nextIndex]!.binary.sizeBytes <=
                  byteBudget)
            ) {
              const file = binaryFiles[nextIndex]!;
              nextIndex += 1;
              inFlightCount += 1;
              inFlightBytes += file.binary.sizeBytes;
              void loadAndWrite(file)
                .catch((error: unknown) => {
                  if (!failed) failed = { error };
                })
                .finally(() => {
                  inFlightCount -= 1;
                  inFlightBytes -= file.binary.sizeBytes;
                  pump();
                });
            }
            if (inFlightCount === 0) {
              if (failed) reject(failed.error);
              else resolve();
            }
          };
          pump();
        });
      }
      await bulk.flush();
    } finally {
      await bulk.close();
    }
    return;
  }
  await runWithConcurrency(
    directories,
    WORKSPACE_WRITE_CONCURRENCY,
    async (dirPath) => session.mkdir(dirPath, { recursive: true }),
  );
  await runWithConcurrency(
    textFiles,
    WORKSPACE_WRITE_CONCURRENCY,
    async (file) => session.writeFile(file.path, file.content),
  );
  // Loaded one at a time per slot and released as soon as the write returns,
  // so the bytes in memory never exceed this many files.
  let held = 0;
  await runWithConcurrency(
    binaryFiles,
    WORKSPACE_BINARY_CONCURRENCY,
    async (file) => {
      held += 1;
      options.onBinaryHeld?.(held);
      try {
        let bytes: Uint8Array | null = await options.loadBinary!(
          file.binary,
          file.path,
        );
        if (bytes.byteLength !== file.binary.sizeBytes) {
          throw new Error(
            `BINARY_SIZE_MISMATCH: "${file.path}" read ${bytes.byteLength} bytes, expected ${file.binary.sizeBytes}.`,
          );
        }
        await session.writeFile(file.path, bytes);
        bytes = null;
      } finally {
        held -= 1;
        options.onBinaryHeld?.(held);
      }
    },
  );
}

export async function prepareThemeSandboxWorkspace({
  session,
  ...input
}: PrepareThemeWorkspaceInput): Promise<PrepareThemeWorkspaceResult> {
  const plan = planThemeSandboxWorkspace(input);
  if (!plan.ok) return plan;
  await materializeThemeSandboxWorkspace(session, plan.workspaceFiles, {
    loadBinary: input.loadBinary,
  });
  return plan;
}
