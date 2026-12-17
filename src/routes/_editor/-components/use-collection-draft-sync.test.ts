// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useCollectionDraftSync } from "./use-collection-draft-sync";

/**
 * The fingerprint is the server's reading of the collection drafts, asked
 * again when the editor's window takes focus. The hook is what turns a
 * changed reading into one content sync of the Live Preview.
 */
describe("syncing the Live Preview when collection drafts changed elsewhere", () => {
  const mount = (first: string | null) => {
    const requestSync = vi.fn();
    const view = renderHook(
      ({ fingerprint }: { fingerprint: string | null }) =>
        useCollectionDraftSync(fingerprint, requestSync),
      { initialProps: { fingerprint: first } },
    );
    return {
      requestSync,
      read: (fingerprint: string | null) => view.rerender({ fingerprint }),
    };
  };

  it("syncs once on the first reading: nothing proves the canvas shows it", () => {
    const { requestSync, read } = mount(null);
    expect(requestSync).not.toHaveBeenCalled();
    read("a");
    expect(requestSync).toHaveBeenCalledTimes(1);
  });

  it("syncs on a first reading present at mount", () => {
    const { requestSync } = mount("a");
    expect(requestSync).toHaveBeenCalledTimes(1);
  });

  it("does not sync again on a reading that is unchanged", () => {
    const { requestSync, read } = mount("a");
    read("a");
    read("a");
    expect(requestSync).toHaveBeenCalledTimes(1);
  });

  it("syncs once when a reading differs from the one last synced", () => {
    const { requestSync, read } = mount("a");
    read("b");
    expect(requestSync).toHaveBeenCalledTimes(2);
    read("b");
    expect(requestSync).toHaveBeenCalledTimes(2);
    read("c");
    expect(requestSync).toHaveBeenCalledTimes(3);
  });

  it("keeps what it last synced through a reading that failed", () => {
    const { requestSync, read } = mount("a");
    read(null);
    read("a");
    expect(requestSync).toHaveBeenCalledTimes(1);
    read(null);
    read("b");
    expect(requestSync).toHaveBeenCalledTimes(2);
  });
});
