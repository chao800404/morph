// @vitest-environment node
/**
 * The two provenance kinds of collections v1 PR 3 (design §6):
 * `collection-field` and `json-import`, on real `.astro` sources parsed by
 * the real parser Worker and projected by `projectAstroTemplate`, as the B1
 * Astro profile's own tests are.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  startLocalAstroParser,
  type LocalAstroParser,
} from "@morph/astro-parser-worker/testing";
import { parseAstroTemplate } from "@/lib/storefront/source-language/astro-parser-client";
import { projectAstroTemplate } from "@/lib/storefront/source-language/astro-source-language";
import {
  collectionThemeFiles,
  contentConfig,
} from "@/lib/storefront/theme-framework/astro-native-prerender.fixtures";

import {
  analyzeAstroCollectionEntry,
  type CollectionEntryAnalysis,
} from "./collection-entry-provenance";

let parser: LocalAstroParser;
beforeAll(async () => {
  parser = await startLocalAstroParser();
}, 60_000);
afterAll(() => parser?.dispose());

const PAGE = "src/pages/works/[slug].astro";

async function analyze(
  source: string,
  options: {
    routeFile?: string;
    params?: readonly string[];
    extra?: readonly Readonly<{ path: string; content: string }>[];
    config?: string | null;
  } = {},
): Promise<CollectionEntryAnalysis> {
  const routeFile = options.routeFile ?? PAGE;
  const outcome = await parseAstroTemplate(parser.binding, source);
  if (outcome.status !== "confirmed") {
    throw new Error(`parser refused: ${outcome.reason} ${outcome.detail}`);
  }
  const projection = projectAstroTemplate(source, outcome.result);
  if (!projection.ok) {
    throw new Error(`projection refused: ${projection.reason}`);
  }
  const files = [
    ...collectionThemeFiles().filter(
      (file) =>
        file.path !== routeFile &&
        (options.config === undefined || file.path !== "src/content.config.ts"),
    ),
    ...(typeof options.config === "string"
      ? [{ path: "src/content.config.ts", content: options.config }]
      : []),
    ...(options.extra ?? []),
    { path: routeFile, content: source },
  ];
  return analyzeAstroCollectionEntry({
    files,
    routeFile,
    projection,
    params: options.params ?? ["slug"],
  });
}

/** `name=kind:detail` for every use the analysis reports, in source order. */
const summary = (analysis: CollectionEntryAnalysis) =>
  analysis.uses.map((use) => {
    const value = use.value;
    const detail =
      value.kind === "collection-field"
        ? `${value.collection}.${value.field}@${value.param}`
        : value.kind === "json-import"
          ? value.file
          : value.reason;
    return `${use.position}${use.name ? `(${use.name})` : ""}=${value.kind}:${detail}`;
  });

const STATIC_PATHS = `---
import { getCollection } from "astro:content";
export const prerender = true;
export async function getStaticPaths() {
  const cases = await getCollection("cases");
  return cases.map((item) => ({ params: { slug: item.id }, props: { item } }));
}
const { item } = Astro.props;
---
<html><body><h1 data-case>{item.data.title}</h1><p data-year>{item.data.year}</p></body></html>
`;

describe("form (b): getStaticPaths maps the collection and passes the entry as a prop", () => {
  it("the collections fixture page claims its two fields for the entry at `slug`", async () => {
    const analysis = await analyze(STATIC_PATHS);
    expect(analysis.entry).toEqual({ collection: "cases", param: "slug" });
    expect(analysis.fields).toEqual(["title", "year"]);
    expect(summary(analysis)).toEqual([
      "text=collection-field:cases.title@slug",
      "text=collection-field:cases.year@slug",
    ]);
    expect(analysis.jsonFiles).toEqual([]);
  });

  it("an expression-bodied getStaticPaths, a member read of Astro.props, an alias and an attribute", async () => {
    const analysis = await analyze(`---
import { getCollection } from "astro:content";
export const getStaticPaths = async () =>
  (await getCollection("cases")).map((entry) => ({
    params: { slug: entry.id },
    props: { entry },
  }));
const data = Astro.props.entry.data;
---
<img alt={data.title} /><Hero heading={Astro.props.entry.data.title} />
`);
    expect(analysis.entry).toEqual({ collection: "cases", param: "slug" });
    expect(summary(analysis)).toEqual([
      "attribute(alt)=collection-field:cases.title@slug",
      "prop(heading)=collection-field:cases.title@slug",
    ]);
  });

  it("morph.collections.list maps by `slug`", async () => {
    const analysis = await analyze(`---
import { morph } from "@morph/sdk/astro";
export async function getStaticPaths() {
  return (await morph.collections.list("cases")).map((entry) => ({
    params: { slug: entry.slug },
    props: { entry },
  }));
}
const { entry } = Astro.props;
---
<h1>{entry.data.title}</h1>
`);
    expect(analysis.entry).toEqual({ collection: "cases", param: "slug" });
    expect(analysis.fields).toEqual(["title"]);
  });

  it("the Astro collection's name is the Morph collection its loader names", async () => {
    const config = contentConfig(["cases"]).replace(
      "  cases: defineCollection",
      "  works: defineCollection",
    );
    const renamed = STATIC_PATHS.replace(
      'getCollection("cases")',
      'getCollection("works")',
    );
    expect((await analyze(renamed, { config })).entry).toEqual({
      collection: "cases",
      param: "slug",
    });
    // Under the same config, "cases" is no Astro collection at all.
    const analysis = await analyze(STATIC_PATHS, { config });
    expect(analysis.entry).toBeNull();
    expect(analysis.fields).toEqual([]);
    expect(summary(analysis)[0]).toMatch(/^text=unknown:.*not proven/);
  });

  it.each([
    [
      "a filter before the map",
      "return cases.filter((item) => item.data.year > 2000).map((item) => ({ params: { slug: item.id }, props: { item } }));",
    ],
    [
      "a slug that is not the entry's id",
      "return cases.map((item) => ({ params: { slug: item.data.title }, props: { item } }));",
    ],
    [
      "a prop that is a copy of the entry",
      "return cases.map((item) => ({ params: { slug: item.id }, props: { item: { ...item } } }));",
    ],
    [
      "a parameter the route does not have",
      "return cases.map((item) => ({ params: { id: item.id }, props: { item } }));",
    ],
    [
      "two returns",
      "if (cases.length === 0) return [];\n  return cases.map((item) => ({ params: { slug: item.id }, props: { item } }));",
    ],
  ])("%s proves no entry", async (_name, body) => {
    const analysis = await analyze(
      STATIC_PATHS.replace(
        "return cases.map((item) => ({ params: { slug: item.id }, props: { item } }));",
        body,
      ),
    );
    expect(analysis.entry).toBeNull();
    expect(analysis.fields).toEqual([]);
    expect(
      summary(analysis).every((line) => line.startsWith("text=unknown:")),
    ).toBe(true);
    expect(summary(analysis)).toHaveLength(2);
  });
});

describe("form (a): the frontmatter reads the entry by the route parameter", () => {
  it("getEntry with Astro.params", async () => {
    const analysis = await analyze(`---
import { getEntry } from "astro:content";
const entry = await getEntry("cases", Astro.params.slug);
---
<h1>{entry.data.title}</h1>
`);
    expect(analysis.entry).toEqual({ collection: "cases", param: "slug" });
    expect(summary(analysis)).toEqual([
      "text=collection-field:cases.title@slug",
    ]);
  });

  it("a destructured parameter, and morph.collections.get", async () => {
    const analysis = await analyze(`---
import { morph } from "@morph/sdk/astro";
const { slug } = Astro.params;
const entry = await morph.collections.get("cases", slug);
const { title } = entry.data;
---
<h1>{title}</h1><p>{entry.data.year}</p>
`);
    expect(analysis.entry).toEqual({ collection: "cases", param: "slug" });
    expect(analysis.fields).toEqual(["title", "year"]);
  });

  it.each([
    ["a computed collection name", "getEntry(name, Astro.params.slug)"],
    ["a slug that is not a route parameter", 'getEntry("cases", "a")'],
    [
      "a parameter the route does not have",
      'getEntry("cases", Astro.params.id)',
    ],
    [
      "the object form",
      'getEntry({ collection: "cases", id: Astro.params.slug })',
    ],
    ["a call the analysis does not follow", 'load("cases", Astro.params.slug)'],
  ])("%s is unknown, with a reason", async (_name, call) => {
    const analysis = await analyze(`---
import { getEntry } from "astro:content";
import { load } from "../../lib/load";
const name = "cases";
const entry = await ${call};
---
<h1>{entry.data.title}</h1>
`);
    expect(analysis.entry).toBeNull();
    expect(analysis.fields).toEqual([]);
    const [line] = summary(analysis);
    expect(line).toMatch(/^text=unknown:.+/);
  });

  it("a redirect for a missing entry and a read of Astro.url change nothing", async () => {
    const analysis = await analyze(`---
import { getEntry } from "astro:content";
const entry = await getEntry("cases", Astro.params.slug);
if (!entry) return Astro.redirect("/404");
const here = Astro.url.pathname;
---
<h1 data-here={here}>{entry.data.title}</h1>
`);
    expect(analysis.entry).toEqual({ collection: "cases", param: "slug" });
    expect(analysis.fields).toEqual(["title"]);
  });

  it("marks what is about a collection, and nothing else, as related", async () => {
    const analysis = await analyze(`---
import { getEntry } from "astro:content";
import { morph } from "@morph/sdk/astro";
const entry = await getEntry("cases", "a");
const page = await morph.pages.get("/");
const local = "x";
---
<h1>{entry.data.title}</h1><p>{page.intro.title}</p><p>{local}</p><p>{missing}</p>
`);
    expect(
      analysis.uses.map((use) =>
        use.value.kind === "unknown" ? (use.value.related ?? false) : null,
      ),
    ).toEqual([true, false, false]);
  });

  it("a rest parameter is never a slug", async () => {
    const analysis = await analyze(
      `---
import { getEntry } from "astro:content";
const entry = await getEntry("cases", Astro.params.slug);
---
<h1>{entry.data.title}</h1>
`,
      { routeFile: "src/pages/works/[...slug].astro", params: [] },
    );
    expect(analysis.entry).toBeNull();
    expect(analysis.fields).toEqual([]);
  });

  it("getEntry from another module than astro:content is not the platform's", async () => {
    const analysis = await analyze(`---
import { getEntry } from "../../lib/content";
const entry = await getEntry("cases", Astro.params.slug);
---
<h1>{entry.data.title}</h1>
`);
    expect(analysis.entry).toBeNull();
  });
});

describe("a value code may change is not claimed", () => {
  const page = (
    frontmatter: string,
    template = "<h1>{entry.data.title}</h1><p>{entry.data.year}</p>",
  ) => `---
import { getEntry } from "astro:content";
import { touch } from "../../lib/touch";
const entry = await getEntry("cases", Astro.params.slug);
${frontmatter}
---
${template}
`;

  it.each([
    ["the entry passed to a call", "touch(entry);", []],
    ["the entry's data passed to a call", "touch(entry.data);", []],
    ["a field assigned", 'entry.data.title = "x";', ["year"]],
    [
      "a field assigned through an alias",
      'const d = entry.data;\nd.title = "x";',
      ["year"],
    ],
    ["a method called on a field", "entry.data.title.trim();", ["year"]],
    ["a field passed to a call", "touch(entry.data.year);", ["title"]],
    ["a destructuring default of the data", "const { data = {} } = entry;", []],
    ["Astro.props handed out", "touch(Astro.props);", []],
    ["Astro itself handed out", "touch(Astro);", []],
  ] as const)("%s", async (_name, frontmatter, fields) => {
    const analysis = await analyze(page(frontmatter));
    expect(analysis.fields).toEqual(fields);
    const refused = summary(analysis).filter((line) =>
      line.startsWith("text=unknown:"),
    );
    expect(refused).toHaveLength(2 - fields.length);
    for (const line of refused) expect(line).toMatch(/changed by code/);
  });

  it("the entry spread onto a component claims nothing and taints every field", async () => {
    const analysis = await analyze(
      page("", "<Card {...entry.data} /><h1>{entry.data.title}</h1>"),
    );
    expect(analysis.fields).toEqual([]);
  });

  it("a composed value is not one field", async () => {
    const analysis = await analyze(
      page("", '<h1>{entry.data.title + "!"}</h1><p>{entry.data.year}</p>'),
    );
    expect(analysis.fields).toEqual(["year"]);
    expect(summary(analysis)[0]).toMatch(/^text=unknown:.*compos/);
  });

  it("a mutation inside getStaticPaths reaches the page's entry", async () => {
    const analysis = await analyze(
      STATIC_PATHS.replace(
        "return cases.map(",
        'cases.forEach((one) => { one.data.title = "x"; });\n  return cases.map(',
      ),
    );
    // `cases` was handed to a call (`forEach`): nothing of it is claimed.
    expect(analysis.fields).toEqual([]);
  });
});

describe("a list changed through an index before it is mapped", () => {
  // Review of 164496c: `all[0].data.title = "X"` before `all.map(...)` left
  // the page's entry classified as collection fields.
  it.each([
    ["a field of an indexed entry assigned", 'cases[0].data.title = "X";'],
    ["an indexed entry replaced", "cases[0] = null;"],
    [
      "a field assigned through a computed index",
      'const i = 0;\n  cases[i].data.title = "X";',
    ],
    ["an indexed entry aliased", "const first = cases[0];"],
  ] as const)(
    "%s: nothing of the collection is claimed",
    async (_name, line) => {
      const analysis = await analyze(
        STATIC_PATHS.replace(
          "return cases.map(",
          `${line}\n  return cases.map(`,
        ),
      );
      expect(analysis.fields).toEqual([]);
    },
  );

  it("reading the list's length changes nothing", async () => {
    const analysis = await analyze(
      STATIC_PATHS.replace(
        "return cases.map(",
        "const count = cases.length;\n  return cases.map(",
      ),
    );
    expect(analysis.fields).toEqual(["title", "year"]);
  });
});

describe("a list of many entries is not one entry", () => {
  it("the fixture's list page claims nothing and says why", async () => {
    const analysis = await analyze(
      `---
import { getCollection } from "astro:content";
const cases = await getCollection("cases");
---
<ul>{cases.map((item) => <li data-slug={item.id}>{item.data.title}</li>)}</ul>
`,
      { routeFile: "src/pages/works/index.astro", params: [] },
    );
    expect(analysis.entry).toBeNull();
    expect(analysis.fields).toEqual([]);
    expect(
      summary(analysis).filter((line) => /one of many entries/.test(line)),
    ).toHaveLength(2);
  });
});

describe("json-import", () => {
  const JSON_FILE = {
    path: "src/data/cases.json",
    content: '[{"slug":"a","title":"A"}]',
  };

  it("a default import of a JSON file under src/, through locals, members and a map parameter", async () => {
    const analysis = await analyze(
      `---
import cases from "../../data/cases.json";
const first = cases[0];
const { title } = first;
---
<h1>{title}</h1><ul>{cases.map((item) => <li>{item.title}</li>)}</ul>
`,
      {
        routeFile: "src/pages/works/index.astro",
        params: [],
        extra: [JSON_FILE],
      },
    );
    expect(analysis.jsonFiles).toEqual(["src/data/cases.json"]);
    expect(
      summary(analysis).filter((line) => line.includes("json-import")),
    ).toEqual([
      "text=json-import:src/data/cases.json",
      "text=json-import:src/data/cases.json",
    ]);
    expect(analysis.entry).toBeNull();
    expect(analysis.fields).toEqual([]);
  });

  it("through the props getStaticPaths returns", async () => {
    const analysis = await analyze(
      `---
import cases from "../../data/cases.json";
export function getStaticPaths() {
  return cases.map((item) => ({ params: { slug: item.slug }, props: { item } }));
}
const { item } = Astro.props;
---
<h1>{item.title}</h1>
`,
      { extra: [JSON_FILE] },
    );
    expect(summary(analysis)).toEqual(["text=json-import:src/data/cases.json"]);
    expect(analysis.jsonFiles).toEqual(["src/data/cases.json"]);
    // A JSON file is not a Morph collection: no entry, no writable field.
    expect(analysis.entry).toBeNull();
    expect(analysis.fields).toEqual([]);
  });

  it.each([
    [
      "through an author function",
      'import cases from "../../data/cases.json";\nimport { pick } from "../../lib/pick";\nconst item = pick(cases);',
    ],
    [
      "a reassigned local",
      'import cases from "../../data/cases.json";\nlet item = cases[0];\nitem = cases[1];',
    ],
    [
      "a dynamic import",
      'const item = (await import("../../data/cases.json")).default[0];',
    ],
    [
      "a path outside src/",
      'import cases from "../../../data/cases.json";\nconst item = cases[0];',
    ],
    [
      "a JSON file the Theme does not have",
      'import cases from "../../data/missing.json";\nconst item = cases[0];',
    ],
  ])("%s stays unknown and names no file", async (_name, frontmatter) => {
    const analysis = await analyze(
      `---\n${frontmatter}\n---\n<h1>{item.title}</h1>\n`,
      {
        routeFile: "src/pages/works/index.astro",
        params: [],
        extra: [JSON_FILE, { path: "data/cases.json", content: "[]" }],
      },
    );
    expect(analysis.jsonFiles).toEqual([]);
    expect(summary(analysis).some((line) => line.includes("json-import"))).toBe(
      false,
    );
  });
});
