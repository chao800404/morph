import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import {
  EditorDeviceMenu,
  type EditorDeviceMenuProps,
} from "./editor-page-bar";

afterEach(cleanup);

function open(props: Partial<EditorDeviceMenuProps> = {}) {
  const calls = {
    onDeviceChange: vi.fn(),
    onWidthLockedChange: vi.fn(),
    onScroll: vi.fn(),
  };
  render(
    <EditorDeviceMenu
      device="desktop"
      sizes={{
        desktop: { width: 1440, height: 900 },
        tablet: { width: 768, height: 1024 },
        mobile: { width: 390, height: 844 },
      }}
      width={1440}
      isWidthLocked
      isHeldByComments={false}
      sizeControl={<input aria-label="Width" />}
      scrolling={{ mode: "canvas", canvasHint: "", onChange: calls.onScroll }}
      onDeviceChange={calls.onDeviceChange}
      onWidthLockedChange={calls.onWidthLockedChange}
      {...props}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /^Preview size/ }));
  return calls;
}
const item = (name: string | RegExp) => screen.getByRole("button", { name });
const pressed = (name: string | RegExp) =>
  item(name).getAttribute("aria-pressed");

it("switches the device at once, and closes", () => {
  const calls = open();
  expect(pressed(/^Desktop preview/)).toBe("true");
  expect(screen.queryByLabelText("Width")).toBeNull();
  fireEvent.click(item("Tablet preview, 768 pixels"));
  expect(calls.onDeviceChange).toHaveBeenCalledWith("tablet");
  expect(calls.onWidthLockedChange).toHaveBeenCalledWith(true);
  expect(screen.queryByText("Custom size")).toBeNull();
});

it("offers a width of one's own, and says so when there is one", () => {
  const calls = open();
  fireEvent.click(item("Custom size"));
  expect(calls.onWidthLockedChange).toHaveBeenCalledWith(false);
  cleanup();
  open({ width: 1000 });
  expect(pressed("Custom size")).toBe("true");
  expect(pressed(/^Desktop preview/)).toBe("false");
  expect(screen.getByLabelText("Width")).toBeTruthy();
});

it("keeps a comment group's width until that is turned off", () => {
  const calls = open({ isHeldByComments: true });
  expect(item(/^Phone preview/)).toHaveProperty("disabled", true);
  expect(item("Custom size")).toHaveProperty("disabled", true);
  fireEvent.click(item(/comment group/));
  expect(calls.onWidthLockedChange).toHaveBeenCalledWith(false);
  cleanup();
  const unlocked = open({ isHeldByComments: true, isWidthLocked: false });
  fireEvent.click(item(/^Phone preview/));
  expect(unlocked.onDeviceChange).toHaveBeenCalledWith("mobile");
  expect(unlocked.onWidthLockedChange).not.toHaveBeenCalled();
});

it("says how the page scrolls, only when the preview can tell", () => {
  const calls = open();
  fireEvent.click(item("Device"));
  expect(calls.onScroll).toHaveBeenCalledWith("device");
  cleanup();
  open({ scrolling: undefined });
  expect(screen.queryByRole("button", { name: "Device" })).toBeNull();
});
