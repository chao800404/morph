// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AstroElement } from "@/lib/storefront/ast/astro-element-source";
import type { ComputedText } from "@/lib/storefront/ast/text-origin";
import {
  EditorAstroElementFields,
  type EditorAstroElement,
} from "./editor-astro-element-fields";

afterEach(cleanup);

const element = {
  tag: "h1",
  texts: [{ value: "Hello" }],
  attributes: {},
  repeated: false,
  removable: true,
} as unknown as AstroElement;

const onEditComputed = vi.fn();
const show = (
  filePath: string,
  pagePath: string | null,
  computed: readonly ComputedText[] = [],
) =>
  render(
    <EditorAstroElementFields
      pagePath={pagePath}
      value={
        {
          resetKey: "1",
          filePath,
          selection: { tagName: "h1", sourceLocation: `${filePath}:1:1` },
          element,
          unavailable: null,
          onEdit: vi.fn(),
          computed,
          onEditComputed,
          onOpenComputed: vi.fn(),
          onOpenInCode: vi.fn(),
        } as unknown as EditorAstroElement
      }
    />,
  );

describe("EditorAstroElementFields", () => {
  it("says an element of a layout or component is shared", () => {
    show("src/layouts/Page.astro", "src/pages/index.astro");
    expect(
      screen.getByText(
        "Part of Page.astro. Changes apply wherever it is used.",
      ),
    ).toBeTruthy();
  });

  it.each([["src/pages/index.astro"], [null]])(
    "says nothing for the page's own element, or a page not known (%s)",
    (pagePath) => {
      show("src/pages/index.astro", pagePath);
      expect(document.querySelector("[data-astro-element-shared]")).toBeNull();
      expect(screen.getByRole("textbox", { name: "Text" })).toBeTruthy();
    },
  );

  it("edits a computed text where it was written, and says where", () => {
    const text: ComputedText = {
      line: 4,
      column: 9,
      expression: "site.name",
      origin: {
        path: "src/data/site.ts",
        line: 2,
        start: 0,
        end: 6,
        value: "Shop",
        kind: "string",
      },
    };
    show("src/pages/index.astro", null, [text]);
    const field = screen.getByRole("textbox", { name: "Text 2" });
    fireEvent.change(field, { target: { value: "Store" } });
    fireEvent.blur(field);
    expect(onEditComputed).toHaveBeenCalledWith(text, "Store");
    expect(screen.getByText("Written in site.ts:2")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Open site.ts:2 in Code" }),
    ).toBeTruthy();
  });

  it("names the line of a computed text with no one place", () => {
    show("src/pages/index.astro", null, [
      { line: 4, column: 9, expression: "a + b", origin: null },
    ]);
    expect(
      screen.getByText("Text 2: Controlled in code, index.astro:4"),
    ).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Text 2" })).toBeNull();
  });

  it("names the event of a click only on a site with the Google tag", () => {
    const onEdit = vi.fn();
    const button = (tracksClicks: boolean) => (
      <EditorAstroElementFields
        tracksClicks={tracksClicks}
        value={
          {
            resetKey: "1",
            filePath: "src/pages/index.astro",
            selection: { tagName: "button" },
            element: {
              ...element,
              tag: "button",
              attributes: { "data-ga-event": { state: "absent" } },
            },
            unavailable: null,
            onEdit,
            computed: [],
          } as unknown as EditorAstroElement
        }
      />
    );
    const { rerender } = render(button(false));
    expect(screen.queryByLabelText("Track click as")).toBeNull();
    rerender(button(true));
    const field = screen.getByRole("textbox", { name: "Track click as" });
    fireEvent.change(field, { target: { value: "Sign up" } });
    fireEvent.blur(field);
    expect(onEdit).toHaveBeenCalledWith({
      type: "attribute",
      name: "data-ga-event",
      value: "Sign_up",
    });
  });
});

describe("a formatted text", () => {
  const paragraph = {
    ...element,
    tag: "p",
    start: 0,
    end: 40,
    texts: [{ value: "Read" }],
    rich: { start: 3, end: 36, value: "Read <strong>this</strong>" },
  } as unknown as AstroElement;
  const strong = {
    ...element,
    tag: "strong",
    start: 8,
    end: 30,
    texts: [{ value: "this" }],
  } as unknown as AstroElement;
  const showWith = (selected: AstroElement) =>
    render(
      <EditorAstroElementFields
        value={
          {
            resetKey: "1",
            filePath: "a.astro",
            selection: { tagName: selected.tag, sourceLocation: "a.astro:1:1" },
            element: selected,
            unavailable: null,
            onEdit: vi.fn(),
            computed: [],
            contents: [paragraph, strong].map((entry) => ({
              id: entry.tag,
              selected: entry === selected,
              group: null,
              filePath: "a.astro",
              element: entry,
              computed: [],
              onEdit: vi.fn(),
            })),
          } as unknown as EditorAstroElement
        }
      />,
    );

  it("is one field, not one for each of its pieces", async () => {
    showWith(paragraph);
    const field = await screen.findByRole("textbox", { name: "Text" });
    expect(field.textContent).toBe("Read this");
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
  });

  it("is its pieces where one of them was clicked", () => {
    showWith(strong);
    expect(
      screen
        .getAllByRole<HTMLInputElement>("textbox")
        .map(({ value }) => value),
    ).toEqual(["Read", "this"]);
  });
});
