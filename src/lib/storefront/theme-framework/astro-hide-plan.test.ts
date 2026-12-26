// @vitest-environment node
import * as babel from "@babel/parser";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  startCoreAstroParser,
  type CoreAstroParser,
} from "@/lib/test-utils/local-astro-parser";
import {
  D3_HERO,
  D3_HERO_FIELDS_PATH,
  D3_HERO_PATH,
  d3HeroFields,
} from "@/lib/test-utils/astro-d3-cases";

import { astroSourceDigest } from "../source-language/astro-instance-identity";
import { boundAstroParser } from "../source-language/astro-parser-client";
import { ASTRO_HIDE_GUARD_VERSION } from "./astro-hide-guard";
import {
  astroHidePlanVerdict,
  astroHidePreviewPlanFrom,
  astroHidePreviewPlanText,
  astroHidePreviewSources,
  planAstroHideGuards,
  planAstroHidePreviewGuards,
} from "./astro-hide-plan";

vi.mock("@babel/parser", async (original) => {
  const actual = await original<typeof babel>();
  return { ...actual, parse: vi.fn(actual.parse) };
});

/**
 * D3 (M3b): the one Hide plan a build, the publish check and the Live
 * Preview share (Codex review of the D2 design, finding 7), on the real
 * `.astro` parser.
 */
let parser: CoreAstroParser;
beforeAll(async () => {
  parser = await startCoreAstroParser();
}, 60_000);
afterAll(() => parser?.dispose());

const INDEX = "src/pages/index.astro";
const ABOUT = "src/pages/about.astro";

const INDEX_PAGE = `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
const home = await morph.pages.get("/");
const { hero, other } = home;
const { title } = other;
---
<html><body><Hero {...hero} /><Hero {...other} /><p>{title}</p></body></html>
`;

const ABOUT_PAGE = `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
const about = await morph.pages.get("/about");
---
<html><body><Hero {...about.team} /></body></html>
`;

const files = (extra: readonly { path: string; content: string }[] = []) => [
  { path: "astro.config.mjs", content: "export default {};\n" },
  { path: D3_HERO_PATH, content: D3_HERO },
  { path: D3_HERO_FIELDS_PATH, content: d3HeroFields() },
  { path: INDEX, content: INDEX_PAGE },
  { path: ABOUT, content: ABOUT_PAGE },
  ...extra,
];

describe("planAstroHideGuards (D3 design §2.2-2.4)", () => {
  it("guards every supported mount of every fixed page, on the author file's digest, and names why the others are not", async () => {
    const result = await planAstroHideGuards({
      binding: parser.bound,
      files: files(),
    });
    if (!result.ok) throw new Error(result.detail);
    expect(result.plan.version).toBe(ASTRO_HIDE_GUARD_VERSION);
    const heroAt = INDEX_PAGE.indexOf("<Hero {...hero} />");
    const teamAt = ABOUT_PAGE.indexOf("<Hero {...about.team} />");
    expect(result.plan.pages).toEqual([
      {
        path: ABOUT,
        sha256: await astroSourceDigest(ABOUT_PAGE),
        routePath: "/about",
        frontmatterEnd: ABOUT_PAGE.indexOf("---", 3) + 3,
        sites: [
          {
            start: teamAt,
            end: teamAt + "<Hero {...about.team} />".length,
            slot: "team",
          },
        ],
      },
      {
        path: INDEX,
        sha256: await astroSourceDigest(INDEX_PAGE),
        routePath: "/",
        frontmatterEnd: INDEX_PAGE.indexOf("---", 3) + 3,
        sites: [
          { start: heroAt, end: heroAt + "<Hero {...hero} />".length, slot: "hero" },
        ],
      },
    ]);
    // The guarded text is the page with exactly its planned sites guarded.
    const guardedIndex = result.guarded.get(INDEX)!;
    expect(guardedIndex).toContain(
      `{$$MorphGate.pages.isHidden($$MorphGatePage, "hero") ? null : (<Hero {...hero} />)}`,
    );
    expect(guardedIndex).not.toContain(`isHidden($$MorphGatePage, "other")`);
    expect(astroHidePlanVerdict(result, "/", "hero")).toEqual({ ok: true });
    expect(astroHidePlanVerdict(result, "/about", "team")).toEqual({ ok: true });
    // `const { title } = other` reads the section before its mount.
    expect(astroHidePlanVerdict(result, "/", "other")).toMatchObject({
      ok: false,
      reason: "early-computation",
    });
    expect(astroHidePlanVerdict(result, "/", "missing")).toMatchObject({
      ok: false,
      reason: "no-call-site",
    });
    expect(astroHidePlanVerdict(result, "/nowhere", "hero")).toMatchObject({
      ok: false,
      reason: "no-call-site",
    });
  });

  it("parses a module of the snapshot once, however many pages it plans", async () => {
    const helper = "export const used = { by: \"every page\" };\n";
    const unused = "export const used = { by: \"no page\" };\n";
    vi.mocked(babel.parse).mockClear();
    const result = await planAstroHideGuards({
      binding: parser.bound,
      files: files([
        { path: "src/lib/helper.ts", content: helper },
        { path: "src/lib/unused.ts", content: unused },
      ]).map((file) =>
        file.path === INDEX || file.path === ABOUT
          ? {
              ...file,
              content: file.content.replace(
                "---\n",
                () => '---\nimport "../lib/helper";\n',
              ),
            }
          : file,
      ),
    });
    if (!result.ok) throw new Error(result.detail);
    expect(result.plan.pages).toHaveLength(2);
    const parsesOf = (content: string) =>
      vi.mocked(babel.parse).mock.calls.filter(([source]) => source === content)
        .length;
    expect(parsesOf(helper)).toBe(1);
    expect(parsesOf(unused)).toBe(0);
    expect(parsesOf(d3HeroFields())).toBe(1);
  });

  it("skips scanning imported TS modules on a page with no content, morph, loader, or sectionHidden root", async () => {
    const heavy = 'export const messages = { a: "hello" };\n';
    const plainPage =
      '---\nimport { messages } from "../lib/heavy";\n---\n<div>{messages.a}</div>\n';
    vi.mocked(babel.parse).mockClear();
    const result = await planAstroHideGuards({
      binding: parser.bound,
      files: files([
        { path: "src/lib/heavy.ts", content: heavy },
        { path: "src/pages/member.astro", content: plainPage },
      ]),
    });
    if (!result.ok) throw new Error(result.detail);
    const heavyParses = vi
      .mocked(babel.parse)
      .mock.calls.filter(([source]) => source === heavy).length;
    expect(heavyParses).toBe(0);
  });

  it("keeps no site on a page whose guard cannot be applied exactly", async () => {
    const aliased = INDEX_PAGE.replace(
      "const { title } = other;",
      () => "const { title } = other;\nconst $$MorphGate = 1;",
    );
    const result = await planAstroHideGuards({
      binding: parser.bound,
      files: files().map((file) =>
        file.path === INDEX ? { ...file, content: aliased } : file,
      ),
    });
    if (!result.ok) throw new Error(result.detail);
    expect(result.plan.pages.map((page) => page.path)).toEqual([ABOUT]);
    expect(result.guarded.has(INDEX)).toBe(false);
    expect(astroHidePlanVerdict(result, "/", "hero")).toMatchObject({
      ok: false,
      reason: "unsupported-shape",
    });
  });

  it("guards nothing, and refuses with custom-build, when the Astro config moves the pages (srcDir)", async () => {
    const result = await planAstroHideGuards({
      binding: parser.bound,
      files: files().map((file) =>
        file.path === "astro.config.mjs"
          ? { ...file, content: `export default { srcDir: "./site" };\n` }
          : file,
      ),
    });
    if (!result.ok) throw new Error(result.detail);
    expect(result.plan.pages).toEqual([]);
    expect(astroHidePlanVerdict(result, "/", "hero")).toMatchObject({
      ok: false,
      reason: "custom-build",
    });
    expect(astroHidePlanVerdict(result, "/about", "team")).toMatchObject({
      ok: false,
      reason: "custom-build",
    });
  });

  it("is unavailable, and retryable, when the parser cannot be asked; never a plan without a page's guards", async () => {
    const result = await planAstroHideGuards({ binding: null, files: files() });
    expect(result).toMatchObject({ ok: false, retryable: true });
  });
});

describe("the Live Preview's Hide plan (D3 design §2.4)", () => {
  it("lists every fixed .astro page, guarded where the Theme plan guards it", async () => {
    const plan = await planAstroHidePreviewGuards({
      binding: parser.bound,
      files: files([
        // Unplannable (no frontmatter): listed, unguarded, so checked.
        { path: "src/pages/plain.astro", content: "<p>plain</p>\n" },
        // A dynamic page has no Document: not listed.
        {
          path: "src/pages/[slug].astro",
          content:
            "---\nexport function getStaticPaths() { return []; }\n---\n<p />\n",
        },
      ]),
    });
    expect(plan.version).toBe(ASTRO_HIDE_GUARD_VERSION);
    expect(plan.pages.map((page) => [page.path, page.routePath])).toEqual([
      [ABOUT, "/about"],
      [INDEX, "/"],
      ["src/pages/plain.astro", "/plain"],
    ]);
    const index = plan.pages.find((page) => page.path === INDEX)!;
    expect(index.sha256).toBe(await astroSourceDigest(INDEX_PAGE));
    expect(index.sites.map((site) => site.slot)).toEqual(["hero"]);
    expect(plan.pages.find((page) => page.routePath === "/plain")).toEqual({
      path: "src/pages/plain.astro",
      routePath: "/plain",
      sha256: null,
      frontmatterEnd: null,
      sites: [],
    });
    // The file's text is stable: the same snapshot is the same bytes. (It
    // used to compare a snapshot without the dynamic page; the plan now
    // records every .astro file it covers, so that is another plan.)
    expect(astroHidePreviewPlanText(plan)).toBe(
      astroHidePreviewPlanText(
        await planAstroHidePreviewGuards({
          binding: parser.bound,
          files: [...files([
            { path: "src/pages/plain.astro", content: "<p>plain</p>\n" },
            {
              path: "src/pages/[slug].astro",
              content:
                "---\nexport function getStaticPaths() { return []; }\n---\n<p />\n",
            },
          ])].reverse(),
        }),
      ),
    );
  });

  it("guards no page while the parser cannot be asked (fail closed)", async () => {
    const plan = await planAstroHidePreviewGuards({
      binding: null,
      files: files(),
    });
    expect(plan.pages.map((page) => page.path)).toEqual([ABOUT, INDEX]);
    for (const page of plan.pages) {
      expect(page).toMatchObject({ sha256: null, frontmatterEnd: null, sites: [] });
    }
    expect(
      astroHidePreviewPlanFrom(files(), null, await astroHidePreviewSources(files())),
    ).toEqual(plan);
  });

  it("records its coverage: the sha256 of every .astro file under src/ it was made of", async () => {
    const plan = await planAstroHidePreviewGuards({
      binding: parser.bound,
      files: files([{ path: "src/lib/read.ts", content: "export {};\n" }]),
    });
    expect(plan.sources).toEqual({
      [D3_HERO_PATH]: await astroSourceDigest(D3_HERO),
      [ABOUT]: await astroSourceDigest(ABOUT_PAGE),
      [INDEX]: await astroSourceDigest(INDEX_PAGE),
    });
    expect(JSON.parse(astroHidePreviewPlanText(plan)).sources).toEqual(plan.sources);
    // Without a plan's own files, nothing is covered.
    expect(astroHidePreviewPlanFrom(files(), null).sources).toEqual({});
  });

  it("parses a shared .astro component once across multiple pages and skips caching single-use pages", async () => {
    const sharedCard = `<div class="card"><slot /></div>\n`;
    const page1 = `---\nimport SharedCard from "../components/SharedCard.astro";\n---\n<SharedCard><p>one</p></SharedCard>\n`;
    const page2 = `---\nimport SharedCard from "../components/SharedCard.astro";\n---\n<SharedCard><p>two</p></SharedCard>\n`;
    const seenSources: string[] = [];
    const wrappedBinding = boundAstroParser(
      {
        async fetch(input, init) {
          const body = init?.body;
          const text =
            body instanceof Uint8Array
              ? new TextDecoder().decode(body)
              : String(body ?? "");
          seenSources.push(text);
          return parser.binding.fetch(input, init);
        },
      },
      parser.compiler,
    );
    const result = await planAstroHideGuards({
      binding: wrappedBinding,
      files: files([
        { path: "src/components/SharedCard.astro", content: sharedCard },
        { path: "src/pages/one.astro", content: page1 },
        { path: "src/pages/two.astro", content: page2 },
      ]),
    });
    if (!result.ok) throw new Error(result.detail);
    expect(seenSources.filter((s) => s === sharedCard)).toHaveLength(1);
    expect(seenSources.filter((s) => s === page1)).toHaveLength(1);
    expect(seenSources.filter((s) => s === page2)).toHaveLength(1);
  });
});
