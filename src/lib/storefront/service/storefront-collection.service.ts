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
import type {
  CollectionRouteReading,
  ReadCollectionRoute,
} from "../collections/collection-route-reading";
import {
  COLLECTION_ENTRY_UNPROVEN,
  COLLECTION_FIELD_UNPROVEN,
  COLLECTION_ITEM_ARCHIVED,
  COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
  COLLECTION_ITEM_NOT_PUBLISHED,
  COLLECTION_ITEM_NOT_TRASHED,
  COLLECTION_ITEM_RESTORE_SLUG_TAKEN,
  COLLECTION_ITEM_SLUG_CHANGE_UNCONFIRMED,
  COLLECTION_ITEM_SLUG_TAKEN,
  COLLECTION_NOT_FOUND,
  COLLECTION_READ_ONLY,
  COLLECTION_SOURCE_STALE,
  COLLECTION_SOURCE_STALE_MESSAGE,
  COLLECTION_THEME_NOT_ACTIVE,
  CollectionWriteError,
  collectionWriteErrorCode,
} from "../collections/collection-write-errors";
import {
  storefrontCollectionItemDal,
  type CollectionWriteBasis,
} from "../dal/storefront-collection-item.dal";
import { storefrontContentPublicationDal } from "../dal/storefront-content-publication.dal";
import { storefrontThemeBuildDal } from "../dal/storefront-theme-build.dal";
import { storefrontThemeFileDal } from "../dal/storefront-theme-file.dal";
import type {
  CollectionDesignEntryDTO,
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
      message: `${COLLECTION_SCHEMA_BREAKING}: the stored declaration of collection "${row.key}" cannot be read.`,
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
    "The Theme's declaration of this collection does not match the stored items. Change it back to edit items.",
  invalid:
    "The Theme's declaration of this collection has an error. Fix it in Code before editing items.",
  removed:
    "This collection is no longer in the Theme. Declare it again to edit items.",
  "file-invalid":
    "src/morph/collections.ts cannot be parsed. Fix it in Code before editing items.",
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
    throw new CollectionRefusal(
      COLLECTION_NOT_FOUND,
      "This collection was not found.",
    );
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
        { [fieldKey]: ["The Theme does not declare this field."] },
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
        `The value of "${label}" does not fit the field.`,
        {
          [fieldKey]: [
            rejected.reason
              ? `The field does not accept this value: ${rejected.reason}`
              : "The field does not accept this value.",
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
 * Another item of the collection holds the slug. An item in the trash holds
 * none (owner decision 2026-12-17): deleting an item frees its slug.
 */
const slugTaken = () =>
  new CollectionRefusal(
    COLLECTION_ITEM_SLUG_TAKEN,
    "Another item in this collection already uses this slug.",
    { slug: ["Enter a slug no other item in this collection uses."] },
  );

/**
 * The slug of an item in the trash was taken since it was deleted. The
 * admin chooses another; the server never picks one.
 */
const restoreSlugTaken = (slug: string) =>
  new CollectionRefusal(
    COLLECTION_ITEM_RESTORE_SLUG_TAKEN,
    `Another item already uses the slug "${slug}". Enter a new slug for the item to restore.`,
    { slug: ["Another item uses this slug. Enter a different one."] },
  );

const notTrashed = () =>
  new CollectionRefusal(
    COLLECTION_ITEM_NOT_TRASHED,
    "This item is not in the trash.",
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
  if (!item)
    throw new CollectionRefusal("NOT_FOUND", "This item was not found.");
  return item;
}

/** Where the Design read and write of one entry read a page from. */
export type CollectionDesignPorts = Readonly<{
  readRoute: ReadCollectionRoute;
}>;

export const COLLECTION_THEME_NOT_ACTIVE_MESSAGE =
  "Collections are declared by the store's active Theme. Open that Theme to edit this item.";

type DesignRouteInput = Readonly<{
  themeId: string;
  routePath: string;
  expectedSourceGeneration: number;
}>;

type ReadRoute = Extract<CollectionRouteReading, { status: "read" }>;

/**
 * The entry a page's saved source proves at an address, and the item the
 * admin stores for it: the collection as the page's provenance names it,
 * the slug as the route parameter at the address spells it, compared as
 * every slug is (`slug_key`). `item` is null when no item has that slug.
 */
async function entryAt(
  storefrontId: string,
  reading: ReadRoute,
  rows: ReadonlyMap<string, StorefrontCollectionRowDTO>,
): Promise<{
  collection: string;
  slug: string;
  item: StorefrontCollectionItemDTO | null;
} | null> {
  const proven = reading.analysis.entry;
  if (!proven) return null;
  const raw = reading.params[proven.param];
  if (typeof raw !== "string") return null;
  const normalized = normalizeCollectionSlug(raw);
  const row = rows.get(proven.collection);
  const holder =
    normalized.ok && row
      ? await storefrontCollectionItemDal.slugKeyTaken(
          row.id,
          normalized.slugKey,
        )
      : null;
  const item = holder
    ? await storefrontCollectionItemDal.findItem(holder.id, storefrontId)
    : null;
  return {
    collection: proven.collection,
    slug: normalized.ok ? normalized.slug : raw,
    // Spelt exactly as the address spells it: the slug key folds case, and
    // Astro serves no page of `a` at `/works/A`.
    item:
      item && item.collectionKey === proven.collection && item.slug === raw
        ? item
        : null,
  };
}

export const storefrontCollectionService = {
  /**
   * Whether the next site publish of the Theme would change what visitors
   * get of the collections, and which items it would serve
   * (`readCollectionPublishState`). What lights the editor's Publish when
   * only items changed: the server's reading, not the editor's guess.
   * Null for a Theme the storefront does not have.
   */
  async publishState(storefrontId: string, themeId: string) {
    if (
      !(await storefrontThemeBuildDal.verifyThemeOwnership(
        storefrontId,
        themeId,
      ))
    ) {
      return null;
    }
    return storefrontContentPublicationDal.readCollectionPublishState({
      storefrontId,
      themeId,
    });
  },

  /**
   * What Design shows on a page of one collection entry (collections v1
   * design §1 B1, §6): the entry the page's saved source proves at the
   * address, the fields of it the page provably shows (in the
   * declaration's order, with their draft values), and the JSON files the
   * page reads. A hint only: `updateItemFields` reads the page again.
   *
   * The declaration is the storefront's active Theme's (B4 rule 1), so a
   * page of any other Theme has no entry here.
   */
  async designEntry(
    storefrontId: string,
    input: DesignRouteInput,
    ports: CollectionDesignPorts,
  ): Promise<
    | Exclude<CollectionRouteReading, { status: "read" }>
    | CollectionDesignEntryDTO
  > {
    const reading = await ports.readRoute({ storefrontId, ...input });
    if (reading.status !== "read") return reading;
    const { analysis } = reading;
    const base = {
      status: "read" as const,
      sourceGeneration: reading.sourceGeneration,
      routeFile: reading.routeFile,
      jsonFiles: [...analysis.jsonFiles],
      codeOnly: [
        ...new Set(
          analysis.uses.flatMap((use) =>
            use.value.kind === "unknown" && use.value.related
              ? [use.value.reason]
              : [],
          ),
        ),
      ],
    };
    if (!analysis.entry) return { ...base, entry: null, entryNotice: null };
    const resolved = await resolve(storefrontId);
    if (resolved.overview.themeId !== input.themeId) {
      return {
        ...base,
        entry: null,
        entryNotice: COLLECTION_THEME_NOT_ACTIVE_MESSAGE,
      };
    }
    if (resolved.snapshot?.sourceGeneration !== reading.sourceGeneration) {
      return {
        status: "stale",
        sourceGeneration:
          resolved.snapshot?.sourceGeneration ?? reading.sourceGeneration,
      };
    }
    const admin = resolved.overview.entries.find(
      (entry) => entry.key === analysis.entry!.collection,
    );
    const found = await entryAt(storefrontId, reading, resolved.rows);
    if (!admin || !found) {
      return {
        ...base,
        entry: null,
        entryNotice: `This page reads the collection "${analysis.entry.collection}", but the Theme does not declare it (src/morph/collections.ts).`,
      };
    }
    const proven = new Set(analysis.fields);
    const fields = Object.entries(admin.declaration?.fields ?? {}).flatMap(
      ([key, definition]) => (proven.has(key) ? [{ key, definition }] : []),
    );
    const writableNow =
      admin.state.kind === "ready" && admin.declaration !== null;
    return {
      ...base,
      entryNotice: null,
      entry: {
        collection: admin.key,
        label: admin.label,
        slug: found.slug,
        writable: writableNow,
        readOnlyReason:
          admin.state.kind === "ready"
            ? null
            : COLLECTION_READ_ONLY_REASONS[admin.state.kind],
        fields,
        item: found.item
          ? {
              id: found.item.id,
              version: found.item.version,
              status: found.item.status,
              siteState: found.item.siteState,
              data: Object.fromEntries(
                fields.flatMap(({ key }) =>
                  key in found.item!.data
                    ? [[key, found.item!.data[key]!]]
                    : [],
                ),
              ),
            }
          : null,
      },
    };
  },

  /**
   * The Design write of one entry's fields (design §1 B1, §5 step 7).
   *
   * Which collection and which item is the page's to say, never the
   * client's: the server reads the page's saved source again and takes the
   * collection from its provenance and the slug from the address. Refused,
   * and never answered by a write to the page's own Document, unless
   *
   * - the Theme is the storefront's active one, at the source generation
   *   the editor read (checked on the page read, on the declaration read,
   *   and again inside the batch);
   * - the page proves one entry at the address, and proves it shows every
   *   field that was sent;
   * - an item of that collection has the slug and is not deleted;
   * - the collection can be written and every sent value passes its
   *   declared field (`mergeCollectionItemData`).
   *
   * The write is the admin's own draft save: a new draft revision behind
   * the three guards, the slug and the published mark as they were.
   */
  async updateItemFields(
    storefrontId: string,
    input: DesignRouteInput & {
      fields: CollectionItemData;
      expectedDraftVersion: number;
      createdBy: string;
    },
    ports: CollectionDesignPorts,
  ): Promise<{ id: string; version: number }> {
    const reading = await ports.readRoute({
      storefrontId,
      themeId: input.themeId,
      routePath: input.routePath,
      expectedSourceGeneration: input.expectedSourceGeneration,
    });
    if (reading.status === "not-found") {
      throw new CollectionRefusal("NOT_FOUND", "This Theme was not found.");
    }
    if (reading.status === "stale") {
      throw new CollectionRefusal(
        COLLECTION_SOURCE_STALE,
        COLLECTION_SOURCE_STALE_MESSAGE,
      );
    }
    if (reading.status !== "read" || !reading.analysis.entry) {
      throw new CollectionRefusal(
        COLLECTION_ENTRY_UNPROVEN,
        reading.status === "unsupported"
          ? reading.reason
          : reading.status === "unconfirmable"
            ? "This page's source cannot be confirmed now, so nothing was saved. Try again."
            : "This page's source does not prove which collection item it shows, so nothing was saved.",
      );
    }
    const proven = reading.analysis.entry;
    const unproven = Object.keys(input.fields).filter(
      (key) => !reading.analysis.fields.includes(key),
    );
    if (unproven.length > 0) {
      throw new CollectionRefusal(
        COLLECTION_FIELD_UNPROVEN,
        "This page's source does not prove it shows every field you sent, so nothing was saved.",
        Object.fromEntries(
          unproven.map((key) => [
            key,
            ["This page is not proven to show this field."],
          ]),
        ),
      );
    }
    const before = await resolve(storefrontId);
    if (before.overview.themeId !== input.themeId) {
      throw new CollectionRefusal(
        COLLECTION_THEME_NOT_ACTIVE,
        COLLECTION_THEME_NOT_ACTIVE_MESSAGE,
      );
    }
    const found = await entryAt(storefrontId, reading, before.rows);
    if (!found?.item) {
      throw new CollectionRefusal(
        "NOT_FOUND",
        `Collection "${proven.collection}" has no item whose slug matches this page.`,
      );
    }
    const current = found.item;
    if (current.status === "archived") {
      throw new CollectionRefusal(
        COLLECTION_ITEM_ARCHIVED,
        "This item is in the trash and cannot be edited. Restore it first.",
      );
    }
    // Said before the sent values are judged: they were typed over another
    // draft than this one. The batch checks the version again.
    if (current.version !== input.expectedDraftVersion) {
      throw new CollectionWriteError(
        COLLECTION_ITEM_DRAFT_VERSION_MISMATCH,
        `item ${current.id} draft is at version ${current.version}, not ${input.expectedDraftVersion}`,
      );
    }
    const { declaration, basis } = await writable(
      storefrontId,
      proven.collection,
    );
    // The declaration the write is judged by must be of the very source the
    // page's provenance was read from; the batch re-checks this generation.
    if (
      basis.themeId !== input.themeId ||
      basis.expectedSourceGeneration !== reading.sourceGeneration
    ) {
      throw new CollectionRefusal(
        COLLECTION_SOURCE_STALE,
        COLLECTION_SOURCE_STALE_MESSAGE,
      );
    }
    const data = mergeCollectionItemData(
      declaration,
      current.data,
      input.fields,
    );
    const slug = slugOf(current.slug);
    const saved = await storefrontCollectionItemDal.saveItem({
      id: current.id,
      basis,
      slug: current.slug,
      slugKey: slug.slugKey,
      data,
      publish: false,
      expectedDraftVersion: input.expectedDraftVersion,
      createdBy: input.createdBy,
    });
    if (!saved)
      throw new CollectionRefusal("NOT_FOUND", "This item was not found.");
    return { id: current.id, version: saved.version };
  },

  /** Every collection the admin shows, and what each can do (B4). */
  async overview(storefrontId: string): Promise<CollectionsOverview> {
    return (await resolve(storefrontId)).overview;
  },

  async listItems(
    storefrontId: string,
    options: {
      collection: string;
      /** The collection's trash instead of its list. */
      trashed?: boolean;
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
      trashed: options.trashed,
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
    if (holder) throw slugTaken();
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
        "This item is in the trash and cannot be edited. Restore it first.",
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
      if (holder) throw slugTaken();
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
          "This item is published. Confirm the URL change, then save.",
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
    if (!saved)
      throw new CollectionRefusal("NOT_FOUND", "This item was not found.");
    return { id: current.id, version: saved.version };
  },

  /**
   * Marks the item as unpublished (`archive: false`) or deletes it
   * (`archive: true`). Either leaves the live site as it is until the next
   * site publish.
   *
   * A deleted item is in the trash (owner decision 2026-12-17): listed
   * there, its slug free for another item, until it is restored
   * (`restoreItem`) or deleted for good (`purgeItem`).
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
        "This item is already in the trash.",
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
    if (!result)
      throw new CollectionRefusal("NOT_FOUND", "This item was not found.");
    if (result.kind === "not-published") {
      throw new CollectionRefusal(
        COLLECTION_ITEM_NOT_PUBLISHED,
        "This item is not published.",
      );
    }
    return { id: current.id, kind: result.kind };
  },

  /**
   * Takes an item out of the trash. It comes back as it was deleted, not
   * marked as published: a restore changes nothing on the site, and the
   * author publishes the item again when it should be there.
   *
   * When another item took its slug meanwhile the restore is refused with
   * `COLLECTION_ITEM_RESTORE_SLUG_TAKEN` and is sent again with the `slug`
   * the admin chose; the server never renames an item on its own.
   */
  async restoreItem(
    storefrontId: string,
    input: {
      id: string;
      expectedDraftVersion: number;
      slug?: string;
      createdBy: string;
    },
  ): Promise<{ id: string; status: "draft" | "unpublished"; version: number }> {
    const current = await ownedItem(storefrontId, input.id);
    if (current.status !== "archived") throw notTrashed();
    const slug = slugOf(input.slug ?? current.slug);
    const { basis } = await writable(storefrontId, current.collectionKey);
    const holder = await storefrontCollectionItemDal.slugKeyTaken(
      basis.collectionId,
      slug.slugKey,
      current.id,
    );
    if (holder) throw restoreSlugTaken(slug.slug);
    let restored;
    try {
      restored = await storefrontCollectionItemDal.restoreItem({
        id: current.id,
        basis,
        expectedDraftVersion: input.expectedDraftVersion,
        ...(input.slug === undefined
          ? {}
          : { slug: { slug: slug.slug, slugKey: slug.slugKey } }),
        createdBy: input.createdBy,
      });
    } catch (error) {
      // The slug was taken between the check above and the batch.
      if (collectionWriteErrorCode(error) === COLLECTION_ITEM_SLUG_TAKEN) {
        throw restoreSlugTaken(slug.slug);
      }
      throw error;
    }
    if (!restored)
      throw new CollectionRefusal("NOT_FOUND", "This item was not found.");
    return { id: current.id, ...restored };
  },

  /**
   * Deletes an item in the trash for good. The admin has nothing of it
   * afterwards and the next site publish carries nothing of it. Releases
   * already made keep what they sealed, so a rollback still serves the site
   * as it was; it does not bring the item back to the admin.
   */
  async purgeItem(
    storefrontId: string,
    input: { id: string; expectedDraftVersion: number },
  ): Promise<{ id: string }> {
    const current = await ownedItem(storefrontId, input.id);
    if (current.status !== "archived") throw notTrashed();
    const { basis } = await writable(storefrontId, current.collectionKey);
    const purged = await storefrontCollectionItemDal.purgeItem({
      id: current.id,
      basis,
      expectedDraftVersion: input.expectedDraftVersion,
    });
    if (!purged)
      throw new CollectionRefusal("NOT_FOUND", "This item was not found.");
    return { id: current.id };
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
      throw new CollectionRefusal(
        COLLECTION_NOT_FOUND,
        "This collection was not found.",
      );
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
        "Type the collection name to confirm.",
        { confirmation: ["This does not match the collection name."] },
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
        "The collection or the Theme changed while deleting, so nothing was deleted. Check the collection and try again.",
      );
    }
    return { key: entry.key };
  },
};
