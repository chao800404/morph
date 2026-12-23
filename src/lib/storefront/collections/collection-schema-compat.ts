import type {
  ThemeContentFieldDefinition,
  ThemeScalarContentFieldDefinition,
} from "@/lib/storefront/theme-content-capabilities";
import type { CollectionDeclaration } from "./collection-declaration";

/**
 * Whether a collection's declaration may replace the one Morph last
 * accepted for it (collections v1 design, B3).
 *
 * v1 has no migration engine. A change is accepted only when no stored
 * value has to be converted or dropped:
 *
 * | Change | Verdict |
 * |---|---|
 * | a new field; a new row field of a list | accepted |
 * | `label`, `description`, the collection's `label` and `path` | accepted |
 * | a new `select` option | accepted |
 * | `text` to `textarea` and back | accepted (both are strings) |
 * | limits (`min`/`max`/`step`, `maxLength`, row counts, media sources) | accepted; stored values are not checked again until that field is next written |
 * | a field removed; a `select` option removed | accepted only when not in use |
 * | any other type change; any other change to a list's rows | refused |
 *
 * A renamed field is a removed one and a new one, so it follows from the
 * table: it passes only when the old name holds no value in use.
 */
export const COLLECTION_SCHEMA_BREAKING = "COLLECTION_SCHEMA_BREAKING";

/**
 * What "in use" is counted over (B3): every item's current draft and
 * current published revision, and the revisions the active release pins.
 * An item in the trash counts until it is purged, because a restore brings
 * its values back. Not all history: a revision is immutable and kept only
 * to be restored, and counting it would make every field that ever held a
 * value unremovable.
 */
export type CollectionSchemaUsage = Readonly<{
  /** How many items hold a value for the field. */
  itemsWithField: (fieldKey: string) => number;
  /** How many items hold exactly this value for the field. */
  itemsWithValue: (fieldKey: string, value: string) => number;
}>;

export type CollectionSchemaProblem = Readonly<{
  fieldKey: string;
  kind:
    | "field-removed-in-use"
    | "option-removed-in-use"
    | "type-changed"
    | "list-rows-changed";
  /** Items affected, where it can be counted. */
  affected?: number;
  message: string;
}>;

export type CollectionSchemaVerdict =
  | Readonly<{
      compatible: true;
      /** False when the two declarations are the same. */
      changed: boolean;
    }>
  | Readonly<{
      compatible: false;
      code: typeof COLLECTION_SCHEMA_BREAKING;
      problems: readonly CollectionSchemaProblem[];
      message: string;
    }>;

const STRING_TYPES = new Set(["text", "textarea"]);

function sameJson(left: unknown, right: unknown): boolean {
  return canonical(left) === canonical(right);
}

/** JSON with object keys sorted, so key order is not a difference. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sameType(
  accepted: ThemeContentFieldDefinition,
  declared: ThemeContentFieldDefinition,
): boolean {
  if (accepted.type === declared.type) return true;
  return STRING_TYPES.has(accepted.type) && STRING_TYPES.has(declared.type);
}

function removedOptions(
  accepted: ThemeContentFieldDefinition,
  declared: ThemeContentFieldDefinition,
): string[] {
  if (accepted.type !== "select" || declared.type !== "select") return [];
  const kept = new Set(declared.options.map((option) => option.value));
  return accepted.options
    .map((option) => option.value)
    .filter((value) => !kept.has(value));
}

/** A row field's own change: only what the table accepts unconditionally. */
function rowFieldAccepted(
  accepted: ThemeScalarContentFieldDefinition,
  declared: ThemeScalarContentFieldDefinition,
): boolean {
  if (!sameType(accepted, declared)) return false;
  return removedOptions(accepted, declared).length === 0;
}

export function judgeCollectionSchemaChange(
  accepted: CollectionDeclaration,
  declared: CollectionDeclaration,
  usage: CollectionSchemaUsage,
): CollectionSchemaVerdict {
  const problems: CollectionSchemaProblem[] = [];

  for (const [fieldKey, before] of Object.entries(accepted.fields)) {
    const after = declared.fields[fieldKey];
    if (!after) {
      const affected = usage.itemsWithField(fieldKey);
      if (affected > 0) {
        problems.push({
          fieldKey,
          kind: "field-removed-in-use",
          affected,
          message: `Field "${fieldKey}" was removed or renamed, but ${affected} items still have a value for it.`,
        });
      }
      continue;
    }
    if (!sameType(before, after)) {
      problems.push({
        fieldKey,
        kind: "type-changed",
        affected: usage.itemsWithField(fieldKey),
        message: `Field "${fieldKey}" changed type from ${before.type} to ${after.type}.`,
      });
      continue;
    }
    for (const value of removedOptions(before, after)) {
      const affected = usage.itemsWithValue(fieldKey, value);
      if (affected > 0) {
        problems.push({
          fieldKey,
          kind: "option-removed-in-use",
          affected,
          message: `Option "${value}" of field "${fieldKey}" was removed, but ${affected} items still use it.`,
        });
      }
    }
    if (before.type === "array" && after.type === "array") {
      const beforeRows = before.fields ?? {};
      const afterRows = after.fields ?? {};
      const changed = Object.entries(beforeRows).find(([rowKey, rowBefore]) => {
        const rowAfter = afterRows[rowKey];
        return !rowAfter || !rowFieldAccepted(rowBefore, rowAfter);
      });
      if (changed) {
        problems.push({
          fieldKey,
          kind: "list-rows-changed",
          affected: usage.itemsWithField(fieldKey),
          message: `The rows of list "${fieldKey}" changed at "${changed[0]}". Only new row fields are accepted.`,
        });
      }
    }
  }

  if (problems.length > 0) {
    return {
      compatible: false,
      code: COLLECTION_SCHEMA_BREAKING,
      problems,
      message: `${COLLECTION_SCHEMA_BREAKING}: ${problems
        .map((problem) => problem.message)
        .join(" ")}`,
    };
  }
  return { compatible: true, changed: !sameJson(accepted, declared) };
}

/** The usage of `revisions`, each one item's field values. */
export function collectionSchemaUsageOf(
  revisions: ReadonlyArray<
    Readonly<{ itemId: string; data: Readonly<Record<string, unknown>> }>
  >,
): CollectionSchemaUsage {
  const count = (holds: (data: Readonly<Record<string, unknown>>) => boolean) =>
    new Set(
      revisions.filter((revision) => holds(revision.data)).map((r) => r.itemId),
    ).size;
  return {
    itemsWithField: (fieldKey) =>
      count((data) => data[fieldKey] !== undefined && data[fieldKey] !== null),
    itemsWithValue: (fieldKey, value) =>
      count((data) => data[fieldKey] === value),
  };
}
