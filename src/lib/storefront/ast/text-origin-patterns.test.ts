// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseAstroTemplate } from "@/lib/storefront/source-language/astro-parser-client";
import { projectAstroTemplate } from "@/lib/storefront/source-language/astro-source-language";
import { startCoreAstroParser } from "@/lib/test-utils/local-astro-parser";
import { readAstroElements } from "./astro-element-source";
import {
  astroComputedTexts,
  componentComputedTexts,
  readComponentUses,
  withTextExpressions,
  writeTextLiteral,
} from "./text-origin";

/** Ways real sites write a text that stands somewhere else. */
let parser: Awaited<ReturnType<typeof startCoreAstroParser>>;
beforeAll(async () => {
  parser = await startCoreAstroParser();
});
afterAll(() => parser.dispose());

/** What `tag` of `path` says where the page shows `shown`. */
async function traced(
  files: Record<string, string>,
  path: string,
  tag: string,
  shown: string,
) {
  const uses = new Map<string, ReturnType<typeof readComponentUses>>();
  let expressions;
  for (const [file, source] of Object.entries(files)) {
    if (!file.endsWith(".astro")) continue;
    const parsed = await parseAstroTemplate(parser.bound, source);
    const projection =
      parsed.status === "confirmed"
        ? projectAstroTemplate(source, parsed.result)
        : null;
    if (!projection?.ok) throw new Error(file);
    uses.set(file, readComponentUses(projection));
    if (file !== path) continue;
    expressions = withTextExpressions(
      readAstroElements(projection),
      projection,
    ).find((element) => element.tag === tag)?.expressions;
  }
  return astroComputedTexts({
    path,
    expressions: expressions ?? [],
    read: (file) => files[file],
    uses,
    shown,
    paths: Object.keys(files),
  });
}
const places = async (...of: Parameters<typeof traced>) =>
  (await traced(...of)).map(
    ({ origin }) => origin && `${origin.path}: ${origin.value}`,
  );

describe("a text given in a slot", () => {
  const files = {
    "src/pages/index.astro": `---
import Hero from "../Hero.astro";
---
<Hero><Fragment slot="title">Free for <b>all</b> & more</Fragment>Get it</Hero>
`,
    "src/Hero.astro": `---
import Title from "./Title.astro";
const { title = await Astro.slots.render("title") } = Astro.props;
---
<Title title={title} /><a><slot /></a>
`,
    "src/Title.astro": `---
const { title, as: Tag = "h2" } = Astro.props;
---
<Tag set:html={title} />
`,
  };

  it("is found through the components it goes through", async () => {
    const found = await traced(files, "src/Title.astro", "Tag", "Free for & more");
    expect(found.map(({ origin }) => origin?.value)).toEqual([
      "Free for",
      "all",
      "& more",
    ]);
    const source = files["src/pages/index.astro"];
    expect(writeTextLiteral(source, found[0]!.origin!, "A {b} <i>")).toBe(
      source.replace("Free for", "A &#123;b&#125; &lt;i&gt;"),
    );
  });

  it("is found where the slot stands in an element", async () => {
    expect(await places(files, "src/Hero.astro", "a", "Get it")).toEqual([
      "src/pages/index.astro: Get it",
    ]);
  });
});

describe("a text of a file that is not named", () => {
  const files = {
    "src/pages/index.astro": `---
import { use } from "../i18n";
const t = use(Astro.currentLocale);
---
<p>{t.nav.home}: <b /></p><h1>{t.more.top}</h1>
`,
    "src/i18n.ts": `
const modules = import.meta.glob("./lang/*.ts", { eager: true });
const all: Record<string, any> = {};
for (const [path, mod] of Object.entries(modules)) {
  all[path.slice(7, -3)] = mod.default;
}
export function use(locale = "en") {
  const t = all[locale] ?? all["en"];
  return { ...t, more: { top: "To the top", ...t.more } };
}
`,
    "src/lang/en.ts": `export default { nav: { home: "Home" }, more: {} };`,
    "src/lang/fr.ts": `export default { nav: { home: "Accueil" }, more: {} };`,
  };

  it("is found in the one that says it", async () => {
    expect(
      await places(files, "src/pages/index.astro", "p", "Accueil:"),
    ).toEqual(["src/lang/fr.ts: Accueil"]);
    expect(
      await places(files, "src/pages/index.astro", "h1", "To the top"),
    ).toEqual(["src/i18n.ts: To the top"]);
  });
});

describe("a text that goes through the site's own functions", () => {
  it("is followed from what they are given", async () => {
    const files = {
      "site.config.ts": `import { define } from "./src/define";
export default define({ title: "Paper", posts: [{ name: "One" }, { name: "Two" }] });`,
      "src/define.ts": "export const define = (config: any) => config;",
      "src/sorted.ts":
        "export function sorted(list: any[]) { return list.filter((one) => one.name).sort(); }",
      "src/pages/index.astro": `---
import config from "../../site.config";
import { sorted } from "../sorted";
const posts = sorted(config.posts);
---
<h1>{config.title}</h1><ul>{posts.map((post) => <li>{post.name}</li>)}</ul>
`,
    };
    const page = "src/pages/index.astro";
    expect(await places(files, page, "h1", "Paper")).toEqual([
      "site.config.ts: Paper",
    ]);
    expect(await places(files, page, "li", "Two")).toEqual([
      "site.config.ts: Two",
    ]);
  });

  it("is not taken where the function may say something else", async () => {
    const files = {
      "src/pages/index.astro": `---
import { shout } from "../shout";
const title = "Hello";
---
<h1>{shout(title)}</h1>
`,
      "src/shout.ts":
        "export const shout = (text: string) => text.toUpperCase();",
    };
    expect(
      await places(files, "src/pages/index.astro", "h1", "HELLO"),
    ).toEqual([null]);
  });
});

describe("rows put together by code", () => {
  it("still say where each was written", async () => {
    const files = {
      "src/pages/index.astro": `---
const rows = [{ of: "a", name: "One" }, { of: "b", name: "Two" }];
const groups: any[] = [];
for (const row of rows) groups.push({ rows: [row] });
const byName = new Map();
for (const row of rows) {
  if (!byName.has(row.of)) byName.set(row.of, []);
  byName.get(row.of).push(row);
}
---
{groups.map(({ rows }) => rows.map(({ name }) => <b>{name}</b>))}
{byName.get("a").map((row) => <i>{row.name}</i>)}
`,
    };
    const page = "src/pages/index.astro";
    expect(await places(files, page, "b", "Two")).toEqual([`${page}: Two`]);
    expect(await places(files, page, "i", "One")).toEqual([`${page}: One`]);
  });
});

it("writes a text given in a slot as a text, not as markup", async () => {
  const files = {
    "src/pages/index.astro": `---
import Cta from "../Cta.astro";
const t = { all: "All posts" };
---
<Cta>{t.all} <svg /></Cta>
`,
    "src/Cta.astro": "<a><slot /></a>\n",
  };
  const [{ origin }] = await traced(files, "src/Cta.astro", "a", "All posts");
  const after = writeTextLiteral(files["src/pages/index.astro"], origin!, "A & <b>");
  expect(after).toContain('all: "A & <b>"');
  files["src/pages/index.astro"] = after;
  expect(await places(files, "src/Cta.astro", "a", "A & <b>")).toEqual([
    "src/pages/index.astro: A & <b>",
  ]);
});

describe("a React component's text", () => {
  const of = (page: string, snippet: string, shown: string, renderPath: string[] = []) => {
    const before = page.slice(0, page.indexOf(snippet)).split("\n");
    return componentComputedTexts({
      path: "src/a.tsx",
      key: `${before.length}:${before.at(-1)!.length + 1}`,
      read: (path) => (path === "src/a.tsx" ? page : undefined),
      renderPath,
      shown,
    }).map(({ origin }) => origin?.value ?? null);
  };

  it("is found beside an icon, in a part of a component", () => {
    const page = `const Card = () => null;
Card.Cta = function Cta({ children }) { return <div>{children}</div>; };
export const A = () => <Card.Cta><svg />Read on</Card.Cta>;`;
    expect(of(page, "<div>", "Read on", ["src/a.tsx:3:24@0"])).toEqual([
      "Read on",
    ]);
  });

  it("is found where only the other way draws an element", () => {
    const page = `const title = "Plain";
export const A = ({ href }) => <h3>{href ? <a href={href}>{title}</a> : title}</h3>;`;
    expect(of(page, "<h3>", "Plain")).toEqual(["Plain"]);
  });

  it("is found where the component hands on the rest of what it is given", () => {
    const page = `function Link(props) {
  const { external, ...rest } = props;
  return <a {...rest} />;
}
export const A = () => <Link external href="/x">Read on</Link>;`;
    expect(of(page, "<a {", "Read on", ["src/a.tsx:5:24@0"])).toEqual([
      "Read on",
    ]);
  });

  it("is found in a fragment a row of a list holds", () => {
    const page = `const ROWS = [{ children: <>One way</> }, { children: <>Another</> }];
const Row = ({ children }) => <p>{children}</p>;
export const A = () => <div>{ROWS.map((row, i) => <Row key={i} {...row} />)}</div>;`;
    expect(of(page, "<p>", "Another", ["src/a.tsx:3:51@1#1"])).toEqual([
      "Another",
    ]);
  });

  it("is what the last that names it gives", () => {
    const page = `const some = { title: "Spread" };
const Row = ({ title = "Unsaid" }) => <p>{title}</p>;
export const A = () => <div><Row title="Written" {...some} /><Row {...some} title="Written" /><Row {...{}} /></div>;`;
    const at = (column: number, shown: string) =>
      of(page, "<p>", shown, [`src/a.tsx:3:${column}@0`]);
    const line = page.split("\n")[2]!;
    const uses = [...line.matchAll(/<Row/g)].map(({ index }) => index + 1);
    expect(at(uses[0]!, "Spread")).toEqual(["Spread"]);
    expect(at(uses[1]!, "Written")).toEqual(["Written"]);
    expect(at(uses[2]!, "Unsaid")).toEqual(["Unsaid"]);
    expect(at(uses[0]!, "Written")).not.toContain("Written");
  });

  it("does not take a name the rest no longer has", () => {
    const page = `const Button = ({ children, ...rest }) => <b {...rest} />;
export const A = () => <Button>Read on</Button>;`;
    expect(of(page, "<b {", "Read on", ["src/a.tsx:2:24@0"])).not.toContain(
      "Read on",
    );
  });
});

/** Each of these would be written where the page does not take it from. */
describe("a text that may come from elsewhere is not offered", () => {
  const react = (
    files: Record<string, string> | string,
    snippet: string,
    shown: string,
    renderPath: string[] = [],
    language?: string,
  ) => {
    const all: Record<string, string> =
      typeof files === "string" ? { "src/a.tsx": files } : files;
    const page = all["src/a.tsx"]!;
    const before = page.slice(0, page.indexOf(snippet)).split("\n");
    return componentComputedTexts({
      path: "src/a.tsx",
      key: `${before.length}:${before.at(-1)!.length + 1}`,
      read: (path) => all[path],
      renderPath,
      shown,
      paths: Object.keys(all),
      ...(language ? { language } : {}),
    }).map(({ origin }) => origin && `${origin.path}: ${origin.value}`);
  };
  const none = (found: readonly unknown[]) =>
    expect(found.filter((origin) => origin)).toEqual([]);

  it.each(['links.get(label) ?? "/"', "links.has(label)"])(
    "when a map is asked by it: %s",
    (use) =>
      none(
        react(
          `const label = "Buy";
const links = new Map([["Buy", "/buy"]]);
export const A = () => <a title={${use}}>{label}</a>;`,
          "<a",
          "Buy",
        ),
      ),
  );

  it("when a map is filled by it", () =>
    none(
      react(
        `const label = "Buy";
const links = new Map();
links.set(label, "/buy");
export const A = () => <a href={links.get("Buy")}>{label}</a>;`,
        "<a",
        "Buy",
      ),
    ));

  it("when an attribute after a spread says it too", () => {
    const page = `const some = { children: "Save" };
export const A = () => <p {...some} children={"Save"} />;`;
    const spread = componentComputedTexts({
      path: "src/a.tsx",
      key: "2:24",
      read: () => page,
      renderPath: [],
      shown: "Save",
    }).find(({ origin }) => origin && origin.start < page.indexOf("\n"));
    expect(spread).toBeUndefined();
  });

  it("when another file of a folder is asked for", () =>
    none(
      react(
        {
          "src/a.tsx": `const copy = import.meta.glob("./copy/*.ts", { eager: true, import: "default" });
export const A = () => <p>{copy["./copy/fr.ts"]}</p>;`,
          "src/copy/en.ts": 'export default "Save";',
          "src/copy/fr.ts": 'export default "Save";',
        },
        "<p>",
        "Save",
        [],
        "en",
      ).filter((origin) => origin !== "src/copy/fr.ts: Save"),
    ));

  it("when the name asked for is another language's", () =>
    none(
      react(
        {
          "src/a.tsx": `const all = {};
for (const [lang, text] of [["en", {brand: "Acme"}], ["fr", {brand: "Acme"}]]) all[lang] = text;
export const A = () => <p>{all["fr"].brand}</p>;`,
        },
        "<p>",
        "Acme",
        [],
        "en",
      ),
    ));

  it.each([
    'function fill(x) { x.title = "Save"; } fill(data);',
    "const fill = (x) => { x.title = other(); return x; }; fill(data);",
    "function fill(x) { Object.assign(x, other()); } fill(data);",
  ])("when a function sets it: %s", (code) =>
    none(
      react(
        `const data = { title: "Save" };
${code}
export const A = () => <p>{data.title}</p>;`,
        "<p>",
        "Save",
      ),
    ));

  it("when a list is turned round, and its place says another", () => {
    const at = (code: string, shown: string) =>
      react(
        `const t = ["Home", "Home Page"];
${code}
export const A = () => <h1>{t[0]}</h1>;`,
        "<h1>",
        shown,
      );
    expect(at("t.reverse();", "Home Page")).toEqual(["src/a.tsx: Home Page"]);
    expect(
      at("function turn(a) { a.reverse(); } turn(t);", "Home Page"),
    ).toEqual(["src/a.tsx: Home Page"]);
  });

  it("when a list is given rows that are not read", () =>
    none(
      react(
        `const rows = [];
rows.push({ name: "One" });
rows.push(...other);
export const A = () => <ul>{rows.map((row) => <li>{row.name}</li>)}</ul>;`,
        "<li>",
        "One",
      ),
    ));

  it("when what stands for a missing one says it too", () => {
    none(
      react(
        `const labels = {};
for (const r of [{ k: "footer", v: "Contact" }]) labels[r.k] = r.v;
export const A = () => <h1>{labels["header"] ?? "Contact"}</h1>;`,
        "<h1>",
        "Contact",
      ),
    );
    none(
      react(
        `const labels = { footer: "Contact" };
export const A = ({ k }) => <h1>{labels[k] ?? "Contact"}</h1>;`,
        "<h1>",
        "Contact",
      ),
    );
    none(
      react(
        `const labels = new Map([["footer", "Contact"]]);
export const A = ({ k }) => <h1>{labels.get(k) ?? "Contact"}</h1>;`,
        "<h1>",
        "Contact",
      ),
    );
  });

  it("when two expressions may both have drawn it", () =>
    none(
      react(
        `export const A = ({ show }) => <p>{show && "Save"}{"Save"}</p>;`,
        "<p>",
        "Save",
      ),
    ));

  it("when a slot has its own text for it", async () => {
    const files = {
      "src/pages/index.astro": `---
import Card from "../Card.astro";
---
<Card /><Card>Default</Card>
`,
      "src/Card.astro": "<h2><slot>Default</slot></h2>\n",
    };
    none(await places(files, "src/Card.astro", "h2", "Default"));
    files["src/pages/index.astro"] = files["src/pages/index.astro"].replace(
      ">Default<",
      ">Other<",
    );
    expect(await places(files, "src/Card.astro", "h2", "Default")).toEqual([
      "src/Card.astro: Default",
    ]);
  });
});

it("tells texts apart without trying every way to part them", () => {
  const names = Array.from({ length: 20 }, (_, index) => `x${index}`);
  const page = `export const A = ({ ${names.join(", ")} }) => <p>${names
    .map((name) => `{${name}}:`)
    .join("")}!</p>;`;
  const from = performance.now();
  componentComputedTexts({
    path: "src/a.tsx",
    key: `1:${page.indexOf("<p>") + 1}`,
    read: () => page,
    renderPath: [],
    shown: ":".repeat(2000),
  });
  expect(performance.now() - from).toBeLessThan(1000);
});

it("keeps a line break in a text between the tags of a component", () => {
  const page = `const copy = <>A caption</>;
export const A = () => <pre>{copy}</pre>;`;
  const [{ origin }] = componentComputedTexts({
    path: "src/a.tsx",
    key: "2:24",
    read: () => page,
    renderPath: [],
    shown: "A caption",
  });
  expect(writeTextLiteral(page, origin!, "First\nSecond")).toContain(
    '<>{"First\\nSecond"}</>',
  );
});
