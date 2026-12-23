// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useCollectionDraftSync } from "./use-collection-draft-sync";

/**
 * The fingerprint is the server's reading of the collection drafts, asked
 * again when the editor's window takes focus; `started` is the one the
 * preview's start made. The hook is what turns a reading the preview does
 * not hold into one content sync of the Live Preview.
 */
describe("syncing the Live Preview when collection drafts changed elsewhere", () => {
  type Props = {
    fingerprint: string | null;
    started: string | null | undefined;
  };
  const mount = (first: string | null, started?: string | null) => {
    const requestSync = vi.fn();
    let props: Props = { fingerprint: first, started };
    const view = renderHook(
      (now: Props) =>
        useCollectionDraftSync(now.fingerprint, now.started, requestSync),
      { initialProps: props },
    );
    const change = (next: Partial<Props>) => {
      props = { ...props, ...next };
      view.rerender(props);
    };
    return {
      requestSync,
      read: (fingerprint: string | null) => change({ fingerprint }),
      start: (reading: string | null) => change({ started: reading }),
    };
  };

  it("does not sync a reading the preview started with, whichever comes first", () => {
    const readFirst = mount("a");
    readFirst.start("a");
    expect(readFirst.requestSync).not.toHaveBeenCalled();
    const startedFirst = mount(null, "a");
    startedFirst.read("a");
    expect(startedFirst.requestSync).not.toHaveBeenCalled();
  });

  it("syncs an item saved between the start's reading and the first one", () => {
    const { requestSync, read } = mount(null, "a");
    read("b");
    expect(requestSync).toHaveBeenCalledTimes(1);
  });

  it("keeps a reading made before the start answered, and syncs it then", () => {
    const { requestSync, start } = mount("b");
    expect(requestSync).not.toHaveBeenCalled();
    start("a");
    expect(requestSync).toHaveBeenCalledTimes(1);
  });

  it("syncs the first reading when the start does not say what it holds", () => {
    const { requestSync, read } = mount(null, null);
    read("a");
    expect(requestSync).toHaveBeenCalledTimes(1);
  });

  it("does not sync a reading a later start already holds", () => {
    const { requestSync, read, start } = mount("a", "a");
    // The reading from before that start is behind it, not ahead.
    start("b");
    read("b");
    expect(requestSync).not.toHaveBeenCalled();
    read("c");
    expect(requestSync).toHaveBeenCalledTimes(1);
  });

  it("does not sync again on a reading that is unchanged", () => {
    const { requestSync, read } = mount("a", null);
    read("a");
    read("a");
    expect(requestSync).toHaveBeenCalledTimes(1);
  });

  it("syncs once when a reading differs from the one last synced", () => {
    const { requestSync, read } = mount("a", "a");
    read("b");
    expect(requestSync).toHaveBeenCalledTimes(1);
    read("b");
    expect(requestSync).toHaveBeenCalledTimes(1);
    read("c");
    expect(requestSync).toHaveBeenCalledTimes(2);
  });

  it("keeps what it last synced through a reading that failed", () => {
    const { requestSync, read } = mount("a", null);
    read(null);
    read("a");
    expect(requestSync).toHaveBeenCalledTimes(1);
    read(null);
    read("b");
    expect(requestSync).toHaveBeenCalledTimes(2);
  });
});
