// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  startCoreAstroParser,
  type CoreAstroParser,
} from "@/lib/test-utils/local-astro-parser";
import type { AstroParserBinding } from "@/lib/storefront/source-language/astro-parser-client";
import {
  D3_HERO,
  D3_HERO_FIELDS_PATH,
  D3_HERO_PATH,
  d3HeroFields,
} from "@/lib/test-utils/astro-d3-cases";

import { ASTRO_HIDE_GUARD_VERSION } from "../theme-framework/astro-hide-guard";
import {
  assertPublishHiddenSections,
  findAstroPublishHiddenSectionProblems,
  partitionPublishHiddenItems,
} from "./section-hide-check";

/**
 * D3 (M3b): publishing an Astro Theme's hidden section. Each one is judged
 * on the build's own source revision with the same plan the build guarded
 * its pages by (`astro-hide-plan.ts`), and the build must carry the current
 * guard (Codex review of the D2 design, finding 7).
 */
let parser: CoreAstroParser;
beforeAll(async () => {
  parser = await startCoreAstroParser();
}, 60_000);
afterAll(() => parser?.dispose());

const INDEX_PAGE = `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
const home = await morph.pages.get("/");
const { hero, other } = home;
const { title } = other;
---
<html><body><Hero {...hero} /><Hero {...other} /><p>{title}</p></body></html>
`;

const FILES = [
  { path: "astro.config.mjs", content: "export default {};\n" },
  { path: D3_HERO_PATH, content: D3_HERO },
  { path: D3_HERO_FIELDS_PATH, content: d3HeroFields() },
  { path: "src/pages/index.astro", content: INDEX_PAGE },
  { path: "public/logo.png", content: null },
];

const template = (
  templateType: string,
  hidden: readonly string[],
  templateRoutePath: string | null = null,
) => ({
  itemType: "template" as const,
  contentId: `template:${templateType}`,
  templateType,
  templateRoutePath,
  label: templateType === "layout" ? "the layout" : "the / page",
  document: {
    sections: ["hero", "other", "missing"].map((id) => ({
      id,
      enabled: !hidden.includes(id),
    })),
  },
});

const judge = (
  documents: ReturnType<typeof template>[],
  buildGuardVersion: string | null = ASTRO_HIDE_GUARD_VERSION,
  binding: AstroParserBinding | null = parser.bound,
) =>
  findAstroPublishHiddenSectionProblems({
    files: FILES,
    buildGuardVersion,
    documents,
    binding,
    pagePathFor: ({ templateType, templateRoutePath }) =>
      templateRoutePath ?? (templateType === "index" ? "/" : null),
  });

describe("publishing an Astro Theme's hidden sections (D3)", () => {
  it("sends an Astro template to the source check; a CMS Page's hidden section is still refused", () => {
    const index = template("index", ["hero"]);
    const result = partitionPublishHiddenItems({
      framework: "astro",
      items: [
        index,
        {
          itemType: "page",
          contentId: "page:about",
          templateType: "page",
          label: 'the Page "About" (/pages/about)',
          document: { sections: [{ id: "promo", enabled: false }] },
        },
      ],
    });
    expect(result.sourceChecked).toEqual([index]);
    expect(result.refused).toMatchObject([
      { sectionId: "promo", reason: "no-call-site", refusedAs: "page" },
    ]);
  });

  it("publishes a hidden section the build's guards remove", async () => {
    await expect(judge([template("index", ["hero"])])).resolves.toEqual({
      unsupported: [],
      rebuild: [],
    });
  });

  it("refuses a hidden section the plan does not guard, with the reason, and only that one", async () => {
    const judged = await judge([
      template("index", ["hero", "other", "missing"]),
    ]);
    expect(judged.rebuild).toEqual([]);
    expect(
      judged.unsupported.map(({ sectionId, reason, refusedAs }) => ({
        sectionId,
        reason,
        refusedAs,
      })),
    ).toEqual([
      { sectionId: "other", reason: "early-computation", refusedAs: undefined },
      { sectionId: "missing", reason: "no-call-site", refusedAs: "unlisted" },
    ]);
    expect(() => assertPublishHiddenSections(judged)).toThrow(
      /^PUBLISH_HIDDEN_SECTION_UNSUPPORTED: .*"other" on the \/ page \(early-computation\)/,
    );
  });

  it("asks for a rebuild when the build records no Astro guard, or an older one", async () => {
    for (const version of [null, "astro-hide-0"]) {
      const judged = await judge([template("index", ["hero"])], version);
      expect(judged.unsupported).toEqual([]);
      expect(judged.rebuild).toMatchObject([
        { sectionId: "hero", reason: "rebuild-required" },
      ]);
    }
  });

  it("refuses the layout's hidden section: Astro layout Documents are not hidden yet", async () => {
    const judged = await judge([template("layout", ["hero"])]);
    expect(judged.unsupported).toMatchObject([
      { sectionId: "hero", reason: "unsupported-shape" },
    ]);
  });

  it("refuses, retryably, when the parser cannot read the source now", async () => {
    await expect(
      judge([template("index", ["hero"])], ASTRO_HIDE_GUARD_VERSION, null),
    ).rejects.toThrow(
      /^PUBLISH_HIDDEN_SECTION_UNSUPPORTED: Morph cannot read this Theme's pages right now .*Publish again in a moment\. The live site is unchanged\.$/,
    );
  });

  it("refuses, without asking for a retry, when Morph has no parser for the build's toolchain", async () => {
    const judged = await judge(
      [template("index", ["hero"])],
      ASTRO_HIDE_GUARD_VERSION,
      {
        status: "unbound",
        code: "toolchain-unsupported",
        detail:
          "Morph has no .astro parser for this build: it records no toolchain",
      },
    );
    expect(judged.rebuild).toEqual([]);
    expect(judged.unsupported).toMatchObject([
      { sectionId: "hero", reason: "unsupported-shape" },
    ]);
    let message = "";
    try {
      assertPublishHiddenSections(judged);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/^PUBLISH_HIDDEN_SECTION_UNSUPPORTED: /);
    expect(message).not.toMatch(
      /try again|publish again|in a moment|size limit/i,
    );
  });

  it("reads no source when nothing is hidden", async () => {
    await expect(judge([template("index", [])], null, null)).resolves.toEqual({
      unsupported: [],
      rebuild: [],
    });
  });
});
