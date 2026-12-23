import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { EditorPageContentOverview } from "./editor-page-content-overview";

const sections = [
  {
    id: "hero",
    label: "Hero",
    hidden: false,
    shared: false,
    values: [{ key: "title", text: "Stone has grain" }],
    more: 2,
  },
  { id: "faq", label: "FAQ", hidden: true, shared: true, values: [], more: 0 },
];

describe("EditorPageContentOverview", () => {
  it("shows the page's content and selects the section to edit", () => {
    const select = vi.fn();
    render(
      <EditorPageContentOverview
        sections={sections}
        onSelectSection={select}
      />,
    );
    expect(screen.getByText("Stone has grain")).toBeTruthy();
    expect(screen.getByText("+2 more")).toBeTruthy();
    expect(screen.getByRole("img", { name: "Hidden" })).toBeTruthy();
    expect(screen.getAllByRole("img", { name: "On every page" })).toHaveLength(
      1,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit Hero" }));
    expect(select).toHaveBeenCalledWith("hero");
  });

  it("offers no control where only the canvas selects", () => {
    render(<EditorPageContentOverview sections={sections} />);
    expect(screen.queryByRole("button", { name: /^Edit/ })).toBeNull();
  });

  it("keeps the instruction on a page with nothing stored", () => {
    render(<EditorPageContentOverview sections={[]} />);
    expect(screen.getByText(/Select an element on the canvas/)).toBeTruthy();
    expect(screen.queryByText("Page content")).toBeNull();
  });
});
