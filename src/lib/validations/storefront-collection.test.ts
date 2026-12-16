import { describe, expect, it } from "vitest";

import {
  createCollectionItemInputSchema,
  MAX_COLLECTION_ITEM_DATA_BYTES,
} from "./storefront-collection";

const parse = (data: Record<string, unknown>) =>
  createCollectionItemInputSchema.safeParse({
    collection: "cases",
    slug: "a",
    data,
  });

describe("the size of an item's data", () => {
  it("is counted in UTF-8 bytes, not in UTF-16 units", () => {
    // One CJK character is one UTF-16 unit and three bytes.
    const units = Math.floor(MAX_COLLECTION_ITEM_DATA_BYTES / 2);
    const text = "案".repeat(units);
    expect(JSON.stringify({ text }).length).toBeLessThan(
      MAX_COLLECTION_ITEM_DATA_BYTES,
    );
    expect(parse({ text }).success).toBe(false);
  });

  it("accepts data up to the limit and refuses one byte more", () => {
    const overhead = new TextEncoder().encode(
      JSON.stringify({ text: "" }),
    ).length;
    const fits = "a".repeat(MAX_COLLECTION_ITEM_DATA_BYTES - overhead);
    expect(parse({ text: fits }).success).toBe(true);
    expect(parse({ text: `${fits}a` }).success).toBe(false);
  });
});
