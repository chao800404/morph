/**
 * Every deletion leaves a way back, and ordinary saves do not bury it.
 *
 * The workspace reached a state where deleting a file recorded nothing at all:
 * `deleteFile` bumped the source generation and moved on, and saves only
 * recorded a revision when a caller happened to ask. A theme edited normally
 * therefore had a history that stopped weeks earlier, and the file someone had
 * just deleted was in none of it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listFiles: vi.fn(),
  listFilesCalls: vi.fn(),
  listWorkspaceEntries: vi.fn(),
  getLatestRevisionAt: vi.fn(),
  deleteFile: vi.fn(),
  saveFile: vi.fn(),
  saveFilesBatch: vi.fn(),
  putImmutable: vi.fn(),
  getLatestRevisionSourceDigests: vi.fn(),
  getLatestRevisionManifestMeta: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  env: { R2_BUCKET: { put: vi.fn(), get: vi.fn() } },
}));
vi.mock("@/lib/storefront/dal/storefront-theme-build.dal", () => ({
  storefrontThemeBuildDal: { readThemeFramework: async () => "astro" },
}));
vi.mock("@/lib/storefront/dal/storefront-theme-file.dal", () => ({
  buildFileTree: vi.fn(() => []),
  storefrontThemeFileDal: {
    listFiles: (...args: unknown[]) => {
      mocks.listFilesCalls(...args);
      return mocks.listFiles(...args);
    },
    // These workspaces hold source only, so default to `mocks.listFiles` while tracking entry vs source reads separately.
    listWorkspaceEntries: (...args: unknown[]) => {
      mocks.listWorkspaceEntries(...args);
      return mocks.listFiles(...args);
    },
    getLatestRevisionAt: mocks.getLatestRevisionAt,
    getLatestRevisionManifestMeta: mocks.getLatestRevisionManifestMeta,
    deleteFile: mocks.deleteFile,
    saveFile: mocks.saveFile,
    saveFilesBatch: mocks.saveFilesBatch,
  },
}));
vi.mock("./cloudflare-r2-theme-source-blob-store", () => ({
  CloudflareR2ThemeSourceBlobStore: class {
    putImmutable = mocks.putImmutable;
    getImmutable = vi.fn();
  },
  calculateThemeSourceSha256: () => "a".repeat(64),
}));

import { d1ThemeSourceStore } from "./d1-theme-storage";

const workspace = [
  {
    id: "f1",
    storefrontId: "s",
    themeId: "t",
    path: "src/components/Header.tsx",
    content: "export default function Header() { return null; }",
    mimeType: "text/typescript",
    isEntry: false,
    version: 1,
    createdAt: "",
    updatedAt: "",
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getLatestRevisionManifestMeta.mockImplementation(async (...args) => ({
    digests: await mocks.getLatestRevisionSourceDigests(...args),
    externalAssets: undefined,
  }));
  mocks.listFiles.mockResolvedValue(workspace);
  mocks.deleteFile.mockResolvedValue(true);
  mocks.saveFile.mockResolvedValue({ path: "src/components/Header.tsx" });
  mocks.saveFilesBatch.mockResolvedValue([]);
  mocks.putImmutable.mockResolvedValue(undefined);
  mocks.getLatestRevisionSourceDigests.mockResolvedValue(null);
});

const deleteHeader = () =>
  d1ThemeSourceStore.deleteFile("s", "t", "src/components/Header.tsx", "f1", 1, {
    expectedSourceGeneration: 3,
  });

describe("deleting a file", () => {
  it("records a revision, whatever the caller asked for", async () => {
    await deleteHeader();

    const options = mocks.deleteFile.mock.calls[0]?.[5];
    expect(options.createRevision).toBe(true);
  });

  it("records the workspace with the file still in it", async () => {
    // A snapshot taken after the deletion could never bring the file back.
    await deleteHeader();

    const options = mocks.deleteFile.mock.calls[0]?.[5];
    expect(
      options.sourceManifest.files.map((file: { path: string }) => file.path),
    ).toEqual(["src/components/Header.tsx"]);
  });

  it("names the file in the revision message", async () => {
    await deleteHeader();

    expect(mocks.deleteFile.mock.calls[0]?.[5].revisionMessage).toBe(
      "Before deleting src/components/Header.tsx",
    );
  });

  it("still deletes when the workspace cannot be snapshotted", async () => {
    // Losing the history is bad; refusing the deletion the author asked for
    // because of it would be worse.
    mocks.listFiles.mockResolvedValue([]);

    await expect(deleteHeader()).resolves.toBe(true);
    expect(mocks.deleteFile.mock.calls[0]?.[5].createRevision).toBe(false);
  });

  it("does not consult the throttle", async () => {
    mocks.getLatestRevisionAt.mockResolvedValue(new Date().toISOString());

    await deleteHeader();

    expect(mocks.getLatestRevisionAt).not.toHaveBeenCalled();
    expect(mocks.deleteFile.mock.calls[0]?.[5].createRevision).toBe(true);
  });
});

describe("saving a file", () => {
  const save = () =>
    d1ThemeSourceStore.saveFile(
      "s",
      "t",
      "src/components/Header.tsx",
      "next",
      "text/typescript",
      { expectedSourceGeneration: 3 },
    );

  it("records a revision when the history has been quiet", async () => {
    mocks.getLatestRevisionAt.mockResolvedValue(
      new Date(Date.now() - 120_000).toISOString(),
    );

    await save();

    expect(mocks.saveFile.mock.calls[0]?.[5].createRevision).toBe(true);
  });

  it("skips one when a revision was just taken", async () => {
    mocks.getLatestRevisionAt.mockResolvedValue(new Date().toISOString());

    await save();

    expect(mocks.saveFile.mock.calls[0]?.[5].createRevision).toBe(false);
    expect(mocks.saveFile.mock.calls[0]?.[5].sourceManifest).toBeUndefined();
  });

  it("records the first save of a workspace with no history at all", async () => {
    mocks.getLatestRevisionAt.mockResolvedValue(null);

    await save();

    expect(mocks.saveFile.mock.calls[0]?.[5].createRevision).toBe(true);
  });
});

describe("a batch that removes files", () => {
  it("is treated as a deletion rather than a throttled save", async () => {
    // Deleting a folder goes through the batch path; throttling it would make
    // folder deletion the one unrecoverable act left.
    mocks.getLatestRevisionAt.mockResolvedValue(new Date().toISOString());
    // A second file, so the workspace is not emptied by the deletion.
    mocks.listFiles.mockResolvedValue([
      ...workspace,
      { ...workspace[0]!, id: "f2", path: "src/components/Footer.tsx" },
    ]);

    await d1ThemeSourceStore.saveFilesBatch("s", "t", [], {
      expectedSourceGeneration: 3,
      deletions: [
        { path: "src/components/Header.tsx", expectedFileId: "f1", expectedVersion: 1 },
      ],
    });

    expect(mocks.saveFilesBatch.mock.calls[0]?.[3].createRevision).toBe(true);
  });
});

describe("deleting a page, which must leave a way back", () => {
  const deletePage = () =>
    d1ThemeSourceStore.deleteFile("s", "t", "src/components/Header.tsx", "f1", 1, {
      expectedSourceGeneration: 3,
      requireRevision: true,
      revisionMessage: "Delete page /header",
      createdBy: "u1",
    });

  it("refuses the deletion when the workspace cannot be snapshotted", async () => {
    // The page delete used to write its own revision first and fail on its
    // own; the one revision left is this one, so it cannot be optional here.
    mocks.putImmutable.mockRejectedValue(new Error("R2_PUT_FAILED"));

    await expect(deletePage()).rejects.toThrow("R2_PUT_FAILED");
    expect(mocks.deleteFile).not.toHaveBeenCalled();
  });

  it("refuses it for an empty workspace too", async () => {
    mocks.listFiles.mockResolvedValue([]);

    await expect(deletePage()).rejects.toThrow("EMPTY_THEME_WORKSPACE");
    expect(mocks.deleteFile).not.toHaveBeenCalled();
  });

  it("records the revision in the same batch, under the caller's message and author", async () => {
    await deletePage();

    const options = mocks.deleteFile.mock.calls[0]?.[5];
    expect(options.createRevision).toBe(true);
    expect(options.revisionMessage).toBe("Delete page /header");
    expect(options.createdBy).toBe("u1");
    expect(
      options.sourceManifest.files.map((file: { path: string }) => file.path),
    ).toEqual(["src/components/Header.tsx"]);
  });

  it("indexes the revision as the workspace it records, with the file still in it", async () => {
    // The workspace index after the delete no longer has the file; the
    // revision's own index must describe the revision, as createRevision's did.
    await deletePage();

    const options = mocks.deleteFile.mock.calls[0]?.[5];
    expect(options.revisionSourceIndex.key.scope).toBe("revision");
    expect(Object.keys(options.revisionSourceIndex.sourceScan.entries)).toContain(
      "src/components/Header.tsx",
    );
    expect(options.sourceIndex.key.scope).toBe("workspace");
  });
});

describe("a revision's blobs", () => {
  it("are not put again when the Theme's last manifest already names them", async () => {
    // The mocked digest of every file is "a" * 64.
    mocks.getLatestRevisionSourceDigests.mockResolvedValue(["a".repeat(64)]);

    await deleteHeader();

    expect(mocks.getLatestRevisionSourceDigests).toHaveBeenCalledWith("s", "t");
    expect(mocks.putImmutable).not.toHaveBeenCalled();
    expect(mocks.deleteFile.mock.calls[0]?.[5].sourceManifest.files).toHaveLength(1);
  });

  it("are put when there is no committed manifest to reuse", async () => {
    mocks.getLatestRevisionSourceDigests.mockResolvedValue(null);

    await deleteHeader();

    expect(mocks.putImmutable).toHaveBeenCalledTimes(1);
  });
});

describe("workspace snapshot reuse and single-read deduplication", () => {
  it("makes 0 listFiles and 0 listWorkspaceEntries calls when workspaceSnapshot is passed to saveFile and deleteFile", async () => {
    mocks.saveFile.mockImplementation(
      async (_sf, _th, path, _content, _mime, opts) => {
        opts?.onD1BatchMeta?.({ sqlDurationMs: 12.5, wallMs: 40, statements: 4 });
        return { path, sourceGeneration: 4 };
      },
    );
    mocks.deleteFile.mockImplementation(async (_sf, _th, _p, _id, _v, opts) => {
      opts?.onD1BatchMeta?.({ sqlDurationMs: 9.25, wallMs: 35, statements: 5 });
      return true;
    });

    const saveTimings: Array<{ manifestMs: number; dalWriteMs: number; d1SqlMs: number }> = [];
    await d1ThemeSourceStore.saveFile(
      "s",
      "t",
      "src/routes/about.tsx",
      "export default function About() { return null; }",
      "text/tsx",
      {
        expectMissing: true,
        expectedSourceGeneration: 3,
        createRevision: true,
        workspaceSnapshot: workspace,
        onTiming: (timing) => saveTimings.push(timing),
      },
    );
    expect(mocks.listFilesCalls).not.toHaveBeenCalled();
    expect(mocks.listWorkspaceEntries).not.toHaveBeenCalled();
    expect(saveTimings).toHaveLength(1);
    expect(saveTimings[0]!.d1SqlMs).toBe(12.5);
    expect(mocks.saveFile.mock.calls[0]?.[5].sourceManifest.files.map((f: { path: string }) => f.path)).toEqual([
      "src/components/Header.tsx",
      "src/routes/about.tsx",
    ]);

    vi.clearAllMocks();
    const deleteTimings: Array<{ manifestMs: number; dalWriteMs: number; d1SqlMs: number }> = [];
    await d1ThemeSourceStore.deleteFile("s", "t", "src/components/Header.tsx", "f1", 1, {
      expectedSourceGeneration: 3,
      requireRevision: true,
      workspaceSnapshot: workspace,
      onTiming: (timing) => deleteTimings.push(timing),
    });
    expect(mocks.listFilesCalls).not.toHaveBeenCalled();
    expect(mocks.listWorkspaceEntries).not.toHaveBeenCalled();
    expect(deleteTimings).toHaveLength(1);
    expect(deleteTimings[0]!.d1SqlMs).toBe(9.25);
    expect(mocks.deleteFile.mock.calls[0]?.[5].revisionSourceIndex.key.scope).toBe("revision");
    expect(mocks.deleteFile.mock.calls[0]?.[5].sourceIndex.key.scope).toBe("workspace");
  });

  it("reads listWorkspaceEntries at most once and listFiles zero times when workspaceSnapshot is omitted", async () => {
    await d1ThemeSourceStore.saveFile(
      "s",
      "t",
      "src/routes/about.tsx",
      "export default function About() { return null; }",
      "text/tsx",
      {
        expectMissing: true,
        expectedSourceGeneration: 3,
        createRevision: true,
      },
    );
    expect(mocks.listWorkspaceEntries).toHaveBeenCalledTimes(1);
    expect(mocks.listFilesCalls).not.toHaveBeenCalled();

    vi.clearAllMocks();
    await deleteHeader();
    expect(mocks.listWorkspaceEntries).toHaveBeenCalledTimes(1);
    expect(mocks.listFilesCalls).not.toHaveBeenCalled();
  });
});

it.each([true, false])("keeps confirmed assets only on edits, not source replacement (import=%s)", async (sourceImport) => {
  const asset = {
    requestUrl: "https://images.example.org/old.jpg",
    finalUrl: "https://images.example.org/old.jpg",
    origin: "https://images.example.org",
    kind: "image",
    digest: "b".repeat(64),
    sizeBytes: 450,
    mimeType: "image/jpeg",
    acquiredAt: "2026-12-28T00:00:00.000Z",
  };
  mocks.getLatestRevisionManifestMeta.mockResolvedValueOnce({
    digests: ["a".repeat(64)],
    externalAssets: [asset],
  });
  await d1ThemeSourceStore.saveFilesBatch("s", "t", [
    { path: "src/components/Header.tsx", content: "export default 2", expectedFileId: "f1", expectedVersion: 1 },
  ], { expectedSourceGeneration: 3, sourceImport, createRevision: true });
  const manifest = mocks.saveFilesBatch.mock.calls[0]?.[3].sourceManifest;
  expect(manifest.files).toHaveLength(1);
  expect(manifest.externalAssets).toEqual(sourceImport ? undefined : [asset]);
  expect(mocks.putImmutable).not.toHaveBeenCalled();
});
