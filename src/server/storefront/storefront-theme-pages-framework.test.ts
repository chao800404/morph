// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { planNewThemePage } from "@/lib/storefront/compiler/theme-page-scaffold";
import { STARTER_THEME_FILES } from "@/lib/storefront/starter-theme-files";

/**
 * Adding and deleting a page writes TanStack Start route files, so the
 * server refuses both for a Theme whose record names another framework,
 * before anything is planned or written. The real handlers run: as in
 * storefront-theme-files-refused-paths.test.ts, `createServerFn` is a
 * stand-in that runs the validator and the handler, and the stores record
 * whether anything reached them.
 */

const store = vi.hoisted(() => ({
  saveFile: vi.fn(),
  deleteFile: vi.fn(),
  getSourceGeneration: vi.fn(),
  listFiles: vi.fn(),
  getWorkspaceSnapshot: vi.fn(),
  getWorkspaceSnapshotWithGeneration: vi.fn(),
}));
const revisions = vi.hoisted(() => ({
  createRevision: vi.fn(),
  getLatestPublishedRevision: vi.fn(),
}));
const recorded = vi.hoisted(() => ({
  readThemeFramework: vi.fn<() => Promise<string | null | undefined>>(),
}));

vi.mock("@tanstack/react-start", () => {
  type Validator = (data: unknown) => unknown;
  type Handler = (args: {
    data: unknown;
    context: { user: { id: string } };
  }) => unknown;
  function builder(validator: Validator = (data) => data) {
    return {
      validator: (next: Validator) => builder(next),
      middleware: () => builder(validator),
      handler:
        (handler: Handler) =>
        ({ data }: { data: unknown }) =>
          handler({ data: validator(data), context: { user: { id: "u1" } } }),
    };
  }
  return { createServerFn: () => builder() };
});

vi.mock("../middleware/auth.middleware", () => ({
  commerceAdminMiddleware: {},
}));

vi.mock("@/lib/storefront/storage/theme-storage.server", () => ({
  themeSourceStore: store,
  themeRevisionStore: revisions,
}));

vi.mock("@/lib/storefront/dal/storefront-theme-build.dal", () => ({
  storefrontThemeBuildDal: recorded,
}));

const {
  createStorefrontThemePage,
  deleteStorefrontThemePage,
  deleteStorefrontThemeFile,
  listStorefrontThemeFiles,
} = await import("./storefront-theme-files.serverFn");

type Result = { success: boolean; error?: string; message: string };
const call = (fn: unknown, data: unknown) =>
  (fn as (args: { data: unknown }) => Promise<Result>)({ data });

const theme = {
  storefrontId: "sf1",
  themeId: "th1",
  expectedSourceGeneration: 3,
};
const fileId = "00000000-0000-4000-8000-000000000001";

// The Starter's files, which plan a page cleanly as Start: whatever is
// refused below is refused by the record, not by the files.
const ABOUT = planNewThemePage({
  requestedPath: "/about",
  existingPaths: STARTER_THEME_FILES.map((file) => file.path),
});
if (!ABOUT.ok) throw new Error(ABOUT.reason);
const withAbout = [
  ...STARTER_THEME_FILES,
  { path: ABOUT.sourcePath, content: ABOUT.content },
].map((file) => ({ ...file, id: `id-${file.path}`, version: 1 }));

const create = () =>
  call(createStorefrontThemePage, { ...theme, routePath: "/journal" });
const remove = () =>
  call(deleteStorefrontThemePage, {
    ...theme,
    sourcePath: ABOUT.sourcePath,
    expectedFileId: fileId,
    expectedVersion: 1,
  });

beforeEach(() => {
  vi.clearAllMocks();
  store.listFiles.mockResolvedValue(withAbout);
  store.getWorkspaceSnapshot.mockResolvedValue(withAbout);
  store.getSourceGeneration.mockResolvedValue(4);
  store.getWorkspaceSnapshotWithGeneration.mockResolvedValue({
    sourceGeneration: 3,
    entries: withAbout,
  });
  store.saveFile.mockResolvedValue({ sourceGeneration: 4 });
  store.deleteFile.mockResolvedValue(true);
  revisions.createRevision.mockResolvedValue({});
  revisions.getLatestPublishedRevision.mockResolvedValue(null);
});

// The editor lists an added page from the create response and then reads the
// full list in the background. A list whose files predate the write but whose
// generation is the write's would take the page back out of the editor, so the
// files and the generation must describe one moment.
describe("listing the Theme's files while a page is being added", () => {
  it("returns files and generation from one read when a page write lands between them", async () => {
    const before = { sourceGeneration: 3, entries: withAbout };
    const journal = {
      id: "id-src/routes/journal.tsx",
      path: "src/routes/journal.tsx",
      content: "export {};",
      version: 1,
    };
    const after = { sourceGeneration: 4, entries: [...withAbout, journal] };
    let state: typeof before = before;
    // Each read sees the Theme as it is when it runs; the add commits right
    // after the first read of the workspace.
    store.getWorkspaceSnapshot.mockImplementation(async () => {
      const entries = state.entries;
      state = after;
      return entries;
    });
    store.getSourceGeneration.mockImplementation(
      async () => state.sourceGeneration,
    );
    store.getWorkspaceSnapshotWithGeneration.mockImplementation(async () => {
      const snapshot = state;
      state = after;
      return snapshot;
    });

    const listed = (await call(listStorefrontThemeFiles, {
      storefrontId: "sf1",
      themeId: "th1",
    })) as Result & {
      data?: { files: Array<{ path: string }>; sourceGeneration: number };
    };

    expect(listed.success).toBe(true);
    const hasJournal = listed.data!.files.some(
      (entry) => entry.path === journal.path,
    );
    expect(listed.data!.sourceGeneration).toBe(hasJournal ? 4 : 3);
  });
});

describe("adding and deleting a page on a Theme of another framework", () => {
  it.each(["astro", "nuxt"])(
    "refuses both for a Theme recorded as %s, and plans or writes nothing",
    async (framework) => {
      recorded.readThemeFramework.mockResolvedValue(framework);
      for (const result of [await create(), await remove()]) {
        expect(result.success).toBe(false);
        expect(result.error).toBe("THEME_FRAMEWORK_UNAVAILABLE");
        expect(result.message).toContain(`${framework} Themes`);
      }
      expect(recorded.readThemeFramework).toHaveBeenCalledWith("sf1", "th1");
      expect(store.listFiles).not.toHaveBeenCalled();
      expect(store.getWorkspaceSnapshot).not.toHaveBeenCalled();
      expect(store.saveFile).not.toHaveBeenCalled();
      expect(store.deleteFile).not.toHaveBeenCalled();
      expect(revisions.createRevision).not.toHaveBeenCalled();
    },
  );
});

describe("adding and deleting a page on a Start Theme", () => {
  it.each([null, "tanstack-start"])(
    "adds and deletes as before when the record is %s",
    async (framework) => {
      recorded.readThemeFramework.mockResolvedValue(framework);

      const created = await create();
      expect(created).toMatchObject({ success: true });
      expect(store.saveFile).toHaveBeenCalledWith(
        "sf1",
        "th1",
        "src/routes/journal.tsx",
        expect.any(String),
        "text/tsx",
        expect.objectContaining({ expectMissing: true }),
      );

      const deleted = await remove();
      expect(deleted).toMatchObject({ success: true });
      // One pre-delete revision, written by the delete itself in its atomic
      // batch, which must refuse the delete if it cannot snapshot. A separate
      // createRevision first wrote every blob a second time for nothing.
      expect(revisions.createRevision).not.toHaveBeenCalled();
      expect(store.deleteFile).toHaveBeenCalledWith(
        "sf1",
        "th1",
        ABOUT.sourcePath,
        fileId,
        1,
        expect.objectContaining({
          expectedSourceGeneration: 3,
          requireRevision: true,
          revisionMessage: `Delete page ${ABOUT.routePath}`,
          createdBy: "u1",
          workspaceSnapshot: withAbout,
        }),
      );
    },
  );

  // The editor lists a new page from this response alone, so the response
  // must carry the row the write created (id and version included) and the
  // generation that write produced, not a later one.
  it("returns the file its own add created, with the generation that write produced", async () => {
    recorded.readThemeFramework.mockResolvedValue(null);
    const savedFile = {
      id: "file-new",
      storefrontId: "sf1",
      themeId: "th1",
      path: "src/routes/journal.tsx",
      content: "export {};",
      mimeType: "text/tsx",
      isEntry: false,
      version: 1,
      createdAt: "2026-10-31T00:00:00.000Z",
      updatedAt: "2026-10-31T00:00:00.000Z",
      sourceGeneration: 4,
    };
    store.saveFile.mockResolvedValue(savedFile);
    store.getSourceGeneration.mockResolvedValue(9);

    const created = (await create()) as Result & {
      data?: { file?: unknown; sourceGeneration?: number; sourcePath?: string };
    };

    expect(created).toMatchObject({ success: true });
    expect(created.data?.sourcePath).toBe("src/routes/journal.tsx");
    expect(created.data?.sourceGeneration).toBe(4);
    expect(created.data?.file).toEqual(savedFile);
  });

  // An add whose response is lost is recognised by the editor only through
  // the receipt it sent, stored on the row the add created.
  it("stores the editor's write attempt id on the page row it creates", async () => {
    recorded.readThemeFramework.mockResolvedValue(null);
    const writeAttemptId = "00000000-0000-4000-8000-0000000000aa";

    const created = await call(createStorefrontThemePage, {
      ...theme,
      routePath: "/journal",
      writeAttemptId,
    });

    expect(created).toMatchObject({ success: true });
    expect(store.saveFile).toHaveBeenCalledWith(
      "sf1",
      "th1",
      "src/routes/journal.tsx",
      expect.any(String),
      "text/tsx",
      expect.objectContaining({ expectMissing: true, writeAttemptId }),
    );
  });

  // The delete's batch commits only at the generation it expected, and
  // advances it by one. Reading the generation again afterwards can return
  // a later writer's: an editor that adopted it would then save over that
  // writer's change without the generation check refusing it.
  it("reports the generation its own delete committed, not a later writer's", async () => {
    recorded.readThemeFramework.mockResolvedValue(null);
    store.getSourceGeneration.mockResolvedValue(9);

    const page = (await remove()) as Result & {
      data?: { sourceGeneration?: number };
    };
    const file = (await call(deleteStorefrontThemeFile, {
      ...theme,
      path: ABOUT.sourcePath,
      expectedFileId: fileId,
      expectedVersion: 1,
    })) as Result & { data?: { sourceGeneration?: number } };

    expect(page).toMatchObject({ success: true });
    expect(page.data?.sourceGeneration).toBe(4);
    expect(file).toMatchObject({ success: true });
    expect(file.data?.sourceGeneration).toBe(4);
  });

  it("reports the delete as failed when its revision cannot be written", async () => {
    recorded.readThemeFramework.mockResolvedValue(null);
    store.deleteFile.mockRejectedValue(new Error("R2_PUT_FAILED"));

    const deleted = await remove();

    expect(deleted).toMatchObject({
      success: false,
      error: "PAGE_DELETE_FAILED",
    });
  });
});
