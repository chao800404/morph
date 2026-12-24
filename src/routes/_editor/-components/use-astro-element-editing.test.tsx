import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AstroElement } from "@/lib/storefront/ast/astro-element-source";
import { astroPreviewSourceHash } from "@/lib/storefront/theme-framework/astro-preview-locate";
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

const PATH = "src/pages/index.astro";
const absent = { state: "absent" } as const;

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
    class: absent,
    style: absent,
    href: absent,
    src: absent,
    alt: absent,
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
    data: { elements: [element] },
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
  const client = new QueryClient();
  const view = renderHook(
    () =>
      useAstroElementEditing({
        storefrontId: "s",
        themeId: "t",
        files,
        readSource: (path) => files.find((file) => file.path === path)?.content,
        commit,
        postStyle,
        onOpenInCode: vi.fn(),
        onDeselected: vi.fn(),
      }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  const click = (version = source) =>
    view.result.current.select({
      sectionId: `source:${PATH}`,
      sourceFilePath: PATH,
      sourceLocation: `${PATH}:1:1`,
      sourceVersion: astroPreviewSourceHash(version),
      tagName: "p",
      className: "",
      kind: "paragraph",
      styleRevision: 0,
    } as unknown as PreviewSelectionReport);
  const selected = async () => {
    act(() => void expect(click()).toBe(true));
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
  return { view, commit, postStyle, click, selected, style };
}

const FRONTMATTER_CSS = `<style>@import "tailwindcss";</style>`;

beforeEach(() => vi.clearAllMocks());

describe("styling an element of an Astro page", () => {
  it("writes a declaration on the element where the page has no Tailwind", async () => {
    const run = setup("<p>Hi</p>", paragraph());
    await run.selected();
    expect(run.view.result.current.inspector!.styleTarget).toBe("inline");

    run.style({ "font-weight": "700" }, "lg:font-bold");
    expect(run.postStyle).toHaveBeenCalledWith(
      { "font-weight": "700" },
      "1:1",
      `${PATH}:1:1`,
    );
    expect(run.commit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        after: '<p style="font-weight: 700">Hi</p>',
        shown: true,
        label: "Style · <p>",
      }),
    );

    // The next one is made on the carried-over elements, without a parse.
    run.style({ color: "red", "font-weight": "" }, "lg:text-red-500");
    expect(run.commit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        after: '<p style="color: red">Hi</p>',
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

  it("styles an element whose class is computed on the element itself", async () => {
    const source = `<p class={x}>Hi</p>${FRONTMATTER_CSS}`;
    const run = setup(source, paragraph({ class: { state: "dynamic" } }, 13));
    await run.selected();
    run.style({ color: "red" }, "text-red-500");
    expect(run.commit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        after: `<p style="color: red" class={x}>Hi</p>${FRONTMATTER_CSS}`,
      }),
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
