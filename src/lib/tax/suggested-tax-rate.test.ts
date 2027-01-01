import { expect, it } from "vitest";
import { suggestedTaxRate } from "./suggested-tax-rate";

it("suggests a country's standard rate as a percentage", () => {
  expect(suggestedTaxRate("tw")).toEqual({
    rate: 5,
    name: "VAT",
    byState: false,
  });
  expect(suggestedTaxRate("jp").rate).toBe(10);
});

it("suggests none where the country has no one rate, or is not known", () => {
  expect(suggestedTaxRate("us")).toMatchObject({ rate: null, byState: true });
  expect(suggestedTaxRate("hk").rate).toBeNull();
});

it("follows a known change on its date", () => {
  expect(suggestedTaxRate("sg", Date.parse("2023-06-01")).rate).toBe(8);
  expect(suggestedTaxRate("sg", Date.parse("2022-06-01")).rate).toBe(7);
  expect(suggestedTaxRate("sg", Date.parse("2026-06-01")).rate).toBe(9);
});
