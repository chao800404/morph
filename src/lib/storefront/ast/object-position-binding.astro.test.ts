// @vitest-environment node
/**
 * D2 row 27: which row field an image in an `.astro` component's list
 * provably reads its inline `objectPosition` from. Held against the real
 * `.astro` parser Worker and projection, the reading Core's binding view
 * uses. An unproven list only has no Position control: nothing here refuses
 * the author's code.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  startLocalAstroParser,
  type LocalAstroParser,
} from "@morph/astro-parser-worker/testing";
import { D2_LIST } from "@/lib/test-utils/astro-d3-cases";
import { parseAstroTemplate } from "../source-language/astro-parser-client";
import { projectAstroTemplate } from "../source-language/astro-source-language";
import type { ThemeContentFieldDefinition } from "../theme-content-capabilities";
import { astroListPositionFields } from "./object-position-binding";

let parser: LocalAstroParser;
beforeAll(async () => {
  parser = await startLocalAstroParser();
}, 120_000);
afterAll(() => parser?.dispose());

const declaredFields = {
  heading: { type: "text" },
  items: {
    type: "array",
    fields: {
      title: { type: "text" },
      image: { type: "image" },
      imagePosition: { type: "text" },
      other: { type: "text" },
      ratio: { type: "number" },
    },
  },
} as unknown as Record<string, ThemeContentFieldDefinition>;

async function positions(
  source: string,
  fields: Record<string, ThemeContentFieldDefinition> = declaredFields,
) {
  const outcome = await parseAstroTemplate(parser.binding, source);
  if (outcome.status !== "confirmed") {
    throw new Error(`parser: ${outcome.reason}`);
  }
  const projection = projectAstroTemplate(source, outcome.result);
  if (!projection.ok) throw new Error(`projection: ${projection.reason}`);
  return astroListPositionFields({
    ast: projection.ast,
    declaredFields: fields,
  });
}

/** A component whose frontmatter and row image are the case's own. */
const component = (
  image: string,
  frontmatter = "const { heading, items = [] } = Astro.props;",
  before = "",
) => `---
${frontmatter}
---
<section>
  <h2>{heading}</h2>
  ${before}
  <ul>
    {items.map((item) => (
      <li>
        ${image}
        <span>{item.title}</span>
      </li>
    ))}
  </ul>
</section>
`;

const PROVEN =
  '<img src={item.image?.src ?? ""} alt="" style={{ objectFit: "cover", objectPosition: item.imagePosition ?? "center" }} />';

describe("astroListPositionFields", () => {
  it("proves the row field for the fixture the container spec opens", async () => {
    expect(await positions(D2_LIST)).toEqual({ items: "imagePosition" });
  });

  it("proves `row.field` and `row.field ?? \"literal\"`", async () => {
    expect(await positions(component(PROVEN))).toEqual({
      items: "imagePosition",
    });
    expect(
      await positions(
        component(
          '<img src="/a.png" alt="" style={{ objectPosition: item.imagePosition }} />',
        ),
      ),
    ).toEqual({ items: "imagePosition" });
  });

  it("proves nothing for an image with no inline position, and does not taint a proven sibling", async () => {
    expect(
      await positions(component('<img src="/a.png" alt="" class="object-top" />')),
    ).toEqual({});
    expect(
      await positions(component(`${PROVEN}<img src="/b.png" alt="" />`)),
    ).toEqual({ items: "imagePosition" });
  });

  const refusals: Array<[string, string, string?, string?]> = [
    [
      "`||` fallback: it also replaces an empty stored value",
      '<img src="/a.png" alt="" style={{ objectPosition: item.imagePosition || "center" }} />',
    ],
    [
      "a computed value",
      '<img src="/a.png" alt="" style={{ objectPosition: `${item.imagePosition} top` }} />',
    ],
    [
      "a value through a function",
      '<img src="/a.png" alt="" style={{ objectPosition: place(item.imagePosition) }} />',
      "const { heading, items = [] } = Astro.props;\nconst place = (value) => value;",
    ],
    [
      "a spread on the image",
      '<img {...item.attrs} src="/a.png" alt="" style={{ objectPosition: item.imagePosition }} />',
    ],
    [
      "a style that is not an object literal",
      '<img src="/a.png" alt="" style={`object-position: ${item.imagePosition}`} />',
    ],
    [
      "a field the list does not declare",
      '<img src="/a.png" alt="" style={{ objectPosition: item.undeclared }} />',
    ],
    [
      "a declared row field that is not text or select",
      '<img src="/a.png" alt="" style={{ objectPosition: item.ratio }} />',
    ],
    [
      "a row handed to other code",
      `${PROVEN}<span>{JSON.stringify(item)}</span>`,
    ],
    [
      "a list aliased in the frontmatter",
      PROVEN,
      "const { heading, items = [] } = Astro.props;\nconst sorted = items;",
    ],
    [
      "a list also used outside a map",
      PROVEN,
      undefined,
      "<p>{items.length}</p>",
    ],
    [
      "a list that is not destructured from Astro.props",
      PROVEN,
      "const { heading } = Astro.props;\nconst items = [{ title: 'x' }];",
    ],
    [
      "Astro declared by the module itself",
      PROVEN,
      "const Astro = { props: { heading: '', items: [] } };\nconst { heading, items = [] } = Astro.props;",
    ],
    [
      "props destructured twice",
      PROVEN,
      "const { heading, items = [] } = Astro.props;\nconst { items: again } = Astro.props;",
    ],
    [
      "two images of one list reading different fields",
      `${PROVEN}<img src="/b.png" alt="" style={{ objectPosition: item.other }} />`,
    ],
  ];
  for (const [name, image, frontmatter, before] of refusals) {
    it(`proves nothing for ${name}`, async () => {
      expect(await positions(component(image, frontmatter, before))).toEqual({});
    });
  }

  it("proves nothing when the list is not a declared array", async () => {
    expect(
      await positions(component(PROVEN), {
        heading: { type: "text" },
      } as unknown as Record<string, ThemeContentFieldDefinition>),
    ).toEqual({});
  });

  it("proves nothing for a map inside another function", async () => {
    const source = `---
const { items = [] } = Astro.props;
const rows = () => items.map((item) => item.title);
---
<ul>{items.map((item) => (<li>${PROVEN}</li>))}</ul>
`;
    // The frontmatter's own map of the same list is still a map whose row is
    // only read: the template's image stays proven.
    expect(await positions(source)).toEqual({ items: "imagePosition" });
    const nested = `---
const { items = [] } = Astro.props;
---
<ul>{[1].map(() => items.map((item) => (<li>${PROVEN}</li>)))}</ul>
`;
    expect(await positions(nested)).toEqual({});
  });
});
