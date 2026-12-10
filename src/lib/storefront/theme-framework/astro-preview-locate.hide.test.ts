// @vitest-environment node
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";

import { ASTRO_HIDE_GUARD_VERSION } from "./astro-hide-guard";
import { astroPreviewBoundaryAlias } from "./astro-preview-locate";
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

const planText = (page: Record<string, unknown>) =>
  JSON.stringify({ version: ASTRO_HIDE_GUARD_VERSION, pages: [page] });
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
    expect(code).toContain(
      `{${GATE}.pages.isHidden(MorphGatePage$${NONCE}, "hero") ? <${ALIAS} set:html={"<!--morph:h2 ${ID}-->"} /> : (<><${ALIAS} set:html={"<!--morph:s2 ${ID}-->"} />${MOUNT}<${ALIAS} set:html={"<!--/morph:s2 ${ID}-->"} /></>)}`,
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
      }),
    ]) {
      await expect(
        runAstroPreviewLocatePlugin(PAGE, FILE, NONCE, text),
        String(text),
      ).rejects.toThrow(/^ASTRO_PREVIEW_HIDE_GUARD_FAILED: /);
    }
    // Only route files read the plan.
    expect(
      await runAstroPreviewLocatePlugin(
        PAGE,
        "src/components/Card.astro",
        NONCE,
        null,
      ),
    ).not.toBeNull();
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
