// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  addCssRule,
  cssPropertiesMeet,
  readCssRules,
  setCssDeclaration,
} from "./css-rule-source";

const CSS = `
  /* the page's own */
  .title { font-size: 20px; color: red !important }
  .hero h1,
  .hero h2 {
    margin: 0 auto;
    margin-top: 8px;
  }
  @media (max-width: 760px) {
    .title { font-size: 14px; }
  }
  @supports (display: grid) { .title { color: blue; } }
  @keyframes spin { from { color: red; } }
`;

describe("reading a stylesheet's rules", () => {
  it("names each rule, what it stands in and what it says", () => {
    const rules = readCssRules(CSS)!;
    expect(
      rules.map((rule) => [rule.selector, rule.media, rule.conditional]),
    ).toEqual([
      [".title", null, false],
      [".hero h1, .hero h2", null, false],
      [".title", "(max-width: 760px)", false],
      [".title", null, true],
    ]);
    expect(
      rules[0]!.declarations.map(({ property, value, important }) => [
        property,
        value,
        important,
      ]),
    ).toEqual([
      ["font-size", "20px", false],
      ["color", "red", true],
    ]);
  });

  it("reads nothing it cannot read whole", () => {
    expect(readCssRules(".a { color: red; } .b { colo")).toBeNull();
    expect(readCssRules(".a { color red; }")).toBeNull();
    expect(
      readCssRules("$gap: 4px;\n.a { @include x; .b { color: red } }"),
    ).toBeNull();
  });
});

describe("changing one declaration", () => {
  it("replaces the value and nothing else", () => {
    expect(setCssDeclaration(CSS, 0, "font-size", "24px")).toBe(
      CSS.replace("font-size: 20px", "font-size: 24px"),
    );
    expect(setCssDeclaration(CSS, 0, "color", "green")).toBe(
      CSS.replace("color: red !", "color: green !"),
    );
  });

  it("adds one the way the rule is written", () => {
    expect(setCssDeclaration(CSS, 0, "text-align", "center")).toBe(
      CSS.replace("!important }", "!important; text-align: center; }"),
    );
    expect(setCssDeclaration(CSS, 1, "color", "blue")).toBe(
      CSS.replace(
        "    margin-top: 8px;\n",
        "    margin-top: 8px;\n    color: blue;\n",
      ),
    );
    expect(setCssDeclaration(".a {}", 0, "color", "blue")).toBe(
      ".a { color: blue; }",
    );
  });

  it("keeps one word of a property a rule says twice", () => {
    // A longhand after its shorthand is what counts, so both go.
    expect(setCssDeclaration(CSS, 1, "margin", "4px")).toBe(
      CSS.replace(
        "    margin: 0 auto;\n    margin-top: 8px;\n",
        "    margin: 4px;\n",
      ),
    );
    expect(
      setCssDeclaration(
        ".a { margin-top: 1px; margin: 0; }",
        0,
        "margin-top",
        "9px",
      ),
    ).toBe(".a { margin: 0; margin-top: 9px; }");
  });

  it("takes one out, and the rule it leaves empty", () => {
    expect(setCssDeclaration(CSS, 1, "margin-top", null)).toBe(
      CSS.replace("    margin-top: 8px;\n", ""),
    );
    expect(
      setCssDeclaration(
        "a { b: c }\n.x {\n  color: red;\n}\n",
        1,
        "color",
        null,
      ),
    ).toBe("a { b: c }\n");
  });

  it("takes the media query out with its last rule, not with a comment", () => {
    const phone = (inside: string) =>
      `a { b: c }\n@media (max-width: 760px) {\n  .x {\n    color: red;\n  }\n${inside}}\n`;
    expect(setCssDeclaration(phone(""), 1, "color", null)).toBe("a { b: c }\n");
    expect(
      setCssDeclaration(`/* an @media rule */\n${phone("")}`, 1, "color", null),
    ).toBe("/* an @media rule */\na { b: c }\n");
    expect(setCssDeclaration(phone("  /* phones */\n"), 1, "color", null)).toBe(
      "a { b: c }\n@media (max-width: 760px) {\n  /* phones */\n}\n",
    );
    expect(
      setCssDeclaration(phone("  .y {\n    d: e;\n  }\n"), 1, "color", null),
    ).toBe(
      "a { b: c }\n@media (max-width: 760px) {\n  .y {\n    d: e;\n  }\n}\n",
    );
  });
});

describe("adding a rule", () => {
  const rule = {
    selector: ".about-heading",
    media: null,
    declarations: [{ property: "text-align", value: "center" }],
  };

  it("at the end, indented as the sheet is", () => {
    const next = addCssRule("\n  h1 {\n    color: red;\n  }\n", rule, null);
    expect(next).toBe(
      "\n  h1 {\n    color: red;\n  }\n  .about-heading {\n    text-align: center;\n  }\n",
    );
    expect(addCssRule("", rule, null)).toBe(
      "\n.about-heading {\n  text-align: center;\n}\n",
    );
  });

  it("before a narrower one, so that one still counts", () => {
    const next = addCssRule(CSS, rule, 2)!;
    expect(readCssRules(next)!.map((entry) => entry.selector)).toEqual([
      ".title",
      ".hero h1, .hero h2",
      ".about-heading",
      ".title",
      ".title",
    ]);
    expect(next).toContain(
      "  .about-heading {\n    text-align: center;\n  }\n  @media",
    );
  });

  it("for some widths only", () => {
    expect(
      addCssRule("a { b: c }", { ...rule, media: "(max-width: 767px)" }, null),
    ).toBe(
      "a { b: c }\n@media (max-width: 767px) {\n  .about-heading {\n    text-align: center;\n  }\n}\n",
    );
  });
});

it("knows which declarations decide part of each other", () => {
  expect(cssPropertiesMeet("margin", "margin-top")).toBe(true);
  expect(cssPropertiesMeet("line-height", "font")).toBe(true);
  expect(cssPropertiesMeet("border-top", "border-color")).toBe(true);
  expect(cssPropertiesMeet("margin", "padding")).toBe(false);
  expect(cssPropertiesMeet("font-size", "font-weight")).toBe(false);
});
