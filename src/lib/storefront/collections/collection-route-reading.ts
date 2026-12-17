import type { CollectionEntryAnalysis } from "../ast/collection-entry-provenance";

/**
 * What Core reads of one Astro page's collection and JSON sources, for the
 * saved source of one Theme at one source generation (collections v1 PR 3).
 * The Theme DAL makes it (`storefrontThemeDal.readRouteCollectionEntry`);
 * the collection service decides from it what Design shows and whether a
 * Design write of an entry is accepted. It grants nothing by itself.
 *
 * - `not-found`: no such Theme in this storefront.
 * - `unsupported`: not an Astro Theme, or no `.astro` page at the address.
 * - `stale`: the saved source is at another generation than the caller's,
 *   or moved while it was read. Nothing half-old is answered.
 * - `unconfirmable`: the parser could not confirm the page file.
 * - `read`: the page file, the route parameters at the address (decoded,
 *   NFC) and the analysis of the page's own source.
 */
export type CollectionRouteReading =
  | Readonly<{ status: "not-found" }>
  | Readonly<{ status: "unsupported"; reason: string }>
  | Readonly<{ status: "stale"; sourceGeneration: number }>
  | Readonly<{ status: "unconfirmable"; reason: string; detail: string }>
  | Readonly<{
      status: "read";
      sourceGeneration: number;
      routeFile: string;
      params: Readonly<Record<string, string>>;
      analysis: CollectionEntryAnalysis;
    }>;

export type ReadCollectionRoute = (input: {
  storefrontId: string;
  themeId: string;
  /** A concrete address (`/works/a`), as the preview names it. */
  routePath: string;
  expectedSourceGeneration: number;
}) => Promise<CollectionRouteReading>;
