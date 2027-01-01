// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseAstroTemplate } from "@/lib/storefront/source-language/astro-parser-client";
import { projectAstroTemplate } from "@/lib/storefront/source-language/astro-source-language";
import {
  startCoreAstroParser,
  type CoreAstroParser,
} from "@/lib/test-utils/local-astro-parser";

import {
  astroElementsAsComponentMeta,
  editAstroElement,
  mergeInlineStyle,
  readAstroElements,
  tailwindStylesReach,
  type AstroElement,
  type AstroElementEdit,
} from "./astro-element-source";
import {
  astroComputedTexts,
  readComponentUses,
  readsComponentProps,
  withTextExpressions,
} from "./text-origin";

let parser: CoreAstroParser;

beforeAll(async () => {
  parser = await startCoreAstroParser();
}, 60_000);

afterAll(async () => {
  await parser?.dispose();
});

async function project(source: string) {
  const parsed = await parseAstroTemplate(parser.bound, source);
  if (parsed.status !== "confirmed") throw new Error(JSON.stringify(parsed));
  const projection = projectAstroTemplate(source, parsed.result);
  if (!projection.ok) throw new Error(projection.detail);
  return projection;
}

const read = async (source: string): Promise<AstroElement[]> =>
  readAstroElements(await project(source));

const byTag = (elements: readonly AstroElement[], tag: string, index = 0) =>
  elements.filter((element) => element.tag === tag)[index]!;

/** Edits, and holds the carried-over view to what a new parse answers. */
async function edit(
  source: string,
  tag: string,
  change: AstroElementEdit,
  index = 0,
) {
  const elements = await read(source);
  const result = editAstroElement(
    source,
    elements,
    byTag(elements, tag, index).key,
    change,
  );
  if (!result.ok) return result;
  const again = await read(result.source);
  if (result.elements) expect(result.elements).toEqual(again);
  // Where the element is now, for the selection to follow it.
  if (change.type === "remove") expect(result.key).toBeNull();
  else
    expect(again.map((e) => [e.key, e.tag])).toContainEqual([result.key, tag]);
  return result;
}

const PAGE = `---
import Card from "../components/Card.astro";
const items = ["a", "b"];
const title = "Hi";
---

<main class="wrap" id="top">
  <h1>Welcome &amp; hello</h1>
  <p class='lead'>First line
    second line<br />after <b>bold</b> end</p>
  <a href="/about/?a=1&amp;b=2" {title}>About</a>
  <img src="/a.png" alt="" />
  <!-- a comment -->
  <Card />
  {items.map((item) => <li class="row"><span>{item}</span><em>fixed</em></li>)}
  {title && <aside>Shown</aside>}
  <div class={title}>{title}</div><div class:list={["a"]}></div>
  <section {...items}>x</section>
</main>
`;

describe("reading the elements of an .astro source", () => {
  it("finds each element at the position the preview reports", async () => {
    const elements = await read(PAGE);
    const lines = PAGE.split("\n");
    for (const element of elements) {
      const [line, column] = element.key.split(":").map(Number);
      expect(lines[line! - 1]!.slice(column! - 1)).toMatch(
        new RegExp(`^<${element.tag}`),
      );
    }
    expect(elements.map((element) => element.tag)).toEqual(
      "main h1 p br b a img Card li span em aside div div section".split(" "),
    );
  });

  it("offers the author's own text as a browser shows it", async () => {
    const elements = await read(PAGE);
    const texts = (tag: string, index = 0) =>
      byTag(elements, tag, index).texts.map((text) => text.value);
    expect(texts("h1")).toEqual(["Welcome & hello"]);
    expect(texts("p")).toEqual(["First line second line", "after", "end"]);
    expect(texts("main")).toEqual([]);
    expect(texts("span")).toEqual([]);
    expect(texts("div")).toEqual([]);
    expect(texts("div", 1)).toEqual([""]);
    expect(texts("img")).toEqual([]);
  });

  it("offers literal attributes and marks computed ones", async () => {
    const elements = await read(PAGE);
    expect(byTag(elements, "p").attributes.class).toMatchObject({
      state: "literal",
      value: "lead",
    });
    expect(byTag(elements, "a").attributes.href).toMatchObject({
      value: "/about/?a=1&b=2",
    });
    expect(byTag(elements, "h1").attributes.class.state).toBe("absent");
    expect(byTag(elements, "div").attributes.class.state).toBe("dynamic");
    expect(byTag(elements, "div", 1).attributes.class.state).toBe("dynamic");
    expect(byTag(elements, "section").attributes.href.state).toBe("dynamic");
  });

  it("says what a list repeats and what a condition shows", async () => {
    const elements = await read(PAGE);
    expect(byTag(elements, "li")).toMatchObject({
      repeated: true,
      removable: false,
    });
    expect(byTag(elements, "em")).toMatchObject({
      repeated: true,
      removable: true,
    });
    expect(byTag(elements, "aside")).toMatchObject({
      conditional: true,
      removable: false,
    });
    expect(byTag(elements, "h1")).toMatchObject({
      repeated: false,
      conditional: false,
      removable: true,
    });
  });

  it("does not offer content a directive replaces, or a script's text", async () => {
    const elements = await read(
      `<p set:html={"<b>x</b>"}>old</p><script>let a = 1;</script><pre>a\n  b</pre>`,
    );
    expect(byTag(elements, "p").texts).toEqual([]);
    expect(elements.some((e) => e.tag === "script" && e.texts.length)).toBe(
      false,
    );
    expect(byTag(elements, "pre").texts[0]!.value).toBe("a\n  b");
  });
});

describe("changing one element", () => {
  it("replaces a literal class and nothing else", async () => {
    const result = await edit(PAGE, "p", {
      type: "attribute",
      name: "class",
      value: "lead text-xl",
    });
    expect(result).toMatchObject({
      source: PAGE.replace("'lead'", '"lead text-xl"'),
    });
  });

  it("adds an attribute, also to a self-closing element", async () => {
    expect(
      await edit(PAGE, "h1", {
        type: "attribute",
        name: "style",
        value: "color: red",
      }),
    ).toMatchObject({
      source: PAGE.replace("<h1>", '<h1 style="color: red">'),
    });
    expect(
      await edit(PAGE, "br", { type: "attribute", name: "class", value: "x" }),
    ).toMatchObject({ source: PAGE.replace("<br />", '<br class="x" />') });
  });

  it("takes an attribute away with the space before it", async () => {
    expect(
      await edit(PAGE, "main", {
        type: "attribute",
        name: "class",
        value: null,
      }),
    ).toMatchObject({
      source: PAGE.replace('<main class="wrap" id', "<main id"),
    });
  });

  it("escapes what would end an attribute or open markup", async () => {
    expect(
      await edit(PAGE, "img", {
        type: "attribute",
        name: "alt",
        value: 'a "b" & c',
      }),
    ).toMatchObject({
      source: PAGE.replace('alt=""', 'alt="a &quot;b&quot; &amp; c"'),
    });
    expect(
      await edit(PAGE, "h1", {
        type: "text",
        index: 0,
        value: "<b>{x}</b> & y",
      }),
    ).toMatchObject({
      source: PAGE.replace(
        "Welcome &amp; hello",
        "&lt;b&gt;&#123;x&#125;&lt;/b&gt; &amp; y",
      ),
    });
  });

  it("changes one run of text beside other elements", async () => {
    expect(
      await edit(PAGE, "p", { type: "text", index: 1, value: "later" }),
    ).toMatchObject({ source: PAGE.replace("/>after <b>", "/>later <b>") });
  });

  it("reads and writes a formatted text whole, and only when it is plain", async () => {
    const source =
      '<p>Read <strong>this</strong>\n  and <a href="/b">that</a> &amp; go.</p>';
    expect(byTag(await read(source), "p").rich?.value).toBe(
      'Read <strong>this</strong> and <a href="/b">that</a> &amp; go.',
    );
    expect(
      await edit(source, "p", {
        type: "content",
        value: "A <em>new</em> {one} &lt;ok&gt;<br>",
      }),
    ).toMatchObject({
      ok: true,
      source: "<p>A <em>new</em> &#123;one&#125; &lt;ok&gt;<br></p>",
    });
    for (const other of [
      "<p>Only words</p>",
      '<p>A <strong class="x">b</strong></p>',
      "<p>A <span>b</span></p>",
      "<p>A <strong>{b}</strong></p>",
      '<p>A <a href="javascript:x">b</a></p>',
      "<div>A <strong>b</strong></div>",
    ]) {
      expect(
        byTag(await read(other), other.slice(1, other.indexOf(">"))).rich,
      ).toBeUndefined();
    }
  });

  it("keeps the view right across lines, astral characters and CRLF", async () => {
    const source = `<p>\r\n  \u{1f600} a</p><i class="q">z</i>\r\n<b>c</b>`;
    const first = await edit(source, "p", {
      type: "text",
      index: 0,
      value: "\u{1f680}\u{1f680} longer",
    });
    expect(first).toMatchObject({ ok: true });
    await edit(source, "i", { type: "text", index: 0, value: "zz" });
  });

  it("empties an element's text and fills it again", async () => {
    const emptied = await edit(PAGE, "h1", {
      type: "text",
      index: 0,
      value: "",
    });
    if (!emptied.ok) throw new Error("not emptied");
    expect(emptied.source).toContain("<h1></h1>");
    expect(
      await edit(emptied.source, "h1", {
        type: "text",
        index: 0,
        value: "Back",
      }),
    ).toMatchObject({ source: PAGE.replace("Welcome &amp; hello", "Back") });
  });

  it("refuses a computed value and an element that is not there", async () => {
    expect(
      await edit(PAGE, "div", { type: "attribute", name: "class", value: "x" }),
    ).toEqual({ ok: false, reason: "dynamic" });
    const elements = await read(PAGE);
    expect(editAstroElement(PAGE, elements, "1:1", { type: "remove" })).toEqual(
      { ok: false, reason: "not-found" },
    );
    expect(
      editAstroElement("moved" + PAGE, elements, elements[0]!.key, {
        type: "remove",
      }),
    ).toEqual({ ok: false, reason: "not-found" });
  });

  it("removes an element with its line, and never an expression's value", async () => {
    expect(await edit(PAGE, "h1", { type: "remove" })).toMatchObject({
      source: PAGE.replace("  <h1>Welcome &amp; hello</h1>\n", ""),
      elements: null,
    });
    expect(await edit(PAGE, "aside", { type: "remove" })).toEqual({
      ok: false,
      reason: "not-editable",
    });
  });

  it("changes places with the neighbouring element", async () => {
    const source = `<ul>\n  <li>1</li>\n  <li>2</li>\n</ul>\n<p>a <b>b</b></p>`;
    const swapped = source
      .replace("<li>1", "<li>x")
      .replace("<li>2", "<li>1")
      .replace("<li>x", "<li>2");
    expect(
      await edit(source, "li", { type: "move", direction: "down" }),
    ).toMatchObject({ source: swapped });
    expect(
      await edit(source, "li", { type: "move", direction: "up" }, 1),
    ).toMatchObject({ source: swapped });
    expect(await edit(source, "b", { type: "move", direction: "up" })).toEqual({
      ok: false,
      reason: "not-editable",
    });
  });
});

describe("inline styles", () => {
  it("sets, replaces and removes declarations, keeping the author's own", () => {
    expect(
      mergeInlineStyle("--x: 1; background: url(a;b.png); color: red", {
        color: "blue",
        fontSize: "20px",
        "--x": "",
      }),
    ).toBe("background: url(a;b.png); color: blue; font-size: 20px");
    expect(mergeInlineStyle("", { "padding-top": "4px" })).toBe(
      "padding-top: 4px",
    );
    expect(mergeInlineStyle("color", { color: "red" })).toBeNull();
  });
});

describe("whether Tailwind reaches an element's page", () => {
  const files = [
    {
      path: "src/pages/index.astro",
      content: `---\nimport Page from "../layouts/Page.astro";\n---`,
    },
    { path: "src/layouts/Page.astro", content: `---\nimport "../a.css";\n---` },
    { path: "src/a.css", content: "body { margin: 0 }" },
    {
      path: "src/pages/member.astro",
      content: `---\nimport "@/member/editor.css";\n---`,
    },
    { path: "src/member/editor.css", content: `@import "tailwindcss";` },
  ];

  it("follows the imports of the pages that render the file", () => {
    expect(tailwindStylesReach(files, "src/pages/index.astro")).toBe(false);
    expect(tailwindStylesReach(files, "src/layouts/Page.astro")).toBe(false);
    expect(tailwindStylesReach(files, "src/pages/member.astro")).toBe(true);
    const everywhere = files.map((file) =>
      file.path === "src/a.css"
        ? { ...file, content: `@import 'tailwindcss' source("..");` }
        : file,
    );
    expect(tailwindStylesReach(everywhere, "src/layouts/Page.astro")).toBe(
      true,
    );
  });
});

describe("the Style panel's view", () => {
  it("looks an element up by position and locks a computed class", async () => {
    const elements = await read(PAGE);
    const meta = astroElementsAsComponentMeta(elements);
    expect(meta.locationMap[byTag(elements, "p").key]).toMatchObject({
      tag: "p",
      className: "lead",
      classNameOffsets: { isExpression: false },
    });
    expect(
      meta.locationMap[byTag(elements, "div").key]!.classNameOffsets,
    ).toMatchObject({ isExpression: true });
    expect(
      meta.locationMap[byTag(elements, "h1").key]!.classNameOffsets,
    ).toBeUndefined();
    // Without Tailwind its classes are not utilities, and a computed one
    // still locks it.
    const rules = astroElementsAsComponentMeta(elements, "rule");
    expect(rules.locationMap[byTag(elements, "p").key]).toMatchObject({
      className: "",
      classNameOffsets: { isExpression: false },
    });
    expect(
      rules.locationMap[byTag(elements, "div").key]!.classNameOffsets,
    ).toMatchObject({ isExpression: true });
  });
});

describe("a text an .astro element's own source computes", () => {
  const source = `---
import { site } from "../data/site";
const title = "Hello";
const items = [{ name: "One" }, { name: "Two" }];
const { given } = Astro.props;
---
<h1>{title}</h1>
<h2>{site.name}</h2>
<ul>{items.map((item) => <li>{item.name}</li>)}</ul>
<p>{given}</p>
`;
  const files: Record<string, string> = {
    "src/pages/index.astro": source,
    "src/data/site.ts": `export const site = { name: "Shop" };`,
  };
  const computed = async (tag: string, shown: string) => {
    const projection = await project(source);
    const element = byTag(
      withTextExpressions(readAstroElements(projection), projection),
      tag,
    );
    return astroComputedTexts({
      path: "src/pages/index.astro",
      expressions: element.expressions ?? [],
      read: (path) => files[path],
      shown,
    })[0];
  };

  it("is found in the file, its lists and what it imports", async () => {
    expect((await computed("h1", "Hello"))!.origin).toMatchObject({
      path: "src/pages/index.astro",
      value: "Hello",
      line: 3,
    });
    expect((await computed("h2", "Shop"))!.origin).toMatchObject({
      path: "src/data/site.ts",
      value: "Shop",
    });
    const row = (await computed("li", "Two"))!.origin!;
    expect(source.slice(row.start, row.end)).toBe('"Two"');
    expect(await computed("p", "x")).toMatchObject({ line: 10, origin: null });
    expect(await computed("ul", "")).toBeUndefined();
  });

  it("keeps its place through an edit of the same file", async () => {
    const projection = await project(source);
    const held = withTextExpressions(readAstroElements(projection), projection);
    const edited = editAstroElement(source, held, byTag(held, "h1").key, {
      type: "attribute",
      name: "class",
      value: "big",
    });
    if (!edited.ok) throw new Error(edited.reason);
    const again = await project(edited.source);
    expect(edited.elements).toEqual(
      withTextExpressions(readAstroElements(again), again),
    );
  });
});

describe("a text the uses of an .astro component give it", () => {
  const files: Record<string, string> = {
    "tsconfig.json": `{
  // The site's own names for its folders.
  "compilerOptions": { "baseUrl": ".", "paths": { "@ui/*": ["src/ui/*"], "kit": ["src/ui/index.ts"] } }
}`,
    "src/ui/index.ts": `export { default as Hero } from "./Hero.astro";`,
    "src/pages/index.astro": `---
import { Hero } from "kit";
import List from "@ui/List.astro";
import { lead } from "../data/site";
const rows = [{ name: "One" }, { name: "Two" }];
const { slug } = Astro.params;
---
<Hero title="Tools &amp; parts" lead={lead} action="Start here" {...slug} />
<List rows={rows} heading={slug} />
<List rows={[{ name: "Three" }]} />
`,
    "src/data/site.ts": `export const lead = "For every project";`,
    "src/ui/Hero.astro": `---
import Button from "@ui/Button.astro";
const { title, lead, action, note = "No fee" } = Astro.props as Props;
---
<h1>{title}</h1>
<p>{lead}</p>
<small>{note}</small>
{action && <Button label={action} size="s" />}
`,
    "src/ui/Button.astro": `---
const { label } = Astro.props;
---
<a href="/">{label}</a>
`,
    "src/ui/List.astro": `---
const { rows, heading = "Rows" } = Astro.props;
---
<h2>{heading}</h2>
<ul>{rows.map((row) => <li>{row.name}</li>)}</ul>
`,
  };
  const computed = async (path: string, tag: string, shown: string) => {
    const uses = new Map(
      await Promise.all(
        ["src/pages/index.astro", "src/ui/Hero.astro"].map(
          async (file) =>
            [file, readComponentUses(await project(files[file]!))] as const,
        ),
      ),
    );
    const projection = await project(files[path]!);
    const element = byTag(
      withTextExpressions(readAstroElements(projection), projection),
      tag,
    );
    expect(readsComponentProps(element)).toBe(true);
    return astroComputedTexts({
      path,
      // As the server's answer arrives.
      expressions: JSON.parse(JSON.stringify(element.expressions)),
      read: (file) => files[file],
      uses,
      shown,
    });
  };
  const written = ({
    origin,
  }: {
    origin: { path: string; start: number; end: number } | null;
  }) =>
    origin && [
      origin.path,
      files[origin.path]!.slice(origin.start, origin.end),
    ];

  it("is found at the use, through the site's own import names", async () => {
    const hero = "src/ui/Hero.astro";
    const page = "src/pages/index.astro";
    expect(written((await computed(hero, "h1", "Tools & parts"))[0]!)).toEqual([
      page,
      '"Tools &amp; parts"',
    ]);
    expect(
      written((await computed(hero, "p", "For every project"))[0]!),
    ).toEqual(["src/data/site.ts", '"For every project"']);
    expect(written((await computed(hero, "small", "No fee"))[0]!)).toEqual([
      hero,
      '"No fee"',
    ]);
  });

  it("is followed through a component inside a component", async () => {
    const page = "src/pages/index.astro";
    expect(
      written((await computed("src/ui/Button.astro", "a", "Start here"))[0]!),
    ).toEqual([page, '"Start here"']);
    // The use itself, for what a component drew: the prop it shows, alone.
    const given = await computed("src/ui/Hero.astro", "Button", "Start here");
    expect(given.map(written)).toEqual([[page, '"Start here"']]);
  });

  it("is found in a list the page gives, by the row shown", async () => {
    const list = "src/ui/List.astro";
    for (const name of ["Two", "Three"]) {
      expect(written((await computed(list, "li", name))[0]!)).toEqual([
        "src/pages/index.astro",
        `"${name}"`,
      ]);
    }
  });

  it("stays in code where a use gives what cannot be read", async () => {
    const list = "src/ui/List.astro";
    expect((await computed(list, "h2", "my-page"))[0]!.origin).toBeNull();
    expect(written((await computed(list, "h2", "Rows"))[0]!)).toEqual([
      list,
      '"Rows"',
    ]);
  });

  it("is taken only whole where a spread may give another value", async () => {
    const hero = "src/ui/Hero.astro";
    expect(
      (await computed(hero, "h1", "New: Tools & parts"))[0]!.origin,
    ).toBeNull();
  });

  it("is found in a copy table a function answers with", async () => {
    const own: Record<string, string> = {
      "src/pages/index.astro": `---
import Home from "../views/Home.astro";
---
<Home locale="en" />`,
      "src/views/Home.astro": `---
import Hero from "../ui/Hero.astro";
import { getCopy, useTranslations } from "../copy";
import { upper } from "../copy/text";
const { locale } = Astro.props;
const copy = getCopy(locale).home;
const t = useTranslations(locale);
---
<Hero title={copy.title} lead={t("lead")} same={copy.same} loud={upper(copy.title)} />`,
      "src/ui/Hero.astro": `---
const { title, lead, same, loud } = Astro.props;
---
<h1>{title}</h1><p>{lead}</p><b>{same}</b><i>{loud}</i>`,
      "src/copy/text.ts": `export const upper = (text: string) => text.toUpperCase();
export async function later() { return "Later"; }`,
      "src/copy/index.ts": `import { en } from "./en";
import { fr } from "./fr";
const tables: Record<string, typeof en> = { en, fr };
export function getCopy(locale: string) {
  if (!locale) { return tables.en; }
  return tables[locale];
}
const ui = { en: { lead: "Fast" }, fr: { lead: "Vite" } } as const;
export function useTranslations(lang: keyof typeof ui) {
  return function t(key: "lead") { return ui[lang][key] || ui.en[key]; };
}`,
      "src/copy/en.ts": `export const en = { home: { title: "Hello", same: "OK" } };`,
      "src/copy/fr.ts": `export const fr = { home: { title: "Bonjour", same: "OK" } };`,
    };
    const uses = new Map(
      await Promise.all(
        ["src/pages/index.astro", "src/views/Home.astro"].map(
          async (file) =>
            [file, readComponentUses(await project(own[file]!))] as const,
        ),
      ),
    );
    const projection = await project(own["src/ui/Hero.astro"]!);
    const elements = withTextExpressions(
      readAstroElements(projection),
      projection,
    );
    const origin = (tag: string, shown: string) => {
      const found = astroComputedTexts({
        path: "src/ui/Hero.astro",
        expressions: JSON.parse(
          JSON.stringify(byTag(elements, tag).expressions),
        ),
        read: (file) => own[file],
        uses: JSON.parse(JSON.stringify([...uses])).reduce(
          (all: typeof uses, [file, of]: [string, never]) => all.set(file, of),
          new Map(),
        ),
        shown,
      })[0]!.origin;
      return found && [found.path, found.value];
    };
    expect(origin("h1", "Hello")).toEqual(["src/copy/en.ts", "Hello"]);
    expect(origin("h1", "Bonjour")).toEqual(["src/copy/fr.ts", "Bonjour"]);
    expect(origin("p", "Vite")).toEqual(["src/copy/index.ts", "Vite"]);
    // Written the same in two languages: which one is not known.
    expect(origin("b", "OK")).toBeNull();
    // What a function makes of a text is not the text.
    expect(origin("i", "HELLO")).toBeNull();
  });
});
