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
  holdsTextLiteral,
  readsComponentProps,
  withTextExpressions,
  writeTextLiteral,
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
<Hero title="Tools & parts" lead={lead} action="Start here" {...slug} />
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
      '"Tools & parts"',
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

  it("is found where the site's middleware gives it to every page", async () => {
    const own: Record<string, string> = {
      "src/middleware.ts": `import { defineMiddleware } from "astro:middleware";
import { getCopy } from "./copy";
export const onRequest = defineMiddleware((context, next) => {
  context.locals.copy = getCopy("en");
  Object.assign(context.locals, { site: { name: "Shop" } });
  context.locals.user = readUser();
  return next();
});`,
      "src/copy.ts": `const tables = { en: { home: { title: "Hello", ok: "OK" } }, fr: { home: { title: "Bonjour", ok: "OK" } } };
export const getCopy = (locale: string) => tables[locale];`,
      "src/pages/index.astro": `---
import Title from "../ui/Title.astro";
const { copy: t } = Astro.locals;
---
<h1>{t.home.title}</h1><p>{Astro.locals.site.name}</p><i>{t.home.ok}</i><b>{Astro.locals.user.name}</b><u>{Astro.locals.other}</u>
<Title text={t.home.title} />`,
      "src/ui/Title.astro": `---
const { text } = Astro.props;
---
<h2>{text}</h2>`,
    };
    const page = "src/pages/index.astro";
    const uses = new Map([
      [page, readComponentUses(await project(own[page]!))] as const,
    ]);
    const origin = async (path: string, tag: string, shown: string) => {
      const projection = await project(own[path]!);
      const element = byTag(
        withTextExpressions(readAstroElements(projection), projection),
        tag,
      );
      const found = astroComputedTexts({
        path,
        expressions: JSON.parse(JSON.stringify(element.expressions)),
        read: (file) => own[file],
        uses,
        shown,
      })[0]!.origin;
      return found && [found.path, found.value];
    };
    const hello = ["src/copy.ts", "Hello"];
    expect(await origin(page, "h1", "Hello")).toEqual(hello);
    expect(await origin("src/ui/Title.astro", "h2", "Hello")).toEqual(hello);
    expect(await origin(page, "p", "Shop")).toEqual([
      "src/middleware.ts",
      "Shop",
    ]);
    // The same in two languages, of which the code says one.
    expect(await origin(page, "i", "OK")).toEqual(["src/copy.ts", "OK"]);
    // Not written in the site, and never given.
    expect(await origin(page, "b", "Ann")).toBeNull();
    expect(await origin(page, "u", "x")).toBeNull();
    // A page may give its own value: only the very text is taken.
    expect(await origin(page, "h1", "Hello!")).toBeNull();
  });

  describe("across content files, spreads and markup", () => {
    const own: Record<string, string> = {
      "src/content.config.ts": `import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
const products = defineCollection({ loader: glob({ pattern: "**/*.md", base: "./src/goods" }) });
export const collections = { products };`,
      "src/goods/bolt.md": `---
title: Hex bolts
main: { alt: "A bolt" }
---
Body`,
      "src/goods/nut.md": `---
title: Nuts
main: { alt: A bolt }
---`,
      "src/content/blog/post.md": `---
title: Nuts
---`,
      "src/entries.ts": `import { getCollection } from "astro:content";
export async function entriesFor(name) {
  const entries = await getCollection("products");
  return entries.sort((a, b) => a.id - b.id);
}`,
      "src/copy.ts": `const tables = { en: { tabs: { a: { heading: "Tools" } }, hero: 'Equip <b>Shop</b> now', quotes: [{ said: "Great", by: "Ann" }], menu: "Blog" }, fr: { tabs: { a: { heading: "Outils" } }, hero: "Equipez", quotes: [], menu: "Blog" } };
export const getCopy = (locale) => tables[locale];`,
      "src/pages/index.astro": `---
import Card from "../ui/Card.astro";
import Tabs from "../ui/Tabs.astro";
import { entriesFor } from "../entries";
import { getCopy } from "../copy";
const goods = await entriesFor("products");
const copy = getCopy(Astro.currentLocale);
const quotes = copy.quotes.map((quote) => ({ ...quote, picture: "/a.png" }));
const first = { title: "Before", ...readOther() };
---
{goods.map((product) => <Card product={product} />)}
<Tabs title={copy.hero} tabs={[{ ...copy.tabs.a, icon: "x" }]} />
{quotes.map((quote) => <p>{quote.said}</p>)}
{quotes.map((quote) => <Card {...quote} />)}
<nav>{copy.menu}</nav><i>{first.title}</i>`,
      "src/ui/Card.astro": `---
const { product, by } = Astro.props;
---
<h3>{product.data.title}</h3><small>{product.data.main.alt}</small><em>{by}</em><u>{product.id}</u>`,
      "src/ui/Tabs.astro": `---
const { title, tabs } = Astro.props;
---
<h1><Fragment set:html={title} /></h1>{tabs.map((tab) => <li>{tab.heading}</li>)}`,
      "src/pages/[id].astro": `---
import { getCollection } from "astro:content";
export async function getStaticPaths() {
  const goods = await getCollection("products");
  return goods.map((good) => ({ params: { id: good.id }, props: { good } }));
}
const { good } = Astro.props;
---
<h2>{good.data.title}</h2>`,
    };
    const page = "src/pages/index.astro";
    const at = async (path: string, tag: string, shown: string, language?: string) => {
      const uses = new Map([
        [page, readComponentUses(await project(own[page]!))] as const,
      ]);
      const projection = await project(own[path]!);
      const element = byTag(
        withTextExpressions(readAstroElements(projection), projection),
        tag,
      );
      return astroComputedTexts({
        path,
        expressions: JSON.parse(JSON.stringify(element.expressions)),
        read: (file) => own[file],
        paths: Object.keys(own),
        uses,
        shown,
        language,
      }).map(({ origin }) => origin);
    };
    const places = async (...of: Parameters<typeof at>) =>
      (await at(...of)).map((origin) => origin && [origin.path, origin.value]);

    it("finds a content file's field", async () => {
      const card = "src/ui/Card.astro";
      const [origin] = await at(card, "h3", "Hex bolts");
      expect(origin).toMatchObject({ path: "src/goods/bolt.md", kind: "yaml" });
      expect(
        writeTextLiteral(own["src/goods/bolt.md"]!, origin!, "Bolts: new"),
      ).toContain('title: "Bolts: new"\nmain:');
      // Of this collection, not of the one that says it too.
      expect(await places(card, "h3", "Nuts")).toEqual([
        ["src/goods/nut.md", "Nuts"],
      ]);
      expect(await places("src/pages/[id].astro", "h2", "Hex bolts")).toEqual([
        ["src/goods/bolt.md", "Hex bolts"],
      ]);
      // Said by two entries, changed by a schema, and not a field.
      expect(await places(card, "small", "A bolt")).toEqual([null]);
      expect(await places(card, "h3", "HEX BOLTS")).toEqual([null]);
      expect(await places(card, "u", "bolt")).toEqual([null]);
    });

    it("finds what an object or a use takes from another", async () => {
      expect(await places("src/ui/Tabs.astro", "li", "Tools")).toEqual([
        ["src/copy.ts", "Tools"],
      ]);
      expect(await places(page, "p", "Great")).toEqual([["src/copy.ts", "Great"]]);
      expect(await places("src/ui/Card.astro", "em", "Ann")).toEqual([
        ["src/copy.ts", "Ann"],
      ]);
      // What is spread after it may replace it.
      expect(await places(page, "i", "Before")).toEqual([null]);
    });

    it("finds each text of a markup string", async () => {
      const runs = await at("src/ui/Tabs.astro", "h1", "Equip now");
      expect(runs.map((run) => run?.value)).toEqual(["Equip", "Shop", "now"]);
      const source = own["src/copy.ts"]!;
      const after = writeTextLiteral(source, runs[1]!, "It's <new>");
      expect(after).toContain("'Equip <b>It\\'s &lt;new&gt;</b> now'");
      expect(holdsTextLiteral(source, runs[1]!)).toBe(true);
      expect(holdsTextLiteral(after, runs[1]!)).toBe(false);
      expect(await places("src/ui/Tabs.astro", "h1", "Equip later")).toEqual([null]);
    });

    it("takes the page's language where two say the same", async () => {
      expect(await places(page, "nav", "Blog")).toEqual([null]);
      const [en] = await at(page, "nav", "Blog", "en-US");
      const [fr] = await at(page, "nav", "Blog", "fr");
      const source = own["src/copy.ts"]!;
      expect(en!.start).toBe(source.indexOf('"Blog"'));
      expect(fr!.start).toBe(source.lastIndexOf('"Blog"'));
      expect(await places(page, "nav", "Blog", "de")).toEqual([null]);
    });
  });

  describe("does not take a text that only looks like the one shown", () => {
    const CARD = `---
const { title, item } = Astro.props;
---
<h2>{title}</h2><h3>{item.title}</h3>`;
    const CONFIG = (loader: string) =>
      `export const collections = { posts: defineCollection({ loader: ${loader} }) };`;
    const POSTS = `import { getCollection, getEntry } from "astro:content";\n`;
    /** What the first `tag` of a page is said to be written as. */
    const origins = async (
      code: string,
      body: string,
      shown: string,
      more: Record<string, string> = {},
      [path, tag]: readonly [string, string] = ["src/pages/index.astro", "h1"],
      language?: string,
    ) => {
      const page = "src/pages/index.astro";
      const own: Record<string, string> = {
        [page]: `---\nimport Card from "../ui/Card.astro";\n${code}\n---\n${body}`,
        "src/ui/Card.astro": CARD,
        ...more,
      };
      const uses = new Map([
        [page, readComponentUses(await project(own[page]!))] as const,
      ]);
      const projection = await project(own[path]!);
      const element = byTag(
        withTextExpressions(readAstroElements(projection), projection),
        tag,
      );
      return astroComputedTexts({
        path,
        expressions: JSON.parse(JSON.stringify(element.expressions)),
        read: (file) => own[file],
        paths: Object.keys(own),
        uses,
        shown,
        language,
      }).map(({ origin }) => origin && [origin.path, origin.value]);
    };
    const h2 = ["src/ui/Card.astro", "h2"] as const;
    const h3 = ["src/ui/Card.astro", "h3"] as const;
    const page = "src/pages/index.astro";

    it("where something given after it takes its place", async () => {
      for (const [body, at] of [
        ['<Card title="Same" {...{ title: String("Same") }} />', h2],
        ['<Card {...{ title: "Same" }} title={read()} />', h2],
        ['<Card item={{ title: "Same", ...read() }} />', h3],
        ['<Card item={{ ...{ title: "Same" }, title: read() }} />', h3],
      ] as const) {
        expect(await origins("", body, "Same", {}, at), body).toEqual([null]);
      }
      for (const [body, at] of [
        ['<Card {...read()} title="Same" />', h2],
        // Nothing says that it has a title: the very text is the one written.
        ['<Card title="Same" {...read()} />', h2],
        ['<Card {...read()} {...{ title: "Same" }} />', h2],
        ['<Card item={{ ...read(), title: "Same" }} />', h3],
      ] as const) {
        expect(await origins("", body, "Same", {}, at), body).toEqual([
          [page, "Same"],
        ]);
      }
    });

    it("where it is given another value before it is shown", async () => {
      const p = `const p = { title: "Same" }; p.title = String("Same");`;
      expect(await origins(p, "<Card {...p} />", "Same", {}, h2)).toEqual([null]);
      expect(await origins(p, "<Card item={p} />", "Same", {}, h3)).toEqual([null]);
      expect(await origins(p, "<h1>{p.title}</h1>", "Same")).toEqual([null]);
      const data = { "src/d.ts": `export const item = { title: "Same", by: "Ann" };` };
      const d = `import { item } from "../d"; item.title = read();`;
      expect(await origins(d, "<h1>{item.title}</h1>", "Same", data)).toEqual([null]);
      expect(await origins(d, "<h1>{item.by}</h1>", "Ann", data)).toEqual([
        ["src/d.ts", "Ann"],
      ]);
      const locals = (code: string) => ({
        "src/middleware.ts": `export const onRequest = (context, next) => {
  context.locals.site = { name: "Shop" };
  ${code}
};`,
      });
      const shown = "<h1>{Astro.locals.site.name}</h1>";
      expect(await origins("", shown, "Shop", locals(""))).toEqual([
        ["src/middleware.ts", "Shop"],
      ]);
      expect(
        await origins("Astro.locals.site = read();", shown, "Shop", locals("")),
      ).toEqual([null]);
      expect(
        await origins("", shown, "Shop", locals("Object.assign(context.locals.site, read());")),
      ).toEqual([null]);
      expect(
        await origins("", shown, "Shop", {
          ...locals(""),
          "src/middleware.ts": `export { onRequest } from "./own";`,
          "src/own.ts": locals("")["src/middleware.ts"],
        }),
      ).toEqual([["src/own.ts", "Shop"]]);
    });

    it("is given to a component as it is written", async () => {
      // Astro gives `&amp;` between a prop's quotes on as five letters.
      const body = `<Card title="Saw &amp; co" />`;
      expect(await origins("", body, "Saw & co", {}, h2)).toEqual([null]);
      expect(await origins("", body, "Saw &amp; co", {}, h2)).toEqual([
        [page, "Saw &amp; co"],
      ]);
      const source = `<Card title="Saw" />`;
      const literal = { start: 12, end: 17, value: "Saw", kind: "prop" as const };
      for (const [value, expected] of [
        ["A & B <b>", `"A & B <b>"`],
        [`12" saw`, `'12" saw'`],
        [`It's 12"`, `{"It's 12\\""}`],
      ] as const) {
        expect(writeTextLiteral(source, literal, value)).toBe(
          `<Card title=${expected} />`,
        );
      }
      expect(holdsTextLiteral(source, literal)).toBe(true);
      const projection = await project(`<Image alt="A &amp; B" /><img alt="A &amp; B" />`);
      const elements = readAstroElements(projection);
      const alts = elements.map(({ attributes }) => attributes.alt);
      expect(alts).toMatchObject([{ value: "A &amp; B" }, { value: "A & B" }]);
      const write = (tag: string) => {
        const done = editAstroElement(
          projection.source,
          elements,
          elements.find((element) => element.tag === tag)!.key,
          { type: "attribute", name: "alt", value: "C & D" },
        );
        return done.ok && done.source;
      };
      expect(write("Image")).toContain(`<Image alt="C & D" />`);
      expect(write("img")).toContain(`<img alt="C &amp; D" />`);
    });

    it("of another entry or another collection", async () => {
      const posts = (loader: string, files: Record<string, string>) => ({
        "src/content.config.ts": CONFIG(loader),
        ...files,
      });
      const YAML = "[{ id: a, title: News }, { id: b, title: Old }, { id: c, title: Old }]";
      const shown = (id: string) =>
        [`${POSTS}const e = await getEntry("posts", "${id}");`, "<h1>{e.data.title}</h1>"] as const;
      const list = posts(`file("src/p.yaml")`, { "src/p.yaml": YAML });
      expect(await origins(...shown("a"), "News", list)).toEqual([["src/p.yaml", "News"]]);
      // Said by two, yet only one is asked for.
      expect(await origins(...shown("c"), "Old", list)).toEqual([["src/p.yaml", "Old"]]);
      expect(await origins(...shown("b"), "News", list)).toEqual([null]);
      expect(await origins(...shown("z"), "News", list)).toEqual([null]);
      const alias = posts(`file("src/p.yaml")`, {
        "src/p.yaml": "[{ id: a, copy: &t News, title: *t }, { id: b, title: News }]",
      });
      expect(await origins(...shown("a"), "News", alias)).toEqual([null]);
      const all = [
        `${POSTS}const all = await getCollection("posts");`,
        "{all.map((e) => <h1>{e.data.title}</h1>)}",
      ] as const;
      expect(await origins(...all, "News", list)).toEqual([["src/p.yaml", "News"]]);
      expect(await origins(...all, "News", alias)).toEqual([null]);
      const pages = { "src/content/blog/a.md": "---\ntitle: News\n---" };
      for (const loader of ["fetchFromApi()", `glob({ pattern: "en/*.md", base: "src/content" })`]) {
        expect(await origins(...all, "News", posts(loader, pages)), loader).toEqual([null]);
      }
      expect(
        await origins(`${POSTS}const all = await getCollection(read());`, all[1], "News", pages),
      ).toEqual([null]);
    });

    it("that an address or a table goes by", async () => {
      const route = `export async function getStaticPaths() {
  const slug = "bolt"; const name = "Bolt";
  return [{ params: { slug }, props: { slug, name } }];
}`;
      expect(await origins(route, "<h1>{Astro.props.slug}</h1>", "bolt")).toEqual([null]);
      expect(await origins(route, "<h1>{Astro.props.name}</h1>", "Bolt")).toEqual([[page, "Bolt"]]);
      const cats = `const cats = ["Tools"]; const MAP = { Tools: ["Saw"] };`;
      const body = "{cats.map((cat) => <section><h1>{cat}</h1>{MAP[cat].map((x) => <b>{x}</b>)}</section>)}";
      expect(await origins(cats, body, "Tools")).toEqual([null]);
      expect(await origins(cats, body, "Saw", {}, [page, "b"])).toEqual([[page, "Saw"]]);
      const item = `const item = { href: "/a", label: "A" };`;
      expect(await origins(item, "<h1>{item.href}</h1>", "/a")).toEqual([null]);
    });

    it("in another language, or in what is no table of languages", async () => {
      const copy = {
        "src/copy.ts": `const T = { en: { menu: "Blog" }, fr: { menu: "Blog" } };
export const getCopy = (locale) => T[locale];`,
      };
      const source = copy["src/copy.ts"];
      const ask = (given: string) =>
        [`import { getCopy } from "../copy"; const t = getCopy(${given});`, "<h1>{t.menu}</h1>", "Blog", copy] as const;
      expect(await origins(...ask("read()"), [page, "h1"], "en")).toHaveLength(1);
      expect(await origins(...ask("read()"), [page, "h1"], "de")).toEqual([null]);
      // The code says which; the page's own language does not change it.
      expect(await origins(...ask(`"fr"`), [page, "h1"], "en")).toEqual([["src/copy.ts", "Blog"]]);
      expect(source.indexOf("Blog")).toBeLessThan(source.lastIndexOf("Blog"));
      const status = `const S = { yes: { label: "OK" }, no: { label: "OK" } };`;
      expect(
        await origins(status, "<h1>{S[read()].label}</h1>", "OK", {}, [page, "h1"], "no"),
      ).toEqual([null]);
    });

    it("in markup whose other forms are not known", async () => {
      const card = { "src/ui/Card.astro": "---\nconst { title } = Astro.props;\n---\n<h2 set:html={title} />" };
      const one = `<Card title="Built for <b>Bolts</b>" />`;
      expect(await origins("", one, "Built for", card, h2)).toEqual([
        [page, "Built for"],
        [page, "Bolts"],
      ]);
      expect(
        await origins("", `${one}<Card title={read()} />`, "Built for", card, h2),
      ).toEqual([[page, "Built for"]]);
      expect(
        await origins("", `${one}<Card title="Built for <svg></svg><b>Nuts</b>" />`, "Built for", card, h2),
      ).toEqual([null]);
    });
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
