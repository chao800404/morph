import { storefrontPageDal } from "../dal/storefront-page.dal";
import {
  storefrontThemeFileDal,
  type ActiveThemeRouteSources,
} from "../dal/storefront-theme-file.dal";
import { isThemePageRoute } from "../compiler/theme-route-registry";
import {
  COLLECTIONS_DECLARATION_PATH,
  parseCollectionsDeclaration,
} from "../collections/collection-declaration";
import {
  collectionAtRoute,
  jsonEntriesOfAstroPage,
  readJsonPageEntries,
} from "../collections/dynamic-page-entries";
import type {
  StorefrontPageListRowDTO,
  StorefrontThemePageRowDTO,
} from "../dto/storefront-page.dto";
import { themeRoutesFor } from "../theme-framework/theme-routes";

/**
 * The dashboard's Pages list: every page the storefront has, whichever way it
 * was made. The pages in the active Theme's source (read by the framework's
 * own route table, `themeRoutesFor`) and the CMS Pages made in the dashboard
 * are one list, sorted, searched and paged together.
 */
export interface StorefrontPageListOptions {
  query?: string | null;
  sortBy: "title" | "createdAt" | "updatedAt";
  sortOrder: "asc" | "desc";
  page: number;
  limit: number;
}

const THEME_ROW_ID = "theme:";
type ThemePage = StorefrontThemePageRowDTO & { createdAt: string };

/** A page's name from its address: `/works/[slug]` is "Works / [slug]". */
function titleFromPath(path: string): string {
  const segments = path.split("/").filter(Boolean);
  if (segments.length === 0) return "Home";
  return segments
    .map((segment) => {
      let text = segment;
      try {
        text = decodeURIComponent(segment);
      } catch {
        // Not an encoded segment: shown as it is.
      }
      // A parameter is shown as the framework writes it.
      if (/^[$[]/.test(text)) return text;
      const words = text.replace(/[-_]+/g, " ").trim() || text;
      return words.charAt(0).toUpperCase() + words.slice(1);
    })
    .join(" / ");
}

/** The pages of the active Theme's source, unsorted. */
export function themePagesOf(sources: ActiveThemeRouteSources): ThemePage[] {
  const read = themeRoutesFor(sources.framework, sources.files);
  if (!read.ok) return [];
  const files = new Map(sources.files.map((file) => [file.path, file]));
  const published = new Set(sources.publishedPaths);
  const { routes } = read.registry;
  return routes
    .filter((route) => isThemePageRoute(route, routes))
    .flatMap((route) => {
      const file = files.get(route.sourcePath);
      if (!file) return [];
      return [
        {
          kind: "theme" as const,
          id: `${THEME_ROW_ID}${route.sourcePath}`,
          title: titleFromPath(route.path),
          path: route.path,
          dynamic: route.dynamic,
          storefrontId: sources.storefrontId,
          themeId: sources.themeId,
          status: published.has(route.sourcePath)
            ? ("published" as const)
            : ("draft" as const),
          createdAt: file.createdAt,
          updatedAt: file.updatedAt,
        },
      ];
    });
}

/** Gives each dynamic page of `rows` the pages it stands for. */
async function withChildren(
  rows: StorefrontPageListRowDTO[],
  sources: ActiveThemeRouteSources,
): Promise<StorefrontPageListRowDTO[]> {
  const files = new Map(sources.files.map((file) => [file.path, file]));
  const declared = parseCollectionsDeclaration(
    files.get(COLLECTIONS_DECLARATION_PATH)?.content,
  );
  return Promise.all(
    rows.map(async (row): Promise<StorefrontPageListRowDTO> => {
      if (row.kind !== "theme" || !row.dynamic) return row;
      const collection = collectionAtRoute(declared, row.path);
      if (collection) {
        return {
          ...row,
          children: {
            source: "collection",
            collection: collection.key,
            label: collection.label,
          },
        };
      }
      const page = files.get(row.id.slice(THEME_ROW_ID.length));
      const entries = page && jsonEntriesOfAstroPage(page);
      if (!entries) return row;
      const json = await storefrontThemeFileDal.getActiveThemeSourceFile(
        sources.storefrontId,
        entries.file,
      );
      const pages = json?.content
        ? readJsonPageEntries(json.content, entries, row.path)
        : [];
      return pages.length === 0
        ? row
        : { ...row, children: { source: "file", file: entries.file, pages } };
    }),
  );
}

export async function listStorefrontPageRows(
  options: StorefrontPageListOptions,
): Promise<{ pages: StorefrontPageListRowDTO[]; total: number }> {
  const storefront = await storefrontPageDal.activeStorefront();
  if (!storefront) return { pages: [], total: 0 };
  const sources = await storefrontThemeFileDal.getActiveThemeRouteSources(
    storefront.id,
  );

  const term = options.query?.trim().toLowerCase();
  const direction = options.sortOrder === "asc" ? 1 : -1;
  const compare = (
    a: Record<"title" | "createdAt" | "updatedAt", string>,
    b: Record<"title" | "createdAt" | "updatedAt", string>,
  ) => {
    const left = a[options.sortBy];
    const right = b[options.sortBy];
    return left === right ? 0 : (left < right ? -1 : 1) * direction;
  };
  const themePages = (sources ? themePagesOf(sources) : [])
    .filter(
      (page) =>
        !term ||
        page.title.toLowerCase().includes(term) ||
        page.path.toLowerCase().includes(term),
    )
    // Pages saved together share a time; the address keeps their order fixed.
    .sort((a, b) => compare(a, b) || (a.path < b.path ? -1 : 1));

  // The Theme's pages come from its files, the CMS Pages from a query, and
  // one page of the merged list is wanted. A CMS Page stands at most
  // `themePages.length` places later in the merged list than in its own, so
  // the ones before `skip` are all on earlier pages and are never read.
  const start = (options.page - 1) * options.limit;
  const end = start + options.limit;
  const skip = Math.max(0, start - themePages.length);
  const cms = await storefrontPageDal.listRange({
    storefrontId: storefront.id,
    query: options.query,
    sortBy: options.sortBy,
    sortOrder: options.sortOrder,
    offset: skip,
    limit: end - skip,
  });

  const merged: StorefrontPageListRowDTO[] = [];
  let t = 0;
  let c = 0;
  while (t < themePages.length || c < cms.pages.length) {
    const themePage = themePages[t];
    const cmsPage = cms.pages[c];
    if (themePage && (!cmsPage || compare(themePage, cmsPage) <= 0)) {
      const { createdAt: _createdAt, ...row } = themePage;
      merged.push(row);
      t += 1;
    } else {
      const { createdAt: _createdAt, ...row } = cmsPage!;
      merged.push({ kind: "cms", ...row });
      c += 1;
    }
  }
  const rows = merged.slice(start - skip, end - skip);
  return {
    pages: sources ? await withChildren(rows, sources) : rows,
    total: themePages.length + cms.total,
  };
}
