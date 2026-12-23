import { describe, expect, it } from "vitest";

import {
  COLLECTION_SLUG_MAX_BYTES,
  COLLECTION_SLUG_REFUSAL_MESSAGES,
  collectionSlugKey,
  normalizeCollectionSlug,
  utf8ByteLength,
} from "./collection-slug";

describe("normalizeCollectionSlug", () => {
  it("keeps a Chinese slug and answers it NFC", () => {
    expect(normalizeCollectionSlug("案例二")).toEqual({
      ok: true,
      slug: "案例二",
      slugKey: "案例二",
    });
  });

  it("makes a decomposed and a composed spelling one slug", () => {
    const decomposed = "cafe\u0301";
    const composed = "caf\u00e9";
    expect(decomposed).not.toBe(composed);
    const a = normalizeCollectionSlug(decomposed);
    const b = normalizeCollectionSlug(composed);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ ok: true, slug: composed });
  });

  it("keeps a combining mark NFC cannot compose", () => {
    // Devanagari: the vowel sign is a mark with no composed form.
    const result = normalizeCollectionSlug("कि");
    expect(result).toMatchObject({ ok: true, slug: "कि" });
  });

  it("keeps the author's case in the slug and folds it in the key", () => {
    expect(normalizeCollectionSlug("Case-A")).toEqual({
      ok: true,
      slug: "Case-A",
      slugKey: "case-a",
    });
  });

  it.each([
    ["", "empty"],
    ["a b", "characters"],
    ["a.b", "characters"],
    ["a/b", "characters"],
    ["a\\b", "characters"],
    ["a%20b", "characters"],
    ["a\u0000b", "characters"],
    ["a\tb", "characters"],
    ["a_b", "characters"],
    // Code points that draw nothing: two slugs would look the same and be
    // two items. Some of them are marks or letters by category.
    ["a\u034Fb", "characters"], // combining grapheme joiner (a mark)
    ["a\uFE0F", "characters"], // variation selector 16 (a mark)
    ["a\uFE00b", "characters"], // variation selector 1 (a mark)
    ["\u3164", "characters"], // Hangul filler (a letter)
    ["a\u3164b", "characters"],
    ["a\u115Fb", "characters"], // Hangul choseong filler (a letter)
    ["a\u200Db", "characters"], // zero width joiner
    ["a\u00ADb", "characters"], // soft hyphen
    ["a\u{E0100}", "characters"], // variation selector 17 (a mark)
    // Nothing to read: hyphens or marks alone.
    ["-", "no-letter"],
    ["---", "no-letter"],
    ["\u0301", "no-letter"],
    ["-\u0301-", "no-letter"],
  ])("refuses %j as %s", (input, reason) => {
    expect(normalizeCollectionSlug(input)).toEqual({ ok: false, reason });
  });

  it("accepts a slug with one letter or one number among hyphens", () => {
    expect(normalizeCollectionSlug("-a-")).toMatchObject({ ok: true });
    expect(normalizeCollectionSlug("--7")).toMatchObject({ ok: true });
    expect(normalizeCollectionSlug("２０２６")).toMatchObject({ ok: true });
  });

  it("counts the limit in UTF-8 bytes, not characters", () => {
    // One CJK character is three bytes: 85 fit, 86 do not.
    const fits = "案".repeat(85);
    expect(utf8ByteLength(fits)).toBe(COLLECTION_SLUG_MAX_BYTES);
    expect(normalizeCollectionSlug(fits)).toMatchObject({ ok: true });
    expect(normalizeCollectionSlug(`${fits}案`)).toEqual({
      ok: false,
      reason: "too-long",
    });
    // 255 ASCII characters are 255 bytes and fit; the same count of CJK
    // characters does not.
    expect(normalizeCollectionSlug("a".repeat(255))).toMatchObject({
      ok: true,
    });
    expect(normalizeCollectionSlug("a".repeat(256))).toMatchObject({
      ok: false,
    });
  });
});

describe("collectionSlugKey", () => {
  it.each([
    ["É", "é"],
    ["Ａ", "ａ"],
    ["STRASSE", "straße"],
    ["οδοσ", "οδος"],
    ["Cafe\u0301", "caf\u00e9"],
  ])("folds %j and %j to one key", (left, right) => {
    expect(collectionSlugKey(left)).toBe(collectionSlugKey(right));
  });

  it("does not fold a full-width letter into its ASCII letter", () => {
    expect(collectionSlugKey("ａ")).not.toBe(collectionSlugKey("a"));
  });
});

// Container runtime code (collection-projection.ts) imports this module and
// the Theme workspace has no zod, so the module stays dependency-free.
describe("COLLECTION_SLUG_REFUSAL_MESSAGES", () => {
  it("names the reason a slug was refused", () => {
    const result = normalizeCollectionSlug("a b");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(COLLECTION_SLUG_REFUSAL_MESSAGES[result.reason]).toContain(
      "letters, digits and hyphens",
    );
  });
});
