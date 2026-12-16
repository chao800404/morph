import type { JsonValue } from "@/db/json";
import type { FieldErrors } from "@/lib/db/server-result";
import {
  COLLECTIONS_DECLARATION_PATH,
  parseCollectionsDeclaration,
  type CollectionDeclaration,
  type CollectionsDeclarationFileError,
} from "../collections/collection-declaration";
import {
  COLLECTION_SCHEMA_BREAKING,
  collectionSchemaUsageOf,
  judgeCollectionSchemaChange,
  type CollectionSchemaUsage,
  type CollectionSchemaVerdict,
} from "../collections/collection-schema-compat";
import {
  COLLECTION_SLUG_REFUSAL_MESSAGES,
  normalizeCollectionSlug,
} from "../collections/collection-slug";
import {
  COLLECTION_ITEM_ARCHIVED,
  COLLECTION_ITEM_NOT_PUBLISHED,
  COLLECTION_ITEM_SLUG_CHANGE_UNCONFIRMED,
  COLLECTION_ITEM_SLUG_TAKEN,
  COLLECTION_NOT_FOUND,
  COLLECTION_READ_ONLY,
} from "../collections/collection-write-errors";
import {
  storefrontCollectionItemDal,
  type CollectionWriteBasis,
} from "../dal/storefront-collection-item.dal";
import { storefrontThemeFileDal } from "../dal/storefront-theme-file.dal";
import type {
  CollectionItemData,
  StorefrontCollectionItemDTO,
  StorefrontCollectionItemSummaryDTO,
  StorefrontCollectionRowDTO,
} from "../dto/storefront-collection.dto";
import {
  filterThemeContentProps,
  parseRejectedContentField,
  themeContentFieldDefinitionSchema,
} from "../theme-content-capabilities";
import { z } from "zod";

/**
 * Which declaration the admin reads, and what a collection can do under it
 * (collections v1 design, B4). Fixed rules:
 *
 * 1. The declaration is the workspace draft of `src/morph/collections.ts`
 *    in the storefront's active Theme: the file Design edits. Never a
 *    published revision.
 * 2. A declaration not yet published counts: a new field can be filled in
 *    here at once. (A build still projects items by its own revision's
 *    declaration; that is the publish path's rule, not this one's.)
 * 3. A collection the Theme no longer declares keeps its row and items,
 *    read-only (`removed`), until it is declared again or deleted by name.
 * 4. Failures are isolated. One collection declared wrongly is `invalid`
 *    alone. A file that cannot be parsed lists the collections the database
 *    knows, each read-only (`file-invalid`), with the parser's position.
 *
 * A declared collection whose change against the accepted declaration is
 * breaking (B3) is `breaking`: read-only, with the reason.
 */
export type CollectionAdminState =
  | Readonly<{ kind: "ready" }>
  | Readonly<{
      kind: "breaking";
      message: string;
      problems: readonly string[];
    }>
  | Readonly<{ kind: "invalid"; diagnostics: readonly string[] }>
  | Readonly<{ kind: "removed" }>
  | Readonly<{ kind: "file-invalid"; error: CollectionsDeclarationFileError }>;

export type CollectionAdminEntry = Readonly<{
  key: string;
  label: string;
  state: CollectionAdminState;
  /**
   * The fields lists and forms are drawn from: the Theme's declaration when
   * it is usable, otherwise the last accepted one (read-only), otherwise
   * null.
   */
  declaration: CollectionDeclaration | null;
  /** Whether any item was ever written to it. */
  stored: boolean;
}>;

export type CollectionsOverview = Readonly<{
  /** Null when the storefront has no active Theme. */
  themeId: string | null;
  file: "absent" | "valid" | "invalid";
  fileError: CollectionsDeclarationFileError | null;
  entries: readonly CollectionAdminEntry[];
}>;

/** A refusal the server function answers as a failure the form can show. */
export class CollectionRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly errors?: FieldErrors,
  ) {
    super(message);
    this.name = "CollectionRefusal";
  }
}

const acceptedDeclarationSchema = z.object({
  key: z.string(),
  label: z.string(),
  path: z.string().optional(),
  fields: z.record(z.string(), themeContentFieldDefinitionSchema),
});

/** The accepted declaration a row stores, validated; null when unreadable. */
function acceptedDeclaration(
  row: StorefrontCollectionRowDTO,
): CollectionDeclaration | null {
  const parsed = acceptedDeclarationSchema.safeParse(row.acceptedSchema);
  return parsed.success ? parsed.data : null;
}

const declarationJson = (declaration: CollectionDeclaration): JsonValue =>
  JSON.parse(JSON.stringify(declaration)) as JsonValue;

type Snapshot = Readonly<{
  themeId: string;
  sourceGeneration: number;
  content: string | null;
}>;

/**
 * Judges `declared` against a row's accepted declaration. "In use" is read
 * from the database only when the verdict depends on it.
 */
async function judgeAgainstRow(
  storefrontId: string,
  row: StorefrontCollectionRowDTO,
  declared: CollectionDeclaration,
): Promise<CollectionSchemaVerdict> {
  const accepted = acceptedDeclaration(row);
  if (!accepted) {
    return {
      compatible: false,
      code: COLLECTION_SCHEMA_BREAKING,
      problems: [],
      message: `${COLLECTION_SCHEMA_BREAKING}: the stored declaration of "${row.key}" could not be read.`,
    };
  }
  let asked = false;
  const probe: CollectionSchemaUsage = {
    itemsWithField: () => ((asked = true), 0),
    itemsWithValue: () => ((asked = true), 0),
  };
  const first = judgeCollectionSchemaChange(accepted, declared, probe);
  if (!asked) return first;
  return judgeCollectionSchemaChange(
    accepted,
    declared,
    collectionSchemaUsageOf(
      await storefrontCollectionItemDal.listRevisionDataInUse(
        storefrontId,
        row.id,
      ),
    ),
  );
}

type Resolved = Readonly<{
  overview: CollectionsOverview;
  snapshot: Snapshot | null;
  rows: ReadonlyMap<string, StorefrontCollectionRowDTO>;
  verdicts: ReadonlyMap<string, CollectionSchemaVerdict>;
}>;

async function resolve(storefrontId: string): Promise<Resolved> {
  const [snapshot, rowList] = await Promise.all([
    storefrontThemeFileDal.getActiveThemeSourceFile(
      storefrontId,
      COLLECTIONS_DECLARATION_PATH,
    ),
    storefrontCollectionItemDal.listCollections(storefrontId),
  ]);
  const rows = new Map(rowList.map((row) => [row.key, row]));
  const verdicts = new Map<string, CollectionSchemaVerdict>();
  const parsed = parseCollectionsDeclaration(snapshot?.content ?? null);

  const stored = (
    row: StorefrontCollectionRowDTO,
    state: CollectionAdminState,
  ): CollectionAdminEntry => {
    const accepted = acceptedDeclaration(row);
    return {
      key: row.key,
      label: accepted?.label ?? row.key,
      state,
      declaration: accepted,
      stored: true,
    };
  };

  if (parsed.file === "invalid") {
    return {
      overview: {
        themeId: snapshot?.themeId ?? null,
        file: "invalid",
        fileError: parsed.error,
        entries: rowList.map((row) =>
          stored(row, { kind: "file-invalid", error: parsed.error }),
        ),
      },
      snapshot,
      rows,
      verdicts,
    };
  }

  const entries: CollectionAdminEntry[] = [];
  const declaredKeys = new Set<string>();
  for (const declared of parsed.collections) {
    declaredKeys.add(declared.key);
    const row = rows.get(declared.key);
    if (declared.status === "invalid") {
      const accepted = row ? acceptedDeclaration(row) : null;
      entries.push({
        key: declared.key,
        label: accepted?.label ?? declared.key,
        state: { kind: "invalid", diagnostics: declared.diagnostics },
        declaration: accepted,
        stored: Boolean(row),
      });
      continue;
    }
    if (!row) {
      entries.push({
        key: declared.key,
        label: declared.declaration.label,
        state: { kind: "ready" },
        declaration: declared.declaration,
        stored: false,
      });
      continue;
    }
    const verdict = await judgeAgainstRow(
      storefrontId,
      row,
      declared.declaration,
    );
    verdicts.set(declared.key, verdict);
    entries.push(
      verdict.compatible
        ? {
            key: declared.key,
            label: declared.declaration.label,
            state: { kind: "ready" },
            declaration: declared.declaration,
            stored: true,
          }
        : stored(row, {
            kind: "breaking",
            message: verdict.message,
            problems: verdict.problems.map((problem) => problem.message),
          }),
    );
  }
  for (const row of rowList) {
    if (!declaredKeys.has(row.key))
      entries.push(stored(row, { kind: "removed" }));
  }
  return {
    overview: {
      themeId: snapshot?.themeId ?? null,
      file: parsed.file,
      fileError: null,
      entries,
    },
    snapshot,
    rows,
    verdicts,
  };
}

export const COLLECTION_READ_ONLY_REASONS: Readonly<
  Record<Exclude<CollectionAdminState["kind"], "ready">, string>
> = {
  breaking:
    "The Theme's declaration of this collection is not compatible with its stored items. Change the declaration back to edit them.",
  invalid:
    "The Theme's declaration of this collection is not valid. Fix it in Code to edit its items.",
  removed:
    "This collection is no longer in the Theme. Declare it again to edit its items.",
  "file-invalid":
    "src/morph/collections.ts cannot be parsed. Fix it in Code to edit items.",
};

/**
 * What a write to `key` is judged against: the declaration as the Theme's
 * workspace has it now, the collection's row (created on the first write)
 * and the guards its batch re-checks. Refuses a collection that is not
 * `ready`.
 */
async function writable(
  storefrontId: string,
  key: string,
): Promise<{
  declaration: CollectionDeclaration;
  basis: CollectionWriteBasis;
}> {
  const resolved = await resolve(storefrontId);
  const entry = resolved.overview.entries.find((item) => item.key === key);
  if (!entry) {
    throw new CollectionRefusal(COLLECTION_NOT_FOUND, "Collection not found");
  }
  if (
    entry.state.kind !== "ready" ||
    !entry.declaration ||
    !resolved.snapshot
  ) {
    throw new CollectionRefusal(
      COLLECTION_READ_ONLY,
      entry.state.kind === "ready"
        ? "This collection cannot be edited now."
        : COLLECTION_READ_ONLY_REASONS[entry.state.kind],
    );
  }
  const declaration = entry.declaration;
  const { snapshot } = resolved;
  const known = resolved.rows.get(key);
  const row =
    known ??
    (await storefrontCollectionItemDal.ensureCollection({
      storefrontId,
      themeId: snapshot.themeId,
      key,
      schema: declarationJson(declaration),
      expectedSourceGeneration: snapshot.sourceGeneration,
    }));
  // A row another writer created in between is judged like any other.
  const verdict =
    (known ? resolved.verdicts.get(key) : null) ??
    (await judgeAgainstRow(storefrontId, row, declaration));
  if (!verdict.compatible) {
    throw new CollectionRefusal(COLLECTION_READ_ONLY, verdict.message);
  }
  return {
    declaration,
    basis: {
      storefrontId,
      themeId: snapshot.themeId,
      expectedSourceGeneration: snapshot.sourceGeneration,
      collectionId: row.id,
      expectedSchemaGeneration: row.schemaGeneration,
      ...(verdict.changed
        ? { accept: { schema: declarationJson(declaration) } }
        : {}),
    },
  };
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * The item's next field values: `current` with `incoming` applied.
 *
 * Fails closed on what is sent, never on what is stored (rules 02): a key
 * the declaration does not have is refused, and a changed value must pass
 * its field's definition. A value that is not changed is not judged again,
 * and a stored value whose field left the declaration is kept, not cleared.
 * `null` unsets a field.
 */
export function mergeCollectionItemData(
  declaration: CollectionDeclaration,
  current: CollectionItemData,
  incoming: CollectionItemData,
): CollectionItemData {
  const next: CollectionItemData = { ...current };
  for (const [fieldKey, value] of Object.entries(incoming)) {
    const definition = declaration.fields[fieldKey];
    if (!definition) {
      throw new CollectionRefusal(
        "INVALID_FIELD",
        `"${fieldKey}" is not a field of this collection.`,
        { [fieldKey]: ["This field is not declared by the Theme."] },
      );
    }
    if (value === null) {
      delete next[fieldKey];
      continue;
    }
    if (fieldKey in current && sameJson(current[fieldKey], value)) continue;
    let accepted: unknown;
    try {
      // The Design write path's own check: the value against its field, and
      // for a list, rows cut down to their declared fields.
      accepted = filterThemeContentProps(
        { [fieldKey]: value },
        { fields: { [fieldKey]: definition } },
      )[fieldKey];
    } catch (error) {
      const rejected = parseRejectedContentField(
        error instanceof Error ? error.message : "",
      );
      if (!rejected) throw error;
      const label = definition.label ?? fieldKey;
      throw new CollectionRefusal(
        "INVALID_FIELD",
        `"${label}" has a value its field does not accept.`,
        {
          [fieldKey]: [
            rejected.reason
              ? `Not accepted: ${rejected.reason}`
              : "This value is not accepted by the field.",
          ],
        },
      );
    }
    next[fieldKey] = accepted as JsonValue;
  }
  return next;
}

function slugOf(input: string) {
  const normalized = normalizeCollectionSlug(input);
  if (!normalized.ok) {
    const message = COLLECTION_SLUG_REFUSAL_MESSAGES[normalized.reason];
    throw new CollectionRefusal("INVALID_SLUG", message, { slug: [message] });
  }
  return normalized;
}

/**
 * A slug stays held by a deleted (archived) item: the row keeps its
 * `slug_key`, and v1 has no way to restore or purge it. The refusal says so
 * and what is left to do, instead of pointing at an item no list shows.
 */
const slugTaken = (archived: boolean) =>
  archived
    ? new CollectionRefusal(
        COLLECTION_ITEM_SLUG_TAKEN,
        "A deleted item of this collection still holds this slug. A deleted item cannot be restored and its slug cannot be used again, so choose a different slug.",
        {
          slug: [
            "This slug belongs to a deleted item and cannot be used again. Choose a different slug.",
          ],
        },
      )
    : new CollectionRefusal(
        COLLECTION_ITEM_SLUG_TAKEN,
        "Another item of this collection already uses this slug.",
        { slug: ["Choose a slug no other item of this collection uses."] },
      );

/** The site path of one item, when the declaration names where it is shown. */
export function collectionItemPath(
  declaration: Pick<CollectionDeclaration, "path"> | null,
  slug: string,
): string | null {
  return declaration?.path ? declaration.path.replace("[slug]", slug) : null;
}

async function ownedItem(
  storefrontId: string,
  id: string,
): Promise<StorefrontCollectionItemDTO> {
  const item = await storefrontCollectionItemDal.findItem(id, storefrontId);
  if (!item) throw new CollectionRefusal("NOT_FOUND", "Item not found");
  return item;
}

export const storefrontCollectionService = {
  /** Every collection the admin shows, and what each can do (B4). */
  async overview(storefrontId: string): Promise<CollectionsOverview> {
    return (await resolve(storefrontId)).overview;
  },

  async listItems(
    storefrontId: string,
    options: {
      collection: string;
      query?: string | null;
      sortBy: "slug" | "createdAt" | "updatedAt";
      sortOrder: "asc" | "desc";
      page: number;
      limit: number;
    },
  ): Promise<{
    overview: CollectionsOverview;
    entry: CollectionAdminEntry | null;
    items: StorefrontCollectionItemSummaryDTO[];
    total: number;
  }> {
    const { overview, rows } = await resolve(storefrontId);
    const entry =
      overview.entries.find((item) => item.key === options.collection) ?? null;
    const row = entry ? rows.get(entry.key) : undefined;
    if (!entry || !row) return { overview, entry, items: [], total: 0 };
    const listed = await storefrontCollectionItemDal.listItems({
      storefrontId,
      collectionId: row.id,
      query: options.query,
      sortBy: options.sortBy,
      sortOrder: options.sortOrder,
      page: options.page,
      limit: options.limit,
    });
    return { overview, entry, ...listed };
  },

  async getItem(
    storefrontId: string,
    id: string,
  ): Promise<{
    overview: CollectionsOverview;
    entry: CollectionAdminEntry;
    item: StorefrontCollectionItemDTO;
  } | null> {
    const item = await storefrontCollectionItemDal.findItem(id, storefrontId);
    if (!item) return null;
    const { overview } = await resolve(storefrontId);
    const entry = overview.entries.find(
      (candidate) => candidate.key === item.collectionKey,
    );
    return entry ? { overview, entry, item } : null;
  },

  async createItem(
    storefrontId: string,
    input: {
      collection: string;
      slug: string;
      data: CollectionItemData;
      publish: boolean;
      createdBy: string;
    },
  ): Promise<{ id: string; version: number }> {
    const slug = slugOf(input.slug);
    const { declaration, basis } = await writable(
      storefrontId,
      input.collection,
    );
    const data = mergeCollectionItemData(declaration, {}, input.data);
    const holder = await storefrontCollectionItemDal.slugKeyTaken(
      basis.collectionId,
      slug.slugKey,
    );
    if (holder) throw slugTaken(holder.status === "archived");
    return storefrontCollectionItemDal.createItem({
      id: crypto.randomUUID(),
      basis,
      slug: slug.slug,
      slugKey: slug.slugKey,
      data,
      publish: input.publish,
      createdBy: input.createdBy,
    });
  },

  async saveItem(
    storefrontId: string,
    input: {
      id: string;
      slug: string;
      data: CollectionItemData;
      publish: boolean;
      expectedDraftVersion: number;
      confirmSlugChange: boolean;
      createdBy: string;
    },
  ): Promise<{ id: string; version: number }> {
    const slug = slugOf(input.slug);
    const current = await ownedItem(storefrontId, input.id);
    if (current.status === "archived") {
      throw new CollectionRefusal(
        COLLECTION_ITEM_ARCHIVED,
        "This item was deleted and cannot be edited.",
      );
    }
    const { declaration, basis } = await writable(
      storefrontId,
      current.collectionKey,
    );
    const data = mergeCollectionItemData(declaration, current.data, input.data);
    if (slug.slug !== current.slug) {
      const holder = await storefrontCollectionItemDal.slugKeyTaken(
        basis.collectionId,
        slug.slugKey,
        current.id,
      );
      if (holder) throw slugTaken(holder.status === "archived");
      // Owner decision 2: the slug of a published item changes only after
      // the author saw the old and the new URL. The old URL stops working
      // with the next site publish; nothing redirects it.
      const publishedSlug =
        current.published && !current.published.removed
          ? current.published.slug
          : current.live && !current.live.removed
            ? current.live.slug
            : null;
      if (publishedSlug !== null && !input.confirmSlugChange) {
        throw new CollectionRefusal(
          COLLECTION_ITEM_SLUG_CHANGE_UNCONFIRMED,
          "This item is published. Confirm the URL change to save it.",
          {
            oldUrl: [
              collectionItemPath(declaration, publishedSlug) ?? publishedSlug,
            ],
            newUrl: [collectionItemPath(declaration, slug.slug) ?? slug.slug],
          },
        );
      }
    }
    const saved = await storefrontCollectionItemDal.saveItem({
      id: current.id,
      basis,
      slug: slug.slug,
      slugKey: slug.slugKey,
      data,
      publish: input.publish,
      expectedDraftVersion: input.expectedDraftVersion,
      createdBy: input.createdBy,
    });
    if (!saved) throw new CollectionRefusal("NOT_FOUND", "Item not found");
    return { id: current.id, version: saved.version };
  },

  /**
   * Marks the item as unpublished (`archive: false`) or deletes it
   * (`archive: true`). Either leaves the live site as it is until the next
   * site publish.
   */
  async unpublishItem(
    storefrontId: string,
    input: {
      id: string;
      archive: boolean;
      expectedDraftVersion: number;
      createdBy: string;
    },
  ): Promise<{ id: string; kind: "unpublished" | "archived" }> {
    const current = await ownedItem(storefrontId, input.id);
    if (current.status === "archived") {
      throw new CollectionRefusal(
        COLLECTION_ITEM_ARCHIVED,
        "This item was already deleted.",
      );
    }
    const { basis } = await writable(storefrontId, current.collectionKey);
    const result = await storefrontCollectionItemDal.unpublishItem({
      id: current.id,
      basis,
      archive: input.archive,
      expectedDraftVersion: input.expectedDraftVersion,
      createdBy: input.createdBy,
    });
    if (!result) throw new CollectionRefusal("NOT_FOUND", "Item not found");
    if (result.kind === "not-published") {
      throw new CollectionRefusal(
        COLLECTION_ITEM_NOT_PUBLISHED,
        "This item is not published.",
      );
    }
    return { id: current.id, kind: result.kind };
  },

  /**
   * Deletes a collection the Theme no longer declares, with its items
   * (B4 rule 3). Only a `removed` collection, and only when its name was
   * typed again. A soft delete.
   *
   * `removed` is judged here from the declaration as the Theme's workspace
   * has it now; the delete's own batch re-checks that the Theme did not
   * move since, so a declaration restored in between refuses the delete.
   */
  async deleteRemovedCollection(
    storefrontId: string,
    input: { collection: string; confirmation: string },
  ): Promise<{ key: string }> {
    const { overview, rows, snapshot } = await resolve(storefrontId);
    const entry = overview.entries.find(
      (item) => item.key === input.collection,
    );
    const row = rows.get(input.collection);
    if (!entry || !row) {
      throw new CollectionRefusal(COLLECTION_NOT_FOUND, "Collection not found");
    }
    if (entry.state.kind !== "removed") {
      throw new CollectionRefusal(
        COLLECTION_READ_ONLY,
        "Only a collection the Theme no longer declares can be deleted.",
      );
    }
    if (input.confirmation !== entry.key) {
      throw new CollectionRefusal(
        "CONFIRMATION_MISMATCH",
        "Type the collection's name to delete it.",
        { confirmation: ["This does not match the collection's name."] },
      );
    }
    const deleted = await storefrontCollectionItemDal.softDeleteCollection({
      storefrontId,
      collectionId: row.id,
      expectedSchemaGeneration: row.schemaGeneration,
      theme: snapshot
        ? {
            themeId: snapshot.themeId,
            expectedSourceGeneration: snapshot.sourceGeneration,
          }
        : null,
    });
    if (!deleted) {
      throw new CollectionRefusal(
        "COLLECTION_CHANGED",
        "The collection or the Theme changed while deleting it. Nothing was deleted; check the collection and try again.",
      );
    }
    return { key: entry.key };
  },
};
