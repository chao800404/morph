import { describe, expect, it } from "vitest";

import {
  astroComponentLevels,
  componentLevels,
  findComponentField,
  type ComponentField,
} from "./component-fields";
import { editSourceList, isPlainSourceList } from "./source-list-edit";
import type { AstroComponentUse, PlacedLiteral } from "./text-origin";

const at = (source: string, needle: string) => {
  const lines = source.slice(0, source.indexOf(needle)).split("\n");
  return `${lines.length}:${lines.at(-1)!.length + 1}`;
};
const said = (field: ComponentField): unknown =>
  field.kind === "group"
    ? Object.fromEntries(field.fields.map((one) => [one.label, said(one)]))
    : field.kind === "list"
      ? field.rows.map(said)
      : field.kind === "picture"
        ? `picture ${field.picture.specifier}`
        : field.kind === "code"
          ? `code ${field.value}`
          : "literal" in field
            ? `${field.kind} ${field.literal.value}`
            : `${field.kind} ${field.text.origin!.value}`;

const PAGE = "src/routes/index.tsx";
const page = `import hero from "@/images/hero.avif";
import { cards } from "@/data/cards";
const run = () => {};
export default () => (
  <main>
    <Hero title="Tools" cta={{ label: "Shop", href: "/shop" }} picture={hero}
      photo="/a/b.webp" variant="big" rating={4} className="x" onPick={run} cards={cards} total={count()} />
    <Hero title="Other" {...more} />
  </main>
);
`;
const files: Record<string, string> = {
  [PAGE]: page,
  "src/data/cards.ts": `export const cards = [
  { id: "a", title: "One", tags: ["x"] },
  { id: "b", title: "Two", tags: [] },
];
`,
};
const read = (path: string) => files[path];

describe("the fields of a component's use", () => {
  it("are what it is given: texts, links, pictures, objects and lists", () => {
    const [level, ...rest] = componentLevels({
      read,
      renderPath: [
        "src/ui/Hero.tsx:2:3@0",
        `${PAGE}:${at(page, '<Hero title="Tools"')}@0`,
        `${PAGE}:${at(page, "<main>")}@0`,
      ],
      origins: [],
    });
    expect(rest).toEqual([]);
    expect(level).toMatchObject({ name: "Hero", path: PAGE, line: 6 });
    expect(
      Object.fromEntries(level!.fields.map((field) => [field.id, said(field)])),
    ).toEqual({
      title: "text Tools",
      cta: { Label: "text Shop", Href: "link /shop" },
      picture: "picture @/images/hero.avif",
      photo: "image /a/b.webp",
      variant: "code big",
      rating: "number 4",
      cards: [
        { Id: "code a", Title: "text One", Tags: ["text x"] },
        { Id: "code b", Title: "text Two", Tags: [] },
      ],
      total: "code null",
    });
    expect(findComponentField(level!.fields, "cards.1.title")).toMatchObject({
      path: "src/data/cards.ts",
      line: 3,
      kind: "text",
    });
  });

  it("are told apart by their type, or by their name and value together", () => {
    const source = `import { Card } from "../ui/card";
export default () => <Card tone="dark" side="left" accentColor="#ff0000" fontSize={18} code="#ff0000"
  startDate="2027-01-31" part="2027-01-31" day="Next spring" opensAt="2027-01-31T09:30"
  open={true} loud price={1_000} change={-2} />;
`;
    const [level] = componentLevels({
      read: (path) =>
        ({
          [PAGE]: source,
          "src/ui/card.tsx": `type Tone = "dark" | "light";
type Props = { tone: Tone; side?: "top" | "bottom"; code: string };
export function Card({ tone }: Props) { return <p>{tone}</p>; }
`,
        })[path],
      renderPath: [`${PAGE}:${at(source, "<Card")}@0`],
      origins: [],
    });
    expect(
      Object.fromEntries(level!.fields.map((field) => [field.id, said(field)])),
    ).toMatchObject({
      tone: "select dark",
      // Not one of the values the type lists: nothing to choose from.
      side: "text left",
      code: "code #ff0000",
      startDate: "date 2027-01-31",
      part: "text 2027-01-31",
      day: "text Next spring",
      opensAt: "datetime 2027-01-31T09:30",
      open: "boolean true",
      price: "code 1000",
      change: "number -2",
    });
    // The Style panel is where a colour or a font size is changed.
    const ids = level!.fields.map(({ id }) => id);
    expect(ids).not.toContain("accentColor");
    expect(ids).not.toContain("fontSize");
    expect(level!.fields.find(({ id }) => id === "tone")).toMatchObject({
      options: ["dark", "light"],
    });
  });

  it("are not offered where a spread may give another value", () => {
    expect(
      componentLevels({
        read,
        renderPath: [`${PAGE}:${at(page, '<Hero title="Other"')}@1`],
        origins: [],
      }),
    ).toEqual([]);
  });
});

describe("the fields of an .astro component's use", () => {
  const literal = (value: string, start: number) =>
    [
      { from: "literal", kind: "attribute", value, start, end: start + 1 },
    ] as const;
  const use = (
    tag: string,
    start: number,
    props: AstroComponentUse["props"],
  ): AstroComponentUse => ({
    specifier: `../ui/${tag}.astro`,
    name: "default",
    tag,
    start,
    places: {},
    spread: false,
    props,
  });
  const astro: Record<string, string> = {
    "src/pages/index.astro": "x".repeat(99),
    "src/ui/Hero.astro": "<h1/>",
    "src/ui/Button.astro": "<a/>",
    "src/copy.ts": `const tables = { en: { cta: "Go", note: "Free" }, fr: { cta: "Aller", note: "Gratuit" } };
export const copy = (lang) => tables[lang];`,
  };
  const copied = (key: string) =>
    [
      {
        from: "import",
        specifier: "../copy",
        name: "copy",
        steps: ["()", key],
      },
    ] as const;
  const readAstro = (path: string) => astro[path];

  it("follow the page, and the language of the text that was clicked", () => {
    const uses = new Map([
      [
        "src/pages/index.astro",
        [use("Hero", 5, { cta: copied("cta"), note: copied("note") })],
      ],
      [
        "src/ui/Hero.astro",
        [use("Button", 1, { label: [{ from: "prop", steps: ["cta"] }] })],
      ],
    ]);
    const levels = (branches: string[]) =>
      astroComponentLevels({
        path: "src/ui/Button.astro",
        start: 0,
        read: readAstro,
        uses,
        origins: branches.length
          ? [
              {
                path: "src/copy.ts",
                start: 0,
                end: 1,
                value: "",
                kind: "string",
                branches,
              },
            ]
          : [],
      }).map(({ name, fields }) => [name, ...fields.map(said)]);
    const table = `src/copy.ts:${astro["src/copy.ts"]!.indexOf("{")}`;
    expect(levels([`${table}~=fr`])).toEqual([
      ["Button", "text Aller"],
      ["Hero", "text Aller", "text Gratuit"],
    ]);
    // Which language is shown is not known.
    expect(levels([])).toEqual([]);
  });

  it("are chosen from what the Props of the .astro file list", () => {
    const uses = new Map([
      [
        "src/pages/index.astro",
        [use("Hero", 5, { align: literal("left", 10) })],
      ],
    ]);
    const [level] = astroComponentLevels({
      path: "src/ui/Hero.astro",
      start: 0,
      read: (path) =>
        path === "src/ui/Hero.astro"
          ? `---
interface Props { align: "left" | "right" }
if (!Astro.props.align) return;
---
<h1/>`
          : readAstro(path),
      uses,
      origins: [],
    });
    expect(level!.fields[0]).toMatchObject({
      kind: "select",
      options: ["left", "right"],
    });
  });

  it("are of the one use the clicked text names, where there are two", () => {
    const uses = new Map([
      [
        "src/pages/index.astro",
        [
          use("Hero", 5, { title: literal("One", 10) }),
          use("Hero", 40, { title: literal("Two", 50) }),
        ],
      ],
    ]);
    const levels = (origins: PlacedLiteral[]) =>
      astroComponentLevels({
        path: "src/ui/Hero.astro",
        start: 0,
        read: readAstro,
        uses,
        origins,
      }).map(({ fields }) => fields.map(said));
    expect(
      levels([
        {
          path: "src/pages/index.astro",
          start: 50,
          end: 51,
          value: "Two",
          kind: "attribute",
        },
      ]),
    ).toEqual([["text Two"]]);
    expect(levels([])).toEqual([]);
  });

  it("are of none where another use may be given the same text by code", () => {
    const levels = (other: Partial<AstroComponentUse>) =>
      astroComponentLevels({
        path: "src/ui/Hero.astro",
        start: 0,
        read: readAstro,
        uses: new Map([
          [
            "src/pages/index.astro",
            [
              use("Hero", 5, { title: literal("One", 10) }),
              { ...use("Hero", 40, { title: literal("Two", 50) }), ...other },
            ],
          ],
        ]),
        origins: [
          {
            path: "src/pages/index.astro",
            start: 10,
            end: 11,
            value: "One",
            kind: "attribute",
          },
        ],
      }).length;
    expect(levels({})).toBe(1);
    expect(levels({ props: {}, spread: true })).toBe(0);
    expect(levels({ props: { title: null } })).toBe(0);
  });
});

it("leaves out what only holds the page, and a use said twice", () => {
  const source = `import { ThemeProvider } from "themes";
import { Hero } from "../ui/Hero";
export default () => <ThemeProvider defaultTheme="dark"><Hero title="Hi" /></ThemeProvider>;
`;
  const hero = `${PAGE}:${at(source, "<Hero")}@0`;
  expect(
    componentLevels({
      read: (path) => (path === PAGE ? source : undefined),
      renderPath: [hero, hero, `${PAGE}:${at(source, "<ThemeProvider")}@0`],
      origins: [],
    }).map(({ name }) => name),
  ).toEqual(["Hero"]);
});

describe("the rows of a list in the source", () => {
  const listOf = (source: string) => {
    const [level] = componentLevels({
      read: (path) => (path === PAGE ? source : undefined),
      renderPath: [`${PAGE}:${at(source, "<List")}@0`],
      origins: [],
    });
    const field = level!.fields[0]!;
    return field.kind === "list" ? field.list! : null!;
  };
  const inline = (rows: string) =>
    `const rows = ${rows};\nexport default () => <List rows={rows} />;\n`;

  it("are added, moved and removed with everything else as it was", () => {
    const source = inline(`[
  { id: "a", t: 'It\\'s' }, // no
]`).replace(" // no", "");
    const list = listOf(source);
    const added = editSourceList(source, list, { type: "add" })!;
    expect(added).toBe(
      inline(`[
  { id: "a", t: 'It\\'s' },
  { id: "a-2", t: 'It\\'s' },
]`),
    );
    const two = listOf(added);
    expect(editSourceList(added, two, { type: "move", index: 0, to: 1 })).toBe(
      inline(`[
  { id: "a-2", t: 'It\\'s' },
  { id: "a", t: 'It\\'s' },
]`),
    );
    expect(editSourceList(added, two, { type: "remove", index: 1 })).toBe(
      source,
    );
    expect(
      editSourceList(source, list, { type: "remove", index: 0 }),
    ).toBeNull();
  });

  it("stay in code beside a comment, or when the source has changed", () => {
    const plainList = listOf(inline(`["a", "b"]`));
    const source = inline(`["a", /* second */ "b"]`);
    // Its texts are still fields; only its rows stay where they are.
    expect(listOf(source)).toBeNull();
    expect(isPlainSourceList(source, plainList)).toBe(false);
    const plain = inline(`["a", "b"]`);
    expect(
      editSourceList(`// new\n${plain}`, listOf(plain), { type: "add" }),
    ).toBeNull();
  });
});
