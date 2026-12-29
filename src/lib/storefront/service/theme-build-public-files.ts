/**
 * A build whose only difference from the Theme's last one is the bytes of
 * `public/` files that build merely copied.
 *
 * Its artifact is the last build's with those copies replaced: the compiler
 * would read the same sources and write the same files. Both halves are
 * proven, never assumed: that the build looked at none of the files, by the
 * build itself (`publicCopy`, compiler/build-public-files.ts); that nothing
 * else changed, by recomputing the last build's input hash from today's
 * input with the old files put back. Any doubt answers null, and the build
 * runs in full.
 *
 * The answer is a runner's: it is stored, verified, published and rolled
 * back like every other build's, under this build's own identity.
 */
import { serializeThemeBuildCollections } from "@/lib/storefront/collections/collection-projection";
import {
  publicCopyDirectories,
  publicSourcePath,
} from "@/lib/storefront/compiler/build-public-files";
import { THEME_BUILD_OUTPUT_LIMITS } from "@/lib/storefront/compiler/sandbox-vite-theme-build-runner.types";
import type {
  CanonicalThemeBuildManifest,
  CanonicalThemeBuildManifestFile,
  ThemeBuildArtifactStore,
} from "@/lib/storefront/compiler/theme-build-artifact-store.types";
import { outputLimitExceeded } from "@/lib/storefront/compiler/theme-build-outputs";
import type {
  ThemeBuildArtifactFile,
  ThemeBuildRunnerSuccessResult,
} from "@/lib/storefront/compiler/theme-build-runner.types";
import { serializeThemeBuildContentDocuments } from "@/lib/storefront/compiler/theme-compiler-hasher";
import type {
  StorefrontThemeBuildDTO,
  StorefrontThemeBuildInput,
  ThemeBuildContentSnapshot,
} from "@/lib/storefront/dto/storefront-theme-build.dto";
import { buildTakesAnyContent } from "@/lib/storefront/theme-framework/build-content-independence";

type BinaryFiles = NonNullable<StorefrontThemeBuildInput["binaryFiles"]>;

/** Whether the last build's content is this one's, as a publish compares it. */
function sameContent(
  files: StorefrontThemeBuildInput["files"],
  previous: StorefrontThemeBuildDTO,
  bound: ThemeBuildContentSnapshot | undefined,
  current: ThemeBuildContentSnapshot | undefined,
): boolean {
  if (previous.contentPublicationId && !bound) return false;
  if (buildTakesAnyContent(files, previous)) return true;
  if (!bound || !current) return bound === current;
  return (
    serializeThemeBuildContentDocuments(bound.documents) ===
      serializeThemeBuildContentDocuments(current.documents) &&
    serializeThemeBuildCollections(bound.collections) ===
      serializeThemeBuildCollections(current.collections)
  );
}

/** What a revision names of each of its files, whatever stores them. */
type SourceIndex = Readonly<{
  files: readonly Readonly<{
    path: string;
    digest: string;
    encoding?: string | null;
  }>[];
}>;

/**
 * Whether two revisions name the same files, and other bytes only for
 * `public/` files the build of the first merely copied. Read from what the
 * revisions name alone, so asking costs no file. It rules the build below
 * out, never in: that one proves it again from the sources themselves.
 */
export function onlyCopiedPublicFilesDiffer(
  build: Pick<StorefrontThemeBuildDTO, "manifestJson">,
  before: SourceIndex | null | undefined,
  after: SourceIndex | null | undefined,
): boolean {
  const manifest = build.manifestJson as
    CanonicalThemeBuildManifest | null | undefined;
  if (!before || !after || !Array.isArray(manifest?.files)) return false;
  if (before.files.length !== after.files.length) return false;
  const digests = new Map(before.files.map((file) => [file.path, file.digest]));
  const changed: string[] = [];
  for (const file of after.files) {
    const digest = digests.get(file.path);
    if (digest === undefined) return false;
    if (digest === file.digest) continue;
    if (file.encoding !== "binary") return false;
    changed.push(file.path);
  }
  if (changed.length === 0) return false;
  const directories = publicCopyDirectories(manifest.runtime);
  const copied = new Set(
    manifest.files.map((file) =>
      file.publicCopy ? publicSourcePath(file.path, directories) : null,
    ),
  );
  return changed.every((path) => copied.has(path));
}

export async function buildFromPublicFiles(options: {
  /** The new build's input, as materialized: before any plan rewrites it. */
  input: StorefrontThemeBuildInput;
  /** The Theme's latest succeeded build. */
  previous: StorefrontThemeBuildDTO | null;
  /** The content the previous build was sealed with, by its publication. */
  readContentSnapshot(
    contentPublicationId: string,
  ): Promise<ThemeBuildContentSnapshot | undefined>;
  /** The input hash of the new input with these binary files and content. */
  inputHashWith(
    binaryFiles: BinaryFiles,
    contentSnapshot: ThemeBuildContentSnapshot | undefined,
  ): string;
  artifactStore: Pick<ThemeBuildArtifactStore, "getArtifact"> | undefined;
  readBinaryFile(digest: string): Promise<Uint8Array>;
  /** Told why the build has to run after all. */
  onFullBuild?(reason: string): void;
}): Promise<ThemeBuildRunnerSuccessResult | null> {
  const startedAt = Date.now();
  const fullBuild = (reason: string) => {
    options.onFullBuild?.(reason);
    return null;
  };
  const { input, previous, artifactStore } = options;
  const manifest = previous?.manifestJson as
    CanonicalThemeBuildManifest | null | undefined;
  if (
    !previous ||
    !manifest ||
    !artifactStore ||
    previous.status !== "succeeded" ||
    previous.id === input.buildId ||
    previous.storefrontId !== input.storefrontId ||
    previous.themeId !== input.themeId ||
    previous.inputHashFormat !== 2 ||
    !previous.inputHash ||
    previous.compilerId !== input.compilerId ||
    previous.compilerVersion !== input.compilerVersion ||
    manifest.buildId !== previous.id ||
    manifest.inputHash !== previous.inputHash ||
    !Array.isArray(manifest.files)
  ) {
    return fullBuild("no comparable build");
  }

  const runtime = manifest.runtime;
  // Every copy of a file has its bytes, or the build named none of them.
  const copyDirectories = publicCopyDirectories(runtime);
  const copied = new Map<string, CanonicalThemeBuildManifestFile[]>();
  for (const file of manifest.files) {
    const source = file.publicCopy
      ? publicSourcePath(file.path, copyDirectories)
      : null;
    if (!source) continue;
    copied.set(source, [...(copied.get(source) ?? []), file]);
  }
  /** What replaces each artifact, by its path. */
  const changed = new Map<string, BinaryFiles[number]>();
  const changedSources: string[] = [];
  const before = (input.binaryFiles ?? []).map((file) => {
    const copies = copied.get(file.path);
    if (!copies || copies[0]!.sha256 === file.digest) return file;
    for (const copy of copies) changed.set(copy.path, file);
    changedSources.push(file.path);
    return {
      ...file,
      digest: copies[0]!.sha256,
      sizeBytes: copies[0]!.sizeBytes,
    };
  });
  if (changed.size === 0) {
    return fullBuild(`none of ${copied.size} copied files changed`);
  }

  const current = input.contentSnapshot;
  const bound =
    previous.contentPublicationId &&
    previous.contentPublicationId !== current?.publicationId
      ? await options.readContentSnapshot(previous.contentPublicationId)
      : previous.contentPublicationId
        ? current
        : undefined;
  if (!sameContent(input.files, previous, bound, current)) {
    return fullBuild("content changed");
  }
  if (options.inputHashWith(before, bound) !== previous.inputHash) {
    return fullBuild("something else changed");
  }

  const scope = {
    storefrontId: input.storefrontId,
    themeId: input.themeId,
    buildId: previous.id,
  };
  const artifacts = manifest.files.map((file): ThemeBuildArtifactFile => {
    const replaced = changed.get(file.path);
    return {
      path: file.path,
      mimeType: replaced && /^image\/(jpeg|png|webp|gif)$/.test(replaced.mimeType) ? replaced.mimeType : file.contentType,
      size: replaced?.sizeBytes ?? file.sizeBytes,
      sha256: replaced?.digest ?? file.sha256,
      // Only asked for when the store cannot refer to the stored object.
      read: replaced
        ? () => options.readBinaryFile(replaced.digest)
        : async () => {
            const stored = await artifactStore.getArtifact({
              ...scope,
              path: file.path,
            });
            if (!stored) throw new Error(`ARTIFACT_UNREADABLE: ${file.path}`);
            return stored.read();
          },
      ...(file.publicCopy ? { publicCopy: true as const } : {}),
    };
  });
  const limits = {
    maxOutputFiles: THEME_BUILD_OUTPUT_LIMITS.maxFiles,
    maxOutputSizeBytes: THEME_BUILD_OUTPUT_LIMITS.maxTotalBytes,
    maxOutputFileBytes: THEME_BUILD_OUTPUT_LIMITS.maxFileBytes,
  };
  // Over a limit, the full build says so in its own words.
  if (outputLimitExceeded(artifacts, limits, input.binaryFiles ?? [])) {
    return fullBuild("over an output limit");
  }

  return {
    success: true,
    artifacts,
    manifestJson: {
      entry: input.entry,
      artifactEntry: manifest.artifactEntry,
      filesCount: input.files.length,
      inputHash: input.inputHash,
      metadata: {
        framework: input.framework,
        runtime: runtime?.kind,
        workerEntry: runtime?.workerEntry,
        clientAssetsDirectory: runtime?.clientAssetsDirectory,
        previewEntry: runtime?.previewEntry,
        ...(runtime?.nativeProof ? { nativeProof: runtime.nativeProof } : {}),
        ...(manifest.siteBindings
          ? { siteBindings: manifest.siteBindings }
          : {}),
      },
    },
    diagnosticsJson: {
      ...(previous.diagnosticsJson?.warnings
        ? { warnings: previous.diagnosticsJson.warnings }
        : {}),
      publicFilesOnly: { from: previous.id, files: changedSources },
    },
    durationMs: Date.now() - startedAt,
    ...(previous.contentDependency
      ? { contentDependency: previous.contentDependency }
      : {}),
    ...(previous.routeManifestJson && previous.routeManifestDigest
      ? {
          routeManifest: {
            json: previous.routeManifestJson,
            digest: previous.routeManifestDigest,
          },
        }
      : {}),
  };
}
