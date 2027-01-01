import type { AstroElement } from "@/lib/storefront/ast/astro-element-source";
import { astroPreviewSourceHash } from "@/lib/storefront/theme-framework/astro-preview-locate";
import {
  readPublishedSection,
  readPublishedThemeFile,
} from "@/server/storefront/published-content.serverFn";
import {
  getStorefrontThemeEditor,
  readThemeAstroElements,
  readThemeRouteBindings,
} from "@/server/storefront/storefront-themes.serverFn";
import { queryOptions, type DataTag } from "@tanstack/react-query";

/** One `.astro` source's elements, or why Design cannot offer them. */
export type AstroElementsRead = Readonly<{
  elements: AstroElement[] | null;
  unavailable: string | null;
}>;

export const storefrontThemeQueries = {
  all: () => ["storefront-theme-editor"] as const,
  detail: (storefrontId: string, themeId: string) =>
    queryOptions({
      queryKey: [
        ...storefrontThemeQueries.all(),
        "detail",
        storefrontId,
        themeId,
      ],
      queryFn: () =>
        getStorefrontThemeEditor({ data: { storefrontId, themeId } }),
    }),
  /**
   * One Astro page's binding view (M2 C3). Beside `detail`, never under it:
   * the many invalidations of the editor read must not re-run the parser.
   * The source generation is part of the key, so a source change is a new
   * key and an answer is never reused across generations; within one it
   * does not go stale. The editor re-confirms after a preview reload by
   * refetching this key explicitly.
   */
  routeBindings: (
    storefrontId: string,
    themeId: string,
    routePath: string,
    sourceGeneration: number,
  ) =>
    queryOptions({
      queryKey: [
        ...storefrontThemeQueries.all(),
        "route-bindings",
        storefrontId,
        themeId,
        routePath,
        sourceGeneration,
      ],
      queryFn: () =>
        readThemeRouteBindings({
          data: {
            storefrontId,
            themeId,
            routePath,
            expectedSourceGeneration: sourceGeneration,
          },
        }),
      staleTime: Infinity,
    }),
  /**
   * A file as the site was last published with it; null for one that was not
   * in it. A release never changes, so an answer is kept while the editor is
   * open.
   */
  publishedFile: (
    storefrontId: string,
    themeId: string,
    releaseId: string,
    path: string,
  ) =>
    queryOptions({
      queryKey: [
        ...storefrontThemeQueries.all(),
        "published-file",
        storefrontId,
        themeId,
        releaseId,
        path,
      ],
      queryFn: async (): Promise<string | null> => {
        const result = await readPublishedThemeFile({
          data: { storefrontId, themeId, releaseId, path },
        });
        if (!result.success) throw new Error(result.message);
        return result.data.content;
      },
      staleTime: Infinity,
      retry: 1,
    }),
  /** One section's values in the release; null for one that was not in it. */
  publishedSection: (
    storefrontId: string,
    themeId: string,
    releaseId: string,
    templateId: string,
    sectionId: string,
  ) =>
    queryOptions({
      queryKey: [
        ...storefrontThemeQueries.all(),
        "published-section",
        storefrontId,
        themeId,
        releaseId,
        templateId,
        sectionId,
      ],
      queryFn: async (): Promise<Record<string, unknown> | null> => {
        const result = await readPublishedSection({
          data: { storefrontId, themeId, releaseId, templateId, sectionId },
        });
        if (!result.success) throw new Error(result.message);
        return result.data.props === null
          ? null
          : (JSON.parse(result.data.props) as Record<string, unknown>);
      },
      staleTime: Infinity,
      retry: 1,
    }),
  astroElementsKey: (
    storefrontId: string,
    themeId: string,
    path: string,
    sourceHash: string,
  ) =>
    [
      ...storefrontThemeQueries.all(),
      "astro-elements",
      storefrontId,
      themeId,
      path,
      sourceHash,
    ] as unknown as DataTag<readonly unknown[], AstroElementsRead>,
  /**
   * The elements of one `.astro` source as the editor holds it, saved or not.
   * Keyed by that source, so an answer is never read against another one.
   */
  astroElements: (
    storefrontId: string,
    themeId: string,
    path: string,
    source: string,
  ) =>
    queryOptions({
      queryKey: storefrontThemeQueries.astroElementsKey(
        storefrontId,
        themeId,
        path,
        astroPreviewSourceHash(source),
      ),
      queryFn: async (): Promise<AstroElementsRead> => {
        const result = await readThemeAstroElements({
          data: { storefrontId, themeId, path, source },
        });
        if (result.success) {
          return { elements: result.data.elements, unavailable: null };
        }
        // The parser was busy or restarting: worth asking again.
        if (result.error === "ASTRO_PARSER_UNAVAILABLE") {
          throw new Error(result.message);
        }
        return { elements: null, unavailable: result.message };
      },
      staleTime: Infinity,
      gcTime: 60_000,
      retry: 2,
    }),
  /** The components one `.astro` source uses, and what it gives them. */
  astroUses: (
    storefrontId: string,
    themeId: string,
    path: string,
    source: string,
  ) =>
    queryOptions({
      queryKey: [
        ...storefrontThemeQueries.astroElementsKey(
          storefrontId,
          themeId,
          path,
          astroPreviewSourceHash(source),
        ),
        "uses",
      ],
      queryFn: async () => {
        const result = await readThemeAstroElements({
          data: { storefrontId, themeId, path, source },
        });
        if (!result.success) throw new Error(result.message);
        return { path, uses: result.data.uses };
      },
      staleTime: Infinity,
      gcTime: 300_000,
      retry: 1,
    }),
};
