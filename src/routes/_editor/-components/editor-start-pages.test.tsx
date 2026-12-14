import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { OnMount } from "@monaco-editor/react";
import { EditorStartPages } from "./editor-start-pages";
import {
  startPageEdit,
  startPrerenderConfig,
} from "@/lib/storefront/theme-framework/native-start-ssg";

afterEach(cleanup);
const config = `import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart as start } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
export default defineConfig({plugins:[cloudflare(), start(), react()]});`;
const files = [
  {
    path: "src/routes/__root.tsx",
    content:
      'import { createRootRoute } from "@tanstack/react-router"; export const Route=createRootRoute({component:()=>null})',
  },
  {
    path: "src/routes/about.tsx",
    content:
      'import { createFileRoute } from "@tanstack/react-router"; export const Route=createFileRoute("/about")({component:()=>null})',
  },
  {
    path: "src/routes/contact.tsx",
    content:
      'import { createFileRoute } from "@tanstack/react-router"; export const Route=createFileRoute("/contact")({component:()=>null})',
  },
];

function open() {
  let source = config;
  const model = {
    getValue: () => source,
    getPositionAt: (offset: number) => ({ lineNumber: 1, column: offset + 1 }),
  };
  const executeEdits = vi.fn(
    (
      _name: string,
      edits: {
        range: { startColumn: number; endColumn: number };
        text: string;
      }[],
    ) => {
      const edit = edits[0]!;
      source =
        source.slice(0, edit.range.startColumn - 1) +
        edit.text +
        source.slice(edit.range.endColumn - 1);
    },
  );
  const instance = {
    getModel: () => model,
    pushUndoStop: vi.fn(),
    executeEdits,
  };
  render(
    <EditorStartPages
      files={files}
      disabled={false}
      editor={() => instance as unknown as Parameters<OnMount>[0]}
    />,
  );
  const menu = () =>
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Static pages" }),
      { button: 0, ctrlKey: false },
    );
  const toggle = (name = "/about") =>
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name }));
  menu();
  return {
    menu,
    toggle,
    model,
    instance,
    change: () => {
      source += "\n";
    },
  };
}

it("edits the active buffer with undo boundaries, preserving aliases and surrounding source", () => {
  const { menu, toggle, model, instance } = open();
  toggle();
  expect(startPrerenderConfig(model.getValue())?.paths).toEqual(["/about"]);
  expect(instance.pushUndoStop).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  menu();
  expect(
    screen
      .getByRole("menuitemcheckbox", { name: "/about" })
      .getAttribute("aria-checked"),
  ).toBe("true");
  toggle();
  expect(model.getValue()).toBe(config);
});
it("refuses stale selections", () => {
  const { change, toggle, instance } = open();
  change();
  toggle();
  expect(instance.executeEdits).not.toHaveBeenCalled();
});
it("toggles several pages in one open menu, each from the buffer its previous edit produced", () => {
  const { toggle, model, instance } = open();
  toggle("/about");
  // The menu stays open, and its state follows the edit just made.
  expect(
    screen
      .getByRole("menuitemcheckbox", { name: "/about" })
      .getAttribute("aria-checked"),
  ).toBe("true");
  toggle("/contact");
  expect(instance.executeEdits).toHaveBeenCalledTimes(2);
  expect(startPrerenderConfig(model.getValue())?.paths).toEqual([
    "/about",
    "/contact",
  ]);
  toggle("/about");
  expect(startPrerenderConfig(model.getValue())?.paths).toEqual(["/contact"]);
});
it("still refuses, without writing, when the buffer changes under an open menu", () => {
  const { toggle, change, model, instance } = open();
  toggle("/about");
  const afterOwnEdit = model.getValue();
  change();
  toggle("/contact");
  expect(instance.executeEdits).toHaveBeenCalledTimes(1);
  expect(model.getValue()).toBe(afterOwnEdit + "\n");
});
it("cannot be opened while a save is pending or the file is in conflict", () => {
  render(
    <EditorStartPages
      files={files}
      disabled
      editor={() => null}
    />,
  );
  expect(
    screen.getAllByRole("button", { name: "Static pages" }).at(-1)!.hasAttribute("disabled"),
  ).toBe(true);
});
it.each(["start(custom)", "start(/* keep */)", "start({spa:{enabled:true}})"])(
  "preserves %s",
  (call) => {
    expect(startPageEdit(config.replace("start()", call), "/about")).toBeNull();
  },
);
