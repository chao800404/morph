import { EditorAgentSidebar } from "./editor-agent-sidebar";
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { EditorPanelRail } from "./editor-panel-rail";
describe("editor rail", () => {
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
import { EditorPagesSearch } from "./editor-pages-search";
it("opens the page path outside the sidebar and ignores IME shortcuts", () => {
  render(<EditorPagesSearch routes={[]} currentPath="/process" />);
  fireEvent.keyDown(document, { key: "k", ctrlKey: true, isComposing: true });
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Switch page.*process/ }));
  expect(screen.getByRole("dialog")).toBeTruthy();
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
