import { act, renderHook } from "@testing-library/react";
import { toast } from "sonner";
import { describe, expect, it, vi } from "vitest";
import { useEditorHistory } from "./use-editor-history";

describe("useEditorHistory", () => {
  it("keeps the actions object stable across recorded edits", () => {
    // The editor's write paths list these in their dependency arrays. Handing
    // them an object rebuilt on every recorded edit rebuilds every callback and
    // effect that depends on them, tearing down and re-establishing
    // subscriptions on each pass — which showed up as the structure panel
    // refusing to stay open while editing.
    const { result, rerender } = renderHook(() => useEditorHistory());
    const first = result.current.actions;

    act(() => {
      result.current.actions.record({
        label: "padding",
        undo: () => {},
        redo: () => {},
      });
    });
    rerender();

    expect(result.current.actions).toBe(first);
  });

  it("still reports the state change that the edit produced", () => {
    const { result } = renderHook(() => useEditorHistory());
    expect(result.current.state.canUndo).toBe(false);

    act(() => {
      result.current.actions.record({
        label: "padding",
        undo: () => {},
        redo: () => {},
      });
    });

    expect(result.current.state.canUndo).toBe(true);
    expect(result.current.state.undoLabel).toBe("padding");
  });

  it("reverses through the actions object", async () => {
    const log: string[] = [];
    const { result } = renderHook(() => useEditorHistory());

    act(() => {
      result.current.actions.record({
        label: "padding",
        undo: () => log.push("undo"),
        redo: () => log.push("redo"),
      });
    });
    await act(async () => {
      result.current.actions.undo();
    });

    expect(log).toEqual(["undo"]);
    expect(result.current.state.canRedo).toBe(true);
  });

  it("runs no undo or redo while Design history is paused, by shortcut or action, and keeps the entry", async () => {
    vi.spyOn(toast, "info").mockImplementation(() => "");
    const log: string[] = [];
    let paused: string | null = "Paused for this page";
    const { result } = renderHook(() =>
      useEditorHistory({ pausedReason: () => paused }),
    );
    act(() => {
      result.current.actions.record({
        label: "padding",
        undo: () => log.push("undo"),
        redo: () => log.push("redo"),
      });
    });

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true }),
      );
      result.current.actions.undo();
      result.current.actions.redo();
    });
    expect(log).toEqual([]);
    expect(result.current.state.canUndo).toBe(true);
    expect(toast.info).toHaveBeenCalledWith("Paused for this page", expect.anything());

    paused = null;
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true }),
      );
    });
    expect(log).toEqual(["undo"]);
    vi.restoreAllMocks();
  });

  it("leaves Code's own undo alone while paused", async () => {
    const log: string[] = [];
    const { result } = renderHook(() =>
      useEditorHistory({ pausedReason: () => "Paused" }),
    );
    act(() => {
      result.current.actions.record({
        label: "padding",
        undo: () => log.push("undo"),
        redo: () => log.push("redo"),
      });
    });
    // Monaco's own text area, inside its container.
    const monaco = document.createElement("div");
    monaco.className = "monaco-editor";
    const textarea = document.createElement("textarea");
    monaco.appendChild(textarea);
    document.body.appendChild(monaco);
    const event = new KeyboardEvent("keydown", {
      key: "z",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      textarea.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(log).toEqual([]);
    monaco.remove();
  });
});
