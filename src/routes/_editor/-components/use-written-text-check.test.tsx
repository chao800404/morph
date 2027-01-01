// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const warning = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { warning, info: vi.fn() } }));

import {
  useWrittenTextCheck,
  WRITTEN_TEXT_CHECK_MS,
} from "./use-written-text-check";

const EDIT = {
  path: "src/data.ts",
  before: "old",
  after: "new",
  label: "Text · data.ts",
  shown: false,
  text: "Hello",
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  warning.mockClear();
});

function setUp() {
  const sources: Record<string, string> = { "src/data.ts": "new" };
  const ask = vi.fn();
  const commit = vi.fn();
  const { result } = renderHook(() =>
    useWrittenTextCheck({ readSource: (path) => sources[path], ask, commit }),
  );
  return { sources, ask, commit, check: result.current };
}

it("offers to undo a text the page's code does not draw", () => {
  const { ask, commit, check } = setUp();
  act(() => check.note(EDIT));
  vi.advanceTimersByTime(WRITTEN_TEXT_CHECK_MS * 2);
  // Not before the page runs on it.
  expect(ask).not.toHaveBeenCalled();
  act(() => check.confirmed());
  vi.advanceTimersByTime(WRITTEN_TEXT_CHECK_MS);
  expect(ask).toHaveBeenCalledWith("Hello");
  act(() => check.answered("Hello"));
  warning.mock.calls[0]![1].action.onClick();
  expect(commit).toHaveBeenCalledWith({
    path: "src/data.ts",
    before: "new",
    after: "old",
    label: "Undo Text · data.ts",
    shown: false,
  });
});

it("does not ask about a text another edit has followed", () => {
  const { ask, check } = setUp();
  act(() => {
    check.note(EDIT);
    check.confirmed();
    check.note({ ...EDIT, text: undefined });
  });
  vi.advanceTimersByTime(WRITTEN_TEXT_CHECK_MS * 2);
  expect(ask).not.toHaveBeenCalled();
  act(() => check.answered("Hello"));
  expect(warning).not.toHaveBeenCalled();
});

it("leaves a file that has changed since as it is", () => {
  const { sources, commit, check } = setUp();
  act(() => check.note(EDIT));
  act(() => check.answered("Hello"));
  sources["src/data.ts"] = "newer";
  warning.mock.calls[0]![1].action.onClick();
  expect(commit).not.toHaveBeenCalled();
});
