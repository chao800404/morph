import type {
  StorefrontThemeBuildContentDependency,
  StorefrontThemeBuildStatus,
  StorefrontPageDocument,
} from "@/db/storefront.schema";
import type { StorefrontContentPublicationItemDTO } from "./storefront-content-publication.dto";
import type { StorefrontCollectionsContent } from "@/lib/storefront/collections/collection-read";
import type { ThemeCompilerFile } from "@/lib/storefront/compiler/theme-compiler.types";
import type { ThemeDependencyMap } from "@/lib/storefront/compiler/theme-dependency-policy";
import type { ThemeFrameworkId } from "@/lib/storefront/theme-framework/theme-framework.types";
import type { ThemeExternalAssetManifestEntry } from "@/lib/storefront/external-assets/external-asset-types";

export type StorefrontThemeBuildDTO = {
  id: string;
  storefrontId: string;
  themeId: string;
  sourceRevisionId: string;
  status: StorefrontThemeBuildStatus;
  inputHash: string | null;
  compilerId: string | null;
  compilerVersion: string | null;
  /**
   * The framework this build was made for, as recorded; absent or null is a
   * build from before the framework was recorded and reads as TanStack Start.
   * A string, not `ThemeFrameworkId`: what a row holds is checked where it is
   * used (`resolveThemeFramework`), and an unknown value is refused there.
   */
  framework?: string | null;
  /**
   * How `inputHash` was computed, as recorded. Absent or null is the legacy
   * format; 2 always hashes the framework and the toolchain identity. A build
   * is verified only by its own format; an unknown one is refused.
   */
  inputHashFormat?: number | null;
  /**
   * The toolchain identity the build is recorded with (theme-toolchains.ts).
   * Null on legacy builds, which are not assumed to have used any toolchain.
   */
  toolchainId?: string | null;
  /** Exact package versions frozen into this immutable build request. */
  dependencies?: ThemeDependencyMap | null;
  /** Null/absent keeps legacy source-only builds content-independent. */
  contentPublicationId?: string | null;
  /**
   * Whether the artifact carries CMS content, as this build proved it; null
   * is unknown and counts as dependent (StorefrontThemeBuildContentDependency).
   */
  contentDependency?: StorefrontThemeBuildContentDependency | null;
  /**
   * Serialized route manifest recorded for this build (`route-manifest.ts`),
   * and Core's digest of the route files it was recorded for; null when the
   * build stored none. Read by page-subdomain Rule 7 to identify main-site routes.
   */
  routeManifestJson?: string | null;
  routeManifestDigest?: string | null;
  artifactPrefix: string | null;
  manifestJson: any | null;
  diagnosticsJson: any | null;
  errorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type StorefrontThemeBuildPreviewDTO = StorefrontThemeBuildDTO & {
  previewToken?: string | null;
};

/**
 * A file the build copies as it is, from `public/`, by reference: the bytes
 * stay in the immutable blob store until the runner writes them.
 */
export type ThemeBuildBinaryFile = {
  path: string;
  /** SHA-256 of the bytes; their address in the blob store. */
  digest: string;
  sizeBytes: number;
  mimeType: string;
};

/**
 * A large non-`public/` UTF-8 text file stored in the immutable R2 blob store
 * by reference; the runner streams it into the build workspace by digest.
 */
export type ThemeBuildTextBlobFile = {
  path: string;
  /** SHA-256 of the UTF-8 bytes; their address in the blob store. */
  digest: string;
  sizeBytes: number;
  mimeType: string;
};

export type StorefrontThemeBuildInput = {
  buildId: string;
  storefrontId: string;
  themeId: string;
  sourceRevisionId: string;
  revisionNumber: number;
  files: ThemeCompilerFile[];
  /** Absent or empty for a revision with no binary files. */
  binaryFiles?: ThemeBuildBinaryFile[];
  /** Absent or empty for a revision with no externalized UTF-8 text blobs. */
  textBlobFiles?: ThemeBuildTextBlobFile[];
  /** Absent or empty for a revision with no cached build-time external assets. */
  externalAssets?: ThemeExternalAssetManifestEntry[];
  entry: string;
  inputHash: string;
  compilerId: string;
  compilerVersion: string;
  /**
   * The framework the build runs through, from the build's record; part of
   * `inputHash` whenever it is not TanStack Start (theme-compiler-hasher).
   * The materializer always sets it; absent reads as TanStack Start.
   */
  framework?: ThemeFrameworkId;
  /** See `StorefrontThemeBuildDTO.inputHashFormat`; absent is legacy. */
  inputHashFormat?: 2;
  /**
   * The recorded toolchain identity; set on every format-2 input. The runner
   * finds the toolchain's directory from it in the registry, and checks the
   * container's manifest against it before any Theme code runs.
   */
  toolchainId?: string;
  dependencies?: ThemeDependencyMap;
  contentSnapshot?: ThemeBuildContentSnapshot;
  /**
   * Present only for a build of a native TanStack Start project, built with
   * its own `vite.config.*` and `wrangler.json(c)`, which are then part of
   * `files`. Absent for every platform build, whose input is unchanged.
   */
  buildMode?: "native";
};

/** Only sealed publication references are accepted; never current drafts. */
export type ThemeBuildContentSnapshot = {
  publicationId: string;
  storefrontId: string;
  themeId: string;
  documents: Array<{
    item: StorefrontContentPublicationItemDTO;
    document: StorefrontPageDocument;
  }>;
  /**
   * The publication's collection entries, projected by the declaration of
   * the build's own source revision (`projectCollectionEntries`): a key for
   * every collection that revision declares. Never in `documents`. Absent
   * from a snapshot read without a source revision, whose collection reads
   * are all refused.
   */
  collections?: StorefrontCollectionsContent;
};
