import { readRegisteredStaticPages } from "../compiler/theme-static-page-reader";
import { startBuildNeedsSeal } from "./native-start-ssg";

/**
 * Whether a build's pages hold what another host answered. That may have
 * changed since, so such a build never stands for a new one.
 */
export function buildReadExternalHosts(
  build: Readonly<{ manifestJson?: unknown }>,
): boolean {
  const manifest = build.manifestJson as {
    metadata?: { externalHosts?: unknown };
  } | null;
  return manifest?.metadata?.externalHosts !== undefined;
}

/**
 * Whether a build may be published with any content, not only the content it
 * was sealed with: it proved that its artifact holds none (its prerendering
 * succeeded without being given any), and it is not a site whose pages are
 * served from the build's own HTML, which is always published with its seal.
 *
 * The publish holds a build to its seal by the same record
 * (`PUBLISH_BUILD_CONTENT_MISMATCH`); this only decides whether a new build
 * would be for nothing. Anything unknown is no.
 */
export function buildTakesAnyContent(
  files: ReadonlyArray<Readonly<{ path: string; content: string }>>,
  build: Readonly<{
    compilerId?: string | null;
    contentDependency?: string | null;
    manifestJson?: unknown;
  }>,
): boolean {
  if (build.contentDependency !== "independent") return false;
  if (buildReadExternalHosts(build)) return false;
  const manifest = build.manifestJson as Parameters<
    typeof readRegisteredStaticPages
  >[0] & { runtime?: { kind?: string } | null };
  const registered = readRegisteredStaticPages(manifest);
  if (!registered.ok || registered.pages.length > 0) return false;
  return build.compilerId === "astro-native"
    ? manifest?.runtime?.kind === "cloudflare-worker"
    : !startBuildNeedsSeal(files);
}
