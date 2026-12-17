import type { CollectionItemData } from "../dto/storefront-collection.dto";
import type { ThemeContentFieldDefinition } from "../theme-content-capabilities";

/** A field cleared in a form: nothing, or text with nothing in it. */
const isBlank = (value: unknown) =>
  value === undefined || value === null || value === "";

export const sameCollectionFieldValue = (a: unknown, b: unknown) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The values a save of one collection item sends: only the fields the
 * author changed against `loaded`, a cleared one as `null`. What is not sent
 * is kept as stored, and is not judged again by a declaration whose limits
 * moved since. A repeated field is never sent: no form edits one yet.
 *
 * One rule for the admin's item form and Design's entry panel.
 */
export function changedCollectionFields(
  fields: Readonly<Record<string, ThemeContentFieldDefinition>>,
  loaded: CollectionItemData,
  values: Readonly<Record<string, unknown>>,
): CollectionItemData {
  const data: CollectionItemData = {};
  for (const [key, definition] of Object.entries(fields)) {
    if (definition.type === "array") continue;
    const next = values[key];
    const stored = loaded[key];
    if (isBlank(next)) {
      if (!isBlank(stored)) data[key] = null;
    } else if (!sameCollectionFieldValue(next, stored)) {
      data[key] = next as CollectionItemData[string];
    }
  }
  return data;
}
