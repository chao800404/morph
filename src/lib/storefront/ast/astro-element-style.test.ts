// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseAstroTemplate } from "@/lib/storefront/source-language/astro-parser-client";
import { projectAstroTemplate } from "@/lib/storefront/source-language/astro-source-language";
import {
  startCoreAstroParser,
  type CoreAstroParser,
} from "@/lib/test-utils/local-astro-parser";

import type {
  AppliedStyleReport,
  AppliedStyleRule,
} from "../editor/style-cascade";
import { readAstroElements, type AstroElement } from "./astro-element-source";
import { editAstroElementStyle, type StyleTier } from "./astro-element-style";
import { readCssRules } from "./css-rule-source";

let parser: CoreAstroParser;
beforeAll(async () => {
  parser = await startCoreAstroParser();
}, 60_000);
afterAll(async () => {
  await parser?.dispose();
});

async function read(source: string): Promise<AstroElement[]> {
  const parsed = await parseAstroTemplate(parser.bound, source);
  if (parsed.status !== "confirmed") throw new Error(JSON.stringify(parsed));
  const projection = projectAstroTemplate(source, parsed.result);
  if (!projection.ok) throw new Error(projection.detail);
  return readAstroElements(projection);
}

const PATH = "src/pages/index.astro";
const page = (body: string, css: string | null = null) =>
  `<main>\n  ${body}\n</main>\n${css === null ? "" : `\n<style>\n${css}\n</style>\n`}`;

/** What the page's browser matches, as Astro scopes the file's own rules. */
function matched(
  width: number,
  rules: readonly (readonly [
    selector: string,
    declarations: Record<string, string>,
    more?: Partial<AppliedStyleRule> & { scoped?: boolean },
  ])[],
): AppliedStyleReport {
  return {
    width,
    rules: rules.map(([selector, declarations, more]) => {
      const { scoped = true, ...rest } = more ?? {};
      return {
        source: `/workspace/${PATH}?astro&type=style&index=0&lang.css`,
        selectors: [
          scoped
            ? selector.replace(/[\w.-]+/g, "$&[data-astro-cid-abc]")
            : selector,
        ],
        media: null,
        active: true,
        layer: null,
        declarations: Object.entries(declarations).map(([property, value]) => ({
          property,
          value: value.replace(" !important", ""),
          important: value.endsWith(" !important"),
        })),
        ...rest,
      };
    }),
  };
}

async function style(
  source: string,
  changes: Record<string, string>,
  options: {
    tag?: string;
    tier?: StyleTier;
    report?: AppliedStyleReport | null;
    files?: { path: string; content: string }[];
  } = {},
) {
  const elements = await read(source);
  const result = editAstroElementStyle({
    source,
    elements,
    key: elements.find((entry) => entry.tag === (options.tag ?? "h1"))!.key,
    path: PATH,
    files: [{ path: PATH, content: source }, ...(options.files ?? [])],
    tier: options.tier ?? "desktop",
    changes,
    report: options.report ?? null,
  });
  if (result.ok) {
    // The view a slider goes on with is what a new parse answers.
    expect(result.elements).toEqual(await read(result.source));
    expect(result.elements.find((entry) => entry.key === result.key)?.tag).toBe(
      options.tag ?? "h1",
    );
    expect(result.source).not.toContain("!important");
  }
  return result;
}
const written = async (...args: Parameters<typeof style>) => {
  const result = await style(...args);
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.source;
};

describe("an element's style as the site's own CSS", () => {
  it("gives the element a class and its rule, in a file with no style", async () => {
    const source = page("<h1>Hi</h1>");
    const first = await written(source, { textAlign: "center" });
    expect(first).toBe(
      `<main>\n  <h1 class="home-heading">Hi</h1>\n</main>\n\n<style>\n  .home-heading {\n    text-align: center;\n  }\n</style>\n`
        .replace(/\n {2}(\.home|\})/g, "\n$1")
        .replace("    text-align", "  text-align"),
    );
    // The next one goes to the same rule.
    const second = await written(first, {
      "text-align": "right",
      "font-size": "20px",
    });
    expect(second).toBe(
      first.replace(
        "text-align: center;\n",
        "text-align: right;\n  font-size: 20px;\n",
      ),
    );
  });

  it("edits the author's rule for a class only this element has", async () => {
    const css = `  h1 { color: red; }\n  .title { font-size: 20px; }`;
    const source = page(
      `<h1 class="big title">Hi</h1><p class="big">x</p>`,
      css,
    );
    expect(await written(source, { "font-size": "24px" })).toBe(
      source.replace("20px", "24px"),
    );
  });

  it("leaves a class others have alone, and names one nothing uses", async () => {
    const source = page(
      `<h1 class="title">Hi</h1><p class="title">x</p>`,
      `  .title { font-size: 20px; }`,
    );
    expect(
      await written(
        source,
        { "font-size": "24px" },
        { files: [{ path: "src/a.css", content: ".home-heading{}" }] },
      ),
    ).toBe(
      source
        .replace(`<h1 class="title">`, `<h1 class="title home-heading-2">`)
        .replace(
          `20px; }\n`,
          `20px; }\n  .home-heading-2 {\n    font-size: 24px;\n  }\n`,
        ),
    );
  });

  it("goes over a stronger rule of the site's by its own selector", async () => {
    const source = page(
      `<div class="hero"><h1>Hi</h1></div>`,
      `  .hero h1 { font-size: 20px; }`,
    );
    const report = matched(1440, [[".hero h1", { "font-size": "20px" }]]);
    const next = await written(source, { "font-size": "24px" }, { report });
    expect(next).toContain(".hero h1.home-heading {\n    font-size: 24px;");
    // Written once, it decides, and is what the next edit changes.
    expect(
      await written(
        next,
        { "font-size": "30px" },
        {
          report: matched(1440, [
            [".hero h1", { "font-size": "20px" }],
            [".hero h1.home-heading", { "font-size": "24px" }],
          ]),
        },
      ),
    ).toBe(next.replace("24px", "30px"));
  });

  it("names a rule of another file as Astro leaves it unscoped", async () => {
    const report = matched(1440, [
      [
        ".site .page h1",
        { color: "red" },
        { scoped: false, source: "/workspace/src/styles/site.css" },
      ],
    ]);
    const next = await written(
      page("<h1>Hi</h1>"),
      { color: "blue" },
      { report },
    );
    // (0,2,1) against a scoped class, (0,2,0).
    expect(next).toContain(":global(.site .page h1.home-heading) {");
    expect(
      await written(
        next,
        { color: "green" },
        {
          report: matched(1440, [
            [
              ".site .page h1",
              { color: "red" },
              { scoped: false, source: "/workspace/src/styles/site.css" },
            ],
            [
              ".site .page h1.home-heading",
              { color: "blue" },
              { scoped: false },
            ],
          ]),
        },
      ),
    ).toBe(next.replace("blue", "green"));
  });

  it("does not go against a rule the site made important", async () => {
    const report = matched(1440, [["h1", { color: "red !important" }]]);
    expect(
      await style(page("<h1>Hi</h1>"), { color: "blue" }, { report }),
    ).toEqual({ ok: false, reason: "important", by: "h1" });
  });
});

describe("a style for some widths", () => {
  const css = `  .title { font-size: 20px; }\n  @media (max-width: 760px) { .title p { color: red; } }`;
  const source = page(`<h1 class="title">Hi</h1>`, css);

  it("is a rule up to the width the site takes for a phone", async () => {
    const phone = await written(
      source,
      { "font-size": "14px" },
      {
        tier: "mobile",
        report: matched(390, [[".title", { "font-size": "20px" }]]),
      },
    );
    expect(phone).toContain(".title { font-size: 20px; }");
    expect(phone).toContain(
      "  @media (max-width: 760px) {\n    .title {\n      font-size: 14px;\n    }\n  }\n",
    );
    // A tablet's stands before the phone's, which goes over it.
    const tablet = await written(
      phone,
      { "font-size": "16px" },
      { tier: "tablet" },
    );
    const rules = readCssRules(
      tablet.slice(tablet.indexOf("<style>") + 7, tablet.indexOf("</style>")),
    )!;
    expect(
      rules
        .filter((rule) => rule.selector === ".title")
        .map((rule) => [rule.media, rule.declarations[0]!.value]),
    ).toEqual([
      [null, "20px"],
      ["(max-width: 1023px)", "16px"],
      ["(max-width: 760px)", "14px"],
    ]);
  });

  it("is up to the usual width where the site takes none", async () => {
    expect(
      await written(page("<h1>Hi</h1>"), { color: "red" }, { tier: "mobile" }),
    ).toContain(
      "@media (max-width: 767px) {\n  .home-heading {\n    color: red;",
    );
  });

  it("leaves the site's own value for a phone", async () => {
    const next = await written(
      page(
        `<h1>Hi</h1>`,
        `  h1 { font-size: 20px; }\n  @media (max-width: 760px) { h1 { font-size: 14px; } }`,
      ),
      { "font-size": "24px", color: "red" },
      {
        report: matched(1440, [
          ["h1", { "font-size": "20px" }],
          [
            "h1",
            { "font-size": "14px" },
            { media: "(max-width: 760px)", active: false },
          ],
        ]),
      },
    );
    expect(next).toContain(
      "@media (min-width: 761px) {\n    .home-heading {\n      font-size: 24px;\n    }\n  }",
    );
    expect(next).toContain("  .home-heading {\n    color: red;\n  }");
  });
});

describe("the element's own attributes", () => {
  it("lose from `style` what the rule now says", async () => {
    const next = await written(
      page(`<h1 style="color: red; margin-top: 4px; padding: 0">Hi</h1>`),
      { margin: "8px" },
    );
    expect(next).toContain(
      `<h1 class="home-heading" style="color: red; padding: 0">`,
    );
    expect(next).toContain("margin: 8px;");
  });

  it("give the rule what `style` said besides the change", async () => {
    const source = page(`<h1 style="font-size: 20px; margin: 4px">Hi</h1>`);
    const next = await written(
      source,
      { "font-size": "14px", "margin-top": "9px" },
      { tier: "mobile" },
    );
    expect(next).toContain(`<h1 class="home-heading">`);
    expect(next).toContain(
      ".home-heading {\n  font-size: 20px;\n  margin: 4px;\n}",
    );
    expect(next).toContain(
      "  .home-heading {\n    font-size: 14px;\n    margin-top: 9px;\n  }",
    );
  });

  it("are not given a class where code gives them", async () => {
    expect(
      await style(page(`<h1 class={big}>Hi</h1>`), { color: "red" }),
    ).toEqual({ ok: false, reason: "dynamic" });
  });

  it("stay as they are when there is nothing to take away", async () => {
    const source = page(`<h1>Hi</h1>`, "  h1 { color: red; }");
    expect(await written(source, { color: "" })).toBe(source);
  });
});

it("takes a property away, and the rule left empty", async () => {
  const source = page(
    `<h1 class="home-heading">Hi</h1>`,
    `  p { a: b; }\n  .home-heading { color: red; }`,
  );
  expect(await written(source, { color: "" })).toBe(
    source.replace("  .home-heading { color: red; }\n", ""),
  );
});

it("writes in no style it cannot read, nor in another language", async () => {
  const broken = page(`<h1 class="t">Hi</h1>`, "  .t { color red; }");
  expect(await style(broken, { color: "red" })).toEqual({
    ok: false,
    reason: "unreadable",
  });
  const sass = page(`<h1>Hi</h1>`, "  $a: 1px;").replace(
    "<style>",
    `<style lang="scss">`,
  );
  const next = await written(sass, { color: "red" });
  expect(
    next.startsWith(
      sass.replace("<h1>", `<h1 class="home-heading">`).trimEnd(),
    ),
  ).toBe(true);
  expect(next).toContain("\n\n<style>\n.home-heading {");
});
