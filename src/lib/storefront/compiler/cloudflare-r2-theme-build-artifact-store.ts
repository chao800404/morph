import { siteOwnedRoutes } from "../theme-framework/core-served-routes";
import {
  isPagesRunWorkerFirstList,
  isWorkerFirstList,
} from "../theme-framework/worker-first";
import {
  parseStaticHeadersFile,
  parseStaticRedirectsFile,
} from "../theme-framework/pages-routing-config";
import { isValidPagesProtectedRoutes } from "../pages-access-guard";
import { artifactStorageKey } from "./artifact-storage-key.mjs";
import { staticAstroConfig } from "../theme-framework/astro-static-output";
import { NATIVE_ASTRO_COMPILER_ID } from "../theme-framework/astro-native-build";
import {
  assertThemeBuildArtifactDescription,
  calculateArtifactSha256,
  readVerifiedThemeBuildArtifact,
} from "./theme-build-artifact-file";
import type {
  StorefrontThemeBuildDTO,
  StorefrontThemeBuildInput,
} from "@/lib/storefront/dto/storefront-theme-build.dto";
import type {
  CanonicalThemeBuildManifest,
  CanonicalThemeBuildManifestFile,
  ThemeBuildArtifactReuse,
  ThemeBuildArtifactStore,
  ThemeBuildArtifactStoreResult,
} from "./theme-build-artifact-store.types";
import type { ThemeBuildArtifactFile } from "./theme-build-runner.types";
import {
  checkStoredArtifactObject,
  listStoredArtifactRecords,
  storedArtifactVerifier,
  type OpenedStoredArtifact,
  type StoredArtifactExpectation,
  type StoredArtifactRecord,
} from "./stored-artifact-object";
import { registerThemeStaticPages } from "./theme-static-pages";
import { isAllowedStaticXmlAsset } from "../service/astro-static-release";
import { isDocumentContentType } from "../service/theme-artifact-server";
import { readNativeBuildProof } from "../theme-framework/native-start-proof";
import { readSiteBindingDeclaration } from "../site-bindings/site-binding-admission";
import type { SiteBindingDeclaration } from "../site-bindings/site-binding-types";
import { NATIVE_START_COMPILER_ID } from "../theme-framework/tanstack-start-native-build";

/**
 * The runtime with the runner's `nativeProof`. A native Start build must
 * carry one, consistent (`readNativeBuildProof`) and naming files the
 * artifact holds; no other build may. Anything else is refused rather than
 * stored. Every other build's runtime is unchanged.
 */
function withNativeProof<T extends object>(
  runtime: T,
  reported: unknown,
  compilerId: string,
  artifactPaths: ReadonlySet<string>,
): T | (T & { nativeProof: NonNullable<ReturnType<typeof readNativeBuildProof>> }) {
  if (reported === undefined) {
    // Every native Start build since the proof carries one; a runner that
    // reports none is not one this Morph runs, and its artifact would only
    // be refused later, when it is published.
    if (compilerId === NATIVE_START_COMPILER_ID) {
      throw new Error(
        "INVALID_NATIVE_PROOF: The native Start build reported no SDK resolution proof.",
      );
    }
    return runtime;
  }
  if (compilerId !== NATIVE_START_COMPILER_ID) {
    throw new Error(
      `INVALID_NATIVE_PROOF: A ${compilerId} build reported a native Start proof.`,
    );
  }
  const proof = readNativeBuildProof(reported);
  if (!proof) {
    throw new Error(
      "INVALID_NATIVE_PROOF: The runner's native proof is not a consistent one this Morph writes.",
    );
  }
  const named = [
    ...proof.sdk.environments.flatMap((environment) => environment.sentinelFiles),
    ...proof.html.map((entry) => entry.path),
  ];
  const missing = named.find((path) => !artifactPaths.has(path));
  if (missing) {
    throw new Error(
      `INVALID_NATIVE_PROOF: The native proof names "${missing}", which is not in the immutable artifact set.`,
    );
  }
  return { ...runtime, nativeProof: proof };
}

/**
 * The runner's site binding declaration, as the manifest records it
 * (`siteBindings`), or `undefined` when the build declares nothing. Held to
 * the one stored shape (`readSiteBindingDeclaration`), so a manifest can only
 * ever carry a declaration this Morph would have admitted; and only a Worker
 * runtime may carry one, since nothing deploys a Worker for anything else.
 */
function canonicalSiteBindings(
  reported: unknown,
  runtimeKind: "static" | "cloudflare-worker",
): SiteBindingDeclaration | undefined {
  if (reported === undefined) return undefined;
  const declaration = readSiteBindingDeclaration(reported);
  if ("ok" in declaration) {
    throw new Error(`INVALID_SITE_BINDINGS: ${declaration.message}`);
  }
  if (
    runtimeKind !== "cloudflare-worker" &&
    (declaration.bindings.length > 0 || declaration.secrets.length > 0)
  ) {
    throw new Error(
      "INVALID_SITE_BINDINGS: A build with no Worker reported site bindings.",
    );
  }
  return declaration;
}

/**
 * What the storage recorded of an object's bytes when it was put. R2 keeps
 * the SHA-256 a put was checked against (`put(..., { sha256 })`) and gives
 * it back as an `ArrayBuffer`; see `stored-artifact-object.ts`.
 */
export type R2ChecksumsLike = { sha256?: ArrayBuffer | ArrayBufferView | string };

/**
 * Minimal interface representing Cloudflare R2 bucket binding operations.
 */
export interface R2BucketLike {
  get(
    key: string,
    options?: any,
  ): Promise<{
    body: ReadableStream | any;
    arrayBuffer(): Promise<ArrayBuffer>;
    text(): Promise<string>;
    httpEtag?: string;
    customMetadata?: Record<string, string>;
    httpMetadata?: {
      contentType?: string;
    };
    size?: number;
    checksums?: R2ChecksumsLike;
  } | null>;
  head(
    key: string,
  ): Promise<{
    httpEtag?: string;
    customMetadata?: Record<string, string>;
    httpMetadata?: {
      contentType?: string;
    };
    size?: number;
    checksums?: R2ChecksumsLike;
  } | null>;
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | string | ReadableStream | null,
    options?: {
      httpMetadata?: {
        contentType?: string;
      };
      customMetadata?: Record<string, string>;
      /**
       * R2's own integrity check of the received object. Core's check of the
       * bytes before the put stays: this one covers the way to R2.
       */
      sha256?: string;
      onlyIf?: {
        etagDoesNotMatch?: string;
        etagMatches?: string;
      };
    },
  ): Promise<{
    key: string;
    size: number;
    httpEtag?: string;
    customMetadata?: Record<string, string>;
  } | null>;
  delete(key: string | string[]): Promise<void>;
  /**
   * One page of the objects under a prefix, at most 1000, with what the
   * storage keeps of each. `include: ["customMetadata"]` brings the metadata
   * a put wrote; a page may then be shorter than its limit, so `truncated`
   * says whether there is more. Optional: a stand-in without it is read one
   * object at a time, as before.
   */
  list?(options?: {
    prefix?: string;
    cursor?: string;
    /** Only keys after this one. Not given together with a cursor. */
    startAfter?: string;
    limit?: number;
    include?: ("httpMetadata" | "customMetadata")[];
  }): Promise<{
    objects: Array<{
      key: string;
      size?: number;
      httpEtag?: string;
      customMetadata?: Record<string, string>;
      httpMetadata?: { contentType?: string };
      checksums?: R2ChecksumsLike;
    }>;
    truncated: boolean;
    cursor?: string;
  }>;
}

export type CloudflareR2ArtifactStoreOptions = {
  id?: string;
  previousBuild?: (storefrontId: string, themeId: string) => Promise<StorefrontThemeBuildDTO | null>;
  r2Bucket?: R2BucketLike;
};

export { calculateArtifactSha256 };

/**
 * Validates and canonicalizes artifact relative file paths against directory traversal,
 * absolute paths, backslashes, URI-encoded traversal, null bytes, and reserved file names.
 */
export function validateAndCanonicalizeArtifactPath(rawPath: string): string {
  if (!rawPath || typeof rawPath !== "string") {
    throw new Error("INVALID_ARTIFACT_PATH: Artifact path must be a non-empty string.");
  }

  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new Error("INVALID_ARTIFACT_PATH: Artifact path cannot be empty.");
  }

  if (trimmed.includes("\0")) {
    throw new Error("INVALID_ARTIFACT_PATH: Artifact path contains forbidden null byte.");
  }

  if (trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    throw new Error(
      `INVALID_ARTIFACT_PATH: Artifact path cannot be absolute: "${rawPath}"`,
    );
  }

  if (trimmed.includes("\\")) {
    throw new Error(
      `INVALID_ARTIFACT_PATH: Artifact path cannot contain backslashes: "${rawPath}"`,
    );
  }

  // Canonicalize slashes
  const normalized = trimmed.replace(/\\/g, "/");

  // Check URL-encoded traversal attempts (e.g. %2e%2e, %2f, %5c)
  try {
    const decoded = decodeURIComponent(normalized);
    if (
      decoded.includes("\0") ||
      decoded.startsWith("/") ||
      decoded.includes("\\") ||
      decoded.split("/").some((seg) => seg === ".." || seg === ".")
    ) {
      throw new Error(
        `ARTIFACT_PATH_TRAVERSAL: Decoded artifact path contains path traversal or invalid characters: "${rawPath}"`,
      );
    }
  } catch (err) {
    if (err instanceof URIError) {
      throw new Error(`INVALID_ARTIFACT_PATH: Malformed URI encoding in artifact path: "${rawPath}"`);
    }
    throw err;
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment === ".." || segment === "." || segment.length === 0) {
      throw new Error(
        `ARTIFACT_PATH_TRAVERSAL: Artifact path cannot contain traversal segments: "${rawPath}"`,
      );
    }
  }

  if (normalized.toLowerCase() === "manifest.json") {
    throw new Error(
      `RESERVED_ARTIFACT_PATH: "manifest.json" is reserved for the canonical build manifest and cannot be provided as an input artifact.`,
    );
  }

  return normalized;
}

function validateAndCanonicalizeArtifactDirectory(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\/+$/, "");
  const sentinel = validateAndCanonicalizeArtifactPath(
    `${trimmed}/.morph-directory`,
  );
  return sentinel.slice(0, -"/.morph-directory".length);
}

/**
 * Builds the canonical tenant/theme/build scoped immutable artifact prefix.
 */
export function buildThemeArtifactPrefix(
  storefrontId: string,
  themeId: string,
  buildId: string,
): string {
  return `storefronts/${storefrontId}/themes/${themeId}/builds/${buildId}`;
}

/**
 * Origin listings one build may request. A build whose last one refers to
 * more origins than this refers to the ones holding most of its files and
 * writes the rest again; correctness never depends on a listing.
 */
const MAX_REUSABLE_ARTIFACT_ORIGINS = 16;

type ReusableArtifactRecords = Promise<Map<string, StoredArtifactRecord> | null>;

/** `findReusableArtifacts`' answer, as this store reads it back. */
class ReusableArtifacts implements ThemeBuildArtifactReuse {
  constructor(
    readonly reusableOf: string,
    readonly hits: ReadonlyMap<
      string,
      Readonly<{ storedBuildId: string; file: CanonicalThemeBuildManifestFile }>
    > = new Map(),
    /** What the storage holds under each origin, by the origin's build. */
    readonly records: ReadonlyMap<string, ReusableArtifactRecords> = new Map(),
  ) {}
}

/**
 * Cloudflare R2 Theme Build Artifact Store.
 * Handles atomic immutable R2 persistence via conditional creates, deterministic SHA-256 verification,
 * and authoritative canonical manifest commitment.
 */
export class CloudflareR2ThemeBuildArtifactStore implements ThemeBuildArtifactStore {
  readonly id: string;
  private readonly r2Bucket?: R2BucketLike;

  private readonly previousBuild?: CloudflareR2ArtifactStoreOptions["previousBuild"];

  async verifyBuild(build: StorefrontThemeBuildDTO): Promise<boolean> {
    const bucket = this.r2Bucket;
    const m: CanonicalThemeBuildManifest = build.manifestJson;
    const prefix = buildThemeArtifactPrefix(build.storefrontId, build.themeId, build.id);
    if (!bucket || build.status !== "succeeded" || build.artifactPrefix !== prefix ||
        m?.buildId !== build.id || m.storefrontId !== build.storefrontId ||
        m.themeId !== build.themeId || m.sourceRevisionId !== build.sourceRevisionId ||
        m.inputHash !== build.inputHash || m.compilerId !== build.compilerId ||
        m.compilerVersion !== build.compilerVersion || !Array.isArray(m.files) ||
        !m.files.length || m.files.length !== m.filesCount) return false;
    const canonical = await bucket.get(prefix + "/manifest.json");
    if (!canonical || await canonical.text() !== JSON.stringify(m, null, 2)) return false;
    const verify = await storedArtifactVerifier(bucket, prefix, m.files.length, m.files);
    for (const file of m.files) {
      if (await verify(file.path, file) !== "OK") return false;
    }
    return true;
  }

  /**
   * Candidate prior entries, by path, whose bytes this build may reference.
   * Nothing is reused on this manifest comparison alone: before a write is
   * skipped, upload() also checks the object's storage-recorded SHA-256, size,
   * MIME type and ETag against the listed origin object.
   */
  async findReusableArtifacts(params: {
    storefrontId: string;
    themeId: string;
    buildId: string;
    previous?: Promise<StorefrontThemeBuildDTO | null>;
  }): Promise<ReusableArtifacts> {
    const { storefrontId, themeId, buildId } = params;
    const none = new ReusableArtifacts(buildId);
    const bucket = this.r2Bucket;
    if (!this.previousBuild || !bucket?.list) return none;
    const prior = await (params.previous ?? this.previousBuild(storefrontId, themeId));
    if (!prior || prior.status !== "succeeded" || prior.id === buildId ||
        prior.storefrontId !== storefrontId || prior.themeId !== themeId) return none;
    const prefix = buildThemeArtifactPrefix(storefrontId, themeId, prior.id);
    const m: CanonicalThemeBuildManifest = prior.manifestJson;
    if (prior.artifactPrefix !== prefix || m?.buildId !== prior.id ||
        m.storefrontId !== storefrontId || m.themeId !== themeId ||
        !Array.isArray(m.files) || m.filesCount !== m.files.length) return none;

    const hits = new Map<string, Readonly<{
      storedBuildId: string;
      file: CanonicalThemeBuildManifestFile;
    }>>();
    const paths = new Map<string, string[]>();
    for (const file of m.files) {
      if (!file || typeof file.path !== "string" || typeof file.sha256 !== "string" ||
          !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0 ||
          typeof file.contentType !== "string" || typeof file.r2Etag !== "string" ||
          file.r2Etag.length === 0) continue;
      const id = file.storedBuildId ?? prior.id;
      if (id === buildId) continue;
      try {
        artifactStorageKey(prefix, file.path, id);
      } catch {
        continue;
      }
      hits.set(file.path, { storedBuildId: id, file });
      const stored = paths.get(id);
      if (stored) stored.push(file.path);
      else paths.set(id, [file.path]);
    }
    // Every listing is asked for at once, and beside the canonical manifest:
    // without that one none of them is used.
    const records = new Map<string, ReusableArtifactRecords>();
    const origins = [...paths].sort((left, right) => right[1].length - left[1].length);
    for (const [id, stored] of origins.slice(0, MAX_REUSABLE_ARTIFACT_ORIGINS)) {
      const listed = listStoredArtifactRecords(
        bucket,
        buildThemeArtifactPrefix(storefrontId, themeId, id),
        stored,
      );
      // A listing that fails is told to the first file that needs it.
      listed.catch(() => undefined);
      records.set(id, listed);
    }
    const canonical = await bucket.get(prefix + "/manifest.json");
    if (!canonical || await canonical.text() !== JSON.stringify(m, null, 2)) return none;
    return new ReusableArtifacts(buildId, hits, records);
  }

  /**
   * The origin key a build's canonical manifest names for one of its paths.
   * Only asked when an object is not at this build's own prefix, so ordinary
   * reads keep their one-request metadata path.
   */
  private async referencedKey(bucket: R2BucketLike, prefix: string, path: string) {
    const object = await bucket.get(prefix + "/manifest.json");
    if (!object) return null;
    const manifest: CanonicalThemeBuildManifest = JSON.parse(await object.text());
    const file = manifest?.files?.find(entry => entry?.path === path);
    return file && file.storedBuildId !== undefined
      ? artifactStorageKey(prefix, path, file.storedBuildId)
      : null;
  }

  constructor(options: CloudflareR2ArtifactStoreOptions = {}) {
    this.id = options.id ?? "cloudflare-r2-theme-build-artifact-store";
    this.r2Bucket = options.r2Bucket;
    this.previousBuild = options.previousBuild;
  }

  /**
   * Persists all artifacts produced by the runner into immutable storage,
   * performs SHA-256 verification, and commits the canonical manifest.json.
   */
  async persistBuildArtifacts(params: {
    build: StorefrontThemeBuildDTO;
    buildInput: StorefrontThemeBuildInput;
    artifacts: ThemeBuildArtifactFile[];
    runnerManifest?: any;
    reuse?: Promise<ThemeBuildArtifactReuse>;
  }): Promise<ThemeBuildArtifactStoreResult> {
    const { build, buildInput, artifacts, runnerManifest } = params;

    if (!this.r2Bucket) {
      throw new Error(
        "R2_BUCKET_UNAVAILABLE: Cloudflare R2 bucket binding is not configured in artifact store.",
      );
    }

    if (!artifacts || artifacts.length === 0) {
      throw new Error(
        "EMPTY_ARTIFACTS: Cannot persist build with zero artifact files.",
      );
    }

    // Provenance consistency checks against immutable frozen build & buildInput
    if (build.status !== "building") {
      throw new Error(
        `BUILD_PROVENANCE_MISMATCH: Build must be in "building" status when persisting artifacts (current: "${build.status}").`,
      );
    }
    if (build.id !== buildInput.buildId) {
      throw new Error(
        `BUILD_PROVENANCE_MISMATCH: Build ID mismatch between build record (${build.id}) and buildInput (${buildInput.buildId}).`,
      );
    }
    if (build.storefrontId !== buildInput.storefrontId || build.themeId !== buildInput.themeId) {
      throw new Error("BUILD_PROVENANCE_MISMATCH: Tenant scope mismatch between build and buildInput.");
    }
    if (build.sourceRevisionId !== buildInput.sourceRevisionId) {
      throw new Error("BUILD_PROVENANCE_MISMATCH: Source revision mismatch between build and buildInput.");
    }
    if (build.inputHash !== buildInput.inputHash) {
      throw new Error("BUILD_PROVENANCE_MISMATCH: Input hash mismatch between build record and buildInput.");
    }
    if (build.compilerId !== buildInput.compilerId || build.compilerVersion !== buildInput.compilerVersion) {
      throw new Error("BUILD_PROVENANCE_MISMATCH: Compiler identity mismatch between build record and buildInput.");
    }
    if (build.artifactPrefix !== null) {
      throw new Error("BUILD_PROVENANCE_MISMATCH: In-flight build must have artifactPrefix set to null before persistence.");
    }

    const artifactPrefix = buildThemeArtifactPrefix(
      buildInput.storefrontId,
      buildInput.themeId,
      buildInput.buildId,
    );

    // Stage 1: Validate every file's description. No bytes are read here:
    // a build may be larger than this process, so the files are described
    // (path, size, sha256) and each one's bytes are read, checked against
    // that description, stored and released in Stage 2 in byte-bounded batches.
    const validatedFiles: Array<{
      relPath: string;
      fullKey: string;
      file: ThemeBuildArtifactFile;
      mimeType: string;
      actualSizeBytes: number;
      sha256: string;
    }> = [];

    let totalSizeBytes = 0;

    for (const artifact of artifacts) {
      const relPath = validateAndCanonicalizeArtifactPath(artifact.path);
      const fullKey = `${artifactPrefix}/${relPath}`;

      // Ensure key containment
      if (!fullKey.startsWith(`${artifactPrefix}/`)) {
        throw new Error(
          `ARTIFACT_CONTAINMENT_BREACH: Artifact key "${fullKey}" escapes artifact prefix "${artifactPrefix}".`,
        );
      }

      assertThemeBuildArtifactDescription(artifact);
      totalSizeBytes += artifact.size;

      validatedFiles.push({
        relPath,
        fullKey,
        file: artifact,
        mimeType: artifact.mimeType || "application/octet-stream",
        actualSizeBytes: artifact.size,
        sha256: artifact.sha256,
      });
    }

    const requestedArtifactEntry =
      typeof runnerManifest?.artifactEntry === "string"
        ? validateAndCanonicalizeArtifactPath(runnerManifest.artifactEntry)
        : null;
    if (
      requestedArtifactEntry &&
      !validatedFiles.some((file) => file.relPath === requestedArtifactEntry)
    ) {
      throw new Error(
        `INVALID_ARTIFACT_ENTRY: Runner entry "${requestedArtifactEntry}" is not present in the immutable artifact set.`,
      );
    }
    const runtimeMetadata = runnerManifest?.metadata;
    const nativeAstro = buildInput.compilerId === NATIVE_ASTRO_COMPILER_ID;
    const nativeAstroStatic = nativeAstro && staticAstroConfig(buildInput.files);
    if (nativeAstro && (runtimeMetadata?.runtime !== (nativeAstroStatic ? "static" : "cloudflare-worker"))) {
      throw new Error("ASTRO_STATIC_RUNTIME_MISMATCH: The runtime does not match the source configuration.");
    }
    if (nativeAstroStatic && (
      build.framework !== "astro" || runtimeMetadata.framework !== "astro" ||
      runtimeMetadata.workerEntry !== undefined || runtimeMetadata.previewEntry !== undefined ||
      runtimeMetadata.clientAssetsDirectory !== "runtime/client" ||
      !build.contentPublicationId || build.contentPublicationId !== buildInput.contentSnapshot?.publicationId
    )) {
      throw new Error("ASTRO_STATIC_INVALID_BUILD: Missing or inconsistent sealed build metadata.");
    }
    if (
      runtimeMetadata?.runtime === "cloudflare-worker" &&
      typeof runtimeMetadata.workerEntry !== "string"
    ) {
      throw new Error(
        "INVALID_WORKER_ENTRY: Cloudflare Worker runtime metadata requires workerEntry.",
      );
    }
    const runtime =
      runtimeMetadata?.runtime === "cloudflare-worker"
        ? {
            kind: "cloudflare-worker" as const,
            workerEntry: validateAndCanonicalizeArtifactPath(
              runtimeMetadata.workerEntry,
            ),
            clientAssetsDirectory:
              typeof runtimeMetadata.clientAssetsDirectory === "string"
                ? validateAndCanonicalizeArtifactDirectory(
                    runtimeMetadata.clientAssetsDirectory,
                  )
                : undefined,
            previewEntry:
              typeof runtimeMetadata.previewEntry === "string"
                ? validateAndCanonicalizeArtifactPath(
                    runtimeMetadata.previewEntry,
                  )
                : undefined,
          }
        : nativeAstroStatic
          ? { kind: "static" as const, clientAssetsDirectory: validateAndCanonicalizeArtifactDirectory(runtimeMetadata.clientAssetsDirectory) }
          : { kind: "static" as const };

    if (
      runtime.workerEntry &&
      !validatedFiles.some((file) => file.relPath === runtime.workerEntry)
    ) {
      throw new Error(
        `INVALID_WORKER_ENTRY: Worker entry "${runtime.workerEntry}" is not present in the immutable artifact set.`,
      );
    }
    if (
      runtime.previewEntry &&
      !validatedFiles.some((file) => file.relPath === runtime.previewEntry)
    ) {
      throw new Error(
        `INVALID_PREVIEW_ENTRY: Preview entry "${runtime.previewEntry}" is not present in the immutable artifact set.`,
      );
    }
    if (
      runtime.clientAssetsDirectory &&
      !validatedFiles.some((file) =>
        file.relPath.startsWith(`${runtime.clientAssetsDirectory}/`),
      )
    ) {
      throw new Error(
        `INVALID_CLIENT_ASSETS_DIRECTORY: Client assets directory "${runtime.clientAssetsDirectory}" is not present in the immutable artifact set.`,
      );
    }

    // Static pages are registered from the build's own immutable input and
    // the files' declared hashes, before anything is written: an ineligible
    // SSG claim leaves no objects behind. The runner's manifest is not
    // consulted. A declared hash is only a claim until Stage 2 finds the
    // storage's own object of that hash, or reads the file: bytes that do not
    // hash to it are refused there, and the manifest that would carry this
    // registration is then never written.
    const nativeHtml = readNativeBuildProof(runtimeMetadata?.nativeProof)?.html;
    const staticPages = registerThemeStaticPages({
      nativeAstroStatic,
      buildInput,
      clientAssetsDirectory: runtime.clientAssetsDirectory,
      files: validatedFiles.map((file) => ({
        path: file.relPath,
        sha256: file.sha256,
      })),
      nativeHtml,
    });
    if (nativeAstroStatic) {
      const pages = new Set(staticPages.map(page => page.artifactPath));
      if (!requestedArtifactEntry || !pages.has(requestedArtifactEntry)) {
        throw new Error("ASTRO_STATIC_INVALID_ENTRY: Expected a registered page.");
      }
      for (const file of validatedFiles) {
        const mime = file.mimeType.split(";")[0]!.trim().toLowerCase();
        // One document predicate with the release verifier and the static
        // server, so a build that stores cannot fail later at publish.
        if (
          pages.has(file.relPath)
            ? mime !== "text/html"
            : /\.html?$/i.test(file.relPath) ||
              (isDocumentContentType(mime) &&
                !isAllowedStaticXmlAsset(file.relPath, mime))
        ) {
          throw new Error("ASTRO_STATIC_INVALID_MIME: " + file.relPath);
        }
      }
    }
    // Registration checked every classified output against all routes,
    // including SSR pages. Only freeze that result, never a runner allowlist.
    const publicHtml = nativeHtml?.filter(entry => entry.source === "public")
      .map(entry => entry.path).sort();
    const withStaticPages = staticPages.length > 0
      ? { ...runtime, staticPages, ...(publicHtml?.length ? { publicHtml } : {}) }
      : runtime;
    const runWorkerFirst = runtimeMetadata?.runWorkerFirst;
    const validRunWorkerFirst =
      buildInput.compilerId === NATIVE_START_COMPILER_ID
        ? isWorkerFirstList(runWorkerFirst)
        : buildInput.compilerId === NATIVE_ASTRO_COMPILER_ID
          ? isPagesRunWorkerFirstList(runWorkerFirst)
          : false;
    if (runWorkerFirst !== undefined && (
      runtime.kind !== "cloudflare-worker" || !validRunWorkerFirst
    )) throw new Error("NATIVE_WRANGLER_ASSET_ROUTING: invalid Worker-first routes.");
    const staticHeaders = runtimeMetadata?.staticHeaders;
    if (staticHeaders !== undefined) {
      if (typeof staticHeaders !== "string" || runtime.kind !== "cloudflare-worker") {
        throw new Error("STATIC_HEADERS_INVALID: invalid staticHeaders metadata.");
      }
      const checked = parseStaticHeadersFile(staticHeaders);
      if (!checked.ok) throw new Error(checked.message);
    }
    const staticRedirects = runtimeMetadata?.staticRedirects;
    if (staticRedirects !== undefined) {
      if (typeof staticRedirects !== "string" || runtime.kind !== "cloudflare-worker") {
        throw new Error("STATIC_REDIRECTS_INVALID: invalid staticRedirects metadata.");
      }
      const checked = parseStaticRedirectsFile(staticRedirects);
      if (!checked.ok) throw new Error(checked.message);
    }
    const notFoundHandling = runtimeMetadata?.notFoundHandling;
    if (notFoundHandling !== undefined) {
      if (runtime.kind !== "cloudflare-worker" || notFoundHandling !== "404-page") {
        throw new Error("NATIVE_WRANGLER_ASSET_ROUTING: invalid notFoundHandling metadata.");
      }
    }
    const protectedRoutes = runtimeMetadata?.protectedRoutes;
    if (protectedRoutes !== undefined) {
      if (runtime.kind !== "cloudflare-worker" || !isValidPagesProtectedRoutes(protectedRoutes)) {
        throw new Error("INVALID_PROTECTED_ROUTES: invalid protectedRoutes metadata.");
      }
    }
    // From the build's own input, never from what the runner reports.
    const siteRoutes =
      runtime.kind === "cloudflare-worker" &&
      (nativeAstro || buildInput.compilerId === NATIVE_START_COMPILER_ID)
        ? siteOwnedRoutes(buildInput.files)
        : [];
    const pagesExtras = {
      ...(siteRoutes.length > 0 ? { siteRoutes } : {}),
      ...(runWorkerFirst ? { runWorkerFirst } : {}),
      ...(staticHeaders !== undefined ? { staticHeaders } : {}),
      ...(staticRedirects !== undefined ? { staticRedirects } : {}),
      ...(notFoundHandling !== undefined ? { notFoundHandling } : {}),
      ...(protectedRoutes !== undefined ? { protectedRoutes } : {}),
    };
    const canonicalRuntime = withNativeProof(
      Object.keys(pagesExtras).length > 0 ? { ...withStaticPages, ...pagesExtras } : withStaticPages,
      runtimeMetadata?.nativeProof,
      buildInput.compilerId,
      new Set(validatedFiles.map((file) => file.relPath)),
    );
    const siteBindings = canonicalSiteBindings(
      runtimeMetadata?.siteBindings,
      runtime.kind,
    );

    // Stage 2: Upload all artifact files via atomic conditional creates
    const uploadedManifestFiles: CanonicalThemeBuildManifestFile[] = [];
    // What is already under this build's prefix, listed once, the first time
    // a put finds its object there: a retried build finds every one of them,
    // and a request per object beside its put would be twice the requests
    // one invocation may make. An object the listing does not record with a
    // SHA-256 (or does not hold) is still asked for on its own, below.
    let alreadyStored: Map<string, StoredArtifactRecord> | null | undefined;

    type Item = (typeof validatedFiles)[number];
    const bucket = this.r2Bucket;
    const lookupStart = Date.now();
    // Looked up ahead of time for this very build, or now. A lookup that
    // failed then says nothing about now.
    const ahead = await params.reuse?.catch(() => undefined);
    const candidates =
      ahead instanceof ReusableArtifacts && ahead.reusableOf === buildInput.buildId
        ? ahead
        : await this.findReusableArtifacts(buildInput);
    const reusable = (item: Item) => {
      const hit = candidates.hits.get(item.relPath);
      return hit && hit.file.sha256 === item.sha256 &&
          hit.file.sizeBytes === item.actualSizeBytes &&
          hit.file.contentType === item.mimeType
        ? hit
        : null;
    };
    const transferStart = Date.now();
    let readVerifyCumulativeMs = 0;
    let putCumulativeMs = 0;
    let reusedBytes = 0;
    let putFiles = 0;
    const reused = new Map<string, string>();
    const upload = async (item: Item) => {
      const hit = reusable(item);
      if (hit) {
        const records = candidates.records.get(hit.storedBuildId);
        const record = records ? (await records)?.get(item.relPath) : undefined;
        // Reuse only an object the storage itself still records with exactly
        // the described digest, size, type and immutable ETag. A missing or
        // changed record falls through to this build's own conditional put.
        //
        // The file is not read out of the container for this: what is
        // published is the stored object, whose bytes were checked when they
        // were put, and the manifest names that object's own digest. A runner
        // that describes a file as such an object gets that object.
        if (record && record.sha256 === item.sha256 &&
            record.size === item.actualSizeBytes &&
            record.contentType === item.mimeType &&
            record.httpEtag !== null && record.httpEtag === hit.file.r2Etag) {
          reused.set(item.relPath, hit.storedBuildId);
          reusedBytes += item.actualSizeBytes;
          return { httpEtag: record.httpEtag };
        }
      }

      const readStart = Date.now();
      const body = await readVerifiedThemeBuildArtifact(item.file);
      readVerifyCumulativeMs += Date.now() - readStart;

      // Atomic conditional write: onlyIf etagDoesNotMatch: "*" prevents TOCTOU concurrent overwrite race
      const putStart = Date.now();
      const result = await bucket.put(item.fullKey, body, {
        onlyIf: { etagDoesNotMatch: "*" },
        sha256: item.sha256,
        httpMetadata: {
          contentType: item.mimeType,
        },
        customMetadata: {
          sha256: item.sha256,
          buildId: buildInput.buildId,
          storefrontId: buildInput.storefrontId,
          themeId: buildInput.themeId,
        },
      });
      putCumulativeMs += Date.now() - putStart;
      putFiles++;
      return result;
    };

    // Stay within the previous peak (one largest file). A large object
    // travels alone. Drain every started write before inspecting conflicts
    // or letting the caller dispose of the sandbox backing lazy reads.
    const batchLimit = Math.min(
      4 * 1024 * 1024,
      validatedFiles.reduce((max, item) => Math.max(max, item.actualSizeBytes), 0),
    );
    // Six slots, as many requests as one invocation may have waiting for an
    // answer, share this byte cap. Let a completed put
    // release its slot immediately. Pause on a conflict so readback has
    // exclusive use of the byte budget. Preserve input order for the manifest.
    type PutResult = Awaited<ReturnType<typeof upload>>;
    const results: PromiseSettledResult<PutResult>[] = [];
    let cursor = 0;
    let pendingBytes = 0;
    let paused = false;
    const running = new Set<Promise<void>>();
    const schedule = (index: number, item: Item) => {
      pendingBytes += item.actualSizeBytes;
      const work = upload(item).then(
        (value) => {
          results[index] = { status: "fulfilled", value };
          if (value === null) paused = true;
        },
        (reason) => {
          results[index] = { status: "rejected", reason };
          paused = true;
        },
      ).finally(() => {
        pendingBytes -= item.actualSizeBytes;
        running.delete(work);
      });
      running.add(work);
    };
    while (cursor < validatedFiles.length) {
      const start = cursor;
      paused = false;
      do {
        while (!paused && cursor < validatedFiles.length && running.size < 6) {
          const item = validatedFiles[cursor]!;
          if (running.size && pendingBytes + item.actualSizeBytes > batchLimit) break;
          schedule(cursor++, item);
        }
        if (running.size) await Promise.race(running);
      } while (running.size || (!paused && cursor < validatedFiles.length));
      for (let index = start; index < cursor; index++) {
        const result = results[index]!;
        if (result.status === "rejected") throw result.reason;
        const item = validatedFiles[index]!;
        const putResult = result.value;
        if (putResult !== null) {
          // Successfully created new object
          uploadedManifestFiles.push({
            path: item.relPath,
            contentType: item.mimeType,
            sizeBytes: item.actualSizeBytes,
            sha256: item.sha256,
            r2Etag: putResult.httpEtag,
            ...(reused.has(item.relPath) ? { storedBuildId: reused.get(item.relPath) } : {}),
            ...(item.file.publicCopy ? { publicCopy: true } : {}),
          });
          continue;
        }

        // Precondition failed: object already exists in R2.
        // MUST NOT assume identical! Verify existing object hash.
        if (alreadyStored === undefined) {
          alreadyStored = await listStoredArtifactRecords(
            this.r2Bucket,
            artifactPrefix,
          );
        }
        const listed = alreadyStored?.get(item.relPath);
        const existingHead =
          listed && listed.sha256 !== null
            ? {
                customMetadata: { sha256: listed.sha256 },
                httpEtag: listed.httpEtag ?? undefined,
                size: listed.size ?? undefined,
              }
            : await this.r2Bucket.head(item.fullKey);
        let existingSha256 = existingHead?.customMetadata?.sha256;
        let existingEtag = existingHead?.httpEtag;
        let existingSize = existingHead?.size;

        if (!existingSha256) {
          // No SHA-256 metadata present: fetch full object to verify actual content bytes
          const existingObj = await this.r2Bucket.get(item.fullKey);
          if (!existingObj) {
            throw new Error(
              `CONCURRENT_ARTIFACT_DELETION: Object "${item.fullKey}" vanished during concurrent conflict resolution.`,
            );
          }
          const downloadedBytes = new Uint8Array(await existingObj.arrayBuffer());
          existingSha256 = calculateArtifactSha256(downloadedBytes);
          existingEtag = existingObj.httpEtag;
          existingSize = downloadedBytes.byteLength;
        }

        if (existingSha256 !== item.sha256) {
          throw new Error(
            `IMMUTABLE_ARTIFACT_OVERWRITE_FORBIDDEN: Artifact at key "${item.fullKey}" already exists with different content hash (existing: ${existingSha256}, incoming: ${item.sha256}). Succeeded/immutable build artifacts cannot be overwritten.`,
          );
        }

        // Identical SHA-256: idempotent success
        uploadedManifestFiles.push({
          path: item.relPath,
          contentType: item.mimeType,
          sizeBytes: existingSize ?? item.actualSizeBytes,
          sha256: item.sha256,
          r2Etag: existingEtag,
          ...(item.file.publicCopy ? { publicCopy: true } : {}),
        });
      }
    }

    const transferEnd = Date.now();
    // Stage 3: Verify all files were uploaded successfully
    if (uploadedManifestFiles.length !== validatedFiles.length) {
      throw new Error(
        `ARTIFACT_UPLOAD_INCOMPLETE: Expected ${validatedFiles.length} uploaded files, but only ${uploadedManifestFiles.length} were recorded.`,
      );
    }

    // Stage 4: Construct and Commit Canonical Manifest LAST as the atomic commit marker
    const cssChunks = uploadedManifestFiles
      .filter((f) => f.contentType === "text/css" || f.path.endsWith(".css"))
      .map((f) => f.path);
    const jsChunks = uploadedManifestFiles
      .filter(
        (f) =>
          f.contentType === "application/javascript" ||
          f.contentType === "text/javascript" ||
          f.path.endsWith(".js") ||
          f.path.endsWith(".mjs"),
      )
      .map((f) => f.path);

    const artifactEntry =
      requestedArtifactEntry ??
      uploadedManifestFiles.find((f) => f.path === "index.html")?.path ??
      uploadedManifestFiles[0]?.path ??
      "index.html";

    // Use deterministic build startedAt/createdAt timestamp for manifest reproducibility across identical retries
    const manifestCreatedAt =
      build.startedAt ?? build.createdAt ?? new Date().toISOString();

    const canonicalManifest: CanonicalThemeBuildManifest = {
      buildId: buildInput.buildId,
      storefrontId: buildInput.storefrontId,
      themeId: buildInput.themeId,
      sourceRevisionId: buildInput.sourceRevisionId,
      revisionNumber: buildInput.revisionNumber,
      inputHash: buildInput.inputHash,
      compilerId: buildInput.compilerId,
      compilerVersion: buildInput.compilerVersion,
      sourceEntry: buildInput.entry,
      entry: buildInput.entry,
      artifactEntry,
      runtime: canonicalRuntime,
      ...(siteBindings ? { siteBindings } : {}),
      filesCount: uploadedManifestFiles.length,
      totalSizeBytes,
      files: uploadedManifestFiles,
      cssChunks,
      jsChunks,
      createdAt: manifestCreatedAt,
    };

    const manifestKey = `${artifactPrefix}/manifest.json`;
    const manifestJsonString = JSON.stringify(canonicalManifest, null, 2);
    const manifestSha256 = calculateArtifactSha256(manifestJsonString);

    // Conditional create for manifest.json as well
    const manifestPutResult = await this.r2Bucket.put(manifestKey, manifestJsonString, {
      onlyIf: { etagDoesNotMatch: "*" },
      httpMetadata: {
        contentType: "application/json",
      },
      customMetadata: {
        sha256: manifestSha256,
        buildId: buildInput.buildId,
        type: "canonical-manifest",
      },
    });

    if (manifestPutResult === null) {
      // Manifest already exists - verify identical content
      const existingManifestObj = await this.r2Bucket.get(manifestKey);
      if (!existingManifestObj) {
        throw new Error(
          `CONCURRENT_MANIFEST_DELETION: Manifest "${manifestKey}" vanished during conflict check.`,
        );
      }
      const existingManifestText = await existingManifestObj.text();
      const existingManifestSha = calculateArtifactSha256(existingManifestText);
      if (existingManifestSha !== manifestSha256) {
        throw new Error(
          `IMMUTABLE_MANIFEST_OVERWRITE_FORBIDDEN: Canonical manifest at "${manifestKey}" already exists with different content hash.`,
        );
      }
    }

    // Cumulative values overlap. Only the phase boundaries measure elapsed time.
    console.info(JSON.stringify({
      scope: "storefront.theme.artifact.timings",
      buildId: buildInput.buildId,
      files: validatedFiles.length,
      totalBytes: totalSizeBytes,
      reusedFiles: reused.size,
      reusedBytes,
      putFiles,
      lookupMs: transferStart - lookupStart,
      transferMs: transferEnd - transferStart,
      commitMs: Date.now() - transferEnd,
      readVerifyCumulativeMs,
      putCumulativeMs,
    }));
    return {
      artifactPrefix,
      manifest: canonicalManifest,
    };
  }

  /**
   * Reads a single artifact file from the immutable build prefix.
   */
  async getArtifact(params: {
    storefrontId: string;
    themeId: string;
    buildId: string;
    path: string;
  }): Promise<ThemeBuildArtifactFile | null> {
    if (!this.r2Bucket) {
      throw new Error("R2_BUCKET_UNAVAILABLE: Cloudflare R2 bucket binding is not configured.");
    }

    const relPath = validateAndCanonicalizeArtifactPath(params.path);
    const prefix = buildThemeArtifactPrefix(params.storefrontId, params.themeId, params.buildId);

    const bucket = this.r2Bucket;
    let key = `${prefix}/${relPath}`;
    let head = await bucket.head(key);
    if (!head) {
      key = (await this.referencedKey(bucket, prefix, relPath)) ?? key;
      head = await bucket.head(key);
    }
    if (!head) {
      return null;
    }
    const mimeType = head.httpMetadata?.contentType || "application/octet-stream";
    const readBytes = async (): Promise<Uint8Array> => {
      const object = await bucket.get(key);
      if (!object) {
        throw new Error(
          `ARTIFACT_UNREADABLE: Artifact "${relPath}" is no longer stored.`,
        );
      }
      return new Uint8Array(await object.arrayBuffer());
    };

    let size = head.size;
    let sha256 = head.customMetadata?.sha256;
    if (sha256 === undefined || size === undefined) {
      // An object stored without its hash: described from its bytes, once.
      const bytes = await readBytes();
      size = bytes.byteLength;
      sha256 = calculateArtifactSha256(bytes);
    }

    return { path: relPath, mimeType, size, sha256, read: readBytes };
  }

  /**
   * Opens one stored file for serving, as the storage's own stream: checked
   * against `expected` by the SHA-256 the storage recorded, so no byte is
   * read to hand it on (`stored-artifact-object.ts`). `getArtifact().read()`
   * stays for small text and build-time checks, which want the bytes.
   */
  async openArtifactStream(params: {
    storefrontId: string;
    themeId: string;
    buildId: string;
    path: string;
    expected: StoredArtifactExpectation;
  }): Promise<OpenedStoredArtifact> {
    if (!this.r2Bucket) {
      throw new Error("R2_BUCKET_UNAVAILABLE: Cloudflare R2 bucket binding is not configured.");
    }
    const relPath = validateAndCanonicalizeArtifactPath(params.path);
    const prefix = buildThemeArtifactPrefix(params.storefrontId, params.themeId, params.buildId);
    let key = `${prefix}/${relPath}`;
    let object = await this.r2Bucket.get(key);
    if (!object) {
      const referenced = await this.referencedKey(this.r2Bucket, prefix, relPath);
      if (referenced) {
        key = referenced;
        object = await this.r2Bucket.get(key);
      }
    }
    if (!object) return { ok: false, reason: "MISSING" };
    const checked = await checkStoredArtifactObject(object, params.expected);
    return checked.ok ? checked : { ok: false, reason: "MISMATCH" };
  }
}
