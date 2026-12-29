import { STOREFRONT_STARTER_TEMPLATE_VERSION } from "../default-storefront-document";
import type {
  StorefrontThemeBuildDTO,
  StorefrontThemeBuildInput,
  ThemeBuildBinaryFile,
  ThemeBuildContentSnapshot,
  ThemeBuildTextBlobFile,
} from "@/lib/storefront/dto/storefront-theme-build.dto";
import type { StorefrontThemeRevisionDTO } from "@/lib/storefront/dto/storefront-theme-file.dto";
import { safeThemeFilePathSchema } from "@/lib/validations/storefront-theme-file";
import { TAILWIND_VERSION } from "./tailwind-builtin-stylesheets";
import { withThemeManagedStartBuildIdentity } from "./theme-morph-sdk";
import { computeThemeInputHash } from "./theme-compiler-hasher";
import type { ThemeCompilerFile } from "./theme-compiler.types";
import { invalidThemeRoutesError } from "../theme-route-refusal";
import { buildThemeRouteRegistry } from "./theme-route-registry";
import {
  isPlatformOwnedThemeBuildPath,
  isThemeSourceOnlyPath,
  isThemeStartConfigPath,
  validateThemeStartPackageContract,
  hasEarlierStarterPins,
} from "./theme-start-toolchain";
import { themeFramework, type ThemeFrameworkId } from "../theme-framework";
import {
  themeToolchainById,
  unregisteredToolchainRefusal,
} from "../theme-framework/theme-toolchains";
import type { ThemeToolchain } from "../theme-framework/theme-toolchains";
import { selectThemeToolchain } from "../theme-framework/theme-toolchain-selection";
import { THEME_FRAMEWORK_ROUTES } from "../theme-framework/theme-routes";
import { normalizeThemeDependencyMap } from "./theme-dependency-policy";
import {
  planThemeDependencyInstall,
  themeDependencyInstallIdentity,
} from "./theme-dependency-install";
import { deriveThemeSourceRuntimeContract } from "../theme-source-runtime-contract";
import {
  checkThemePublicFiles,
  describeThemePublicProblem,
  isThemeBinaryPath,
  isThemePublicPath,
  requiresPublicAssetUpload,
} from "../theme-public-files";
import { validateExternalAssetManifestEntries } from "../external-assets/external-asset-types";

export type MaterializeThemeBuildInputParams = {
  build: StorefrontThemeBuildDTO;
  revision: StorefrontThemeRevisionDTO;
  contentSnapshot?: ThemeBuildContentSnapshot;
  compilerIdentity?: {
    compilerId?: string;
    compilerVersion?: string;
  };
  /**
   * Whether a Theme carrying its own build configuration is built with it.
   * Off unless the server enables it (`theme-build-service.factory`), and
   * then refused rather than built another way until the runners can.
   */
  nativeStartBuild?: boolean;
  /**
   * The server's Astro switch (`MORPH_ASTRO_THEMES`, never in production;
   * theme-build-service.factory). Off, a build recorded as Astro is refused
   * with `THEME_FRAMEWORK_UNAVAILABLE`, as before Astro had an adapter.
   */
  astroThemes?: boolean;
};

import { planNativeWranglerConfig } from "../theme-framework/cloudflare-native-build";
import { NATIVE_START_COMPILER_ID } from "../theme-framework/tanstack-start-native-build";

export { NATIVE_START_COMPILER_ID };

const SHA256_DIGEST = /^[0-9a-f]{64}$/;

/**
 * Normalizes snapshot raw entries into a sorted, unique ThemeCompilerFile array with fail-closed security checks.
 */
export function normalizeRevisionSnapshot(
  snapshot: unknown,
  sourceRevisionId: string,
  options: {
    nativeStartBuild?: boolean;
    /**
     * The framework the build records (`StorefrontThemeBuildDTO.framework`);
     * absent reads as TanStack Start. One Morph cannot build is refused
     * before anything else, with `THEME_FRAMEWORK_UNAVAILABLE`.
     */
    framework?: string | null;
    /** The server's Astro switch; see `MaterializeThemeBuildInputParams`. */
    astroThemes?: boolean;
    /**
     * The toolchain the build records, which a native plan is made for.
     * Absent (or for another framework), the one the revision's own files
     * choose (`selectThemeToolchain`), which is what a new build records.
     */
    toolchain?: ThemeToolchain | null;
  } = {},
): {
  files: ThemeCompilerFile[];
  binaryFiles: ThemeBuildBinaryFile[];
  textBlobFiles: ThemeBuildTextBlobFile[];
  entry: string;
  framework: ThemeFrameworkId;
  buildMode?: "native";
} {
  // Before the files: whatever they hold, a build recorded for a framework
  // Morph cannot build is not built as one it can.
  const framework = themeFramework(options.framework, {
    astroThemes: options.astroThemes,
  });
  // An Astro project is built with its own configuration or not at all:
  // there is no platform build of it, and none of Start's layout rules apply.
  const astro = framework.id === "astro";
  if (!snapshot || !Array.isArray(snapshot) || snapshot.length === 0) {
    throw new Error(
      `EMPTY_OR_CORRUPT_REVISION_SNAPSHOT: Source revision ${sourceRevisionId} snapshot is empty or invalid. Zero files found.`,
    );
  }

  const fileMap = new Map<string, ThemeCompilerFile>();
  const binaryMap = new Map<string, ThemeBuildBinaryFile>();
  const textBlobMap = new Map<string, ThemeBuildTextBlobFile>();
  const detectedEntries: string[] = [];
  const startConfigPaths: string[] = [];

  for (const raw of snapshot) {
    // Carried by reference, apart from the source text: the runner reads
    // each file's bytes by digest as it writes them, and both runners have
    // been shown to place them intact, locally and in a real Sandbox.
    if (raw?.encoding === "binary") {
      const binaryPath = safeThemeFilePathSchema.safeParse(
        String(raw.path ?? "")
          .replace(/\\/g, "/")
          .trim(),
      );
      if (
        !binaryPath.success ||
        // public/ files, served as they are, and src/ assets the build
        // bundles; the set check below holds both to the contract.
        !isThemeBinaryPath(binaryPath.data) ||
        typeof raw.blobDigest !== "string" ||
        !SHA256_DIGEST.test(raw.blobDigest) ||
        !Number.isInteger(raw.sizeBytes) ||
        raw.sizeBytes < 0
      ) {
        throw new Error(
          `CORRUPT_REVISION_FILE_ENTRY: Binary file "${raw.path}" in source revision ${sourceRevisionId} is not a well-formed binary file reference under public/ or src/.`,
        );
      }
      if (binaryMap.has(binaryPath.data) || fileMap.has(binaryPath.data) || textBlobMap.has(binaryPath.data)) {
        throw new Error(
          `CORRUPT_REVISION_SNAPSHOT: Duplicate file path found in source revision ${sourceRevisionId}: "${binaryPath.data}".`,
        );
      }
      binaryMap.set(binaryPath.data, {
        path: binaryPath.data,
        digest: raw.blobDigest,
        sizeBytes: raw.sizeBytes,
        mimeType: typeof raw.mimeType === "string" ? raw.mimeType : "",
      });
      continue;
    }
    if (raw?.encoding === "utf8-blob") {
      const parsedPath = safeThemeFilePathSchema.safeParse(
        String(raw.path ?? "")
          .replace(/\\/g, "/")
          .trim(),
      );
      if (
        !parsedPath.success ||
        typeof raw.blobDigest !== "string" ||
        !SHA256_DIGEST.test(raw.blobDigest) ||
        !Number.isInteger(raw.sizeBytes) ||
        raw.sizeBytes < 0
      ) {
        throw new Error(
          `CORRUPT_REVISION_FILE_ENTRY: Text blob file "${raw.path}" in source revision ${sourceRevisionId} is not a well-formed utf8-blob reference.`,
        );
      }
      if (isThemePublicPath(parsedPath.data)) {
        throw new Error(
          `PUBLIC_FILE_REFUSED: Source revision ${sourceRevisionId}: ${parsedPath.data}: Files in public/ are uploaded, not stored as utf8-blob text.`,
        );
      }
      if (isPlatformOwnedThemeBuildPath(parsedPath.data)) {
        throw new Error(
          `PLATFORM_OWNED_THEME_BUILD_PATH: Theme source cannot author platform-owned build file "${parsedPath.data}" in source revision ${sourceRevisionId}.`,
        );
      }
      if (
        fileMap.has(parsedPath.data) ||
        binaryMap.has(parsedPath.data) ||
        textBlobMap.has(parsedPath.data)
      ) {
        throw new Error(
          `CORRUPT_REVISION_SNAPSHOT: Duplicate file path found in source revision ${sourceRevisionId}: "${parsedPath.data}".`,
        );
      }
      textBlobMap.set(parsedPath.data, {
        path: parsedPath.data,
        digest: raw.blobDigest,
        sizeBytes: raw.sizeBytes,
        mimeType: typeof raw.mimeType === "string" ? raw.mimeType : "text/plain",
      });
      continue;
    }
    if (
      !raw ||
      typeof raw.path !== "string" ||
      typeof raw.content !== "string"
    ) {
      throw new Error(
        `CORRUPT_REVISION_FILE_ENTRY: Invalid file entry in source revision ${sourceRevisionId}. Missing path or content.`,
      );
    }

    const normalizedPath = raw.path.replace(/\\/g, "/").trim();
    const parseResult = safeThemeFilePathSchema.safeParse(normalizedPath);
    if (!parseResult.success) {
      throw new Error(
        `CORRUPT_REVISION_FILE_PATH: Unsafe file path "${raw.path}" in source revision ${sourceRevisionId}: ${parseResult.error.issues[0]?.message}`,
      );
    }
    const path = parseResult.data;

    // Public assets other than Pages control files must be bytes. Text would
    // be served without the byte checks every write makes (for an SVG,
    // `validateSvg`), so it is refused here too, whatever wrote it.
    if (requiresPublicAssetUpload(path)) {
      throw new Error(
        `PUBLIC_FILE_REFUSED: Source revision ${sourceRevisionId}: ${path}: Files in public/ are uploaded, not written as text.`,
      );
    }

    // Kept in source, never written into a Morph-built workspace. The route
    // tree is regenerated by the build; the project's own build
    // configuration is not used by Morph builds yet, so a Theme carrying it
    // is refused below rather than built with a configuration it did not write.
    // A native build keeps the project's own configuration: it is what the
    // build runs with, so it is part of the input and of its hash.
    const nativeConfig =
      (options.nativeStartBuild === true || astro) &&
      isThemeStartConfigPath(path);
    if (isThemeSourceOnlyPath(path) && !nativeConfig) {
      if (isThemeStartConfigPath(path)) startConfigPaths.push(path);
      continue;
    }
    if (nativeConfig) startConfigPaths.push(path);

    if (isPlatformOwnedThemeBuildPath(path) && !nativeConfig) {
      throw new Error(
        `PLATFORM_OWNED_THEME_BUILD_PATH: Theme source cannot author platform-owned build file "${path}" in source revision ${sourceRevisionId}.`,
      );
    }

    if (fileMap.has(path) || binaryMap.has(path) || textBlobMap.has(path)) {
      throw new Error(
        `CORRUPT_REVISION_SNAPSHOT: Duplicate file path found in source revision ${sourceRevisionId}: "${path}".`,
      );
    }

    if (raw.isEntry) {
      detectedEntries.push(path);
    }

    const file: ThemeCompilerFile = {
      path,
      content: raw.content,
      mimeType: raw.mimeType,
      isEntry: Boolean(raw.isEntry),
    };

    fileMap.set(path, file);
  }

  const native =
    astro || (options.nativeStartBuild === true && startConfigPaths.length > 0);
  if (startConfigPaths.length > 0 && !native) {
    throw new Error(
      `NATIVE_START_BUILD_UNAVAILABLE: Source revision ${sourceRevisionId} carries its own build configuration (${startConfigPaths.sort().join(", ")}). Morph cannot build with a Theme's own configuration yet, and will not silently build it with a different one. It stays in the Theme's source; remove it to build with Morph's configuration.`,
    );
  }

  if (fileMap.size === 0) {
    throw new Error(
      `EMPTY_OR_CORRUPT_REVISION_SNAPSHOT: Source revision ${sourceRevisionId} produced zero valid files.`,
    );
  }

  // Sort files deterministically by path
  const sortedFiles = Array.from(fileMap.values()).sort((a, b) =>
    a.path.localeCompare(b.path),
  );

  const manifestFile = fileMap.get("morph.theme.json");
  let manifestEntry: string | undefined;
  let sourceDerivedEntry: string | undefined;
  let routerFramework: string | null = null;
  if (manifestFile) {
    try {
      const manifest: unknown = JSON.parse(manifestFile.content);
      if (
        manifest &&
        typeof manifest === "object" &&
        !Array.isArray(manifest)
      ) {
        const record = manifest as Record<string, unknown>;
        if (typeof record.entry === "string" && record.entry.trim()) {
          manifestEntry = record.entry.replace(/\\/g, "/").trim();
        }
        if (
          record.router &&
          typeof record.router === "object" &&
          !Array.isArray(record.router)
        ) {
          const framework = (record.router as Record<string, unknown>)
            .framework;
          routerFramework =
            typeof framework === "string" ? framework.trim() : "";
        }
      }
    } catch {
      // Preserve the existing legacy fallback for an authored malformed manifest.
    }
  }

  // A migrated source revision has no authored manifest. In that case derive
  // only the runtime facts needed by the materializer from the bounded source
  // snapshot. When a legacy manifest exists it remains the compatibility
  // oracle until that Theme passes its migration gate. (Start's; an Astro
  // project's routes are its src/pages/, read by its adapter.)
  if (!manifestFile && !astro) {
    const sourceRuntime = deriveThemeSourceRuntimeContract(sortedFiles);
    sourceDerivedEntry = sourceRuntime.entry ?? undefined;
    routerFramework = sourceRuntime.routerFramework;
  }

  if (manifestEntry) {
    const parsedEntry = safeThemeFilePathSchema.safeParse(manifestEntry);
    if (!parsedEntry.success || !fileMap.has(parsedEntry.data)) {
      throw new Error(
        `MANIFEST_ENTRY_NOT_FOUND: Theme manifest entry "${manifestEntry}" is missing or unsafe in source revision ${sourceRevisionId}.`,
      );
    }
  }

  if (!manifestEntry && detectedEntries.length > 1) {
    throw new Error(
      `CORRUPT_REVISION_SNAPSHOT: Multiple entry files declared in source revision ${sourceRevisionId}: ${detectedEntries.map((path) => `"${path}"`).join(", ")}.`,
    );
  }

  if (
    !astro &&
    routerFramework !== null &&
    routerFramework !== "tanstack-start"
  ) {
    throw new Error(
      `UNSUPPORTED_THEME_ROUTER: Theme router framework "${routerFramework || "missing"}" is not supported.`,
    );
  }

  if (!astro && routerFramework === "tanstack-start") {
    const routeRegistry = buildThemeRouteRegistry(sortedFiles);
    if (!routeRegistry.valid) {
      throw invalidThemeRoutesError(routeRegistry);
    }
    if (!fileMap.has("src/router.tsx")) {
      throw new Error(
        "MISSING_START_ROUTER: TanStack Start Theme requires src/router.tsx exporting getRouter().",
      );
    }
    // A project that installs its own packages is held to its lockfile, which
    // the plan has judged; the pins below are the toolchain's, for a Theme
    // that is linked to it.
    const ownPackages = native
      ? planThemeDependencyInstall(
          sortedFiles,
          options.toolchain?.framework === framework.id
            ? options.toolchain
            : selectThemeToolchain(framework.id, sortedFiles),
        )
      : null;
    const packageDiagnostics =
      ownPackages?.ok && ownPackages.install
        ? []
        : validateThemeStartPackageContract(sortedFiles);
    if (packageDiagnostics.length > 0) {
      // Pins an earlier Starter wrote are moved by the Starter upgrade, not
      // by hand: say so after the mismatches themselves.
      const upgrade = hasEarlierStarterPins(sortedFiles)
        ? ` Apply the Starter upgrade (Starter ${STOREFRONT_STARTER_TEMPLATE_VERSION}) in the editor before building again: package.json still has toolchain versions an earlier Starter wrote.`
        : "";
      // A package mismatch must not hide a second, independent deployment
      // blocker. Read the author config with the same contract as the build.
      const diagnostics = [packageDiagnostics.join("; ") + upgrade];
      if (ownPackages) {
        if (!ownPackages.ok) diagnostics.push(ownPackages.message);
        else if (!ownPackages.install && ownPackages.notUsed) {
          diagnostics.push(
            `To build with this project's own packages instead: ${ownPackages.notUsed.message}`,
          );
        }
        const config = planNativeWranglerConfig(
          new Map(sortedFiles.map(({ path, content }) => [path, content])),
          { contract: "start-ssr" },
        );
        if (!config.ok) diagnostics.push(config.message);
      }
      throw new Error(`INVALID_START_PACKAGE: ${diagnostics.join(" ")}`);
    }
  }

  const entry =
    manifestEntry ??
    sourceDerivedEntry ??
    detectedEntries[0] ??
    (astro && fileMap.has("src/pages/index.astro")
      ? "src/pages/index.astro"
      : undefined) ??
    (fileMap.has("src/routes/index.tsx")
      ? "src/routes/index.tsx"
      : fileMap.has("src/pages/index.tsx")
        ? "src/pages/index.tsx"
        : sortedFiles[0].path);

  // Judged against this revision's own routes, never the workspace's: the
  // same revision must build the same way whenever it is built, and a route
  // added since it was taken is not in it.
  const binaryFiles = Array.from(binaryMap.values()).sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  const textBlobFiles = Array.from(textBlobMap.values()).sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  if (binaryFiles.length > 0) {
    // The same table an upload's and a copy's checks read
    // (theme-framework/theme-routes.ts), so all three see the same pages.
    const routePaths = THEME_FRAMEWORK_ROUTES[framework.id](
      sortedFiles,
    ).routes.map((route) => route.path);
    const publicCheck = checkThemePublicFiles(
      binaryFiles.map((file) => ({ path: file.path, size: file.sizeBytes })),
      routePaths,
    );
    if (!publicCheck.ok) {
      throw new Error(
        `PUBLIC_FILE_REFUSED: Source revision ${sourceRevisionId}: ${publicCheck.problems
          .map(
            (problem) =>
              `${problem.path}: ${describeThemePublicProblem(problem.reason)}`,
          )
          .join(" ")}`,
      );
    }
  }

  if (native) {
    // Refused here, before a build is queued, with the plan's own reasons:
    // a configuration Morph cannot build is not something to find out in
    // a container minutes later.
    const plan = framework.build.native.plan(sortedFiles, {
      toolchain:
        options.toolchain && options.toolchain.framework === framework.id
          ? options.toolchain
          : selectThemeToolchain(framework.id, sortedFiles),
    });
    if (!plan.ok) {
      throw new Error(`${plan.message} (source revision ${sourceRevisionId})`);
    }
  }

  return {
    files: sortedFiles,
    binaryFiles,
    textBlobFiles,
    entry,
    framework: framework.id,
    ...(native ? { buildMode: "native" as const } : {}),
  };
}

/**
 * Pure Materializer Function:
 * Reconstructs the complete, immutable virtual filesystem and compiler input strictly from the provided Build and Revision DTOs.
 *
 * Identity Invariants:
 * 1. If build already has frozen compilerId / compilerVersion (e.g. status !== "queued" or already set),
 *    and caller passes conflicting compilerIdentity, it throws COMPILER_IDENTITY_MISMATCH.
 * 2. If build is queued and has no compilerId / compilerVersion set, it uses provided compilerIdentity or defaults.
 * 3. Pure function: performs ZERO database queries or side effects.
 */
export function materializeThemeBuildInput({
  build,
  revision,
  compilerIdentity,
  contentSnapshot,
  nativeStartBuild,
  astroThemes,
}: MaterializeThemeBuildInputParams): StorefrontThemeBuildInput {
  if (
    (build.contentPublicationId ?? null) !== (contentSnapshot?.publicationId ?? null) ||
    (contentSnapshot &&
      (contentSnapshot.storefrontId !== build.storefrontId || contentSnapshot.themeId !== build.themeId ||
        contentSnapshot.documents.some(({ item }) => item.publicationId !== contentSnapshot.publicationId)))
  ) {
    throw new Error("BUILD_CONTENT_SNAPSHOT_MISMATCH: Content snapshot does not match the immutable build binding.");
  }
  // Validate ownership match between Build and Revision
  if (
    build.sourceRevisionId !== revision.id ||
    build.storefrontId !== revision.storefrontId ||
    build.themeId !== revision.themeId
  ) {
    throw new Error(
      `SOURCE_REVISION_MISMATCH: Build "${build.id}" bound revision "${build.sourceRevisionId}" does not match provided revision "${revision.id}" or storefront/theme ownership mismatch.`,
    );
  }

  // Normalize files strictly from revision snapshot. First, because a native
  // build has a compiler identity of its own.
  const { files, binaryFiles, textBlobFiles, entry, framework, buildMode } =
    normalizeRevisionSnapshot(revision.snapshot, revision.id, {
      nativeStartBuild,
      framework: build.framework,
      astroThemes,
      toolchain: build.toolchainId
        ? themeToolchainById(build.toolchainId)
        : null,
    });
  const externalAssets =
    revision.sourceManifest?.externalAssets &&
    revision.sourceManifest.externalAssets.length > 0
      ? validateExternalAssetManifestEntries(
          revision.sourceManifest.externalAssets,
        )
      : [];
  // The hash format and toolchain come from the build's record, and only from
  // it: no step re-reads what is "current".
  const recordedFormat = build.inputHashFormat ?? null;
  if (recordedFormat !== null && recordedFormat !== 2) {
    throw new Error(
      `INPUT_HASH_FORMAT_UNKNOWN: Build "${build.id}" records inputHashFormat ${recordedFormat}, which this Morph cannot verify.`,
    );
  }
  let toolchainId: string | undefined;
  if (recordedFormat === 2) {
    if (!build.framework) {
      throw new Error(
        `THEME_FRAMEWORK_MISSING: Build "${build.id}" uses inputHashFormat 2 but records no framework.`,
      );
    }
    if (!build.toolchainId) {
      throw new Error(
        `THEME_TOOLCHAIN_MISSING: Build "${build.id}" uses inputHashFormat 2 but records no toolchain.`,
      );
    }
    const toolchain = themeToolchainById(build.toolchainId);
    if (!toolchain) {
      const refusal = unregisteredToolchainRefusal(build.toolchainId);
      throw new Error(
        `${refusal.code}: Build "${build.id}" records a toolchain it cannot be built on: ${refusal.detail}`,
      );
    }
    if (toolchain.framework !== framework) {
      throw new Error(
        `THEME_TOOLCHAIN_FRAMEWORK_MISMATCH: Build "${build.id}" records framework "${framework}" but toolchain ${build.toolchainId} is for "${toolchain.framework}".`,
      );
    }
    toolchainId = toolchain.id;
  } else if (build.toolchainId) {
    // A legacy record never named a toolchain; one that does is not legacy.
    throw new Error(
      `INPUT_HASH_FORMAT_UNKNOWN: Build "${build.id}" records a toolchain but no inputHashFormat.`,
    );
  }

  // A native build of a Theme with its own lockfile installs what the
  // lockfile names (theme-dependency-install.ts). Decided here, from the
  // revision's files and the recorded toolchain alone, so a Theme whose
  // lockfile is missing, out of sync or against the platform's pinned set is
  // refused before any container starts, and the install's identity is part
  // of the input hash below.
  const recordedToolchain = toolchainId ? themeToolchainById(toolchainId) : null;
  const dependencyPlan =
    buildMode === "native" && recordedToolchain
      ? planThemeDependencyInstall(files, recordedToolchain)
      : null;
  if (dependencyPlan && !dependencyPlan.ok) {
    throw new Error(dependencyPlan.message);
  }
  const dependencyInstall =
    dependencyPlan?.ok && dependencyPlan.install
      ? themeDependencyInstallIdentity(dependencyPlan.install)
      : undefined;

  // A native build's identity is its framework's pinned toolchain version.
  const nativeIdentity =
    buildMode === "native"
      ? themeFramework(framework, { astroThemes }).build.native.compilerIdentity(
          recordedToolchain ?? undefined,
        )
      : null;
  // A platform build is a TanStack Start build (Astro is native only), and its
  // workspace carries the Morph SDK, so its version names that SDK too
  // (theme-morph-sdk.ts). The runners expect the same value.
  const defaultCompilerId = nativeIdentity?.id ?? "tailwind-v4-build";
  const defaultCompilerVersion =
    nativeIdentity?.version ?? withThemeManagedStartBuildIdentity(TAILWIND_VERSION);

  // Determine compiler identity & guard against identity drift
  let compilerId: string;
  let compilerVersion: string;

  if (build.compilerId || build.compilerVersion || build.status !== "queued") {
    // Identity is already bound / frozen on build
    const boundCompilerId = build.compilerId ?? defaultCompilerId;
    const boundCompilerVersion =
      build.compilerVersion ?? defaultCompilerVersion;

    if (
      compilerIdentity?.compilerId &&
      compilerIdentity.compilerId !== boundCompilerId
    ) {
      throw new Error(
        `COMPILER_IDENTITY_MISMATCH: Cannot override compilerId for build "${build.id}" with status "${build.status}". Expected "${boundCompilerId}", got "${compilerIdentity.compilerId}".`,
      );
    }

    if (
      compilerIdentity?.compilerVersion &&
      compilerIdentity.compilerVersion !== boundCompilerVersion
    ) {
      throw new Error(
        `COMPILER_IDENTITY_MISMATCH: Cannot override compilerVersion for build "${build.id}" with status "${build.status}". Expected "${boundCompilerVersion}", got "${compilerIdentity.compilerVersion}".`,
      );
    }

    compilerId = boundCompilerId;
    compilerVersion = boundCompilerVersion;
  } else {
    // Build is queued and not yet bound
    compilerId = compilerIdentity?.compilerId ?? defaultCompilerId;
    compilerVersion =
      compilerIdentity?.compilerVersion ?? defaultCompilerVersion;
  }

  // Compute deterministic SHA-256 hash
  const inputHash = computeThemeInputHash(
    {
      files,
      binaryFiles,
      ...(textBlobFiles.length > 0 ? { textBlobFiles } : {}),
      ...(externalAssets.length > 0 ? { externalAssets } : {}),
      entry,
      framework,
      ...(toolchainId ? { inputHashFormat: 2 as const, toolchainId } : {}),
      ...(build.dependencies
        ? { dependencies: normalizeThemeDependencyMap(build.dependencies) }
        : {}),
      ...(dependencyInstall ? { dependencyInstall } : {}),
      ...(contentSnapshot ? { contentSnapshot } : {}),
    },
    { id: compilerId, version: compilerVersion },
  );

  // Verify hash matches build.inputHash if already set
  if (build.inputHash && build.inputHash !== inputHash) {
    throw new Error(
      `INPUT_HASH_MISMATCH: Computed inputHash "${inputHash}" does not match recorded build inputHash "${build.inputHash}".`,
    );
  }

  return {
    buildId: build.id,
    storefrontId: build.storefrontId,
    themeId: build.themeId,
    sourceRevisionId: build.sourceRevisionId,
    revisionNumber: revision.revisionNumber,
    files,
    ...(contentSnapshot ? { contentSnapshot } : {}),
    ...(binaryFiles.length > 0 ? { binaryFiles } : {}),
    ...(textBlobFiles.length > 0 ? { textBlobFiles } : {}),
    ...(externalAssets.length > 0 ? { externalAssets } : {}),
    entry,
    inputHash,
    compilerId,
    compilerVersion,
    framework,
    ...(toolchainId ? { inputHashFormat: 2 as const, toolchainId } : {}),
    ...(build.dependencies
      ? { dependencies: normalizeThemeDependencyMap(build.dependencies) }
      : {}),
    ...(buildMode ? { buildMode } : {}),
  };
}
