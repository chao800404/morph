// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useMemo, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ElementContent } from "@/lib/storefront/editor/component-uses";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";
import {
  EditorAstroElementFields,
  type EditorContentTree,
} from "./editor-astro-element-fields";
import {
  PublishedContentContext,
  type PublishedContent,
} from "./editor-published-value";
import { useComponentElementEditing } from "./use-component-element-editing";
import { SourceTextDraftsContext } from "./use-source-text-drafts";

const readPublishedThemeFile = vi.hoisted(() => vi.fn());
vi.mock("@/server/storefront/published-content.serverFn", () => ({
  readPublishedThemeFile,
  readPublishedSection: vi.fn(),
}));

afterEach(cleanup);

const PAGE = "src/routes/index.tsx";
const COPY = "src/copy.ts";
const SOURCES: Record<string, string> = {
  [PAGE]: `import { CARDS } from "../copy";
const KINDS: Kind[] = ["one", "two", "three"];
function textOf(kind: Kind) {
  switch (kind) {
    case "one": return { title: "Uno" };
    case "two": return { title: "Dos" };
    case "three": return { title: "Tres" };
  }
}
const WORDS = {
  en: { one: "First", two: "Second" },
  fr: { one: "Premier", two: "Deuxième" },
};
export function Home() {
  const [taken, setTaken] = useState([]);
  const words = WORDS[useLanguage()];
  return (
    <main>
      <ul>
        {CARDS.map((card) => (
          <li key={card.id}>
            <h2>{card.title}</h2>
          </li>
        ))}
      </ul>
      <p>Alpha</p>
      <p>Beta</p>
      {KINDS.map((kind) => {
        const text = textOf(kind);
        return (
          <article key={kind}>
            <h3>{text.title}</h3>
          </article>
        );
      })}
      <footer>End</footer>
      <nav>
        <Link to="/one"><b>{words.one}</b></Link>
        <Link to="/two"><b>{words.two}</b></Link>
        <Link to="/three"><i /></Link>
      </nav>
      <fieldset>
        {Array.from({ length: 2 }, (_, at) => (
          <button onClick={() => setTaken([at])}>{taken[at] ? <s>x</s> : null}</button>
        ))}
      </fieldset>
      <output>{taken.length}</output>
    </main>
  );
}
`,
  [COPY]: `export const CARDS = [
  { id: "a", title: "Same" },
  { id: "b", title: "Same" },
  { id: "c", title: "Third" },
];
`,
};

const at = (snippet: string) => {
  const before = SOURCES[PAGE]!.slice(0, SOURCES[PAGE]!.indexOf(snippet));
  const lines = before.split("\n");
  return `${PAGE}:${lines.length}:${lines.at(-1)!.length + 1}`;
};

function Panel({
  clicked,
  text,
  contents,
  renderPath,
  language,
  published = false,
  tree,
  show = () => {},
}: {
  clicked: string;
  text: string;
  contents?: ElementContent[];
  renderPath?: string[];
  language?: string;
  published?: boolean;
  tree?: EditorContentTree;
  show?: (...said: unknown[]) => void;
}) {
  const [sources, setSources] = useState(SOURCES);
  const files = useMemo(
    () => Object.entries(sources).map(([path, content]) => ({ path, content })),
    [sources],
  );
  const [selection] = useState(
    () =>
      ({
        sectionId: "/",
        tagName: /\w+/.exec(clicked)![0],
        sourceLocation: at(clicked),
        ownText: text,
        contents,
        renderPath,
        language,
      }) as unknown as EditorSelectionDescriptor,
  );
  const commit = ({ path, after }: { path: string; after: string }) =>
    setSources((held) => ({ ...held, [path]: after }));
  const value = useComponentElementEditing({
    files,
    selection,
    readSource: (path) => sources[path],
    commit,
    onOpenInCode: () => {},
    pictures: [],
    onDeselected: () => {},
  });
  const release: PublishedContent | null = published
    ? {
        storefrontId: "s",
        themeId: "t",
        releaseId: "r",
        shownSource: (path) => sources[path],
        readSource: (path) => sources[path],
        commit,
      }
    : null;
  const [client] = useState(() => new QueryClient());
  return (
    <QueryClientProvider client={client}>
      <PublishedContentContext.Provider value={release}>
        <SourceTextDraftsContext.Provider
          value={{
            show,
            write: (_text, run) => run(),
            isTyping: () => false,
          }}
        >
          {value ? (
            <EditorAstroElementFields
              value={value}
              pagePath={PAGE}
              tree={tree}
              pagesOf={(paths) => ({
                pages: paths.includes(PAGE)
                  ? ["/"]
                  : ["/", "/about", "/shop", "/blog", "/faq"],
                partial: false,
              })}
            />
          ) : null}
        </SourceTextDraftsContext.Provider>
      </PublishedContentContext.Provider>
      <pre data-testid="copy">{sources[COPY]}</pre>
      <pre data-testid="page">{sources[PAGE]}</pre>
    </QueryClientProvider>
  );
}

const rows = () =>
  within(screen.getByRole("list", { name: "Items" }))
    .getAllByRole("listitem")
    .map((row) => row.textContent);
const source = (of: "copy" | "page") => screen.getByTestId(of).textContent!;

describe("the list a selection is in", () => {
  it("is its rows of data: moved, copied and removed in the source", () => {
    render(<Panel clicked="<h2>" text="Third" />);
    expect(rows()).toEqual(["Same", "Same", "Third"]);
    expect(document.querySelector('[aria-current="true"]')?.textContent).toBe(
      "Third",
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Move item 3" }), {
      key: "ArrowUp",
    });
    expect(source("copy")).toMatch(/"a"[\s\S]*"c"[\s\S]*"b"/);
    expect(rows()).toEqual(["Same", "Third", "Same"]);
    fireEvent.click(screen.getByRole("button", { name: "Duplicate item 2" }));
    expect(source("copy")).toContain('{ id: "c-2", title: "Third" }');
    expect(rows()).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: "Remove item 1" }));
    expect(source("copy")).not.toContain('"a"');
    expect(source("page")).toBe(SOURCES[PAGE]);
  });

  it("is there, no row marked, for a text that several rows say", () => {
    render(<Panel clicked="<h2>" text="Same" />);
    expect(rows()).toEqual(["Same", "Same", "Third"]);
    expect(document.querySelector('[aria-current="true"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Duplicate item 2" }));
    expect(source("copy")).toMatch(/"a"[\s\S]*"b"[\s\S]*"b-2"[\s\S]*"c"/);
  });

  it("is the names the code draws the items for", () => {
    render(
      <Panel
        clicked="<article"
        text=""
        renderPath={[`${at("<article")}@0#two`]}
      />,
    );
    expect(rows().slice(0, 3)).toEqual(["one", "two", "three"]);
    expect(document.querySelector('[aria-current="true"]')?.textContent).toBe(
      "two",
    );
    expect(screen.queryByRole("button", { name: /^Duplicate/ })).toBeNull();
    expect(screen.getByText(/Add a new item in Code/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Move up" }));
    expect(source("page")).toContain('["two", "one", "three"]');
  });

  it("marks no name where the page does not say which one it is", () => {
    render(
      <Panel clicked="<article" text="" renderPath={[`${at("<article")}@1`]} />,
    );
    expect(rows().slice(0, 3)).toEqual(["one", "two", "three"]);
    expect(document.querySelector('[aria-current="true"]')).toBeNull();
    // Nor does a button of the element act on a guessed one.
    for (const name of ["Move up", "Move down", "Delete element"]) {
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name }).disabled,
      ).toBe(true);
    }
  });

  it("is the elements of one kind written beside it", () => {
    render(<Panel clicked="<p>Alpha" text="Alpha" />);
    expect(rows()).toEqual(["Alpha", "Beta"]);
    fireEvent.click(screen.getByRole("button", { name: "Duplicate element" }));
    expect(source("page")).toContain(
      "      <p>Alpha</p>\n      <p>Alpha</p>\n      <p>Beta</p>\n",
    );
  });

  const link = at('<Link to="/one"');
  const word = at("<b>{words.one}");
  const linkWith = (language: string) => (
    <Panel
      clicked="<b>{words.one}"
      text={language === "en" ? "First" : "Premier"}
      language={language}
      renderPath={[`${word}@0`, `${link}@0`]}
      contents={[
        { at: link, path: [`${link}@0`], tag: "a", text: "", group: 0 },
        {
          at: word,
          path: [`${word}@0`, `${link}@0`],
          tag: "b",
          text: language === "en" ? "First" : "Premier",
          selected: true,
          group: 0,
        },
      ]}
    />
  );

  it("names each item by the text code draws in it, or where it leads", () => {
    render(linkWith("en"));
    expect(rows()).toEqual(["First", "Second", "/three"]);
    cleanup();
    render(linkWith("fr"));
    expect(rows()).toEqual(["Premier", "Deuxième", "/three"]);
  });

  it("offers a link's address once", () => {
    render(linkWith("en"));
    expect(screen.getAllByText(/^(?:Link|To)$/)).toHaveLength(1);
  });

  it("is not there for an element that stands alone", () => {
    render(<Panel clicked="<footer>" text="End" />);
    expect(screen.queryByRole("list", { name: "Items" })).toBeNull();
  });
});

it("says of what the page's state draws that it is set as the page runs", () => {
  const board = {
    id: "board",
    parentId: null,
    label: "Fieldset",
    kind: "container",
    tagName: "fieldset",
    target: { sectionId: "/", sourceLocation: at("<fieldset>") },
  } as unknown as EditorContentTree["nodes"][number];
  const onSelect = vi.fn();
  render(
    <Panel
      clicked="<button onClick"
      text=""
      tree={{ nodes: [board], onSelect }}
    />,
  );
  expect(
    screen.getByText(/^Set by the page as it runs\. There is no text, link/),
  ).toBeTruthy();
  // Nothing can be changed here, so nothing is said of where it would show.
  expect(screen.queryByText(/Changes (?:show|apply)/)).toBeNull();
  expect(
    screen.getAllByRole("button", { name: "Open in Code" }).length,
  ).toBeGreaterThan(1);
  expect(screen.queryByText(/^No text of its own/)).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "Select the whole Fieldset" }),
  );
  expect(onSelect).toHaveBeenCalledWith(board);
  cleanup();

  render(<Panel clicked="<output>" text="0" />);
  expect(screen.getByText(/^Text: Set by the page as it runs, /)).toBeTruthy();
  expect(screen.queryByText(/Controlled in code/)).toBeNull();
  expect(screen.queryByRole("button", { name: /^Select the whole/ })).toBeNull();
});

it("says which pages a text of a shared file may show on", () => {
  render(<Panel clicked="<h2>" text="Third" />);
  expect(
    screen.getByText(
      /^Texts written in [^ ]+ may also show on \/about, \/shop, \/blog and 1 more\.$/,
    ),
  ).toBeTruthy();
});

it("brings one text back to what was published, and nothing else", async () => {
  readPublishedThemeFile.mockImplementation(
    async ({ data }: { data: { path: string } }) => ({
      success: true,
      data: {
        content: SOURCES[data.path]!.replace("Alpha", "Once").replace(
          "End",
          "Fin",
        ),
      },
    }),
  );
  render(<Panel clicked="<p>Alpha" text="Alpha" published />);
  expect(await screen.findByText("Published: Once")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Use published Text" }));
  expect(source("page")).toContain("<p>Once</p>");
  expect(source("page")).toContain("<footer>End</footer>");
  await waitFor(() => expect(screen.queryByText("Published: Once")).toBeNull());
});

it("shows a typed text at every place of the page it is written for", () => {
  const show = vi.fn();
  const content = (text: string, selected = false): ElementContent => ({
    at: at("<h2>"),
    tag: "h2",
    text,
    path: [],
    group: null,
    ...(selected ? { selected: true as const } : {}),
  });
  render(
    <Panel
      clicked="<h2>"
      text="Third"
      contents={[content("Third", true), content("Third"), content("Same")]}
      show={show}
    />,
  );
  fireEvent.change(screen.getByDisplayValue("Third"), {
    target: { value: "Thir" },
  });
  expect(show).toHaveBeenLastCalledWith("Third", "Thir", [
    `${at("<h2>")}#0`,
    `${at("<h2>")}#1`,
  ]);
});
