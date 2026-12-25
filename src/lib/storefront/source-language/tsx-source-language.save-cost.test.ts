/**
 * What one save makes the Live Preview passes do. They used to parse and
 * rewrite every script of the Theme for any save, a stylesheet's included.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { injectPreviewBindings } from "../ast/inject-preview-bindings";
import * as sourceAst from "../ast/theme-source-ast";
import {
  prepareChangedSourcesForLivePreview,
  prepareSourcesForLivePreview,
} from "./tsx-source-language";

vi.mock("../ast/inject-preview-bindings", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../ast/inject-preview-bindings")>();
  return {
    ...actual,
    injectPreviewBindings: vi.fn(actual.injectPreviewBindings),
  };
});

const injected = vi.mocked(injectPreviewBindings);
beforeEach(() => void injected.mockClear());

const PAGE = `---
import Card from "../components/Card";
export const contentFields = { title: { type: "text" } };
---
<Card client:load />
`;
const astroSite = [
  { path: "package.json", content: `{"dependencies":{"astro":"7.5.0"}}` },
  { path: "src/pages/index.astro", content: PAGE },
  { path: "src/styles/site.css", content: "h1 { color: red }" },
  {
    path: "src/lib/price.ts",
    content: "export const half = (n: number) => n / 2;",
  },
  {
    path: "src/components/Card.tsx",
    content: `export const contentFields = { title: { type: "text" } } as const;
export default function Card({ title = "Hi" }: { title?: string }) { return <h2>{title}</h2>; }
`,
  },
  {
    path: "src/components/Plain.fields.ts",
    content: `export const contentFields = { title: { type: "text" } } as const;\n`,
  },
];
const edit = (path: string, extra: string) => {
  const file = astroSite.find((candidate) => candidate.path === path)!;
  return { path, content: file.content + extra };
};
const full = (file: { path: string; content: string }) =>
  prepareSourcesForLivePreview(
    astroSite.map((saved) => (saved.path === file.path ? file : saved)),
  ).files.find((prepared) => prepared.path === file.path);

describe("a save on an Astro site", () => {
  it.each([
    ["src/pages/index.astro", "<p>more</p>\n"],
    ["src/styles/site.css", "\nh2 { color: blue }"],
    ["src/lib/price.ts", "\nexport const two = 2;"],
  ])("%s goes to the preview as sent, without the passes", (path, extra) => {
    const edited = edit(path, extra);
    const prepared = prepareChangedSourcesForLivePreview([edited], astroSite);
    expect(injected).not.toHaveBeenCalled();
    expect(prepared.files).toEqual([full(edited)]);
    expect(prepared.files).toEqual([edited]);
    expect(prepared.snapshot).toHaveLength(astroSite.length);
  });

  it.each([
    ["src/components/Card.tsx", "\n// edited\n"],
    ["src/components/Plain.fields.ts", "\n// edited\n"],
  ])("%s is still prepared as a full layout prepares it", (path, extra) => {
    const edited = edit(path, extra);
    const prepared = prepareChangedSourcesForLivePreview([edited], astroSite);
    expect(prepared.files).toEqual([full(edited)]);
    expect(prepared.files[0]!.content).not.toBe(edited.content);
  });

  it("runs the passes when a file beside the pages is rewritten by them", () => {
    const beside = {
      path: "src/pages/_Row.tsx",
      content: astroSite[4]!.content,
    };
    const edited = edit("src/pages/index.astro", "<p>more</p>\n");
    const prepared = prepareChangedSourcesForLivePreview(
      [edited],
      [...astroSite, beside],
    );
    expect(
      prepared.snapshot.find((file) => file.path === beside.path)!.content,
    ).not.toBe(beside.content);
  });
});

describe("the modules the passes parse", () => {
  it("leaves an Astro site's plain logic unread, with the same result", () => {
    const logic = Array.from({ length: 5 }, (_, index) => ({
      path: `src/lib/logic-${index}.ts`,
      content: `export const value${index} = (n: number) => (n < 2 ? n : n / 2);\n`,
    }));
    const read: string[] = [];
    const create = sourceAst.createThemeSourceAstReader;
    const spy = vi
      .spyOn(sourceAst, "createThemeSourceAstReader")
      .mockImplementation((files) => {
        const reader = create(files);
        return {
          ast: (path, content) => (read.push(path), reader.ast(path, content)),
          read: (path, content) => (
            read.push(path),
            reader.read(path, content)
          ),
        };
      });
    try {
      const withLogic = injectPreviewBindings([...astroSite, ...logic]);
      expect(read).toContain("src/components/Card.tsx");
      expect(read.filter((path) => path.includes("logic-"))).toEqual([]);
      expect(withLogic.files.slice(astroSite.length)).toEqual(logic);
      expect(withLogic.annotated).toEqual(
        injectPreviewBindings(astroSite).annotated,
      );
    } finally {
      spy.mockRestore();
    }
  });
});
