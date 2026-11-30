// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The editor channel is read from the URL the preview document was loaded
 * with, and kept: a Theme that navigates with browser history (a Start
 * preview) drops the query, and the page must go on answering the editor.
 */
describe("documentPreviewRuntimeChannel", () => {
  afterEach(() => {
    window.history.replaceState(null, "", "/");
    vi.resetModules();
  });

  const SESSION = "0f5c8a52-7c3a-4d1e-9b1a-2f7d6b3c4e5f";

  it("keeps the channel after the page's own navigation drops the query", async () => {
    window.history.replaceState(
      null,
      "",
      `/?editorOrigin=${encodeURIComponent("http://localhost:3000")}&previewSession=${SESSION}`,
    );
    const { documentPreviewRuntimeChannel, readPreviewRuntimeChannel } =
      await import("./preview-protocol");
    const first = documentPreviewRuntimeChannel();
    expect(first).toEqual(readPreviewRuntimeChannel(window.location.href));
    expect(first).not.toBeNull();

    window.history.pushState(null, "", "/compat-other");
    expect(readPreviewRuntimeChannel(window.location.href)).toBeNull();
    expect(documentPreviewRuntimeChannel()).toEqual(first);
  });

  it("starts listening for the editor's offer when the page has no channel, once", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const { documentPreviewRuntimeChannel } =
      await import("./preview-protocol");
    expect(documentPreviewRuntimeChannel()).toBeNull();
    expect(documentPreviewRuntimeChannel()).toBeNull();
    const listened = (name: string) =>
      add.mock.calls.filter((call) => String(call[0]) === name);
    expect(listened("message")).toHaveLength(1);
    expect(listened("pageshow")).toHaveLength(1);
    add.mockRestore();
  });

  it("still installs the receiver when the page was loaded with a channel", async () => {
    window.history.replaceState(
      null,
      "",
      `/?editorOrigin=${encodeURIComponent("http://localhost:3000")}&previewSession=${SESSION}`,
    );
    const add = vi.spyOn(window, "addEventListener");
    const { documentPreviewRuntimeChannel } =
      await import("./preview-protocol");
    expect(documentPreviewRuntimeChannel()).not.toBeNull();
    // The address naming a channel is not proof the bridge is running with it
    // (the staging case): the receiver is installed in every document, and it
    // is the bridge telling it that it runs which makes offers ignored.
    expect(
      add.mock.calls.filter((call) => String(call[0]) === "message"),
    ).toHaveLength(1);
    add.mockRestore();
  });

  it("has none for a page opened without an editor", async () => {
    const { documentPreviewRuntimeChannel } =
      await import("./preview-protocol");
    expect(documentPreviewRuntimeChannel()).toBeNull();
  });
});
