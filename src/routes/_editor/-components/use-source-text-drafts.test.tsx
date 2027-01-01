// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  keepTextsWhileTyping,
  type SourceTextDrafts,
  SourceTextDraftsContext,
  useSourceTextDrafts,
  useSourceTextField,
} from "./use-source-text-drafts";

const post = vi.fn();
let refuses = false;
let typing: SourceTextDrafts["isTyping"];

function Field({
  value,
  onCommit,
}: {
  value: string;
  onCommit: (v: string) => void;
}) {
  const field = useSourceTextField({ value, onCommit });
  return (
    <input
      value={field.draft}
      onChange={(event) => field.change(event.currentTarget.value)}
      onBlur={field.commit}
      onKeyDown={(event) => event.key === "Escape" && field.cancel()}
    />
  );
}

function Panel() {
  const [source, setSource] = useState("Old");
  const [open, setOpen] = useState(true);
  let written = source;
  const drafts = useSourceTextDrafts({
    readFiles: () => [written],
    post: ({ text, value }) => post(text, value),
  });
  typing = drafts.isTyping;
  return (
    <SourceTextDraftsContext.Provider value={drafts}>
      {open ? (
        <Field
          value={source}
          onCommit={(next) => {
            if (refuses) return;
            written = next;
            setSource(next);
          }}
        />
      ) : null}
      <button onClick={() => setOpen(false)}>Close</button>
    </SourceTextDraftsContext.Provider>
  );
}

const input = () => screen.getByRole<HTMLInputElement>("textbox");
const type = (value: string) =>
  fireEvent.change(input(), { target: { value } });

describe("a source text typed in the Content panel", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    post.mockClear();
    refuses = false;
    render(<Panel />);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("is on the page at every letter and stays once it is written", () => {
    type("N");
    type("New");
    fireEvent.blur(input());
    act(() => void vi.advanceTimersByTime(5_000));
    expect(post.mock.calls).toEqual([
      ["Old", "N"],
      ["Old", "New"],
    ]);
    type("Newer");
    expect(post).toHaveBeenLastCalledWith("New", "Newer");
  });

  it("is being typed until it is written, or taken back", () => {
    expect(typing()).toBe(false);
    type("New");
    expect(typing()).toBe(true);
    fireEvent.blur(input());
    expect(typing()).toBe(false);

    type("Newer");
    type("New");
    fireEvent.blur(input());
    expect(typing()).toBe(false);

    refuses = true;
    type("Newer");
    fireEvent.blur(input());
    expect(typing()).toBe(true);
    act(() => void vi.advanceTimersByTime(5_000));
    expect(typing()).toBe(false);
  });

  it("is taken back by Escape", () => {
    type("New");
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(input().value).toBe("Old");
    expect(post).toHaveBeenLastCalledWith("Old", null);
  });

  it("is taken back when nothing was written", () => {
    refuses = true;
    type("New");
    fireEvent.blur(input());
    act(() => void vi.advanceTimersByTime(5_000));
    expect(post).toHaveBeenLastCalledWith("Old", null);
    expect(input().value).toBe("Old");
  });

  it("can be emptied and filled again", () => {
    type("");
    fireEvent.blur(input());
    act(() => void vi.advanceTimersByTime(5_000));
    expect(input().value).toBe("");
    type("Back");
    expect(post).toHaveBeenLastCalledWith("", "Back");
  });

  it("is taken back when the panel goes away before it is written", () => {
    type("New");
    fireEvent.click(screen.getByText("Close"));
    expect(post).toHaveBeenLastCalledWith("Old", null);
  });
});

describe("a selection reported while one of its texts is typed", () => {
  const selected = (text: string, renderPath = ["src/a.tsx:3:5"]) => ({
    sourceLocation: "src/a.tsx:3:5",
    renderPath,
    ownText: text,
    contents: [text],
    className: text,
  });

  it("keeps the texts its fields were made from", () => {
    expect(
      keepTextsWhileTyping(selected("Old"), selected("Cat"), true),
    ).toEqual({ ...selected("Old"), className: "Cat" });
  });

  it("is taken as it is once nothing is typed, or for another element", () => {
    const next = selected("Cat");
    expect(keepTextsWhileTyping(selected("Old"), next, false)).toBe(next);
    expect(
      keepTextsWhileTyping(selected("Old", ["src/b.tsx:1:1"]), next, true),
    ).toBe(next);
    expect(keepTextsWhileTyping(null, next, true)).toBe(next);
  });
});

describe("two texts typed one after the other", () => {
  const shown = vi.fn();
  let files = ["Old"];
  let drafts: SourceTextDrafts;
  function Host() {
    drafts = useSourceTextDrafts({
      readFiles: () => files,
      post: ({ text, value }) => shown(text, value),
    });
    return null;
  }
  beforeEach(() => {
    vi.useFakeTimers();
    shown.mockClear();
    files = ["Old"];
    render(<Host />);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("the refused first does not end the second", () => {
    const refused = vi.fn();
    drafts.show("A", "A ");
    drafts.write("A", () => {}, refused);
    drafts.show("B", "B1");
    vi.advanceTimersByTime(5_000);
    expect(refused).toHaveBeenCalledTimes(1);
    expect(drafts.isTyping()).toBe(true);
    // The page takes back the first alone.
    expect(shown).toHaveBeenLastCalledWith("A", null);
    expect(shown).not.toHaveBeenCalledWith("B", null);
  });

  it("is over once written, also when an Undo follows at once", () => {
    drafts.show("Old", "New");
    drafts.write("Old", () => void (files = ["New"]), vi.fn());
    files = ["Old"];
    expect(drafts.isTyping()).toBe(false);
  });
});
