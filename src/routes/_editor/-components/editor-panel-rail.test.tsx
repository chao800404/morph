import { EditorAgentSidebar } from "./editor-agent-sidebar";
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { EditorPanelRail } from "./editor-panel-rail";
describe("editor rail", () => {
  it("closes the panel with the button of what it shows, and has no other for it", () => {
    const toggle = vi.fn(),
      select = vi.fn();
    const rail = (expanded: boolean) => (
      <EditorPanelRail
        active="sections"
        enabled
        expanded={expanded}
        onSelect={select}
        onToggle={toggle}
      />
    );
    const { rerender } = render(rail(true));
    for (const button of screen.getAllByRole("button")) {
      expect(button.hasAttribute("aria-pressed")).toBe(true);
    }
    const sections = screen.getByRole("button", { name: "Sections" });
    expect(sections.title).toContain("Close Sections");
    fireEvent.click(sections);
    expect(toggle).toHaveBeenCalledOnce();
    expect(select).not.toHaveBeenCalled();
    rerender(rail(false));
    expect(sections.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(sections);
    expect(select).toHaveBeenCalledWith("sections");
  });
  it("ignores composing keys and editable contexts before dispatching panel actions", () => {
    const select = vi.fn(),
      toggle = vi.fn();
    render(
      <>
        <EditorPanelRail
          active="sections"
          enabled
          expanded
          onSelect={select}
          onToggle={toggle}
        />
        <textarea aria-label="輸入" />
        <div role="dialog">
          <button>Cancel</button>
        </div>
      </>,
    );
    for (const args of [
      { altKey: true, key: "a" },
      { ctrlKey: true, key: "b" },
      { metaKey: true, key: "b" },
      { altKey: true, key: "1" },
    ]) {
      fireEvent.keyDown(window, { ...args, isComposing: true });
      fireEvent.keyDown(window, { ...args, keyCode: 229 });
      fireEvent.keyDown(screen.getByRole("textbox"), args);
      fireEvent.keyDown(screen.getByText("Cancel"), args);
    }
    expect(select).not.toHaveBeenCalled();
    expect(toggle).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(toggle).toHaveBeenCalledOnce();
    fireEvent.keyDown(window, { key: "a", altKey: true });
    expect(select).toHaveBeenCalledWith("ai");
    fireEvent.click(screen.getByRole("button", { name: "Pages" }));
    expect(select).toHaveBeenCalledWith("pages");
  });
});
it("requires fresh confirmation when switching pages even on return", () => {
  const view = (path: string) => (
    <EditorAgentSidebar path={path} selection={null} />
  );
  const { rerender } = render(view("/"));
  fireEvent.click(screen.getByRole("button", { name: "Confirm target" }));
  expect(screen.getByRole("button", { name: "Target confirmed" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Send prompt" })).toHaveProperty(
    "disabled",
    true,
  );
  for (const route of ["/process", "/"]) {
    rerender(view(route));
    expect(screen.getByRole("button", { name: "Confirm target" })).toBeTruthy();
  }
});
