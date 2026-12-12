import { describe, expect, it } from "vitest";

import {
  ASTRO_HIDE_GATE_ALIAS,
  applyAstroHideGuards,
} from "./astro-hide-guard";

const PAGE = `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
const page = await morph.pages.get("/");
const { hero, other } = page;
---
<html><body><Hero {...hero} /><Hero {...other} /></body></html>
`;

const frontmatterEnd = (source: string) =>
  source.indexOf("---", 3) + "---".length;
const range = (source: string, needle: string) => {
  const start = source.indexOf(needle);
  return { start, end: start + needle.length };
};

describe("applyAstroHideGuards (D3 design §2.2)", () => {
  it("guards each site on the author's offsets and reads the page through the platform, not the author's copy", () => {
    const hero = range(PAGE, "<Hero {...hero} />");
    const other = range(PAGE, "<Hero {...other} />");
    const result = applyAstroHideGuards({
      source: PAGE,
      frontmatterEnd: frontmatterEnd(PAGE),
      routePath: "/",
      sites: [
        { ...other, slot: "other" },
        { ...hero, slot: "hero" },
      ],
    });
    expect(result).toEqual({
      ok: true,
      code: `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
const page = await morph.pages.get("/");
const { hero, other } = page;
import { morph as $$MorphGate } from "@morph/sdk/astro";
const $$MorphGatePage = await $$MorphGate.pages.get("/");
---
<html><body>{$$MorphGate.pages.isHidden($$MorphGatePage, "hero") ? null : (<Hero {...hero} />)}{$$MorphGate.pages.isHidden($$MorphGatePage, "other") ? null : (<Hero {...other} />)}</body></html>
`,
    });
  });

  it("with no site, leaves the page byte for byte as it is", () => {
    expect(
      applyAstroHideGuards({
        source: PAGE,
        frontmatterEnd: frontmatterEnd(PAGE),
        routePath: "/",
        sites: [],
      }),
    ).toEqual({ ok: true, code: PAGE });
  });

  it("refuses, never partly applies: no frontmatter, a wrong fence offset, the alias already used, a bad route", () => {
    const body = "<html><body><Hero /></body></html>\n";
    expect(
      applyAstroHideGuards({
        source: body,
        frontmatterEnd: 0,
        routePath: "/",
        sites: [{ start: 12, end: 20, slot: "hero" }],
      }),
    ).toMatchObject({ ok: false, reason: "frontmatter-missing" });
    expect(
      applyAstroHideGuards({
        source: PAGE,
        frontmatterEnd: frontmatterEnd(PAGE) - 1,
        routePath: "/",
        sites: [],
      }),
    ).toMatchObject({ ok: false, reason: "frontmatter-missing" });
    // A function replacement: `$$` in a replacement string means `$`.
    const bound = PAGE.replace(
      "const page",
      () => `const ${ASTRO_HIDE_GATE_ALIAS} = 1;\nconst page`,
    );
    expect(bound).toContain(ASTRO_HIDE_GATE_ALIAS);
    expect(
      applyAstroHideGuards({
        source: bound,
        frontmatterEnd: frontmatterEnd(bound),
        routePath: "/",
        sites: [],
      }),
    ).toMatchObject({ ok: false, reason: "alias-bound" });
    for (const routePath of ["", "about", "/blog/[slug]"]) {
      expect(
        applyAstroHideGuards({
          source: PAGE,
          frontmatterEnd: frontmatterEnd(PAGE),
          routePath,
          sites: [],
        }),
      ).toMatchObject({ ok: false, reason: "route-invalid" });
    }
  });

  it("refuses a site that is not one element of the template, or that overlaps another or the frontmatter", () => {
    const hero = range(PAGE, "<Hero {...hero} />");
    const base = {
      source: PAGE,
      frontmatterEnd: frontmatterEnd(PAGE),
      routePath: "/",
    };
    for (const site of [
      { start: hero.start + 1, end: hero.end, slot: "hero" },
      { start: hero.start, end: hero.end - 1, slot: "hero" },
      { start: hero.start, end: hero.start, slot: "hero" },
      { start: hero.start, end: PAGE.length + 1, slot: "hero" },
      { ...hero, slot: "" },
    ]) {
      expect(applyAstroHideGuards({ ...base, sites: [site] })).toMatchObject({
        ok: false,
        reason: "site-invalid",
      });
    }
    expect(
      applyAstroHideGuards({
        ...base,
        sites: [
          { ...hero, slot: "hero" },
          { ...hero, slot: "again" },
        ],
      }),
    ).toMatchObject({ ok: false, reason: "site-overlap" });
  });
});
