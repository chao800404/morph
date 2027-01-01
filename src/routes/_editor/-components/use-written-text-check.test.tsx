// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const warning = vi.hoisted(() => vi.fn());
const info = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { warning, info } }));

import {
  useWrittenTextCheck,
  WRITTEN_TEXT_CHECK_MS,
} from "./use-written-text-check";

const PATH = "src/data.ts";
/** A source of two texts, and writing one of them. */
const say = (a: string, b = "Two") => `a = "${a}"; b = "${b}";`;
const write = (
  before: string,
  after: string,
  replaced: string,
  text: string,
) => ({
  path: PATH,
  before,
  after,
  label: "Text · data.ts",
  shown: false,
  text,
  replaced,
  start: before.indexOf(`"${replaced}"`),
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  warning.mockClear();
  info.mockClear();
});

function setUp() {
  const sources: Record<string, string> = { [PATH]: say("Hi") };
  const ask = vi.fn();
  const commit = vi.fn();
  const { result, rerender } = renderHook(
    ({ page }: { page: string }) =>
      useWrittenTextCheck({
        page,
        readSource: (path) => sources[path],
        ask,
        commit,
      }),
    { initialProps: { page: "/" } },
  );
  const check = result.current;
  return {
    sources,
    ask,
    commit,
    check,
    open: (page: string) => rerender({ page }),
    /** An edit, as the editor makes it and tells of it. */
    edit: (change: ReturnType<typeof write>) => {
      sources[change.path] = change.after;
      check.note(change);
    },
    wait: () => vi.advanceTimersByTime(WRITTEN_TEXT_CHECK_MS),
    asked: () => ask.mock.calls.map(([{ text, replaced }]) => [text, replaced]),
    answer: (text: string) =>
      check.answered(
        ask.mock.calls.filter(([written]) => written.text === text).at(-1)![0]
          .id,
      ),
  };
}

it("offers to undo a text the page's code does not draw", () => {
  const { ask, commit, check, edit, wait, asked, answer } = setUp();
  edit(write(say("Hi"), say("Hello"), "Hi", "Hello"));
  wait();
  // Not before the page runs on it.
  expect(ask).not.toHaveBeenCalled();
  check.confirmed();
  wait();
  expect(asked()).toEqual([["Hello", "Hi"]]);
  answer("Hello");
  warning.mock.calls[0]![1].action.onClick();
  expect(commit).toHaveBeenCalledWith({
    path: PATH,
    before: say("Hello"),
    after: say("Hi"),
    label: "Undo Text · data.ts",
    shown: false,
  });
});

it("asks about every text written, one typed further once", () => {
  const { commit, check, edit, wait, asked, answer } = setUp();
  edit(write(say("Hi"), say("Hello"), "Hi", "Hello"));
  check.confirmed();
  edit(write(say("Hello"), say("Hello you"), "Hello", "Hello you"));
  edit(write(say("Hello you"), say("Hello you", "2"), "Two", "2"));
  check.confirmed();
  wait();
  expect(asked()).toEqual([
    ["Hello you", "Hi"],
    ["2", "Two"],
  ]);
  answer("Hello you");
  // Undoing it would undo the second one too.
  expect(warning.mock.calls[0]![1].action).toBeUndefined();
  answer("2");
  warning.mock.calls[1]![1].action.onClick();
  expect(commit.mock.calls[0]![0].after).toBe(say("Hello you"));
});

it("keeps two texts apart that say the same", () => {
  const { commit, check, edit, wait, answer } = setUp();
  // The second is what the first one now says, and was not typed over it.
  edit(write(say("Hi"), say("Two"), "Hi", "Two"));
  const second = write(say("Two"), say("Two", "Mars"), "Two", "Mars");
  edit({ ...second, start: say("Two").lastIndexOf('"Two"') });
  check.confirmed();
  wait();
  answer("Mars");
  warning.mock.calls[0]![1].action.onClick();
  expect(commit.mock.calls[0]![0].after).toBe(say("Two"));
});

it.each(["before it asks", "before the answer"])(
  "says nothing of a text undone %s",
  (when) => {
    const { sources, ask, check, edit, wait, answer } = setUp();
    edit(write(say("Hi"), say("Hello"), "Hi", "Hello"));
    check.confirmed();
    if (when === "before the answer") wait();
    sources[PATH] = say("Hi");
    if (when === "before it asks") {
      // Another edit follows, which does not bring it back.
      const other = write(say("Hi"), say("Hi", "2"), "Two", "2");
      edit({ ...other, text: undefined } as never);
      check.confirmed();
      wait();
      expect(ask).not.toHaveBeenCalled();
    } else {
      answer("Hello");
    }
    expect(warning).not.toHaveBeenCalled();
  },
);

it("does not ask another page", () => {
  const { ask, check, edit, wait, open } = setUp();
  edit(write(say("Hi"), say("Hello"), "Hi", "Hello"));
  check.confirmed();
  open("/about");
  wait();
  expect(ask).not.toHaveBeenCalled();
});

it("leaves a file that has changed since as it is", () => {
  const { sources, commit, check, edit, wait, answer } = setUp();
  edit(write(say("Hi"), say("Hello"), "Hi", "Hello"));
  check.confirmed();
  wait();
  answer("Hello");
  sources[PATH] = say("Hello", "2");
  warning.mock.calls[0]![1].action.onClick();
  expect(commit).not.toHaveBeenCalled();
});

it("says once that other places changed with a text, and can undo it", () => {
  const { commit, ask, check, edit, wait } = setUp();
  edit(write(say("Hi"), say("Hello"), "Hi", "Hello"));
  check.confirmed();
  wait();
  const { id } = ask.mock.calls[0]![0];
  check.shared(id, 2);
  check.shared(id, 2);
  expect(info).toHaveBeenCalledTimes(1);
  expect(info.mock.calls[0]![0]).toBe("2 other places on this page changed too");
  info.mock.calls[0]![1].action.onClick();
  expect(commit).toHaveBeenCalledWith(
    expect.objectContaining({ before: say("Hello"), after: say("Hi") }),
  );
});
