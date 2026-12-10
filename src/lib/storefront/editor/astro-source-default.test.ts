// @vitest-environment node
/**
 * D2 row 31: an `.astro` component's own string literal default, as the
 * Inspector reads it (`analyzeAstroSourceDefaults`) and as the write proves
 * and patches it (`proveAndPatchAstroSourceDefault`). Held against the real
 * `.astro` parser Worker: there is no other way to read an `.astro` file.
 *
 * Start's contract, and Start's refusals: passed by a caller, spread by a
 * caller, no default, call sites unknown, and a default that moved since it
 * was shown.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  startLocalAstroParser,
  type LocalAstroParser,
} from "@morph/astro-parser-worker/testing";
import {
  D3_DEFAULT_DESC,
  D3_DEFAULT_TITLE,
  D3_HERO,
  D3_HERO_FIELDS_PATH,
  D3_HERO_PATH,
  D2_LIST,
  D2_LIST_FIELDS_PATH,
  D2_LIST_PATH,
  d2ListFields,
  d2ListPage,
  d3HeroFields,
} from "@/lib/test-utils/astro-d3-cases";
import {
  analyzeAstroSourceDefaults,
  astroModuleReader,
  proveAndPatchAstroSourceDefault,
} from "./astro-source-default";

let parser: LocalAstroParser;
beforeAll(async () => {
  parser = await startLocalAstroParser();
}, 120_000);
afterAll(() => parser?.dispose());

type File = { path: string; content: string };

const INDEX = "src/pages/index.astro";
const page = (body: string, frontmatter = "") => `---
import Hero from "../components/Hero.astro";
${frontmatter}
---
<main>
${body}
</main>
`;

const theme = (...extra: File[]): File[] => [
  { path: D3_HERO_PATH, content: D3_HERO },
  { path: D3_HERO_FIELDS_PATH, content: d3HeroFields() },
  ...extra,
];

const reader = () => astroModuleReader({ binding: parser.binding });

const analyze = (files: File[], fieldKeys = ["title", "desc"]) =>
  analyzeAstroSourceDefaults({
    files,
    componentSourcePath: D3_HERO_PATH,
    fieldKeys,
    project: reader(),
  });

const patch = (
  files: File[],
  overrides: Partial<{
    fieldKey: string;
    expectedCurrentDefault: string;
    value: string;
  }> = {},
) =>
  proveAndPatchAstroSourceDefault({
    files,
    componentSourcePath: D3_HERO_PATH,
    fieldKey: "desc",
    expectedCurrentDefault: D3_DEFAULT_DESC,
    value: "A new default",
    project: reader(),
    ...overrides,
  });

/** A field's range must be the literal itself, quotes included. */
const literalAt = (source: string, control: unknown) => {
  const { start, end } = control as { start: number; end: number };
  return source.slice(start, end);
};

describe("an .astro component's code default (D2 row 31)", () => {
  it("is the default for a field no call site passes, and the page's for one a call site passes", async () => {
    const files = theme({
      path: INDEX,
      content: page("<Hero title={a.title} />\n<Hero title={b.title} />"),
    });
    const controls = await analyze(files);
    expect(controls.title).toEqual({
      status: "code-controlled",
      reason: "passed-by-caller",
    });
    expect(controls.desc).toMatchObject({
      status: "default",
      value: D3_DEFAULT_DESC,
    });
    expect(literalAt(D3_HERO, controls.desc)).toBe(
      JSON.stringify(D3_DEFAULT_DESC),
    );
  });

  it("reads the fixture the container spec opens: both Hero instances leave desc out", async () => {
    const files = theme(
      { path: D2_LIST_PATH, content: D2_LIST },
      { path: D2_LIST_FIELDS_PATH, content: d2ListFields() },
      { path: INDEX, content: d2ListPage() },
    );
    expect((await analyze(files)).desc).toMatchObject({
      status: "default",
      value: D3_DEFAULT_DESC,
    });
    // The list component is spread onto by one call site: every field of it
    // is controlled by code.
    expect(
      await analyzeAstroSourceDefaults({
        files,
        componentSourcePath: D2_LIST_PATH,
        fieldKeys: ["heading"],
        project: reader(),
      }),
    ).toEqual({
      heading: { status: "code-controlled", reason: "spread-by-caller" },
    });
  });

  it("patches exactly the literal, and nothing else in the file", async () => {
    const files = theme({
      path: INDEX,
      content: page("<Hero title={a.title} />\n<Hero title={b.title} />"),
    });
    const value = 'He said "hi" \\ ${not} `interpolated`\nline two';
    const result = await patch(files, { value });
    expect(result).toMatchObject({
      status: "ok",
      noop: false,
      currentDefaultValue: D3_DEFAULT_DESC,
    });
    if (result.status !== "ok") return;
    expect(result.nextContent).toBe(
      D3_HERO.replace(JSON.stringify(D3_DEFAULT_DESC), JSON.stringify(value)),
    );
    // And it reads back as that default.
    const again = await analyze(
      theme(
        { path: INDEX, content: page("<Hero title={a.title} />") },
      ).map((file) =>
        file.path === D3_HERO_PATH
          ? { ...file, content: result.nextContent }
          : file,
      ),
    );
    expect(again.desc).toMatchObject({ status: "default", value });
  });

  it("is a no-op for the value the source already states", async () => {
    const files = theme({ path: INDEX, content: page("<Hero />") });
    expect(await patch(files, { value: D3_DEFAULT_DESC })).toEqual({
      status: "ok",
      noop: true,
      currentDefaultValue: D3_DEFAULT_DESC,
      nextContent: D3_HERO,
    });
  });

  const refusals: Array<[string, string, File[]]> = [
    [
      "a call site that passes the field",
      "SOURCE_DEFAULT_PASSED_BY_CALLER",
      theme({ path: INDEX, content: page("<Hero desc={a.desc} />") }),
    ],
    [
      "a call site that passes it as a literal",
      "SOURCE_DEFAULT_PASSED_BY_CALLER",
      theme({ path: INDEX, content: page('<Hero desc="here" />') }),
    ],
    [
      "a call site that passes it by the shorthand {desc}",
      "SOURCE_DEFAULT_PASSED_BY_CALLER",
      theme({
        path: INDEX,
        content: page("<Hero {desc} />", 'const desc = "x";'),
      }),
    ],
    [
      "a call site that spreads onto the component",
      "SOURCE_DEFAULT_SPREAD_BY_CALLER",
      theme({ path: INDEX, content: page("<Hero {...hero} />") }),
    ],
    [
      "a second page that passes the field",
      "SOURCE_DEFAULT_PASSED_BY_CALLER",
      theme(
        { path: INDEX, content: page("<Hero />") },
        {
          path: "src/pages/about.astro",
          content: page("<Hero desc={team.desc} />"),
        },
      ),
    ],
    [
      "a component nothing renders",
      "SOURCE_DEFAULT_CALL_SITE_UNKNOWN",
      theme({ path: INDEX, content: "---\n---\n<main></main>\n" }),
    ],
    [
      "a component handed on as a value",
      "SOURCE_DEFAULT_CALL_SITE_UNKNOWN",
      theme({
        path: INDEX,
        content: page("<Tag />", "const Tag = Hero;"),
      }),
    ],
    [
      "a module that loads components by pattern",
      "SOURCE_DEFAULT_CALL_SITE_UNKNOWN",
      theme(
        { path: INDEX, content: page("<Hero />") },
        {
          path: "src/pages/all.astro",
          content:
            '---\nconst all = import.meta.glob("../components/*.astro");\n---\n<main></main>\n',
        },
      ),
    ],
    [
      "a script module that re-exports the component",
      "SOURCE_DEFAULT_CALL_SITE_UNKNOWN",
      theme(
        { path: INDEX, content: page("<Hero />") },
        {
          path: "src/components/index.ts",
          content: 'export { default as Hero } from "./Hero.astro";\n',
        },
      ),
    ],
    [
      "a call site in a file the parser cannot read",
      "SOURCE_DEFAULT_CALL_SITE_UNKNOWN",
      theme(
        { path: INDEX, content: page("<Hero />") },
        {
          path: "src/pages/broken.astro",
          content:
            '---\nimport Hero from "../components/Hero.astro";\nconst = ;\n---\n<Hero />\n',
        },
      ),
    ],
    [
      "a field the frontmatter states no default for",
      "SOURCE_DEFAULT_MISSING",
      [
        {
          path: D3_HERO_PATH,
          content: D3_HERO.replace(
            ` desc = "${D3_DEFAULT_DESC}"`,
            " desc",
          ),
        },
        { path: INDEX, content: page("<Hero />") },
      ],
    ],
    [
      "a default that is not a plain string literal",
      "SOURCE_DEFAULT_MISSING",
      [
        {
          path: D3_HERO_PATH,
          content: D3_HERO.replace(
            `desc = "${D3_DEFAULT_DESC}"`,
            "desc = `${title} more`",
          ),
        },
        { path: INDEX, content: page("<Hero />") },
      ],
    ],
    [
      "a local the frontmatter assigns again",
      "SOURCE_DEFAULT_MISSING",
      [
        {
          path: D3_HERO_PATH,
          content: D3_HERO.replace(
            "const {",
            "let {",
          ).replace("Astro.props;", 'Astro.props;\ndesc = "other";'),
        },
        { path: INDEX, content: page("<Hero />") },
      ],
    ],
    [
      "a component file that is not in the snapshot",
      "SOURCE_DEFAULT_MISSING",
      [{ path: INDEX, content: page("<Hero />") }],
    ],
  ];
  for (const [name, error, files] of refusals) {
    it(`refuses ${name}, and gives nothing to write`, async () => {
      const result = await patch(files);
      expect(result).toMatchObject({ status: "refused", error });
      expect(result).not.toHaveProperty("nextContent");
    });
  }

  it("the Inspector's answer agrees with each refusal", async () => {
    const reasons: Record<string, string> = {
      SOURCE_DEFAULT_PASSED_BY_CALLER: "passed-by-caller",
      SOURCE_DEFAULT_SPREAD_BY_CALLER: "spread-by-caller",
      SOURCE_DEFAULT_CALL_SITE_UNKNOWN: "call-site-unknown",
      SOURCE_DEFAULT_MISSING: "no-default",
    };
    for (const [name, error, files] of refusals) {
      if (!files.some((file) => file.path === D3_HERO_PATH)) continue;
      const control = (await analyze(files, ["desc"])).desc;
      expect(control, name).toEqual({
        status: "code-controlled",
        reason: reasons[error],
      });
    }
  });

  it("refuses a default that moved since it was shown (stale expectedCurrentDefault)", async () => {
    const files = theme({ path: INDEX, content: page("<Hero />") });
    expect(
      await patch(files, { expectedCurrentDefault: "what it used to say" }),
    ).toMatchObject({ status: "refused", error: "SOURCE_DEFAULT_STALE" });
  });

  it("refuses as unreadable when the component cannot be parsed now", async () => {
    const files = theme({ path: INDEX, content: page("<Hero />") });
    expect(
      await proveAndPatchAstroSourceDefault({
        files,
        componentSourcePath: D3_HERO_PATH,
        fieldKey: "desc",
        expectedCurrentDefault: D3_DEFAULT_DESC,
        value: "x",
        project: astroModuleReader({ binding: null }),
      }),
    ).toMatchObject({ status: "refused", error: "SOURCE_DEFAULT_UNREADABLE" });
    expect(
      await analyzeAstroSourceDefaults({
        files,
        componentSourcePath: D3_HERO_PATH,
        fieldKeys: ["title", "desc"],
        project: astroModuleReader({ binding: null }),
      }),
    ).toEqual({
      title: { status: "code-controlled", reason: "call-site-unknown" },
      desc: { status: "code-controlled", reason: "call-site-unknown" },
    });
  });

  it("stops asking the parser at its limit, and then knows nothing", async () => {
    const files = theme(
      { path: INDEX, content: page("<Hero />") },
      { path: "src/pages/about.astro", content: page("<Hero />") },
    );
    expect(
      await proveAndPatchAstroSourceDefault({
        files,
        componentSourcePath: D3_HERO_PATH,
        fieldKey: "desc",
        expectedCurrentDefault: D3_DEFAULT_DESC,
        value: "x",
        // The component and one page; the second page is past the limit.
        project: astroModuleReader({ binding: parser.binding, limit: 2 }),
      }),
    ).toMatchObject({
      status: "refused",
      error: "SOURCE_DEFAULT_CALL_SITE_UNKNOWN",
    });
  });

  it("uses title's own default the same way", async () => {
    const files = theme({ path: INDEX, content: page("<Hero desc={a.desc} />") });
    const result = await patch(files, {
      fieldKey: "title",
      expectedCurrentDefault: D3_DEFAULT_TITLE,
      value: "New title default",
    });
    expect(result).toMatchObject({ status: "ok", noop: false });
  });
});
