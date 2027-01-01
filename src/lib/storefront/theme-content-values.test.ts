import { describe, expect, it } from "vitest";

import { assertThemeContentFieldValue } from "./theme-content-capabilities";
import { themeContentFieldDefinitionSchema } from "./theme-content-capabilities";
import {
  isColorValue,
  isDateTimeValue,
  isDateValue,
  isRichTextValue,
  richTextWords,
} from "./theme-content-values";

describe("a formatted text", () => {
  it.each([
    "",
    "Plain &amp; simple",
    "<p>One <strong>bold</strong><br>two</p><ul><li><p>a</p></li></ul>",
    '<p><a target="_blank" rel="noopener noreferrer" href="https://a.b/?x=1&amp;y=2">go</a></p>',
    '<a href="/about">About</a>',
  ])("is accepted: %s", (value) => {
    expect(isRichTextValue(value)).toBe(true);
  });

  it.each([
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    '<p onclick="x()">a</p>',
    '<p style="color:red">a</p>',
    '<a href="javascript:alert(1)">a</a>',
    '<a href="java&#115;cript:alert(1)">a</a>',
    '<a href="java&Tab;script:alert(1)">a</a>',
    '<a href="&amp;#106;avascript:x">a</a>',
    "<a href='/x'>a</a>",
    "<a href=/x>a</a>",
    '<a href="/a" href="javascript:x">a</a>',
    "<svg><a>x</a></svg>",
    "<!-- x -->",
    "<p>open",
    "<p><strong>a</p></strong>",
    "a < b",
    "<P>a</P>",
    "<p/>",
    "<p<b>a</p>",
  ])("is refused: %s", (value) => {
    expect(isRichTextValue(value)).toBe(false);
  });

  it("has words", () => {
    expect(richTextWords("<p>One <em>&lt;two&gt;</em></p><p>3</p>")).toBe(
      "One <two> 3",
    );
  });
});

it("reads colours, days and times", () => {
  expect(
    [
      "#fff",
      "#FF0000",
      "#ff000080",
      "rgb(1, 2, 3)",
      "oklch(70% 0.1 200 / 50%)",
    ].every(isColorValue),
  ).toBe(true);
  expect(
    ["red", "#ff", "url(x)", "rgb(var(--x))", "#fff;x:y"].some(isColorValue),
  ).toBe(false);
  expect(isDateValue("2027-02-28")).toBe(true);
  expect(isDateValue("2027-02-30")).toBe(false);
  expect(isDateValue("27-02-03")).toBe(false);
  expect(isDateTimeValue("2027-02-28T09:30")).toBe(true);
  expect(isDateTimeValue("2027-02-28T25:30")).toBe(false);
});

describe("a declared field", () => {
  const check = (definition: unknown, value: unknown) => () =>
    assertThemeContentFieldValue(
      "field",
      themeContentFieldDefinitionSchema.parse(definition),
      value,
    );
  it("holds only what its type may be, or nothing", () => {
    for (const [type, good, bad] of [
      ["color", "#ff0000", "red;"],
      ["date", "2027-01-31", "soon"],
      ["richtext", "<p>a</p>", "<script>"],
    ]) {
      expect(check({ type }, good)).not.toThrow();
      expect(check({ type }, "")).not.toThrow();
      expect(check({ type }, bad)).toThrow();
      expect(check({ type }, 1)).toThrow();
    }
    expect(check({ type: "date" }, "2027-01-31T09:30")).toThrow();
    expect(
      check({ type: "date", time: true }, "2027-01-31T09:30"),
    ).not.toThrow();
    expect(
      check({ type: "richtext", maxLength: 5 }, "<p>abcdef</p>"),
    ).toThrow();
  });

  it("is a slider only between two ends", () => {
    const parse = (definition: unknown) =>
      themeContentFieldDefinitionSchema.safeParse(definition).success;
    expect(parse({ type: "number", display: "slider", min: 0, max: 9 })).toBe(
      true,
    );
    expect(parse({ type: "number", display: "slider", min: 0 })).toBe(false);
    expect(parse({ type: "number", display: "slider", min: 1, max: 1 })).toBe(
      false,
    );
    expect(
      parse({
        type: "select",
        display: "buttons",
        options: [{ label: "Left", value: "left" }],
      }),
    ).toBe(true);
  });
});
