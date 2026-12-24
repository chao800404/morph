// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import type { AppliedStyleSource } from "@/lib/storefront/ast/applied-style-source";
import { EditorAppliedStyles } from "./editor-applied-styles";

afterEach(cleanup);

const styles: AppliedStyleSource[] = [
  {
    rule: {
      source: "/workspace/src/site.css",
      selectors: [".hero h1"],
      media: "(max-width: 760px)",
      active: true,
      layer: null,
      declarations: [],
    },
    selector: ".hero h1",
    own: false,
    path: "src/site.css",
    line: 4,
    column: 1,
    declarations: [
      {
        property: "color",
        value: "blue",
        important: true,
        overriddenBy: null,
        removable: true,
      },
    ],
  },
  {
    rule: {
      source: null,
      selectors: [".title"],
      media: null,
      active: true,
      layer: null,
      declarations: [],
    },
    selector: ".title",
    own: true,
    path: null,
    line: null,
    column: null,
    declarations: [
      {
        property: "color",
        value: "red",
        important: false,
        overriddenBy: ".hero h1",
        removable: false,
      },
    ],
  },
];

it("says what is set here, what goes over it, and where each rule is", () => {
  const onRemoveStyle = vi.fn();
  const onJumpToCode = vi.fn();
  render(
    <EditorAppliedStyles
      value={{ appliedStyles: styles, onRemoveStyle }}
      onJumpToCode={onJumpToCode}
    />,
  );
  expect(screen.getAllByText("Set here")).toHaveLength(1);
  expect(screen.getByText("Overridden by .hero h1")).toBeTruthy();
  expect(screen.getByText("color: blue !important")).toBeTruthy();
  expect(screen.getByText("Not in this site's files")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "site.css:4" }));
  expect(onJumpToCode).toHaveBeenCalledWith("src/site.css", 4, 1);
  fireEvent.click(
    screen.getByRole("button", { name: "Remove color from .hero h1" }),
  );
  expect(onRemoveStyle).toHaveBeenCalledWith(styles[0]!.rule, "color");
});

it("takes no room where the page reported nothing", () => {
  const { container } = render(
    <EditorAppliedStyles
      value={{ appliedStyles: [], onRemoveStyle: vi.fn() }}
    />,
  );
  expect(container.innerHTML).toBe("");
});
