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
  replaced: "Hi",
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
  expect(ask).toHaveBeenCalledWith("Hello", "Hi");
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

it("asks about every text written, one typed further once", () => {
  const { sources, ask, commit, check } = setUp();
  sources["src/data.ts"] = 'a = "Hello you"; b = "Two"';
  act(() => {
    check.note(EDIT);
    check.note({
      ...EDIT,
      before: "new",
      after: "newer",
      text: "Hello you",
      replaced: "Hello",
    });
    check.note({
      ...EDIT,
      before: "newer",
      after: sources["src/data.ts"]!,
      text: "Two",
      replaced: "One",
    });
    // A style, say.
    check.note({ ...EDIT, path: "src/b.ts", text: undefined });
    check.confirmed();
  });
  vi.advanceTimersByTime(WRITTEN_TEXT_CHECK_MS);
  expect(ask.mock.calls).toEqual([
    ["Hello you", "Hi"],
    ["Two", "One"],
  ]);
  act(() => check.answered("Hello you"));
  // Undoing it would undo the second one too.
  expect(warning.mock.calls[0]![1].action).toBeUndefined();
  act(() => check.answered("Two"));
  warning.mock.calls[1]![1].action.onClick();
  expect(commit).toHaveBeenCalledOnce();
});

it("does not ask about a text undone since", () => {
  const { sources, ask, check } = setUp();
  act(() => check.note(EDIT));
  sources["src/data.ts"] = "old";
  act(() => check.confirmed());
  vi.advanceTimersByTime(WRITTEN_TEXT_CHECK_MS);
  expect(ask).not.toHaveBeenCalled();
});

it("leaves a file that has changed since as it is", () => {
  const { sources, commit, check } = setUp();
  act(() => {
    check.note(EDIT);
    check.confirmed();
  });
  vi.advanceTimersByTime(WRITTEN_TEXT_CHECK_MS);
  act(() => check.answered("Hello"));
  sources["src/data.ts"] = "newer";
  warning.mock.calls[0]![1].action.onClick();
  expect(commit).not.toHaveBeenCalled();
});
