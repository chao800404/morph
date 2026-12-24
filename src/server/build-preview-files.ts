import type { R2BucketLike } from "@/lib/storefront/compiler/cloudflare-r2-theme-build-artifact-store";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import { openBuildPreviewStaticFile } from "@/lib/storefront/service/build-preview/build-preview-static";

/** One static file of a build, for that build's own container. */
export function openBuildPreviewFile(
  bindings: Record<string, unknown>,
  buildId: string,
  path: string,
) {
  return openBuildPreviewStaticFile({
    buildId,
    path,
    readBuild: (id) => storefrontThemeBuildDal.getBuildById(id),
    r2Bucket: bindings.R2_BUCKET as R2BucketLike | undefined,
  });
}
