// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const { store, revisions, request } = vi.hoisted(() => ({
  store: {
    listFiles: vi.fn(async () => ["listed"]),
    saveFile: vi.fn(async (..._args: unknown[]) => "saved"),
    saveFilesBatch: vi.fn(async (..._args: unknown[]) => "batch"),
    deleteFile: vi.fn(async (..._args: unknown[]) => true),
    commitStagedImportSession: vi.fn(async (..._args: unknown[]) => "import"),
  },
  revisions: {
    rollbackToRevision: vi.fn(async (..._args: unknown[]) => [
      { path: "package.json" },
    ]),
  },
  request: vi.fn(),
}));
vi.mock("./d1-theme-storage", () => ({
  d1ThemeSourceStore: store,
  d1ThemeRevisionStore: revisions,
}));
vi.mock("../service/theme-packages-ahead", () => ({
  requestThemePackagesAhead: request,
}));

import { themeRevisionStore, themeSourceStore } from "./theme-storage.server";

/**
 * Every write of a Theme's source goes through this store, so this is where
 * a change of its packages is seen.
 */
describe("a write of a Theme's source", () => {
  const save = (path: string) =>
    themeSourceStore.saveFile("s", "t", path, "content", undefined, {
      expectedSourceGeneration: 4,
    });
  const batch = (paths: string[], deletions: string[] = []) =>
    themeSourceStore.saveFilesBatch(
      "s",
      "t",
      paths.map((path) => ({ path, content: "" })),
      {
        expectedSourceGeneration: 4,
        deletions: deletions.map((path) => ({
          path,
          expectedFileId: "f",
          expectedVersion: 1,
        })),
      },
    );
  beforeEach(() => vi.clearAllMocks());

  it("has its packages installed ahead when it changed one of their files", async () => {
    for (const write of [
      () => save("package.json"),
      () => save("package-lock.json"),
      () => save(".npmrc"),
      () => batch(["src/a.ts", "package-lock.json"]),
      () => batch(["src/a.ts"], ["package-lock.json"]),
      () =>
        themeSourceStore.deleteFile("s", "t", ".npmrc", "f", 1, {
          expectedSourceGeneration: 4,
        }),
      // A large site's import, which writes the whole workspace.
      () =>
        themeSourceStore.commitStagedImportSession!({
          storefrontId: "s",
          themeId: "t",
          sessionId: "i",
          batchIds: ["b"],
          expectedSourceGeneration: 4,
          createdBy: "u",
        }),
      () =>
        themeRevisionStore.rollbackToRevision("s", "t", 3, {
          expectedSourceGeneration: 4,
        }),
    ]) {
      request.mockClear();
      await write();
      expect(request).toHaveBeenCalledExactlyOnceWith("s", "t");
    }
  });

  it("asks for nothing after any other file, or a write that failed", async () => {
    await save("src/package.json");
    await batch(["src/a.ts"], ["src/b.ts"]);
    store.saveFile.mockRejectedValueOnce(new Error("CONFLICT"));
    await expect(save("package.json")).rejects.toThrow("CONFLICT");
    expect(request).not.toHaveBeenCalled();
  });

  it("answers as the store did, with what it was given, also when asking fails", async () => {
    vi.spyOn(console, "warn").mockImplementationOnce(() => undefined);
    request.mockImplementationOnce(() => {
      throw new Error("no queue");
    });
    expect(await save("package.json")).toBe("saved");
    expect(store.saveFile).toHaveBeenCalledWith(
      "s",
      "t",
      "package.json",
      "content",
      undefined,
      { expectedSourceGeneration: 4 },
    );
    expect(await themeSourceStore.listFiles("s", "t")).toEqual(["listed"]);
  });
});
