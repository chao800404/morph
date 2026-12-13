import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import type { R2BucketLike } from "../compiler/cloudflare-r2-theme-build-artifact-store";
import { readRegisteredStaticPages } from "../compiler/theme-static-page-reader";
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
        : /\.html?$/i.test(path) || isDocumentContentType(file.contentType))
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
  for (const file of m.files) {
    const path = file.path;
    const object = await bucket.get(prefix + "/" + path);
    if (!object) throw invalid();
    const bytes = await object.arrayBuffer();
    if (bytes.byteLength !== file.sizeBytes) throw invalid();
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    if (
      Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("") !==
      file.sha256
    )
      throw invalid();
  }
}
