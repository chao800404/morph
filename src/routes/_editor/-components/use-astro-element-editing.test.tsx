import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  NO_ASTRO_ATTRIBUTES,
  type AstroElement,
} from "@/lib/storefront/ast/astro-element-source";
import { astroPreviewSourceHash } from "@/lib/storefront/theme-framework/astro-preview-locate";
import type { AppliedStyleReport } from "@/lib/storefront/editor/preview-style-rules";
import type { PreviewSelectionReport } from "./use-preview-selection";

const readElements = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => ({ info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/server/storefront/storefront-themes.serverFn", () => ({
  getStorefrontThemeEditor: vi.fn(),
  readThemeRouteBindings: vi.fn(),
  readThemeAstroElements: readElements,
}));

const { useAstroElementEditing } = await import("./use-astro-element-editing");
const { storefrontThemeQueries } =
  await import("../-queries/storefront-theme.queries");

const PATH = "src/pages/index.astro";

/** `<p …>Hi</p>` at the start of a file, as the parser reads it. */
const paragraph = (
  attributes: Partial<AstroElement["attributes"]> = {},
  opening = 3,
): AstroElement => ({
  key: "1:1",
  tag: "p",
  start: 0,
  nameEnd: 2,
  openingEnd: opening,
  end: opening + 6,
  selfClosing: false,
  attributes: {
    ...NO_ASTRO_ATTRIBUTES,
    ...attributes,
  },
  texts: [{ start: opening, end: opening + 2, value: "Hi" }],
  repeated: false,
  conditional: false,
  removable: true,
  before: null,
  after: null,
});

function setup(source: string, element: AstroElement, css = "") {
  readElements.mockResolvedValue({
    success: true,
    message: "",
    data: { elements: [element], uses: [] },
  });
  let files = [
    { path: PATH, content: source },
    { path: "src/pages/site.css", content: css },
  ];
  const commit = vi.fn((change: { path: string; after: string }) => {
    files = files.map((file) =>
      file.path === change.path ? { ...file, content: change.after } : file,
    );
    return 7;
  });
  const postStyle = vi.fn();
  const resetStyle = vi.fn();
  let viewport: "desktop" | "mobile" = "desktop";
  const client = new QueryClient();
  const view = renderHook(
    () =>
      useAstroElementEditing({
        storefrontId: "s",
        themeId: "t",
        pagePath: PATH,
        files,
        readSource: (path) => files.find((file) => file.path === path)?.content,
        viewport,
        commit,
        postStyle,
        resetStyle,
        onOpenInCode: vi.fn(),
        pictures: [],
        onDeselected: vi.fn(),
      }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  const click = (version = source, styleRules?: AppliedStyleReport) =>
    view.result.current.select({
      sectionId: `source:${PATH}`,
      sourceFilePath: PATH,
      sourceLocation: `${PATH}:1:1`,
      sourceVersion: astroPreviewSourceHash(version),
      tagName: "p",
      className: "",
      kind: "paragraph",
      styleRevision: 0,
      styleRules,
    } as unknown as PreviewSelectionReport);
  const selected = async (styleRules?: AppliedStyleReport) => {
    act(() => void expect(click(source, styleRules)).toBe(true));
    await waitFor(() =>
      expect(view.result.current.inspector?.element).not.toBeNull(),
    );
  };
  const style = (styles: Record<string, string>, add: string) =>
    act(() => {
      const inspector = view.result.current.inspector!;
      if (Object.keys(styles).length > 0) {
        inspector.onPreviewStyle(styles, "1:1");
      }
      inspector.onUpdateStyle(PATH, "1:1", (classes) => `${classes} ${add}`);
      view.rerender();
    });
  const show = (width: "desktop" | "mobile") => {
    viewport = width;
    view.rerender();
  };
  return { view, commit, postStyle, resetStyle, click, selected, style, show };
}

const FRONTMATTER_CSS = `<style>@import "tailwindcss";</style>`;

beforeEach(() => vi.clearAllMocks());

describe("styling an element of an Astro page", () => {
  it("writes a class and its rule where the page has no Tailwind", async () => {
    const run = setup("<p>Hi</p>", paragraph());
    await run.selected();
    expect(run.view.result.current.inspector!.styleTarget).toBe("rule");

    run.style({ "font-weight": "700" }, "lg:font-bold");
    expect(run.postStyle).toHaveBeenCalledWith(
      { "font-weight": "700" },
      "1:1",
      `${PATH}:1:1`,
    );
    expect(run.commit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        after:
          '<p class="home-text">Hi</p>\n\n<style>\n.home-text {\n  font-weight: 700;\n}\n</style>\n',
        shown: true,
        label: "Style · <p>",
      }),
    );

    // The next one is made on the carried-over elements, without a parse.
    run.style({ color: "red", "font-weight": "" }, "lg:text-red-500");
    expect(run.commit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        after:
          '<p class="home-text">Hi</p>\n\n<style>\n.home-text {\n  color: red;\n}\n</style>\n',
        // The canvas still draws the weight it was shown.
        shown: false,
      }),
    );
    expect(readElements).toHaveBeenCalledTimes(1);
  });

  it("writes a class where Tailwind compiles the page", async () => {
    const source = `<p class="a">Hi</p>${FRONTMATTER_CSS}`;
    const run = setup(
      source,
      paragraph(
        {
          class: {
            state: "literal",
            nameStart: 3,
            start: 9,
            end: 12,
            value: "a",
          },
        },
        13,
      ),
    );
    await run.selected();
    expect(run.view.result.current.inspector!.styleTarget).toBe("class");
    run.style({ "font-weight": "700" }, "lg:font-bold");
    expect(run.commit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        after: `<p class="a lg:font-bold">Hi</p>${FRONTMATTER_CSS}`,
      }),
    );
  });

  it("leaves an element whose class is computed to Code", async () => {
    const source = `<p class={x}>Hi</p>${FRONTMATTER_CSS}`;
    const run = setup(source, paragraph({ class: { state: "dynamic" } }, 13));
    await run.selected();
    run.style({ color: "red" }, "text-red-500");
    expect(run.commit).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith(
      expect.stringContaining("controlled in code"),
    );
  });

  const says = (
    selector: string,
    value: string,
    important = false,
  ): AppliedStyleReport => ({
    width: 1440,
    rules: [
      {
        source: `/workspace/${PATH}?astro&type=style&index=0&lang.css`,
        selectors: [selector],
        media: null,
        active: true,
        layer: null,
        declarations: [{ property: "color", value, important }],
      },
    ],
  });

  it("writes for the width the canvas shows, which stops showing another's", async () => {
    const run = setup("<p>Hi</p>", paragraph());
    await run.selected();
    run.style({ color: "red" }, "x");
    expect(run.resetStyle).not.toHaveBeenCalled();
    run.show("mobile");
    expect(run.resetStyle).toHaveBeenCalledTimes(1);
    run.style({ color: "blue" }, "x");
    expect(run.commit.mock.lastCall![0].after).toContain(
      "@media (max-width: 767px) {\n  .home-text {\n    color: blue;",
    );
  });

  it("goes back to the page's own where the site says it with !important", async () => {
    const run = setup("<p>Hi</p>", paragraph());
    await run.selected(says("p", "blue", true));
    run.style({ color: "red" }, "x");
    expect(run.commit).not.toHaveBeenCalled();
    expect(run.resetStyle).toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith(
      "p sets this with !important. Change it in Code.",
    );
  });

  it("writes nothing for a style it has no declaration for, and says so", async () => {
    const run = setup("<p>Hi</p>", paragraph());
    await run.selected();
    run.style({}, "lg:grid-cols-3");
    expect(run.commit).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledWith(
      expect.stringContaining("does not use Tailwind"),
    );
  });

  it("follows a click on the page from before an edit, and no other version", async () => {
    const run = setup("<p>Hi</p>", paragraph());
    await run.selected();
    run.style({ color: "red" }, "x");
    run.style({ color: "blue" }, "x");
    act(() => void expect(run.click("<p>Hi</p>")).toBe(true));
    act(() => void expect(run.click("<p>Other</p>")).toBe(false));
  });
});

it("edits a prop's text in the page that gives it", async () => {
  const CARD = "src/components/Card.astro";
  const card = "<p>{Astro.props.title}</p>";
  let files = [
    {
      path: PATH,
      content: `---\nimport Card from "../components/Card.astro";\n---\n<Card title="Old" />`,
    },
    { path: CARD, content: card },
  ];
  readElements.mockImplementation(
    async ({ data }: { data: { path: string; source: string } }) => {
      const start = data.source.indexOf('"', data.source.indexOf("title="));
      const end = data.source.indexOf('"', start + 1) + 1;
      return {
        success: true,
        message: "",
        data:
          data.path === CARD
            ? {
                uses: [],
                elements: [
                  {
                    ...paragraph(),
                    end: card.length,
                    texts: [],
                    expressions: [
                      {
                        start: 4,
                        end: 21,
                        references: [{ from: "prop", steps: ["title"] }],
                      },
                    ],
                  },
                ],
              }
            : {
                elements: [],
                uses: [
                  {
                    specifier: "../components/Card.astro",
                    name: "default",
                    tag: "Card",
                    start: data.source.indexOf("<Card"),
                    places: { title: data.source.indexOf("title=") },
                    spread: false,
                    props: {
                      title: [
                        {
                          from: "literal",
                          kind: "attribute",
                          start,
                          end,
                          value: data.source.slice(start + 1, end - 1),
                        },
                      ],
                    },
                  },
                ],
              },
      };
    },
  );
  const client = new QueryClient();
  const seen: (string | undefined)[] = [];
  const view = renderHook(
    () => {
      const editing = useAstroElementEditing({
        storefrontId: "s",
        themeId: "t",
        pagePath: PATH,
        files,
        readSource: (path) => files.find((file) => file.path === path)?.content,
        viewport: "desktop",
        commit: ({ path, after }) => {
          files = files.map((file) =>
            file.path === path ? { ...file, content: after } : file,
          );
        },
        postStyle: vi.fn(),
        resetStyle: vi.fn(),
        onOpenInCode: vi.fn(),
        pictures: [],
        onDeselected: vi.fn(),
      });
      seen.push(editing.inspector?.computed?.[0]?.origin?.value);
      return editing;
    },
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  await client.fetchQuery(
    storefrontThemeQueries.astroElements("s", "t", CARD, card),
  );
  act(() => {
    view.result.current.select({
      sourceFilePath: CARD,
      sourceLocation: `${CARD}:1:1`,
      sourceVersion: astroPreviewSourceHash(card),
      tagName: "p",
      ownText: "Old",
    } as unknown as PreviewSelectionReport);
  });
  const value = () =>
    view.result.current.inspector?.computed?.[0]?.origin?.value;
  await waitFor(() => expect(value()).toBe("Old"));
  const from = seen.length;
  act(() => {
    const { inspector } = view.result.current;
    inspector!.onEditComputed!(inspector!.computed![0]!, "New");
  });
  view.rerender();
  await waitFor(() => expect(value()).toBe("New"));
  expect(files[0]!.content).toContain('<Card title="New" />');
  // The field stays while the page is read again.
  expect(seen.slice(from)).not.toContain(undefined);

  // The same value among what the component is given, and written there too.
  const components = () => view.result.current.inspector!.components!;
  expect(components().levels.map(({ name }) => name)).toEqual(["Card"]);
  await act(async () => {
    components().onEdit(0, "title", { type: "value", value: "Longer title" });
    await new Promise((done) => setTimeout(done, 20));
  });
  view.rerender();
  expect(files[0]!.content).toContain('<Card title="Longer title" />');
  await waitFor(() => expect(value()).toBe("Longer title"));
});

describe("the content inside an element of an Astro page", () => {
  const CARD = "src/components/Card.astro";
  const card = "<p>Hi</p>";

  it("is edited in the file each piece is in, again before the page is drawn", async () => {
    readElements.mockResolvedValue({
      success: true,
      message: "",
      data: { elements: [paragraph()], uses: [] },
    });
    let files = [
      { path: PATH, content: `<p>Hi</p><Card />` },
      { path: CARD, content: card },
    ];
    const contents = [
      { path: PATH, source: files[0]!.content, selected: true as const },
      { path: CARD, source: card },
    ].map(({ path, source, ...rest }) => ({
      at: `${path}:1:1`,
      version: astroPreviewSourceHash(source),
      tag: "p",
      text: "Hi",
      path: [],
      group: null,
      ...rest,
    }));
    const client = new QueryClient();
    const view = renderHook(
      () =>
        useAstroElementEditing({
          storefrontId: "s",
          themeId: "t",
          pagePath: PATH,
          files,
          readSource: (path) =>
            files.find((file) => file.path === path)?.content,
          viewport: "desktop",
          commit: ({ path, after }) => {
            files = files.map((file) =>
              file.path === path ? { path, content: after } : file,
            );
          },
          postStyle: vi.fn(),
          resetStyle: vi.fn(),
          onOpenInCode: vi.fn(),
          pictures: [],
          onDeselected: vi.fn(),
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    act(
      () =>
        void view.result.current.select({
          sectionId: `source:${PATH}`,
          sourceFilePath: PATH,
          sourceLocation: `${PATH}:1:1`,
          sourceVersion: contents[0]!.version,
          tagName: "p",
          className: "",
          kind: "paragraph",
          styleRevision: 0,
          ownText: "Hi",
          contents,
        } as unknown as PreviewSelectionReport),
    );
    const entries = () => view.result.current.inspector!.contents!;
    await waitFor(() => expect(entries()).toHaveLength(2));
    expect(
      entries().map(({ filePath, selected }) => [filePath, selected]),
    ).toEqual([
      [PATH, true],
      [CARD, false],
    ]);
    for (const value of ["Hello", "Welcome"]) {
      act(() => {
        entries()[1]!.onEdit({ type: "text", index: 0, value });
        view.rerender();
      });
      await waitFor(() =>
        expect(entries()[1]!.element.texts[0]!.value).toBe(value),
      );
      expect(files).toEqual([
        { path: PATH, content: `<p>Hi</p><Card />` },
        { path: CARD, content: `<p>${value}</p>` },
      ]);
    }
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
