import {
  stripSearchParams,
  type SearchMiddleware,
} from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import {
  storefrontThemeEditorSearchSchema,
  type StorefrontThemeEditorSearch,
} from "@/lib/validations/storefront-theme";
import {
  canonicalEditorTemplateId,
  normalizeEditorTemplateSearch,
} from "./editor-template";

type EditorTemplate = StorefrontThemeEditorDTO["templates"][number];

/**
 * Home is the address with no route: `routePath` "/" is dropped. The
 * template id beside it is dropped with it. Left alone, an id that is not
 * Home's own would then stand in the address without a route, which names
 * that document's page: a legacy `?routePath=/&templateId=<about's>` link
 * opened About, redirected there by the router before the editor rendered.
 * Nothing here can tell whose id it is, so none is kept; the editor writes
 * Home's own document id back once it has resolved it
 * (`useCanonicalTemplateIdInAddress`).
 */
const dropHomeRoutePath: SearchMiddleware<StorefrontThemeEditorSearch> = ({
  search,
  next,
}) => {
  const result = next(search);
  if (result.routePath !== "/") return result;
  const home = { ...result };
  delete home.routePath;
  delete home.templateId;
  return home;
};

/**
 * How the editor's own writes change the address (the editor route's
 * `onSearchChange`): `next` over what is there.
 *
 * A switch to Home is spelled here as the address has it, with no route, so
 * the middleware above never sees its "/" and the id the editor sent with it
 * (Home's own, from `toEditorRouteSearch`, or none) is kept. A write that
 * names "/" without saying which document is the same case the middleware
 * guards: the id left from the page before is not Home's, and is dropped.
 */
export function editorSearchUpdate(
  next: Partial<StorefrontThemeEditorSearch>,
): (previous: StorefrontThemeEditorSearch) => StorefrontThemeEditorSearch {
  return (previous) => {
    const merged = { ...previous, ...next };
    if (merged.routePath !== "/") return merged;
    delete merged.routePath;
    if (!("templateId" in next)) delete merged.templateId;
    return merged;
  };
}

/**
 * How the editor route reads and writes its address: the search schema and
 * the middlewares every location of the route is built through (an arrival,
 * a link, a `navigate`). Apart from the route file so a test can put the
 * same options on a real router.
 *
 * Shareable editor URLs keep only state that cannot be inferred from the
 * current editor. The validator still accepts the default values, so
 * existing bookmarks continue to work and are canonicalized on entry.
 */
export const editorRouteSearchOptions = {
  validateSearch: storefrontThemeEditorSearchSchema,
  search: {
    middlewares: [
      dropHomeRoutePath,
      stripSearchParams<StorefrontThemeEditorSearch>({
        template: "index",
        viewport: "desktop",
      }),
    ],
  },
};

/**
 * The address the editor is shown, complete before it creates the preview
 * (`normalizeEditorTemplateSearch`), and the writes that bring the URL to
 * it: the normalization, then one replace on entry so the middlewares also
 * shorten a legacy link that still spells out default values.
 */
export function useNormalizedEditorSearch(
  context: StorefrontThemeEditorDTO,
  search: StorefrontThemeEditorSearch,
  onSearchChange: (next: Partial<StorefrontThemeEditorSearch>) => void,
): StorefrontThemeEditorSearch {
  const normalizedSearch = normalizeEditorTemplateSearch(context, search);
  const shouldNormalizeSearch = normalizedSearch !== search;
  const normalizedTemplateId = normalizedSearch.templateId;
  const normalizedTemplateType = normalizedSearch.template;
  const normalizedRoutePath = normalizedSearch.routePath;
  const didCanonicalizeSearch = useRef(false);

  useEffect(() => {
    if (!shouldNormalizeSearch) return;
    onSearchChange({
      template: normalizedTemplateType,
      templateId: normalizedTemplateId,
      // Only ever added (a route document's own page), never cleared.
      ...(normalizedRoutePath !== undefined
        ? { routePath: normalizedRoutePath }
        : {}),
    });
  }, [
    normalizedRoutePath,
    normalizedTemplateId,
    normalizedTemplateType,
    onSearchChange,
    shouldNormalizeSearch,
  ]);

  useEffect(() => {
    if (shouldNormalizeSearch || didCanonicalizeSearch.current) return;
    didCanonicalizeSearch.current = true;
    // The route search middleware removes default-valued keys. Running one
    // replace on entry also shortens legacy links that already contain them.
    onSearchChange({});
  }, [onSearchChange, shouldNormalizeSearch]);

  return normalizedSearch;
}

/**
 * Keeps the address naming the document the editor shows. A route's
 * document borrowed for another page is never written into it
 * (`canonicalEditorTemplateId`).
 */
export function useCanonicalTemplateIdInAddress(
  activeTemplate: EditorTemplate | undefined,
  search: StorefrontThemeEditorSearch,
  onSearchChange: (next: Partial<StorefrontThemeEditorSearch>) => void,
): void {
  const canonicalTemplateId = canonicalEditorTemplateId(activeTemplate, search);
  const activeTemplateType = activeTemplate?.type;
  useEffect(() => {
    if (
      activeTemplateType !== undefined &&
      canonicalTemplateId !== undefined &&
      search.templateId !== canonicalTemplateId
    ) {
      onSearchChange({
        template: activeTemplateType,
        templateId: canonicalTemplateId,
      });
    }
  }, [
    activeTemplateType,
    canonicalTemplateId,
    onSearchChange,
    search.templateId,
  ]);
}
