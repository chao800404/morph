// @vitest-environment node
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";

import { ASTRO_HIDE_GUARD_VERSION } from "./astro-hide-guard";
import { astroPreviewBoundaryAlias, astroPreviewSourceHash } from "./astro-preview-locate";
import {
  EMPTY_ASTRO_HIDE_PLAN_TEXT,
  compileAstroInNode,
  runAstroPreviewLocatePlugin,
} from "@/lib/test-utils/astro-compiler-node";

/**
 * D3 Hide in the Astro Live Preview (category D2 design §2.4; Codex review
 * of the design, finding 7): the locate plugin applies Core's plan in its one
 * pass, and fails closed for any page it lists that it cannot guard exactly.
 */
const NONCE = "0123456789abcdef";
const ALIAS = astroPreviewBoundaryAlias(NONCE);
const GATE = `MorphGate$${NONCE}`;
const FILE = "src/pages/index.astro";
const sha256 = (text: string) =>
  crypto.createHash("sha256").update(text, "utf8").digest("hex");

const MOUNT = "<Hero {...hero} />";
const PAGE = `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
const home = await morph.pages.get("/");
const { hero } = home;
---
<html><body><p>beside</p>${MOUNT}</body></html>
`;
const START = PAGE.indexOf(MOUNT);
const END = START + MOUNT.length;
const FRONTMATTER_END = PAGE.indexOf("---", 3) + 3;
const ID = `${NONCE}:2:${sha256(PAGE)}:${START}:${END}`;

/** A plan listing `page`, made of the snapshot `sources` (by default PAGE). */
const planText = (
  page: Record<string, unknown>,
  sources: Record<string, string> = { [FILE]: sha256(PAGE) },
) =>
  JSON.stringify({ version: ASTRO_HIDE_GUARD_VERSION, pages: [page], sources });
const guardedEntry = (overrides: Record<string, unknown> = {}) => ({
  path: FILE,
  routePath: "/",
  sha256: sha256(PAGE),
  frontmatterEnd: FRONTMATTER_END,
  sites: [{ start: START, end: END, slot: "hero" }],
  ...overrides,
});
const unguardedEntry = {
  path: FILE,
  routePath: "/",
  sha256: null,
  frontmatterEnd: null,
  sites: [],
};

/** The check the plugin adds, with the guarded slots it names. */
const check = (slots: string[]) =>
  `._hidden.some((id) => !${JSON.stringify(slots)}.includes(id))) throw new Error("ASTRO_PREVIEW_HIDE_UNGUARDED: `;

describe("the Astro preview locate pass applies the Hide plan (D3)", () => {
  it("guards a planned mount on the exact text: hidden renders the h2 marker, never the mount", async () => {
    const code = await runAstroPreviewLocatePlugin(
      PAGE,
      FILE,
      NONCE,
      planText(guardedEntry()),
    );
    if (code === null) throw new Error("not annotated");
    const layer = `morph:c Hero ${FILE}:7:26 ${astroPreviewSourceHash(PAGE)} ${NONCE}`;
    expect(code).toContain(
      `{${GATE}.pages.isHidden(MorphGatePage$${NONCE}, "hero") ? <${ALIAS} set:html={"<!--morph:h2 ${ID}-->"} /> : (<><${ALIAS} set:html={"<!--morph:s2 ${ID}-->"} /><${ALIAS} set:html={"<!--${layer}-->"} />${MOUNT}<${ALIAS} set:html={"<!--/${layer}-->"} /><${ALIAS} set:html={"<!--/morph:s2 ${ID}-->"} /></>)}`,
    );
    expect(code).toContain(
      `import { morph as ${GATE} } from "@morph/sdk/astro";\nconst MorphGatePage$${NONCE} = await ${GATE}.pages.get("/");\n`,
    );
    expect(code).toContain(check(["hero"]));
    // The guarded page compiles, and its mount is rendered only inside the
    // guard's shown branch.
    const compiled = compileAstroInNode(code, FILE);
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual(
      [],
    );
    expect(compiled.code).toMatch(/isHidden\(/);
  });

  it("guards nothing on changed text, and the check then fails a page hiding any section", async () => {
    const changed = PAGE.replace("beside", "beside, edited");
    const code = await runAstroPreviewLocatePlugin(
      changed,
      FILE,
      NONCE,
      planText(guardedEntry()),
    );
    if (code === null) throw new Error("not annotated");
    expect(code).not.toContain(".pages.isHidden(");
    expect(code).not.toContain("morph:h2");
    expect(code).toContain(check([]));
    expect(
      compileAstroInNode(code, FILE).diagnostics.filter(
        (d) => d.severity === "error",
      ),
    ).toEqual([]);
  });

  it("guards nothing when the planned site is not a mount this parse finds there", async () => {
    const code = await runAstroPreviewLocatePlugin(
      PAGE,
      FILE,
      NONCE,
      planText(
        guardedEntry({ sites: [{ start: START + 1, end: END, slot: "hero" }] }),
      ),
    );
    expect(code).not.toContain(".pages.isHidden(");
    expect(code).toContain(check([]));
  });

  it("checks an unguarded page, one without a frontmatter included", async () => {
    const bare = "<html><body><p>x</p></body></html>\n";
    const code = await runAstroPreviewLocatePlugin(
      bare,
      FILE,
      NONCE,
      planText(unguardedEntry),
    );
    if (code === null) throw new Error("not annotated");
    expect(code.startsWith(`---\nimport { morph as ${GATE} }`)).toBe(true);
    expect(code).toContain(check([]));
    expect(code).toMatch(/\n---\n<html data-morph-loc=/);
    expect(
      compileAstroInNode(code, FILE).diagnostics.filter(
        (d) => d.severity === "error",
      ),
    ).toEqual([]);
  });

  it("leaves a page the plan does not list as before", async () => {
    const listed = await runAstroPreviewLocatePlugin(PAGE, FILE, NONCE);
    expect(listed).not.toContain(GATE);
    expect(listed).toContain(`morph:s2 ${ID}`);
  });

  it("fails the response for a missing or malformed plan", async () => {
    for (const text of [
      null,
      "not json",
      JSON.stringify({ version: "astro-hide-0", pages: [] }),
      planText({ ...unguardedEntry, sha256: sha256(PAGE) }),
      planText(guardedEntry({ sha256: null })),
      planText(guardedEntry({ routePath: "/[slug]" })),
      planText(guardedEntry({ sites: [{ start: 5, end: 5, slot: "hero" }] })),
      JSON.stringify({
        version: ASTRO_HIDE_GUARD_VERSION,
        pages: [unguardedEntry, unguardedEntry],
        sources: {},
      }),
      // No coverage, or coverage that is not a digest per source path.
      JSON.stringify({ version: ASTRO_HIDE_GUARD_VERSION, pages: [unguardedEntry] }),
      planText(unguardedEntry, { [FILE]: "x" }),
      planText(unguardedEntry, { "astro.config.mjs": sha256(PAGE) }),
    ]) {
      await expect(
        runAstroPreviewLocatePlugin(PAGE, FILE, NONCE, text),
        String(text),
      ).rejects.toThrow(/^ASTRO_PREVIEW_HIDE_GUARD_FAILED: /);
    }
    // A component reads the plan too (its coverage is the plan's): without
    // one it is not served either.
    await expect(
      runAstroPreviewLocatePlugin(PAGE, "src/components/Card.astro", NONCE, null),
    ).rejects.toThrow(/^ASTRO_PREVIEW_HIDE_GUARD_FAILED: /);
  });

  it("fails closed for .astro text the plan was not made of, while any listed Document hides a section (finding 7, third)", async () => {
    const MIRROR = "src/components/Mirror.astro";
    const mirror = `---
import { morph } from "@morph/sdk/astro";
import Hero from "./Hero.astro";
const home = await morph.pages.get("/");
---
<Hero {...home.hero} />
`;
    const uncoveredCheck = (file: string) =>
      `throw new Error("ASTRO_PREVIEW_HIDE_UNGUARDED: ${file} is not the text this Live Preview's Hide plan was made of, and a section is hidden on " + MorphGateRoute$${NONCE});`;
    // Another tab's component, absent from the plan's snapshot.
    const component = await runAstroPreviewLocatePlugin(
      mirror,
      MIRROR,
      NONCE,
      planText(guardedEntry()),
    );
    if (component === null) throw new Error("not annotated");
    expect(component).toContain(
      `for (const MorphGateRoute$${NONCE} of [...["/"], Astro.url.pathname]) {`,
    );
    expect(component).toContain(uncoveredCheck(MIRROR));
    expect(
      compileAstroInNode(component, MIRROR).diagnostics.filter(
        (d) => d.severity === "error",
      ),
    ).toEqual([]);
    // The same text, covered by the plan: served as before.
    const covered = await runAstroPreviewLocatePlugin(
      mirror,
      MIRROR,
      NONCE,
      planText(guardedEntry(), { [FILE]: sha256(PAGE), [MIRROR]: sha256(mirror) }),
    );
    expect(covered).not.toContain(GATE);
    // A page the plan lists, with text another tab synced: no guard, both checks.
    const PAGE_B = "src/pages/about.astro";
    const page = await runAstroPreviewLocatePlugin(
      PAGE,
      PAGE_B,
      NONCE,
      planText(guardedEntry(), { [FILE]: sha256(PAGE), [PAGE_B]: sha256("old") }),
    );
    if (page === null) throw new Error("not annotated");
    expect(page).not.toContain(".pages.isHidden(");
    expect(page).toContain(uncoveredCheck(PAGE_B));
    expect(page.split(`import { morph as ${GATE} }`)).toHaveLength(2);
    const listedChanged = await runAstroPreviewLocatePlugin(
      PAGE,
      FILE,
      NONCE,
      planText(guardedEntry(), { [FILE]: sha256("old") }),
    );
    if (listedChanged === null) throw new Error("not annotated");
    expect(listedChanged).not.toContain(".pages.isHidden(");
    expect(listedChanged).toContain(check([]));
    expect(listedChanged).toContain(uncoveredCheck(FILE));
    expect(
      compileAstroInNode(listedChanged, FILE).diagnostics.filter(
        (d) => d.severity === "error",
      ),
    ).toEqual([]);
    // A plan listing no page has no Document Core would hide: nothing added.
    expect(
      await runAstroPreviewLocatePlugin(mirror, MIRROR, NONCE, EMPTY_ASTRO_HIDE_PLAN_TEXT),
    ).not.toContain(GATE);
  });

  it("fails a listed page it cannot transform, instead of serving it unannotated", async () => {
    const broken = "---\nconst a = ;\n---\n<p>{</p>\n";
    await expect(
      runAstroPreviewLocatePlugin(broken, FILE, NONCE, planText(unguardedEntry)),
    ).rejects.toThrow(/^ASTRO_PREVIEW_HIDE_GUARD_FAILED: /);
    // Unlisted, it is handed over unannotated as before.
    expect(
      await runAstroPreviewLocatePlugin(
        broken,
        FILE,
        NONCE,
        EMPTY_ASTRO_HIDE_PLAN_TEXT,
      ),
    ).toBeNull();
    // A page already using the gate's reserved name.
    await expect(
      runAstroPreviewLocatePlugin(
        `${PAGE}<!-- ${GATE} -->\n`,
        FILE,
        NONCE,
        planText(unguardedEntry),
      ),
    ).rejects.toThrow(/already uses the name/);
  });
});
