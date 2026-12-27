import type { StorefrontDomainRouteState } from "@/db/storefront.schema";
import { storefrontDomainDal } from "@/lib/storefront/dal/storefront-domain.dal";
import { storefrontReleaseDal } from "@/lib/storefront/dal/storefront-release.dal";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import { themeRevisionStore } from "@/lib/storefront/storage/theme-storage.server";
import {
  findRemovedMappedRoutes,
  publishedPagePaths,
} from "./mapped-route-publish-check";

export type PublishedPagePaths =
  | Readonly<{ available: true; paths: string[] }>
  | Readonly<{ available: false; reason: string }>;

/**
 * The pages of the storefront's live release that a subdomain can be
 * assigned to, read from the source revision that release sealed (never the
 * workspace: a page saved but not published is not served yet).
 */
export async function readPublishedPagePaths(
  storefrontId: string,
): Promise<PublishedPagePaths> {
  const release = await storefrontReleaseDal.getActive(storefrontId);
  if (!release) {
    return {
      available: false,
      reason: "Publish the storefront before assigning a subdomain to a page",
    };
  }
  const [framework, revision] = await Promise.all([
    storefrontThemeBuildDal.readThemeFramework(storefrontId, release.themeId),
    themeRevisionStore.materializeRevision(
      storefrontId,
      release.themeId,
      release.sourceRevisionId,
    ),
  ]);
  const pages = publishedPagePaths(
    framework,
    revision.snapshot.flatMap((file) =>
      file.encoding === "binary" || file.encoding === "utf8-blob"
        ? []
        : [{ path: file.path, content: file.content }],
    ),
  );
  return pages.ok
    ? { available: true, paths: pages.paths }
    : { available: false, reason: pages.reason };
}

/**
 * Recomputes `storefront_domains.route_state` for every mapped domain of
 * `storefrontId` against the newly activated release's sealed source revision.
 *
 * - `"ok"` when the mapped route is present in the revision.
 * - `"missing"` when the revision no longer serves the mapped route (e.g.
 *   after a rollback to an earlier release); Core fails closed with 404 on
 *   the subdomain and the main host stops 301-ing to it.
 * - `"unverified"` when the revision's routes cannot be read; keep serving
 *   and surface the warning in Settings > Domains.
 */
export async function syncStorefrontMappedRouteStates(args: {
  storefrontId: string;
  themeId: string;
  sourceRevisionId?: string;
}): Promise<
  readonly Readonly<{ id: string; routeState: StorefrontDomainRouteState }>[]
> {
  const mappings = await storefrontDomainDal.listRouteMappings(
    args.storefrontId,
  );
  if (mappings.length === 0) return [];

  let judged = false;
  let removedIds = new Set<string>();
  if (args.sourceRevisionId) {
    try {
      const [framework, revision] = await Promise.all([
        storefrontThemeBuildDal.readThemeFramework(
          args.storefrontId,
          args.themeId,
        ),
        themeRevisionStore.materializeRevision(
          args.storefrontId,
          args.themeId,
          args.sourceRevisionId,
        ),
      ]);
      const check = findRemovedMappedRoutes(
        framework,
        revision.snapshot.flatMap((file) =>
          file.encoding === "binary" || file.encoding === "utf8-blob"
            ? []
            : [{ path: file.path, content: file.content }],
        ),
        mappings,
      );
      judged = check.judged;
      removedIds = new Set(check.removed.map((entry) => entry.id));
    } catch {
      judged = false;
    }
  }

  const updates = mappings.map((mapping) => ({
    id: mapping.id,
    routePath: mapping.routePath,
    routeState: (judged
      ? removedIds.has(mapping.id)
        ? "missing"
        : "ok"
      : "unverified") as StorefrontDomainRouteState,
  }));
  await storefrontDomainDal.updateRouteStates(args.storefrontId, updates);
  return updates;
}
