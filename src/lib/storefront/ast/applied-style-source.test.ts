// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseAstroTemplate } from "@/lib/storefront/source-language/astro-parser-client";
import { projectAstroTemplate } from "@/lib/storefront/source-language/astro-source-language";
import {
  startCoreAstroParser,
  type CoreAstroParser,
} from "@/lib/test-utils/local-astro-parser";

import type { AppliedStyleRule } from "../editor/style-cascade";
import {
  appliedStyleSources,
  decidingStyleValue,
  removeAppliedDeclaration,
} from "./applied-style-source";
import { readAstroElements } from "./astro-element-source";

let parser: CoreAstroParser;
beforeAll(async () => {
  parser = await startCoreAstroParser();
}, 60_000);
afterAll(async () => {
  await parser?.dispose();
});

async function read(source: string) {
  const parsed = await parseAstroTemplate(parser.bound, source);
  if (parsed.status !== "confirmed") throw new Error(JSON.stringify(parsed));
  const projection = projectAstroTemplate(source, parsed.result);
  if (!projection.ok) throw new Error(projection.detail);
  return readAstroElements(projection);
}

const PAGE = "src/pages/index.astro";
const INLINE = `/workspace/${PAGE}?astro&type=style&index=0&lang.css`;

const rule = (
  selector: string,
  css: Record<string, string>,
  more: Partial<AppliedStyleRule> = {},
): AppliedStyleRule => ({
  source: INLINE,
  selectors: [selector],
  media: null,
  active: true,
  layer: null,
  declarations: Object.entries(css).map(([property, value]) => ({
    property,
    value,
    important: false,
  })),
  ...more,
});

async function target(
  source: string,
  rules: AppliedStyleRule[],
  others: { path: string; content: string }[] = [],
) {
  const elements = await read(source);
  return {
    source,
    elements,
    key: elements.find((entry) => entry.tag === "h1")!.key,
    path: PAGE,
    files: [{ path: PAGE, content: source }, ...others],
    report: { width: 1440, rules },
  };
}

const SOURCE = `<div class="hero">
  <h1 class="title">Hi</h1>
</div>
<style>
  .title { color: red; margin-top: 4px; }
  .hero h1 { color: blue; }
</style>
`;

describe("where an element's styles are written", () => {
  it("names each rule's place, and what goes over it", async () => {
    const styles = appliedStyleSources(
      await target(
        SOURCE,
        [
          rule(
            "h1",
            { color: "green" },
            {
              source: "http://localhost:4321/src/styles/site.css",
            },
          ),
          rule("h1", { display: "block" }, { source: null }),
          rule(".title[data-astro-cid-a]", {
            color: "red",
            "margin-top": "4px",
          }),
          rule(".hero[data-astro-cid-a] h1[data-astro-cid-a]", {
            color: "blue",
          }),
          rule("h1", { color: "pink" }, { active: false }),
        ],
        [{ path: "src/styles/site.css", content: "\n  h1 { color: green }" }],
      ),
    );
    expect(
      styles.map(({ selector, own, path, line, column, declarations }) => ({
        at: [selector, own, path, line, column],
        says: declarations.map((entry) => [
          entry.property,
          entry.overriddenBy,
          entry.removable,
        ]),
      })),
    ).toEqual([
      {
        at: [".hero h1", false, PAGE, 6, 3],
        // In the way of the element's own.
        says: [["color", null, true]],
      },
      {
        at: [".title", true, PAGE, 5, 3],
        says: [
          ["color", ".hero h1", true],
          ["margin-top", null, true],
        ],
      },
      { at: ["h1", false, null, null, null], says: [["display", null, false]] },
      {
        at: ["h1", false, "src/styles/site.css", 2, 3],
        says: [["color", ".hero h1", false]],
      },
    ]);
  });

  it("leaves Tailwind's own rules out, and says what is over a utility", async () => {
    const source = SOURCE.replace(`"title"`, `"text-red-500 md:p-2"`);
    const styles = appliedStyleSources(
      await target(source, [
        rule(".text-red-500", { color: "red" }, { layer: 3, source: "/x.css" }),
        rule(".hero[data-astro-cid-a] h1[data-astro-cid-a]", { color: "blue" }),
      ]),
      true,
    );
    expect(styles.map((style) => style.selector)).toEqual([".hero h1"]);
    expect(styles[0]!.declarations[0]).toMatchObject({
      overriddenBy: null,
      removable: true,
    });
  });

  it("finds a phone rule the browser words another way", async () => {
    const source = `<h1 class="title">Hi</h1>
<style>
  .title { margin-top: 80px; }
  @media (max-width: 760px) {
    .title { margin-top: 16px; }
  }
</style>
`;
    const styles = appliedStyleSources(
      await target(source, [
        rule(".title", { "margin-top": "80px" }),
        rule(".title", { "margin-top": "16px" }, { media: "(width <= 760px)" }),
      ]),
    );
    expect(styles[0]).toMatchObject({
      line: 5,
      declarations: [{ value: "16px", overriddenBy: null, removable: true }],
    });
    expect(styles[1]).toMatchObject({
      line: 3,
      declarations: [{ overriddenBy: ".title (width <= 760px)" }],
    });
  });

  it("does not take a class the site's own CSS says for a utility", async () => {
    // Removing the stronger one would change every page the layout is on.
    const layout = {
      path: "src/layouts/Page.astro",
      content: `<slot />
<style is:global>
  .title { margin: 0; }
  .hero .title { margin-top: 5vh; }
</style>
`,
    };
    const source = `/workspace/${layout.path}?astro&type=style&index=0&lang.css`;
    const styles = appliedStyleSources(
      await target(
        `<div class="hero"><h1 class="title">Hi</h1></div>\n`,
        [
          rule(".title", { margin: "0px" }, { source }),
          rule(".hero .title", { "margin-top": "5vh" }, { source }),
        ],
        [layout],
      ),
    );
    expect(
      styles.map((style) => [style.selector, style.declarations[0]!.removable]),
    ).toEqual([
      [".hero .title", false],
      [".title", false],
    ]);
  });
});

describe("what decides a style now", () => {
  it("is the strongest rule's value, and nothing where a shorthand says it", async () => {
    const styles = appliedStyleSources(
      await target(SOURCE, [
        rule("h1", { margin: "0px", "max-width": "none" }),
        rule(".hero h1", { "max-width": "30em", "margin-top": "5vh" }),
      ]),
    );
    expect(decidingStyleValue(styles, "max-width")).toBe("30em");
    expect(decidingStyleValue(styles, "margin-top")).toBe("5vh");
    expect(decidingStyleValue(styles, "margin-left")).toBe("");
    expect(decidingStyleValue(styles, "width")).toBeUndefined();
  });
});

describe("taking a declaration out", () => {
  it("of the page's own file, and goes on with its elements", async () => {
    const source = `<style>\n  .title { color: red; }\n  h1 {\n    margin: 0;\n    color: blue;\n  }\n</style>\n<h1 class="title">Hi</h1>\n`;
    const own = rule(".title[data-astro-cid-a]", { color: "red" });
    const other = rule("h1[data-astro-cid-a]", {
      margin: "0px",
      color: "blue",
    });
    const before = await target(source, [other, own]);
    const removal = removeAppliedDeclaration(before, own, "color")!;
    expect(removal).toMatchObject({
      path: PAGE,
      after: source.replace("  .title { color: red; }\n", ""),
      view: { key: "7:1" },
    });
    expect(removal.view!.elements).toEqual(await read(removal.after));
    expect(removeAppliedDeclaration(before, other, "color")!.after).toBe(
      source.replace("    color: blue;\n", ""),
    );
  });

  it("of another file, in its stylesheet or a part's own style", async () => {
    const part = `<p>x</p>\n<style is:global>\n  h1 { color: blue; margin-top: 1px }\n</style>\n`;
    const files = [
      { path: "src/components/Part.astro", content: part },
      { path: "src/site.css", content: "h1 { margin: 1px }" },
    ];
    const inPart = rule(
      "h1",
      { color: "blue" },
      {
        source: "/workspace/src/components/Part.astro?astro&type=style&index=0",
      },
    );
    const inSheet = rule(
      "h1",
      { "margin-top": "1px" },
      {
        source: "/workspace/src/site.css",
      },
    );
    const before = await target("<h1>Hi</h1>", [inPart, inSheet], files);
    expect(removeAppliedDeclaration(before, inPart, "color")).toMatchObject({
      path: "src/components/Part.astro",
      after: part.replace(" color: blue;", ""),
      view: null,
    });
    expect(
      removeAppliedDeclaration(before, inSheet, "margin-top"),
    ).toMatchObject({ path: "src/site.css", after: "" });
  });

  it("not where the rule is in the file twice, or no longer in it", async () => {
    const twice = rule("h1", { color: "red" });
    const source = `<h1>Hi</h1>\n<style>\n  h1 { color: red }\n  h1 { color: blue }\n</style>\n`;
    const before = await target(source, [twice]);
    expect(removeAppliedDeclaration(before, twice, "color")).toBeNull();
    expect(
      removeAppliedDeclaration(before, rule("h2", { color: "red" }), "color"),
    ).toBeNull();
  });
});
