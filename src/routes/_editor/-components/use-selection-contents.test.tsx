// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";

import type { ElementContent } from "@/lib/storefront/editor/component-uses";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";
import { EditorAstroElementFields } from "./editor-astro-element-fields";
import { useComponentElementEditing } from "./use-component-element-editing";
import { useSelectionContents } from "./use-selection-contents";

afterEach(cleanup);

const HOME = "src/home.tsx";
const COPY = "src/copy.ts";
const SOURCES = {
  [HOME]: `import { COPY } from "./copy";
export function Home({ language }) {
  const copy = COPY[language];
  return (
    <main>
      <h1>Milo</h1>
      <a href="https://a.test/levels">
        <strong>{copy.levels}</strong>
        <small>{copy.total}</small>
      </a>
    </main>
  );
}
`,
  [COPY]: `export const COPY = {
  en: { levels: "Levels", total: "80 puzzles" },
  fr: { levels: "Niveaux", total: "80 jeux" },
};
`,
} as Record<string, string>;

const at = (snippet: string) => {
  const before = SOURCES[HOME]!.slice(0, SOURCES[HOME]!.indexOf(snippet));
  const lines = before.split("\n");
  return `${HOME}:${lines.length}:${lines.at(-1)!.length + 1}`;
};
const content = (
  snippet: string,
  tag: string,
  text: string,
  group: number | null,
): ElementContent => ({ at: at(snippet), tag, text, path: [], group });
const CONTENTS = [
  content("<h1>", "h1", "Milo", null),
  content("<a ", "a", "", 0),
  content("<strong>", "strong", "Niveaux", 0),
  content("<small>", "small", "80 jeux", 0),
];

const NODES = (
  [
    ["<main>", "main", null, "container"],
    ["<h1>", "h1", "main", "heading"],
    ["<a ", "a", "main", "link"],
    ["<strong>", "strong", "a", "text"],
    ["<small>", "small", "a", "text"],
  ] as const
).map(([snippet, tag, parentId, kind]) => ({
  id: tag,
  parentId,
  label: tag.toUpperCase(),
  kind,
  tagName: tag,
  target: { sectionId: "/", sourceLocation: at(snippet), isSection: false },
}));

function Panel({
  clicked,
  onSelect,
}: {
  clicked?: string;
  onSelect?: (id: string) => void;
}) {
  const [sources, setSources] = useState(SOURCES);
  const [selection] = useState(
    () =>
      ({
        sectionId: "/",
        tagName: clicked ?? "main",
        sourceLocation: at(`<${clicked ?? "main"}>`),
        ownText: CONTENTS.find(({ tag }) => tag === clicked)?.text ?? "",
        contents: CONTENTS.map((entry) =>
          entry.tag === clicked ? { ...entry, selected: true as const } : entry,
        ),
      }) as unknown as EditorSelectionDescriptor,
  );
  const [files, setFiles] = useState(() =>
    Object.entries(SOURCES).map(([path, text]) => ({ path, content: text })),
  );
  const value = useComponentElementEditing({
    files,
    selection,
    readSource: (path) => sources[path],
    commit: ({ path, after }) => {
      const next = { ...sources, [path]: after };
      setSources(next);
      setFiles(
        Object.entries(next).map(([file, text]) => ({
          path: file,
          content: text,
        })),
      );
    },
    onOpenInCode: () => {},
    pictures: [],
    onDeselected: () => {},
  });
  return (
    <>
      {value ? (
        <EditorAstroElementFields
          value={value}
          tree={
            onSelect
              ? { nodes: NODES, onSelect: ({ id }) => onSelect(id) }
              : null
          }
        />
      ) : null}
      <pre data-testid="copy">{sources[COPY]}</pre>
      <pre data-testid="home">{sources[HOME]}</pre>
    </>
  );
}

const values = () =>
  screen
    .getAllByRole<HTMLInputElement>("textbox")
    .map((field) => [field.getAttribute("aria-label"), field.value]);
const type = (shown: string, next: string) => {
  const field = screen.getByDisplayValue(shown);
  fireEvent.change(field, { target: { value: next } });
  fireEvent.blur(field);
};

describe("contents beside the Sections tree", () => {
  it("stand under the tree's own rows, which select there", () => {
    const selected: string[] = [];
    render(<Panel clicked="h1" onSelect={(id) => selected.push(id)} />);
    // The heading was clicked: the link's group is there, closed.
    expect(values()).toEqual([["Heading", "Milo"]]);
    fireEvent.click(screen.getByRole("button", { name: "Expand A" }));
    expect(values()).toHaveLength(4);
    fireEvent.click(screen.getByTitle("Select A"));
    expect(selected).toEqual(["a"]);
    expect(screen.getAllByText("Component code default")).toHaveLength(1);
  });

  it("open the group the clicked text is in", () => {
    render(<Panel clicked="small" onSelect={() => {}} />);
    expect(values()).toHaveLength(4);
  });

  it("can empty a text and fill it again", () => {
    render(<Panel clicked="strong" onSelect={() => {}} />);
    type("Niveaux", "");
    expect(screen.getByTestId("copy").textContent).toContain(
      `fr: { levels: ""`,
    );
  });
});

describe("the content of a selected container", () => {
  it("is every text and link inside it", () => {
    render(<Panel />);
    expect(values()).toEqual([
      ["Heading", "Milo"],
      ["Link path or URL", "https://a.test/levels"],
      ["Text", "Niveaux"],
      ["Text", "80 jeux"],
    ]);
    expect(screen.queryByText(/No text of its own/)).toBeNull();
    expect(document.querySelectorAll("[data-content-block]")).toHaveLength(2);
  });

  it("is written where each text stands, in the language shown", () => {
    render(<Panel />);
    type("Niveaux", "Etapes");
    // The canvas still says the text from before: the field stays editable.
    type("Etapes", "Grilles");
    type("80 jeux", "90 jeux");
    type("Milo", "Mila");
    type("https://a.test/levels", "https://a.test/stages");
    expect(screen.getByTestId("copy").textContent).toBe(
      SOURCES[COPY]!.replace("Niveaux", "Grilles").replace(
        "80 jeux",
        "90 jeux",
      ),
    );
    expect(screen.getByTestId("home").textContent).toBe(
      SOURCES[HOME]!.replace("Milo", "Mila").replace(
        "test/levels",
        "test/stages",
      ),
    );
  });

  it("marks the clicked text among the rest of its component", () => {
    render(<Panel clicked="strong" />);
    expect(values()).toHaveLength(4);
    const clicked = document.querySelectorAll("[data-clicked]");
    expect(clicked).toHaveLength(1);
    expect(clicked[0]!.querySelector("input")!.value).toBe("Niveaux");
  });
});

it("keeps both texts of a row editable when both edits are undone", () => {
  let sources = { ...SOURCES };
  const undo: (typeof sources)[] = [];
  const drawn = { strong: "Niveaux", small: "80 jeux" } as Record<string, string>;
  const view = renderHook(() =>
    useSelectionContents({
      contents: CONTENTS.map((entry) => ({
        ...entry,
        text: drawn[entry.tag] ?? entry.text,
      })),
      files: Object.entries(sources).map(([path, text]) => ({
        path,
        content: text,
      })),
      readSource: (path) => sources[path],
      commit: ({ path, after }) => {
        undo.push(sources);
        sources = { ...sources, [path]: after };
      },
      onOpenInCode: () => {},
    }),
  );
  const field = (tag: string) =>
    view.result.current.find(({ element }) => element.tag === tag)!;
  const said = () => ["strong", "small"].map((tag) => field(tag).computed[0]?.origin?.value);
  const write = (tag: string, value: string) => {
    act(() => field(tag).onEditComputed(field(tag).computed[0]!, value));
    drawn[tag] = value;
    view.rerender();
  };
  write("strong", "Un");
  write("small", "Deux");
  expect(said()).toEqual(["Un", "Deux"]);
  sources = undo.pop()!;
  drawn.small = "80 jeux";
  view.rerender();
  expect(said()).toEqual(["Un", "80 jeux"]);
  sources = undo.pop()!;
  drawn.strong = "Niveaux";
  view.rerender();
  expect(said()).toEqual(["Niveaux", "80 jeux"]);
});
