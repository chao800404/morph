import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import type { R2BucketLike } from "../compiler/cloudflare-r2-theme-build-artifact-store";
import {
  storedArtifactVerifier,
  type StoredArtifactVerifier,
} from "../compiler/stored-artifact-object";
import { readRegisteredStaticPages } from "../compiler/theme-static-page-reader";
import { NATIVE_START_COMPILER_ID } from "../theme-framework/tanstack-start-native-build";
import {
  isDocumentContentType,
  sanitizeArtifactPath,
} from "./theme-artifact-server";

export type StaticActivation = {
  owner: string;
  buildId: string;
  publicationId: string;
  themeId: string;
  sourceRevisionId: string;
};

type Build = {
  id: string;
  storefrontId: string;
  themeId?: string;
  sourceRevisionId?: string | null;
  compilerId?: string | null;
  status: string;
  contentPublicationId?: string | null;
  contentDependency?: string | null;
  manifestJson: unknown;
  artifactPrefix: string | null;
};

/**
 * One stored file against the manifest's size and SHA-256. By the storage's
 * record of the object, so a release of 5000 files is verified without
 * fetching one; a file stored without that record is fetched and hashed,
 * alone (`stored-artifact-object.ts`). `verify` reads those records as a
 * listing of the build's prefix: a request per 1000 files, not one per
 * file, so the release fits the requests one invocation may make.
 */
async function verifyStoredR2ArtifactObject(args: {
  verify: StoredArtifactVerifier;
  path: string;
  expectedSizeBytes: number;
  expectedSha256: string;
  expectedR2Etag?: string;
  fail: () => Error;
}): Promise<void> {
  const verdict = await args.verify(args.path, {
    sizeBytes: args.expectedSizeBytes,
    sha256: args.expectedSha256,
    ...(typeof args.expectedR2Etag === "string"
      ? { r2Etag: args.expectedR2Etag }
      : {}),
  });
  if (verdict !== "OK") throw args.fail();
}

export function requiresStaticAstroVerification(
  build: Pick<Build, "compilerId" | "manifestJson">,
) {
  const manifest = build.manifestJson as CanonicalThemeBuildManifest | null;
  return (
    (manifest?.compilerId === "astro-native" ||
      build.compilerId === "astro-native") &&
    manifest?.runtime?.kind !== "cloudflare-worker"
  );
}

/**
 * Verifies canonical R2 manifest consistency and stored static HTML bytes
 * (length + SHA-256) for native Start builds that register prerendered pages.
 * Shares object hashing with `verifyStaticAstroRelease` so both static modes
 * validate sealed bytes from R2 before publish or rollback activates them.
 */
export async function verifyRegisteredStaticPagesArtifact(args: {
  bucket?: R2BucketLike;
  build: Pick<
    Build,
    "id" | "themeId" | "sourceRevisionId" | "compilerId" | "contentPublicationId" | "contentDependency" | "manifestJson" | "artifactPrefix"
  > & {
    storefrontId?: string;
    status?: string;
  };
}): Promise<void> {
  const { bucket, build } = args;
  const m = build.manifestJson as CanonicalThemeBuildManifest | null;
  const compilerId = build.compilerId ?? m?.compilerId ?? null;
  if (compilerId !== NATIVE_START_COMPILER_ID) return;
  const registered = readRegisteredStaticPages(m);
  if (registered.ok && registered.pages.length === 0) return;

  const invalid = (detail?: string) =>
    new Error(
      `STATIC_PAGES_RELEASE_INVALID: ${detail ?? "Cannot verify the sealed static pages in storage."}`,
    );

  if (
    !bucket ||
    !m ||
    !registered.ok ||
    registered.pages.length === 0 ||
    (build.status !== undefined && build.status !== "succeeded") ||
    !build.artifactPrefix ||
    build.contentDependency !== "dependent" ||
    !build.contentPublicationId ||
    m.compilerId !== NATIVE_START_COMPILER_ID ||
    !build.id || m.buildId !== build.id ||
    !build.storefrontId || m.storefrontId !== build.storefrontId ||
    !build.themeId || m.themeId !== build.themeId ||
    !build.sourceRevisionId || m.sourceRevisionId !== build.sourceRevisionId ||
    m.runtime?.kind !== "cloudflare-worker" ||
    m.runtime.clientAssetsDirectory !== "runtime/client" ||
    !Array.isArray(m.files)
  ) {
    throw invalid();
  }

  const canonical = await bucket.get(`${build.artifactPrefix}/manifest.json`);
  if (!canonical || (await canonical.text()) !== JSON.stringify(m, null, 2)) {
    throw invalid("Canonical manifest in storage does not match the build record.");
  }

  // The first entry of a path, as a search of the list finds it.
  const recorded = new Map<string, (typeof m.files)[number]>();
  for (const entry of m.files) {
    if (!recorded.has(entry.path)) recorded.set(entry.path, entry);
  }
  // Only the pages' own entries, each with the build that stores it: the
  // rest of the build is not checked here, so its origins are not listed.
  const verify = await storedArtifactVerifier(
    bucket,
    build.artifactPrefix,
    registered.pages.length,
    registered.pages.flatMap((page) => recorded.get(page.artifactPath) ?? []),
  );
  for (const page of registered.pages) {
    const file = recorded.get(page.artifactPath);
    if (
      !file ||
      file.sha256 !== page.sha256 ||
      file.contentType?.split(";")[0]?.trim().toLowerCase() !== "text/html"
    ) {
      throw invalid(`Static page "${page.path}" does not match the manifest file list.`);
    }
    await verifyStoredR2ArtifactObject({
      verify,
      path: page.artifactPath,
      expectedSizeBytes: file.sizeBytes,
      expectedSha256: page.sha256,
      expectedR2Etag: file.r2Etag,
      fail: () =>
        invalid(`Static page "${page.path}" bytes in storage failed integrity verification.`),
    });
  }
}

const invalid = () =>
  new Error(
    "ASTRO_STATIC_RELEASE_INVALID: Cannot verify the sealed static site.",
  );

type StaticReleaseInput = {
  enabled?: boolean;
  bucket?: R2BucketLike;
  build: Build;
  release: {
    storefrontId: string;
    themeId: string;
    sourceRevisionId?: string | null;
    themeBuildId: string;
    contentPublicationId: string | null;
  };
};

const ALLOWED_STATIC_XML_MIMES = new Set([
  "application/xml",
  "text/xml",
  "application/rss+xml",
  "application/atom+xml",
]);

/**
 * Standard XML feeds and sitemaps allowed beside static Astro pages.
 * `isDocumentContentType` itself stays strict so these files still receive
 * document security headers (nosniff, no-cache) when served.
 */
export function isAllowedStaticXmlAsset(
  path: string,
  contentType: string | null | undefined,
): boolean {
  if (!/\.xml$/i.test(path)) return false;
  const essence = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  return ALLOWED_STATIC_XML_MIMES.has(essence);
}

/** Check the trusted D1 build against the verified capability on every read.
 * R2 payload checks belong to issuance and to the requested object's server. */
export function checkStaticAstroManifest(args: StaticReleaseInput) {
  const { build, bucket, release } = args;
  const m = build.manifestJson as CanonicalThemeBuildManifest | null;
  if (
    !args.enabled ||
    !bucket ||
    !m ||
    !requiresStaticAstroVerification(build) ||
    build.status !== "succeeded" ||
    build.compilerId !== "astro-native" ||
    m.compilerId !== build.compilerId ||
    build.contentDependency !== "dependent" ||
    !build.contentPublicationId ||
    build.contentPublicationId !== release.contentPublicationId ||
    !build.sourceRevisionId ||
    build.sourceRevisionId !== release.sourceRevisionId ||
    m.sourceRevisionId !== build.sourceRevisionId ||
    build.storefrontId !== release.storefrontId ||
    m.storefrontId !== build.storefrontId ||
    build.id !== release.themeBuildId ||
    m.buildId !== build.id ||
    build.themeId !== release.themeId ||
    m.themeId !== build.themeId ||
    build.artifactPrefix !==
      `storefronts/${build.storefrontId}/themes/${build.themeId}/builds/${build.id}` ||
    m.runtime?.kind !== "static" ||
    m.runtime.workerEntry !== undefined ||
    m.runtime.previewEntry !== undefined ||
    m.runtime.clientAssetsDirectory !== "runtime/client" ||
    !Array.isArray(m.files)
  )
    throw invalid();
  const registered = readRegisteredStaticPages(m);
  if (!registered.ok || !registered.pages.length) throw invalid();
  const pages = new Set(registered.pages.map((page) => page.artifactPath));
  if (!m.artifactEntry || !pages.has(m.artifactEntry)) throw invalid();
  const seen = new Set<string>();
  for (const file of m.files) {
    const path = file.path;
    if (
      !path.startsWith("runtime/client/") ||
      sanitizeArtifactPath(path) !== path ||
      seen.has(path) ||
      !file.contentType ||
      /(?:^|\/)(?:\.|node_modules\/|wrangler\.|_headers$|_redirects$|_worker\.js$|_routes\.json$)/i.test(
        path,
      ) ||
      (pages.has(path)
        ? file.contentType.split(";")[0]?.trim().toLowerCase() !== "text/html"
        : /\.html?$/i.test(path) ||
          (isDocumentContentType(file.contentType) &&
            !isAllowedStaticXmlAsset(path, file.contentType)))
    )
      throw invalid();
    seen.add(path);
  }
  return { manifest: m, prefix: build.artifactPrefix, bucket };
}

/** Issuance, publish and rollback each require the entire immutable snapshot. */
export async function verifyStaticAstroRelease(
  args: StaticReleaseInput,
): Promise<void> {
  const { manifest: m, prefix, bucket } = checkStaticAstroManifest(args);
  const canonical = await bucket.get(prefix + "/manifest.json");
  if (!canonical || (await canonical.text()) !== JSON.stringify(m, null, 2))
    throw invalid();
  const verify = await storedArtifactVerifier(bucket, prefix, m.files.length, m.files);
  for (const file of m.files) {
    const path = file.path;
    await verifyStoredR2ArtifactObject({
      verify,
      path,
      expectedSizeBytes: file.sizeBytes,
      expectedSha256: file.sha256,
      expectedR2Etag: file.r2Etag,
      fail: invalid,
    });
  }
}
