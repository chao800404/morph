import type { StorefrontDomainRouteState } from "@/db/storefront.schema";
import { staffPathsForRelease } from "../staff-paths";
import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import { storefrontDomainDal } from "../dal/storefront-domain.dal";
import { normalizeStorefrontHostname } from "./storefront-hostname";

/**
 * Every reason production hostname resolution can refuse to serve.
 * Resolution is fail-closed: an unmapped, unverified, unpublished or
 * unreleased host must never fall back to a build, a theme workspace or
 * another storefront.
 */
export type StorefrontHostFailureReason =
  | "INVALID_HOSTNAME"
  | "DOMAIN_NOT_FOUND"
  | "DOMAIN_NOT_ACTIVE"
  | "STOREFRONT_NOT_FOUND"
  | "STOREFRONT_NOT_PUBLISHED"
  | "NO_ACTIVE_RELEASE"
  | "RELEASE_BUILD_UNAVAILABLE";

export type ResolvedStorefrontHost = Readonly<{
  hostname: string;
  domainId: string;
  storefrontId: string;
  releaseId: string;
  themeId: string;
  sourceRevisionId: string;
  themeBuildId: string;
  contentPublicationId: string | null;
  artifactPrefix: string;
  manifest: CanonicalThemeBuildManifest;
  staffPaths?: readonly string[];
  /**
   * The Theme page this hostname serves at its root, when it is a page
   * subdomain (`storefront_domains.route_path`). Absent for any other host.
   */
  routePath?: string;
  /**
   * Whether the live release serves `routePath` (`storefront_domains.route_state`).
   * Absent when unset (treated as `"ok"`).
   */
  routeState?: StorefrontDomainRouteState;
  /**
   * The storefront's normalized primary hostname (`storefronts.domain`), when
   * configured. Used by page-subdomain Rule 7 to redirect main-site paths back
   * to the primary host.
   */
  primaryHostname?: string;
  /**
   * Serialized `ThemeRouteManifest` sealed on the active build, when present.
   * Legacy builds without one omit it and fall back to Rule 5.
   */
  routeManifestJson?: string | null;
  /**
   * The storefront's page subdomains in service, read with the rest of this.
   * Absent when it has none.
   */
  servedRouteMappings?: readonly ServedRouteMapping[];
}>;

export type StorefrontHostResolution =
  | { success: true; value: ResolvedStorefrontHost }
  | {
      success: false;
      reason: StorefrontHostFailureReason;
      status: number;
      message: string;
    };

// Defined in a module with no runtime dependencies; exported from here too
// because this is where every existing caller imports it from.
export { normalizeStorefrontHostname };

/** A page subdomain in service and the Theme route at its root. */
export type ServedRouteMapping = Readonly<{
  hostname: string;
  routePath: string;
}>;

/**
 * Everything a hostname may lead to, as it is stored: nothing here is judged
 * yet. Each part hangs on the one before it, so a missing part leaves the ones
 * after it null.
 */
export type ServingHostRecord = Readonly<{
  domain: {
    id: string;
    storefrontId: string;
    hostname: string;
    status: string;
    routePath?: string | null;
    routeState?: StorefrontDomainRouteState | null;
  };
  /** The domain's storefront, unless deleted. */
  storefront: {
    id: string;
    status: string;
    domain?: string | null;
  } | null;
  /** The release `storefronts.active_release_id` names, while available. */
  release: {
    id: string;
    themeId: string;
    sourceRevisionId: string;
    metadata?: unknown;
    themeBuildId: string;
    contentPublicationId: string | null;
  } | null;
  /** That release's build, unless deleted. */
  build: {
    id: string;
    storefrontId: string;
    themeId: string;
    status: string;
    artifactPrefix: string | null;
    manifestJson: unknown;
    compilerId?: string | null;
    sourceRevisionId?: string;
    contentDependency?: string | null;
    contentPublicationId?: string | null;
    routeManifestJson?: string | null;
  } | null;
  routeMappings: readonly ServedRouteMapping[];
}>;

/**
 * The resolver's one storage port. It is asked once for each public request,
 * a picture or a stylesheet as much as a page, so it has to answer in one
 * round trip: the database can be far from the visitor.
 */
export type StorefrontHostResolverDeps = Readonly<{
  domainDal?: Readonly<{
    findServingHost(hostname: string): Promise<ServingHostRecord | null>;
  }>;
}>;

function failure(
  reason: StorefrontHostFailureReason,
  status: number,
  message: string,
): StorefrontHostResolution {
  return { success: false, reason, status, message };
}

/**
 * Resolves a production hostname to the immutable artifact the edge must serve.
 *
 * Chain: hostname -> verified domain -> published storefront ->
 * `storefronts.active_release_id` -> available release -> succeeded build.
 *
 * `storefronts.active_release_id` remains the only source of truth for which
 * release is live; this resolver never infers liveness from build recency,
 * release status alone or theme workspace state.
 */
export async function resolveStorefrontHost(
  rawHostname: string | null,
  deps: StorefrontHostResolverDeps = {},
): Promise<StorefrontHostResolution> {
  const domainDal = deps.domainDal ?? storefrontDomainDal;

  const hostname = normalizeStorefrontHostname(rawHostname);
  if (!hostname) {
    return failure(
      "INVALID_HOSTNAME",
      400,
      "Request host is not a routable storefront hostname.",
    );
  }

  const found = await domainDal.findServingHost(hostname);
  if (!found) {
    return failure(
      "DOMAIN_NOT_FOUND",
      404,
      `No storefront is attached to "${hostname}".`,
    );
  }

  const { domain, storefront, release, build, routeMappings } = found;
  if (domain.status !== "active") {
    return failure(
      "DOMAIN_NOT_ACTIVE",
      404,
      `Domain "${hostname}" is not verified for production traffic.`,
    );
  }

  if (!storefront) {
    return failure(
      "STOREFRONT_NOT_FOUND",
      404,
      `Storefront for "${hostname}" is unavailable.`,
    );
  }

  if (storefront.status !== "published") {
    return failure(
      "STOREFRONT_NOT_PUBLISHED",
      404,
      `Storefront for "${hostname}" is not published.`,
    );
  }

  if (!release) {
    return failure(
      "NO_ACTIVE_RELEASE",
      404,
      `Storefront for "${hostname}" has no active release.`,
    );
  }

  if (
    !build ||
    build.status !== "succeeded" ||
    !build.artifactPrefix ||
    !build.manifestJson
  ) {
    return failure(
      "RELEASE_BUILD_UNAVAILABLE",
      503,
      `Active release for "${hostname}" has no served build artifact.`,
    );
  }

  // Ownership guard: a release must never point at another storefront's build.
  if (build.storefrontId !== storefront.id || build.themeId !== release.themeId) {
    return failure(
      "RELEASE_BUILD_UNAVAILABLE",
      503,
      `Active release for "${hostname}" references a build outside the storefront.`,
    );
  }

  const manifest = build.manifestJson as CanonicalThemeBuildManifest;
  if (
    (manifest.compilerId === "astro-native" ||
      build.compilerId === "astro-native") &&
    manifest.runtime?.kind !== "cloudflare-worker"
  ) {
    if (
      build.compilerId !== "astro-native" ||
      manifest.compilerId !== build.compilerId ||
      build.id !== release.themeBuildId ||
      manifest.buildId !== build.id ||
      manifest.storefrontId !== storefront.id ||
      manifest.themeId !== release.themeId ||
      build.sourceRevisionId !== release.sourceRevisionId ||
      manifest.sourceRevisionId !== release.sourceRevisionId ||
      build.contentDependency !== "dependent" ||
      !release.contentPublicationId ||
      build.contentPublicationId !== release.contentPublicationId ||
      build.artifactPrefix !==
        `storefronts/${storefront.id}/themes/${release.themeId}/builds/${build.id}`
    ) {
      return failure(
        "RELEASE_BUILD_UNAVAILABLE",
        503,
        "Inconsistent static build.",
      );
    }
  }

  let staffPaths: string[];
  try {
    staffPaths = staffPathsForRelease(release.metadata);
  } catch {
    return failure("RELEASE_BUILD_UNAVAILABLE", 503, "Invalid release access settings.");
  }
  const primaryHostname = normalizeStorefrontHostname(storefront.domain ?? null);
  return {
    success: true,
    value: {
      ...(staffPaths.length ? { staffPaths } : {}),
      ...(domain.routePath ? { routePath: domain.routePath } : {}),
      ...(domain.routeState ? { routeState: domain.routeState } : {}),
      ...(primaryHostname ? { primaryHostname } : {}),
      ...(build.routeManifestJson !== undefined
        ? { routeManifestJson: build.routeManifestJson }
        : {}),
      ...(routeMappings.length ? { servedRouteMappings: routeMappings } : {}),
      hostname,
      domainId: domain.id,
      storefrontId: storefront.id,
      releaseId: release.id,
      themeId: release.themeId,
      sourceRevisionId: release.sourceRevisionId,
      themeBuildId: release.themeBuildId,
      contentPublicationId: release.contentPublicationId ?? null,
      artifactPrefix: build.artifactPrefix,
      manifest: build.manifestJson as CanonicalThemeBuildManifest,
    },
  };
}
