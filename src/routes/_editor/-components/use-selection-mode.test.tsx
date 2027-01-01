// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { useSelectionMode } from "./use-selection-mode";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

it.each([undefined, StrictMode])(
  "is off at first, and as it was left after a reload",
  (wrapper) => {
    const first = renderHook(() => useSelectionMode(), { wrapper });
    expect(first.result.current[0]).toBe(false);
    act(() => first.result.current[1](true));
    first.unmount();

    const second = renderHook(() => useSelectionMode(), { wrapper });
    expect(second.result.current[0]).toBe(true);
    act(() => second.result.current[1](false));
    second.unmount();

    const third = renderHook(() => useSelectionMode(), { wrapper });
    expect(third.result.current[0]).toBe(false);
  },
);

it("works where the tab has no storage", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("denied");
  });
  const { result } = renderHook(() => useSelectionMode());
  act(() => result.current[1](true));
  expect(result.current[0]).toBe(true);
});
