import {
  projectCollectionEntries,
  type CollectionEntrySource,
} from "../collections/collection-projection";
import type { StorefrontCollectionsContent } from "../collections/collection-read";
import type { CollectionsOverview } from "./storefront-collection.service";

export type DraftCollectionsPorts = Readonly<{
  /** The admin's own reading of the workspace declaration (design B4). */
  overview(storefrontId: string): Promise<CollectionsOverview>;
  listDraftEntries(storefrontId: string): Promise<CollectionEntrySource[]>;
}>;

/**
 * The draft collection entries a Live Preview of `themeId` reads (collections
 * v1 design, B2 "Live Preview 讀草稿"; B3 "Live Preview 遇到破壞性 schema").
 *
 * - The declaration is the workspace draft of the storefront's active Theme,
 *   the one the admin and Design read (B4 rule 1). A preview of any other
 *   Theme gets null: no collection data, every collection read refused.
 * - Only a collection the admin can write (`ready`) is readable. One that is
 *   declared wrongly, whose declaration breaks its stored items, or that the
 *   Theme no longer declares has no key, so a read of it is refused and never
 *   answered empty or by an older declaration; the others are unaffected.
 * - Entries are the current draft of every item not archived, projected by
 *   that declaration with the one projection every reader uses.
 */
export async function readDraftCollections(
  input: Readonly<{ storefrontId: string; themeId: string }>,
  ports: DraftCollectionsPorts,
): Promise<StorefrontCollectionsContent | null> {
  const overview = await ports.overview(input.storefrontId);
  if (overview.themeId !== input.themeId) return null;
  const readable = overview.entries.flatMap((entry) =>
    entry.state.kind === "ready" && entry.declaration
      ? [
          {
            key: entry.key,
            status: "valid" as const,
            declaration: entry.declaration,
          },
        ]
      : [],
  );
  const entries =
    readable.length > 0 ? await ports.listDraftEntries(input.storefrontId) : [];
  return projectCollectionEntries(entries, {
    file: "valid",
    collections: readable,
  });
}
