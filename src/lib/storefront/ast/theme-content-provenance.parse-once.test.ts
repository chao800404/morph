// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

const parserState = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock("@babel/parser", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@babel/parser")>();
  return {
    ...actual,
    parse: (source: string, options: Parameters<typeof actual.parse>[1]) => {
      parserState.calls.push(source);
      return actual.parse(source, options);
    },
  };
});

import { analyzeB1Route } from "./theme-content-provenance";
import { injectPreviewBindings } from "./inject-preview-bindings";
import { deriveThemeRouteSections } from "../compiler/theme-route-sections";

/** Its own content for each test: facts are kept by content across them. */
const operationFiles = (marker: string) => {
  const route = `import { createFileRoute } from "@tanstack/react-router";
import { getPage } from "../server/get-page";
import Hero from "../components/Hero";
export const Route = createFileRoute("/")({ loader: () => getPage(), component: Home });
function Home() { const { hero } = Route.useLoaderData(); return <Hero {...hero} />; }
/* ${marker}_ROUTE */`;
  const hero = `export const contentFields = { title: { type: "text" } } as const;
export default function Hero({ title }: { title?: string }) { return <h1>{title}</h1>; }
/* ${marker}_COMPONENT */`;
  const server = `import { createServerFn } from "@tanstack/react-start";
import { morph } from "../morph/content";
export const getPage = createServerFn().handler(() => morph.pages.get("/"));
/* ${marker}_SERVER */`;
  const content = `export const morph = { pages: { get(path: string) { return path; } } };
/* ${marker}_CONTENT */`;
  return {
    route,
    hero,
    server,
    content,
    files: [
      { path: "src/routes/index.tsx", content: route },
      { path: "src/components/Hero.tsx", content: hero },
      { path: "src/server/get-page.ts", content: server },
      { path: "src/morph/content.ts", content },
    ],
  };
};

function expectOneParsePerSource(sourceFiles: ReturnType<typeof operationFiles>) {
  for (const source of [
    sourceFiles.route,
    sourceFiles.hero,
    sourceFiles.server,
    sourceFiles.content,
  ]) {
    const sourceCount = parserState.calls.filter(
      (parsed) => parsed === source,
    ).length;
    expect(sourceCount, source.split("\n").at(-1)).toBe(1);
  }
}

/** New file objects each time, as every save and sync builds them. */
const themeFiles = (marker: string, helper: string) => [
  {
    path: "src/routes/index.tsx",
    content: `import { createFileRoute } from "@tanstack/react-router";
import { getPage } from "../server/get-page";
import { label } from "../lib/label";
import Hero from "../components/Hero";
export const Route = createFileRoute("/")({ loader: () => getPage(), component: Home });
function Home() { label(); const { hero } = Route.useLoaderData(); return <Hero {...hero} />; }
/* ${marker}_ROUTE */`,
  },
  {
    path: "src/components/Hero.tsx",
    content: `export const contentFields = { title: { type: "text" } } as const;
export default function Hero({ title }: { title?: string }) { return <h1>{title}</h1>; }
/* ${marker}_HERO */`,
  },
  { path: "src/lib/label.ts", content: `${helper}\n/* ${marker}_LABEL */` },
  {
    path: "src/server/get-page.ts",
    content: `import { createServerFn } from "@tanstack/react-start";
import { morph } from "../morph/content";
export const getPage = createServerFn().handler(() => morph.pages.get("/"));
/* ${marker}_SERVER */`,
  },
  {
    path: "src/morph/content.ts",
    content: `export const morph = { pages: { get(path: string) { return path; } } };
/* ${marker}_CONTENT */`,
  },
  {
    path: "src/components/Unused.tsx",
    content: `export function Unused() { return <p>unused</p>; }
/* ${marker}_UNUSED */`,
  },
  { path: "src/styles.css", content: `body { margin: 0 } /* ${marker}_CSS */` },
  { path: "src/data/items.json", content: `{"note":"${marker}_JSON"}` },
];

const LABEL = `export const label = () => "a";`;

const parsesOf = (marker: string) =>
  parserState.calls.filter((source) => source.includes(marker)).length;

/** How each field of the route's one section is proven. */
const fieldKinds = (files: ReturnType<typeof themeFiles>) =>
  analyzeB1Route(files, "src/routes/index.tsx").instances.map((instance) =>
    Object.values(instance.claims).map((claim) => claim.kind),
  );

describe("B1 module facts", () => {
  it("does not parse a file the analysis has no question about", () => {
    parserState.calls.length = 0;
    expect(fieldKinds(themeFiles("FACTS_IDLE", LABEL))).toEqual([["claim"]]);
    expect(parsesOf("FACTS_IDLE_CSS")).toBe(0);
    expect(parsesOf("FACTS_IDLE_JSON")).toBe(0);
    expect(parsesOf("FACTS_IDLE_UNUSED")).toBe(0);
  });

  it("does not parse an unchanged module again for the next save", () => {
    fieldKinds(themeFiles("FACTS_AGAIN", LABEL));
    parserState.calls.length = 0;
    expect(fieldKinds(themeFiles("FACTS_AGAIN", LABEL))).toEqual([["claim"]]);
    expect(parsesOf("FACTS_AGAIN_LABEL")).toBe(0);
    expect(parsesOf("FACTS_AGAIN_CONTENT")).toBe(0);
  });

  it.each([
    ["a prototype write", `Object.prototype.title = "b"; ${LABEL}`],
    [
      "a prototype write spelled with an escape",
      `Object["\\u0070rototype"].title = "b"; ${LABEL}`,
    ],
    ["code that does not parse", `export const label = (;`],
    ["an import of a computed module", `import(globalThis.name); ${LABEL}`],
  ])("reads a module again once it has changed: %s", (name, changed) => {
    const marker = `FACTS_CHANGED ${name}`;
    expect(fieldKinds(themeFiles(marker, LABEL))).toEqual([["claim"]]);
    parserState.calls.length = 0;
    expect(fieldKinds(themeFiles(marker, changed))).not.toEqual([["claim"]]);
    expect(parsesOf(`${marker}_LABEL`)).toBe(1);
    expect(fieldKinds(themeFiles(marker, LABEL))).toEqual([["claim"]]);
  });

  it("asks where a cached module's imports lead in the Theme it is in now", () => {
    const helper = `import { inner } from "./inner"; export const label = () => inner;`;
    const inner = (content: string) => [
      ...themeFiles("FACTS_MOVED", helper),
      { path: "src/lib/inner.ts", content },
    ];
    expect(fieldKinds(inner(`export const inner = 1;`))).toEqual([["claim"]]);
    expect(
      fieldKinds(
        inner(`Object.prototype.title = "b"; export const inner = 1;`),
      ),
    ).not.toEqual([["claim"]]);
  });
});

describe("B1 source parsing", () => {
  it("parses each original source file once during one route analysis", () => {
    parserState.calls.length = 0;
    const route = `import { createFileRoute } from "@tanstack/react-router";
import { getPage } from "../server/get-page";
import Hero from "../components/Hero";
function Home() { const { hero } = Route.useLoaderData(); return <Hero {...hero} />; }
export const Route = createFileRoute("/")({ loader: () => getPage(), component: Home });
/* B1_PARSE_ONCE_ROUTE */`;
    const hero = `export default function Hero({ title }: { title?: string }) { return <h1>{title}</h1>; }
/* B1_PARSE_ONCE_COMPONENT */`;
    const fields = `export const contentFields = { title: { type: "text" } } as const;
/* B1_PARSE_ONCE_FIELDS */`;
    const server = `import { createServerFn } from "@tanstack/react-start";
import { morph } from "../morph/content";
export const getPage = createServerFn().handler(() => morph.pages.get("/"));
/* B1_PARSE_ONCE_SERVER */`;
    const content = `export const morph = { pages: { get(path: string) { return path; } } };
/* B1_PARSE_ONCE_CONTENT */`;

    const analysis = analyzeB1Route(
      [
        { path: "src/routes/index.tsx", content: route },
        { path: "src/components/Hero.tsx", content: hero },
        { path: "src/components/Hero.fields.ts", content: fields },
        { path: "src/server/get-page.ts", content: server },
        { path: "src/morph/content.ts", content },
      ],
      "src/routes/index.tsx",
    );

    expect(analysis.instances).toHaveLength(1);
    expect(parserState.calls.filter((source) => source === route)).toHaveLength(1);
    expect(parserState.calls.filter((source) => source === hero)).toHaveLength(1);
    expect(parserState.calls.filter((source) => source === fields)).toHaveLength(1);
    expect(parserState.calls.filter((source) => source === server)).toHaveLength(1);
    expect(parserState.calls.filter((source) => source === content)).toHaveLength(1);
    expect(
      parserState.calls.some((source) => source.includes("__morphB1LoaderProbe")),
    ).toBe(false);
  });

  it("shares the same parse across preview injection and its B1 readers", () => {
    const sourceFiles = operationFiles("B1_INJECTION");
    parserState.calls.length = 0;

    const result = injectPreviewBindings(sourceFiles.files);

    expect(result.files.find((file) => file.path === "src/routes/index.tsx"))
      .toBeDefined();
    expectOneParsePerSource(sourceFiles);
    expect(
      parserState.calls.some((source) => source.includes("__morphB1LoaderProbe")),
    ).toBe(false);
  });

  it("shares the same parse across section derivation and its B1 readers", () => {
    const sourceFiles = operationFiles("B1_SECTIONS");
    parserState.calls.length = 0;

    const result = deriveThemeRouteSections(
      sourceFiles.files,
      "src/routes/index.tsx",
    );

    expect(result.sections).toHaveLength(1);
    expectOneParsePerSource(sourceFiles);
  });
});
