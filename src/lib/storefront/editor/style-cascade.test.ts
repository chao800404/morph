// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  mediaWidthRange,
  outranks,
  selectorSpecificity,
  styleContenders,
  withoutAstroScope,
  type AppliedStyleRule,
} from "./style-cascade";

const rule = (
  selectors: string | string[],
  declarations: Record<string, string>,
  more: Partial<AppliedStyleRule> = {},
): AppliedStyleRule => ({
  source: "/src/pages/index.astro",
  selectors: [selectors].flat(),
  media: null,
  active: true,
  layer: null,
  declarations: Object.entries(declarations).map(([property, value]) => ({
    property,
    value: value.replace(" !important", ""),
    important: value.endsWith(" !important"),
  })),
  ...more,
});
const winner = (rules: AppliedStyleRule[], property = "color") =>
  styleContenders({ width: 1440, rules }, property)[0]?.selector;

describe("the rule that decides a property", () => {
  it("weighs a selector as a browser does", () => {
    for (const [selector, expected] of [
      ["h1", [0, 0, 1]],
      ["*", [0, 0, 0]],
      ["#a .b[c]:first-child::before", [1, 3, 1]],
      [":where(.a #b) h1", [0, 0, 1]],
      [":is(.a, #b) h1", [1, 0, 1]],
      [".a:not(.b.c)", [0, 3, 0]],
      ["li:nth-child(2n of .x)", [0, 2, 1]],
      [".hero[data-astro-cid-x1] h1[data-astro-cid-x1]", [0, 3, 1]],
    ] as const) {
      expect(selectorSpecificity(selector), selector).toEqual(expected);
    }
    expect(selectorSpecificity("h1 {")).toBeNull();
  });

  it("is the strongest, then the last", () => {
    expect(
      winner([rule(".a h1", { color: "red" }), rule(".b", { color: "x" })]),
    ).toBe(".a h1");
    expect(
      winner([rule(".a", { color: "red" }), rule(".b", { color: "x" })]),
    ).toBe(".b");
    expect(
      winner([
        rule(".a", { color: "red !important" }),
        rule("#b", { color: "x" }),
      ]),
    ).toBe(".a");
  });

  it("is one in no layer before a utility in one", () => {
    const utility = rule(".text-left", { "text-align": "left" }, { layer: 3 });
    const own = rule("h1", { "text-align": "center" });
    expect(winner([own, utility], "text-align")).toBe("h1");
    expect(
      winner([
        rule("h1", { color: "a !important" }),
        rule(".b", { color: "b !important" }, { layer: 0 }),
      ]),
    ).toBe(".b");
    const [, second] = styleContenders(
      { width: 1440, rules: [own, utility] },
      "text-align",
    );
    expect(outranks([0, 0, 1], second!)).toBe(true);
  });

  it("counts a shorthand, and not a rule for the pointer or another width", () => {
    expect(
      winner(
        [rule(".a", { margin: "0" }), rule("h1", { color: "x" })],
        "margin-top",
      ),
    ).toBe(".a");
    expect(
      winner([
        rule("h1", { color: "x" }),
        rule("h1:hover", { color: "y" }),
        rule("#a", { color: "z" }, { active: false }),
      ]),
    ).toBe("h1");
  });
});

it("reads the widths a condition is for", () => {
  expect(mediaWidthRange(null)).toEqual({ min: 0, max: Infinity });
  expect(mediaWidthRange("(max-width: 760px)")).toEqual({ min: 0, max: 760 });
  expect(
    mediaWidthRange("screen and (min-width: 48em) and (max-width:1023px)"),
  ).toEqual({ min: 768, max: 1023 });
  expect(mediaWidthRange("(width < 768px)")).toEqual({ min: 0, max: 767 });
  expect(mediaWidthRange("(width >= 64rem)")).toEqual({
    min: 1024,
    max: Infinity,
  });
  expect(mediaWidthRange("(prefers-reduced-motion: reduce)")).toBeNull();
});

it("gives back a scoped selector as it was written", () => {
  expect(
    withoutAstroScope(
      ".hero[data-astro-cid-j7pv25f6] h1[data-astro-cid-j7pv25f6]",
    ),
  ).toBe(".hero h1");
  expect(withoutAstroScope(".hero:where(.astro-j7pv25f6) > h1")).toBe(
    ".hero > h1",
  );
});
