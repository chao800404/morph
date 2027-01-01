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
  SourceTextDraftsContext,
  useSourceTextDrafts,
  useSourceTextField,
} from "./use-source-text-drafts";

const post = vi.fn();
let refuses = false;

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
