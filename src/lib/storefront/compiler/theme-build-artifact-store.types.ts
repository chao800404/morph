import type {
  StorefrontThemeBuildDTO,
  StorefrontThemeBuildInput,
} from "@/lib/storefront/dto/storefront-theme-build.dto";
import type { ThemeBuildArtifactFile } from "./theme-build-runner.types";
import type { NativeBuildProof } from "../theme-framework/native-start-proof";
import type { SiteBindingDeclaration } from "../site-bindings/site-binding-types";
import type { PagesProtectedRoute } from "../pages-access-guard";
import type {
  OpenedStoredArtifact,
  StoredArtifactExpectation,
} from "./stored-artifact-object";

/**
 * Manifest file entry representing a single persisted artifact.
 */
export type CanonicalThemeBuildManifestFile = {
  /** Original immutable build owning these bytes. Retain while referenced. */
  storedBuildId?: string;
  path: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  r2Etag?: string;
  /**
   * The build only copied this file from `public/` and read it for nothing
   * else, so a build that differs in nothing but its bytes needs no compiler
   * (service/theme-build-public-files.ts). Absent where that is not proven.
   */
  publicCopy?: true;
};

/**
 * A page this build serves as static HTML, registered by the artifact store
 * from the build's immutable input (theme-static-pages.ts). `sha256` is the
 * uploaded HTML's, so a response can name exactly the bytes it carries.
 */
export type CanonicalThemeStaticPage = {
  /** Native Start only. Exact page destinations for a single sealed SPA shell. */
  spaRoutes?: string[];
  /** The page's URL path, e.g. `/` or `/about`. */
  path: string;
  /** The HTML file in this artifact, e.g. `runtime/client/about/index.html`. */
  artifactPath: string;
  sha256: string;
};

/**
 * Canonical Theme Build Manifest stored in R2 as manifest.json.
 * Serves as the authoritative, verified provenance metadata for an immutable build.
 */
export type CanonicalThemeBuildManifest = {
  buildId: string;
  storefrontId: string;
  themeId: string;
  sourceRevisionId: string;
  revisionNumber: number;
  inputHash: string;
  compilerId: string;
  compilerVersion: string;
  sourceEntry: string;
  entry?: string;
  artifactEntry: string;
  runtime?: {
    kind: "static" | "cloudflare-worker";
    workerEntry?: string;
    runWorkerFirst?: string[];
    /** Validated authored static `_headers` text, composed with platform isolation last. */
    staticHeaders?: string;
    /** Validated authored static `_redirects` text (Workers-supported statuses). */
    staticRedirects?: string;
    /** Native Cloudflare Workers Static Assets 404 handling (translated from `/* /404.html 404`). */
    notFoundHandling?: "404-page";
    /** Fail-closed Pages Functions routes requiring Access or staff auth. */
    protectedRoutes?: readonly PagesProtectedRoute[];
    /**
     * Store API addresses the site answers itself (theme-framework/
     * core-served-routes.ts). Native builds only; absent, Core answers them.
     */
    siteRoutes?: string[];
    clientAssetsDirectory?: string;
    previewEntry?: string;
    /**
     * Registered static pages. Absent when there are none, so a manifest
     * without SSG pages is byte-identical to one written before they existed.
     */
    staticPages?: CanonicalThemeStaticPage[];
    /** Public HTML checked against the entire native route registry at build time. */
    publicHtml?: string[];
    /**
     * A native Start build's proof (theme-framework/native-start-proof.ts),
     * checked by Morph when the build was collected. Absent for every other
     * build, so their manifests are unchanged; a native Start artifact
     * without it is refused for production.
     */
    nativeProof?: NativeBuildProof;
  };

  /**
   * What the Theme's own Worker config declares of its resources and
   * secrets, reduced to names, types and kept options (no resource id;
   * site-bindings/site-binding-admission.ts). Absent when the build declares
   * nothing, so every other manifest is byte-identical to before. Read back
   * with `readManifestSiteBindings`, which refuses anything else.
   */
  siteBindings?: SiteBindingDeclaration;

  filesCount: number;
  totalSizeBytes: number;
  files: CanonicalThemeBuildManifestFile[];
  cssChunks: string[];
  jsChunks: string[];
  createdAt: string;
};

/**
 * Result returned by ThemeBuildArtifactStore after successful artifact persistence.
 */
export type ThemeBuildArtifactStoreResult = {
  artifactPrefix: string;
  manifest: CanonicalThemeBuildManifest;
};

/**
 * What of a Theme's last build a store may refer to instead of storing it
 * again, as that store looked it up. Only the store that made it reads it.
 */
export type ThemeBuildArtifactReuse = Readonly<{
  readonly reusableOf: string;
}>;

/**
 * Interface for Theme Build Artifact Stores.
 * Responsible for validating, hashing, persisting, and verifying immutable build artifacts.
 */
export interface ThemeBuildArtifactStore {
  /** Required before a publish retry can skip the build. */
  verifyBuild?(build: StorefrontThemeBuildDTO): Promise<boolean>;
  readonly id: string;

  /**
   * Looks up what of the Theme's last build `persistBuildArtifacts` may refer
   * to, while the build itself is still being prepared or run. Optional both
   * ways: persisting without it looks it up then. It proves nothing about the
   * new build; each file is still compared with it when it is stored.
   */
  findReusableArtifacts?(params: {
    storefrontId: string;
    themeId: string;
    buildId: string;
    /** The Theme's latest succeeded build, where the caller reads it too. */
    previous?: Promise<StorefrontThemeBuildDTO | null>;
  }): Promise<ThemeBuildArtifactReuse>;

  /**
   * Persists all artifacts produced by the runner into immutable storage,
   * performs SHA-256 verification, and commits the canonical manifest.json.
   */
  persistBuildArtifacts(params: {
    build: StorefrontThemeBuildDTO;
    buildInput: StorefrontThemeBuildInput;
    artifacts: ThemeBuildArtifactFile[];
    runnerManifest?: any;
    /** From this store's `findReusableArtifacts` for this very build. */
    reuse?: Promise<ThemeBuildArtifactReuse>;
  }): Promise<ThemeBuildArtifactStoreResult>;

  /**
   * Reads a single artifact file from the immutable build prefix.
   */
  getArtifact(params: {
    storefrontId: string;
    themeId: string;
    buildId: string;
    path: string;
  }): Promise<ThemeBuildArtifactFile | null>;

  /**
   * Opens a single artifact file as a stream, for serving: checked against
   * the manifest's record of it (`expected`) without reading it where the
   * storage recorded its SHA-256. Refused, never served, when that record
   * is not the manifest's.
   */
  openArtifactStream(params: {
    storefrontId: string;
    themeId: string;
    buildId: string;
    path: string;
    expected: StoredArtifactExpectation;
  }): Promise<OpenedStoredArtifact>;
}
