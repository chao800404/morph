import { describe, expect, it } from "vitest";
import {
  clearLocalCodeDraft,
  clearStorefrontLocalCodeDrafts,
  loadLocalCodeDrafts,
  reconcileLocalCodeDrafts,
  saveLocalCodeDraft,
  type LocalCodeDraft,
} from "./editor-local-draft-storage";

const draft = (overrides: Partial<LocalCodeDraft> = {}): LocalCodeDraft => ({
  storefrontId: "sf-1",
  themeId: "th-1",
  path: "src/routes/index.tsx",
  content: "export const title = 'draft';",
  baseGeneration: 3,
  savedAt: 1000,
  ...overrides,
});

describe("reconcileLocalCodeDrafts", () => {
  it("restores a draft when content differs and server has not moved ahead", () => {
    const d = draft({ baseGeneration: 3 });
    const result = reconcileLocalCodeDrafts(
      [{ path: d.path, content: "export const title = 'server';", sourceGeneration: 3 }],
      [d],
    );
    expect(result.toRestore).toEqual([d]);
    expect(result.toConflict).toEqual([]);
    expect(result.toDiscard).toEqual([]);
  });

  it("discards a draft that already matches server content", () => {
    const d = draft({ content: "same" });
    const result = reconcileLocalCodeDrafts(
      [{ path: d.path, content: "same", sourceGeneration: 5 }],
      [d],
    );
    expect(result.toDiscard).toEqual([d]);
    expect(result.toRestore).toEqual([]);
    expect(result.toConflict).toEqual([]);
  });

  it("marks a draft as conflicted when the server moved ahead", () => {
    const d = draft({ baseGeneration: 3, content: "local edit" });
    const server = {
      path: d.path,
      content: "newer server edit",
      sourceGeneration: 4,
    };
    const result = reconcileLocalCodeDrafts([server], [d]);
    expect(result.toConflict).toEqual([{ draft: d, server }]);
    expect(result.toRestore).toEqual([]);
    expect(result.toDiscard).toEqual([]);
  });

  it("discards drafts whose file no longer exists on the server", () => {
    const d = draft({ path: "src/routes/deleted.tsx" });
    const result = reconcileLocalCodeDrafts([], [d]);
    expect(result.toDiscard).toEqual([d]);
    expect(result.toRestore).toEqual([]);
    expect(result.toConflict).toEqual([]);
  });

  it("no-ops safely when indexedDB is unavailable", async () => {
    const original = globalThis.indexedDB;
    // @ts-expect-error test absence of indexedDB
    globalThis.indexedDB = undefined;
    try {
      await expect(saveLocalCodeDraft(draft())).resolves.toBeUndefined();
      await expect(
        clearLocalCodeDraft("sf-1", "th-1", "src/routes/index.tsx"),
      ).resolves.toBeUndefined();
      await expect(loadLocalCodeDrafts("sf-1", "th-1")).resolves.toEqual([]);
      await expect(
        clearStorefrontLocalCodeDrafts("sf-1", "th-1"),
      ).resolves.toBeUndefined();
    } finally {
      globalThis.indexedDB = original;
    }
  });
});
