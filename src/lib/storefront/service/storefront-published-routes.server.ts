import { storefrontReleaseDal } from "@/lib/storefront/dal/storefront-release.dal";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import { themeRevisionStore } from "@/lib/storefront/storage/theme-storage.server";
import { publishedPagePaths } from "./mapped-route-publish-check";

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
      file.encoding === "binary"
        ? []
        : [{ path: file.path, content: file.content }],
    ),
  );
  return pages.ok
    ? { available: true, paths: pages.paths }
    : { available: false, reason: pages.reason };
}
