// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AstroElement } from "@/lib/storefront/ast/astro-element-source";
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

const show = (filePath: string, pagePath: string | null) =>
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
          onOpenInCode: vi.fn(),
        } as unknown as EditorAstroElement
      }
    />,
  );

describe("EditorAstroElementFields", () => {
  it("says an element of a layout or component is shared", () => {
    show("src/layouts/Page.astro", "src/pages/index.astro");
    expect(
      screen.getByText("Part of Page.astro. Changes apply wherever it is used."),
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
});
