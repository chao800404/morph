import { describe, expect, it } from "vitest";

import { describeAssetUsage } from "./asset-usage";

const NONE = {
  productCount: 0,
  variantCount: 0,
  productTitles: [],
  variantTitles: [],
  drafts: [],
};

describe("what deleting assets in use would do", () => {
  it("is nothing to confirm when nothing uses them", () => {
    expect(describeAssetUsage(NONE)).toBeNull();
  });

  it("names the products and variants that lose their media", () => {
    expect(
      describeAssetUsage({
        ...NONE,
        productCount: 1,
        variantCount: 2,
        productTitles: ["Lamp"],
        variantTitles: ["Lamp / Red", "Lamp / Blue"],
      }),
    ).toBe(
      "Deleting this selection will remove its media from 1 product and 2 variants. Affected records include: Lamp, Lamp / Red, Lamp / Blue. The products and variants themselves will not be deleted.",
    );
  });

  it("names the drafts that would be left with a missing file", () => {
    expect(describeAssetUsage({ ...NONE, drafts: ["Home", "cases/a"] })).toBe(
      "The storefront content of Home and cases/a uses it, and would show a missing file until you choose another.",
    );
    expect(
      describeAssetUsage({
        ...NONE,
        drafts: ["1", "2", "3", "4", "5", "6", "7"],
      }),
    ).toBe(
      "The storefront content of 1, 2, 3, 4, 5 and 2 more uses it, and would show a missing file until you choose another.",
    );
  });

  it("says both when both do", () => {
    expect(
      describeAssetUsage({
        ...NONE,
        productCount: 1,
        productTitles: ["Lamp"],
        drafts: ["Home"],
      }),
    ).toMatch(
      /^Deleting this selection .* The storefront content of Home uses/,
    );
  });
});
