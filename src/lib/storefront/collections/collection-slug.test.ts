import { describe, expect, it } from "vitest";

import {
  COLLECTION_SLUG_MAX_BYTES,
  collectionSlugKey,
  collectionSlugSchema,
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
  ])("refuses %j as %s", (input, reason) => {
    expect(normalizeCollectionSlug(input)).toEqual({ ok: false, reason });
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

describe("collectionSlugSchema", () => {
  it("answers the NFC slug", () => {
    expect(collectionSlugSchema.parse("cafe\u0301")).toBe("caf\u00e9");
  });

  it("refuses with the reason as the message", () => {
    const result = collectionSlugSchema.safeParse("a b");
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain("letters, numbers");
  });
});
