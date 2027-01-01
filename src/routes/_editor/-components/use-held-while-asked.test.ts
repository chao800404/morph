// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { MAX_WAIT_MS, useHeldWhileAsked } from "./use-held-while-asked";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const said: { id: number; isAsked?: true } = { id: 1 };
const asked = { id: 2, isAsked: true as const };
const render = (value: string | null, selection: object | null) =>
  renderHook((props) => useHeldWhileAsked(props.value, props.selection), {
    initialProps: { value, selection } as {
      value: string | null;
      selection: { isAsked?: true } | null;
    },
  });

it("keeps what was shown until the canvas says what the new one holds", () => {
  const { result, rerender } = render("first", said);
  rerender({ value: "second, without its texts", selection: asked });
  expect(result.current).toBe("first");
  rerender({ value: "second", selection: { ...said } });
  expect(result.current).toBe("second");
});

it("waits no longer than it may, and anew for the next one", () => {
  const { result, rerender } = render("first", said);
  rerender({ value: "second", selection: asked });
  act(() => void vi.advanceTimersByTime(MAX_WAIT_MS));
  expect(result.current).toBe("second");
  rerender({ value: "third", selection: { ...asked } });
  expect(result.current).toBe("second");
  act(() => void vi.advanceTimersByTime(MAX_WAIT_MS));
  expect(result.current).toBe("third");
});

it("holds nothing where there was nothing or is nothing of its kind", () => {
  const { result, rerender } = render(null, null);
  rerender({ value: "one", selection: asked });
  expect(result.current).toBe("one");
  rerender({ value: null, selection: { ...asked } });
  expect(result.current).toBeNull();
});
