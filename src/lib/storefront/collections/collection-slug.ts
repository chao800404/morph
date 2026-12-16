import { z } from "zod";

/**
 * The slug of a collection item (collections v1 design, B3).
 *
 * Its own rule, not the Page `handleSchema`: a Page handle is ASCII only and
 * `slugify` strips Chinese. An item slug is one path segment in any script.
 *
 * - NFC first, so the same text typed two ways is one slug.
 * - Unicode letters, numbers and combining marks, and `-`. Marks are allowed
 *   because some scripts still need them after NFC.
 * - 1 to 255 bytes of UTF-8, the limit of one file name: counted in bytes,
 *   not characters, because the output is a file.
 * - Everything else is refused, which covers whitespace, `.`, `/`, `\`, `%`
 *   and control characters without listing them.
 */
export const COLLECTION_SLUG_MAX_BYTES = 255;

const SLUG_CHARACTERS = /^[\p{L}\p{N}\p{M}-]+$/u;

export type CollectionSlugRefusal = "empty" | "characters" | "too-long";

export const COLLECTION_SLUG_REFUSAL_MESSAGES: Readonly<
  Record<CollectionSlugRefusal, string>
> = {
  empty: "Enter a slug.",
  characters:
    "A slug may contain letters, numbers and hyphens only (no spaces, dots, slashes or %).",
  "too-long": `A slug may be at most ${COLLECTION_SLUG_MAX_BYTES} bytes long.`,
};

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/**
 * What uniqueness compares: the NFC slug case-folded, then NFC again.
 *
 * JavaScript has no case-fold call. Upper then lower reaches the same result
 * for what matters here: `É`/`é`, full-width letters, `ß`/`SS`, and the
 * final sigma all meet. Two slugs that differ only by case would otherwise
 * be two items writing one output file on a case-insensitive file system.
 */
export function collectionSlugKey(slug: string): string {
  return slug
    .normalize("NFC")
    .toUpperCase()
    .toLowerCase()
    .normalize("NFC");
}

export type NormalizedCollectionSlug = Readonly<{
  /** As the author wrote it, NFC. */
  slug: string;
  slugKey: string;
}>;

export function normalizeCollectionSlug(
  input: string,
):
  | ({ ok: true } & NormalizedCollectionSlug)
  | { ok: false; reason: CollectionSlugRefusal } {
  const slug = input.normalize("NFC");
  if (slug.length === 0) return { ok: false, reason: "empty" };
  if (!SLUG_CHARACTERS.test(slug)) return { ok: false, reason: "characters" };
  if (utf8ByteLength(slug) > COLLECTION_SLUG_MAX_BYTES) {
    return { ok: false, reason: "too-long" };
  }
  return { ok: true, slug, slugKey: collectionSlugKey(slug) };
}

/** A slug as input: refused with its reason, answered NFC. */
export const collectionSlugSchema = z.string().transform((value, context) => {
  const result = normalizeCollectionSlug(value);
  if (result.ok) return result.slug;
  context.addIssue({
    code: "custom",
    message: COLLECTION_SLUG_REFUSAL_MESSAGES[result.reason],
  });
  return z.NEVER;
});
