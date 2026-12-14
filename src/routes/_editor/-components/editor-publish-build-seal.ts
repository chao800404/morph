import { readRegisteredStaticPages } from "@/lib/storefront/compiler/theme-static-page-reader";
import { nativeStartPages } from "@/lib/storefront/theme-framework/native-start-ssg";

export type PublishBuildSeal = Readonly<{
  buildId: string;
  templateId: string;
  draftRevisionId: string;
  layoutDraftRevisionId: string | null;
  releaseGeneration: number;
}>;

export function requiresSealedContentBuild(
  files: ReadonlyArray<Readonly<{ path: string; content: string }>>,
  build: Readonly<{ compilerId?: string | null; manifestJson?: unknown }>,
): boolean {
  if (build.compilerId === "astro-native") return true;
  const registered = readRegisteredStaticPages(
    build.manifestJson as Parameters<typeof readRegisteredStaticPages>[0],
  );
  if (!registered.ok || registered.pages.length > 0) return true;
  return nativeStartPages(files).length > 0;
}

/**
 * Whether the selected Build Preview still holds the exact sealed content for
 * this publish. Static Start builds (W8) follow the same seal rule as static
 * Astro sites: any sibling content move or missing seal forces a new build so
 * stale HTML is never republished.
 */
export function isBuildContentCurrentForPublish(args: {
  files: ReadonlyArray<Readonly<{ path: string; content: string }>>;
  activeBuildPreview:
    | Readonly<{
        id: string;
        compilerId?: string | null;
        contentPublicationId?: string | null;
        contentDependency?: string | null;
        manifestJson?: unknown;
      }>
    | null
    | undefined;
  seal: PublishBuildSeal | null;
  publishTemplateId: string;
  publishDraftRevisionId: string;
  layoutDraftRevisionId: string | null;
  currentReleaseGeneration: number;
}): boolean {
  const { activeBuildPreview, seal } = args;
  if (!activeBuildPreview) return true;
  const requiresSeal = requiresSealedContentBuild(
    args.files,
    activeBuildPreview,
  );
  if (!activeBuildPreview.contentPublicationId && !requiresSeal) {
    return true;
  }
  if (activeBuildPreview.contentDependency === "independent" && !requiresSeal) {
    return true;
  }
  if (seal === null) return false;
  if (
    requiresSeal &&
    (!activeBuildPreview.contentPublicationId ||
      activeBuildPreview.contentDependency !== "dependent" ||
      seal.releaseGeneration !== args.currentReleaseGeneration)
  ) {
    return false;
  }
  return (
    seal.buildId === activeBuildPreview.id &&
    seal.templateId === args.publishTemplateId &&
    seal.draftRevisionId === args.publishDraftRevisionId &&
    seal.layoutDraftRevisionId === args.layoutDraftRevisionId
  );
}
