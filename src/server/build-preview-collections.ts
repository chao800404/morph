import { COLLECTIONS_DECLARATION_PATH } from "@/lib/storefront/collections/collection-declaration";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import type { BuildPreviewCollectionPorts } from "@/lib/storefront/service/build-preview/build-preview-content";
import { themeRevisionStore } from "@/lib/storefront/storage/theme-storage.server";

/**
 * A Build Preview's collection reads: the publication the preview shows,
 * projected by the declaration of the build's own source revision, read
 * through the revision store (a revision stored as blobs holds no file in
 * its D1 row).
 */
export const buildPreviewCollectionPorts: BuildPreviewCollectionPorts = {
  getBuildCollections: (input) =>
    storefrontThemeBuildDal.readBuildCollections({
      ...input,
      readDeclarationSource: (source) =>
        themeRevisionStore.readRevisionTextFile(
          input.storefrontId,
          source.themeId,
          source.sourceRevisionId,
          COLLECTIONS_DECLARATION_PATH,
        ),
    }),
};
