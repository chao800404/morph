// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

import {
  appliedStyleRules,
  readAppliedStyleReport,
} from "./preview-style-rules";

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function page(body: string, ...styles: [css: string, id?: string][]) {
  document.body.innerHTML = body;
  for (const [css, id] of styles) {
    const style = document.createElement("style");
    if (id) style.setAttribute("data-vite-dev-id", id);
    style.textContent = css;
    document.head.appendChild(style);
  }
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("min-width"),
  }));
  return document.querySelector("h1")!;
}

it("reports what matches the element, in the page's order", () => {
  const element = page(
    `<h1 class="t">Hi</h1>`,
    [
      `p, h1.t, .t { color: red; margin: 4px 8px !important; --a: b }
       h2 { color: blue }
       @media (max-width: 760px) { h1 { font-size: 14px } }
       @media (min-width: 761px) { h1 { font-size: 24px } }`,
      "/workspace/src/pages/index.astro?astro&type=style&index=0&lang.css",
    ],
    [`[data-storefront-editor-selected] { outline: none } h1 { --a: 1 }`],
  );
  const report = appliedStyleRules(element);
  const source =
    "/workspace/src/pages/index.astro?astro&type=style&index=0&lang.css";
  expect(report).toEqual({
    width: window.innerWidth,
    rules: [
      {
        source,
        selectors: ["h1.t", ".t"],
        media: null,
        active: true,
        layer: null,
        declarations: [
          { property: "color", value: "red", important: false },
          { property: "margin", value: "4px 8px", important: true },
        ],
      },
      {
        source,
        selectors: ["h1"],
        media: "(max-width: 760px)",
        active: false,
        layer: null,
        declarations: [
          { property: "font-size", value: "14px", important: false },
        ],
      },
      {
        source,
        selectors: ["h1"],
        media: "(min-width: 761px)",
        active: true,
        layer: null,
        declarations: [
          { property: "font-size", value: "24px", important: false },
        ],
      },
    ],
  });
  expect(readAppliedStyleReport(JSON.parse(JSON.stringify(report)))).toEqual(
    report,
  );
});

/** A rule of a kind this DOM does not have, as a browser names it. */
const rule = (kind: string, fields: object) => ({
  [Symbol.toStringTag]: kind,
  ...fields,
});
const style = (
  selectorText: string,
  cssText: string,
  cssRules: object[] = [],
) => rule("CSSStyleRule", { selectorText, style: { cssText }, cssRules });

function sheets(...lists: (object[] | null)[]) {
  const element = page(`<div class="hero"><h1 class="t">Hi</h1></div>`);
  vi.spyOn(document, "styleSheets", "get").mockReturnValue(
    lists.map((cssRules) => ({
      disabled: false,
      href: null,
      ownerNode: null,
      get cssRules() {
        if (!cssRules) throw new Error("SecurityError");
        return cssRules;
      },
    })) as never,
  );
  const report = appliedStyleRules(element);
  vi.restoreAllMocks();
  return report.rules;
}

it("puts layers in their order, whatever order their rules stand in", () => {
  const rules = sheets(null, [
    rule("CSSLayerStatementRule", { nameList: ["base", "site"] }),
    rule("CSSLayerBlockRule", {
      name: "site",
      cssRules: [style("h1", "a: 1")],
    }),
    rule("CSSLayerBlockRule", {
      name: "base",
      cssRules: [
        style("h1", "a: 2"),
        rule("CSSLayerBlockRule", {
          name: "in",
          cssRules: [style("h1", "a: 3")],
        }),
      ],
    }),
    rule("CSSKeyframesRule", { name: "x", cssRules: [style("h1", "a: 0")] }),
    style("h1", "a: 4"),
  ]);
  expect(
    rules.map((entry) => [entry.declarations[0]!.value, entry.layer]),
  ).toEqual([
    ["1", 2],
    ["2", 1],
    ["3", 0],
    ["4", null],
  ]);
});

it("reads a rule inside another as the selector it stands for", () => {
  const rules = sheets([
    style(".hero", "a: 0", [
      style("& h1", "a: 1"),
      style("h1", "a: 2"),
      style("& p", "a: 3"),
      style("& > .t", "", [
        rule("CSSNestedDeclarations", { style: { cssText: "a: 4" } }),
      ]),
    ]),
    rule("CSSContainerRule", {
      conditionText: "(width > 1px)",
      cssRules: [style("h1", "a: 5")],
    }),
  ]);
  expect(rules.map((entry) => [entry.selectors[0], entry.media])).toEqual([
    [":is(.hero) h1", null],
    [":is(.hero) h1", null],
    [":is(.hero) > .t", null],
    ["h1", "@container (width > 1px)"],
  ]);
});

it("keeps a page's report within bounds, and takes no other", () => {
  const rules = sheets(
    Array.from({ length: 200 }, (_, at) => style("h1", `a: ${at}`)),
  );
  expect(rules).toHaveLength(80);
  expect(rules.at(-1)!.declarations[0]!.value).toBe("199");

  const ok = { width: 10, rules };
  expect(readAppliedStyleReport(ok)).toEqual(ok);
  for (const wrong of [
    null,
    { width: "10", rules },
    { width: 10, rules: [...rules, rules[0]] },
    { width: 10, rules: [{ ...rules[0], selectors: ["x".repeat(500)] }] },
    { width: 10, rules: [{ ...rules[0], declarations: [{ property: "a" }] }] },
  ]) {
    expect(readAppliedStyleReport(wrong)).toBeNull();
  }
});
