import type { StorefrontDomainRouteState } from "@/db/storefront.schema";
import { staffPathsForRelease } from "../staff-paths";
import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import { storefrontDomainDal } from "../dal/storefront-domain.dal";
import { storefrontReleaseDal } from "../dal/storefront-release.dal";
import { storefrontThemeBuildDal } from "../dal/storefront-theme-build.dal";
import { storefrontDal } from "../dal/storefront.dal";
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

/**
 * The resolver declares its own dependency ports instead of reusing DAL
 * implementation types, so this fail-closed chain states exactly what it needs
 * and keeps the absent case visible regardless of how a DAL is later shaped.
 * Single-row DAL reads must use `firstOrNull` to stay honestly nullable.
 */
export type HostResolverDomainPort = Readonly<{
  findByHostname(hostname: string): Promise<{
    id: string;
    storefrontId: string;
    hostname: string;
    status: string;
    routePath?: string | null;
    routeState?: StorefrontDomainRouteState | null;
  } | null>;
  /**
   * The storefront's page subdomains in service (active rows with a route).
   * The resolver itself never calls it: the published request path does, for
   * a host that is not one of them. A port without it has no mappings.
   */
  listServedRouteMappings?(
    storefrontId: string,
  ): Promise<readonly { hostname: string; routePath: string }[]>;
}>;

export type HostResolverStorefrontPort = Readonly<{
  findActive(id?: string): Promise<{
    id: string;
    status: string;
    domain?: string | null;
  } | null>;
}>;

export type HostResolverReleasePort = Readonly<{
  getActive(storefrontId: string): Promise<{
    id: string;
    themeId: string;
    sourceRevisionId: string;
    metadata?: unknown;
    themeBuildId: string;
    contentPublicationId: string | null;
  } | null>;
}>;

export type HostResolverBuildPort = Readonly<{
  getBuildById(buildId: string): Promise<{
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
  } | null>;
}>;

export type StorefrontHostResolverDeps = Readonly<{
  domainDal?: HostResolverDomainPort;
  storefrontDalRef?: HostResolverStorefrontPort;
  releaseDal?: HostResolverReleasePort;
  buildDal?: HostResolverBuildPort;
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
  const storefronts = deps.storefrontDalRef ?? storefrontDal;
  const releaseDal = deps.releaseDal ?? storefrontReleaseDal;
  const buildDal = deps.buildDal ?? storefrontThemeBuildDal;

  const hostname = normalizeStorefrontHostname(rawHostname);
  if (!hostname) {
    return failure(
      "INVALID_HOSTNAME",
      400,
      "Request host is not a routable storefront hostname.",
    );
  }

  const domain = await domainDal.findByHostname(hostname);
  if (!domain) {
    return failure(
      "DOMAIN_NOT_FOUND",
      404,
      `No storefront is attached to "${hostname}".`,
    );
  }

  if (domain.status !== "active") {
    return failure(
      "DOMAIN_NOT_ACTIVE",
      404,
      `Domain "${hostname}" is not verified for production traffic.`,
    );
  }

  const storefront = await storefronts.findActive(domain.storefrontId);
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

  const release = await releaseDal.getActive(storefront.id);
  if (!release) {
    return failure(
      "NO_ACTIVE_RELEASE",
      404,
      `Storefront for "${hostname}" has no active release.`,
    );
  }

  const build = await buildDal.getBuildById(release.themeBuildId);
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
