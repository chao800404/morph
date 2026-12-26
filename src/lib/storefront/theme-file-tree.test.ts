import { describe, expect, it } from "vitest";
import type { StorefrontThemeFileDTO } from "./dto/storefront-theme-file.dto";
import {
  buildFileTree,
  hydrateThemeFileListPublishedRevision,
  patchSavedThemeFileInTreeData,
  updateFileTreeNode,
} from "./theme-file-tree";
import {
  describeThemeSourceChanges,
  publishedFileStates,
} from "./editor/unpublished-changes";

const baseFile: StorefrontThemeFileDTO = {
  id: "f1",
  storefrontId: "s1",
  themeId: "t1",
  path: "src/components/Hero.tsx",
  content: "export const a = 1;",
  mimeType: "text/typescript",
  isEntry: false,
  version: 1,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const siblingFile: StorefrontThemeFileDTO = {
  ...baseFile,
  id: "f2",
  path: "src/components/Footer.tsx",
  content: "export const b = 2;",
};

describe("updateFileTreeNode", () => {
  it("updates size and mimeType for a nested file without mutating siblings", () => {
    const original = buildFileTree([baseFile, siblingFile]);
    const updated = updateFileTreeNode(original, {
      path: baseFile.path,
      content: "export const a = 123456;",
      mimeType: "application/typescript",
    });

    expect(updated).not.toBe(original);
    const src = updated.find((node) => node.path === "src")!;
    const components = src.children!.find(
      (node) => node.path === "src/components",
    )!;
    const hero = components.children!.find(
      (node) => node.path === baseFile.path,
    )!;
    const footer = components.children!.find(
      (node) => node.path === siblingFile.path,
    )!;
    const origFooter = original
      .find((node) => node.path === "src")!
      .children!.find((node) => node.path === "src/components")!
      .children!.find((node) => node.path === siblingFile.path)!;

    expect(hero.size).toBe("export const a = 123456;".length);
    expect(hero.mimeType).toBe("application/typescript");
    // Unchanged sibling reference is preserved.
    expect(footer).toBe(origFooter);
  });

  it("returns the original array reference when the path is missing or unchanged", () => {
    const original = buildFileTree([baseFile]);
    expect(
      updateFileTreeNode(original, {
        path: "src/missing.tsx",
        content: "x",
      }),
    ).toBe(original);
    expect(
      updateFileTreeNode(original, {
        path: baseFile.path,
        content: baseFile.content,
        mimeType: baseFile.mimeType,
      }),
    ).toBe(original);
  });
});

describe("patchSavedThemeFileInTreeData", () => {
  it("patches an existing non-public text file, tree node, and sourceGeneration while preserving binaryFiles and latestPublishedRevision", () => {
    const published = {
      id: "rev-1",
      revisionNumber: 3,
      snapshot: [{ path: baseFile.path, content: baseFile.content }],
    };
    const binaryFiles = [{ path: "public/logo.png", encoding: "binary" as const }];
    const oldData = {
      files: [baseFile, siblingFile],
      binaryFiles,
      tree: buildFileTree([baseFile, siblingFile]),
      sourceGeneration: 4,
      latestPublishedRevision: published,
    };
    const saved = {
      ...baseFile,
      content: "export const a = 99999;",
      version: 2,
      sourceGeneration: 5,
    };

    const result = patchSavedThemeFileInTreeData(oldData, saved);
    expect(result.patched).toBe(true);
    if (!result.patched) throw new Error("expected patched=true");
    expect(result.data.sourceGeneration).toBe(5);
    expect(result.data.files[0]).toMatchObject({
      path: baseFile.path,
      content: saved.content,
      version: 2,
    });
    expect(result.data.files[1]).toBe(siblingFile);
    expect(result.data.binaryFiles).toBe(binaryFiles);
    expect(result.data.latestPublishedRevision).toBe(published);
    const heroNode = result.data.tree[0]!.children![0]!.children!.find(
      (node) => node.path === baseFile.path,
    )!;
    expect(heroNode.size).toBe(saved.content.length);
  });

  it("refuses to patch missing (new) files, public paths, or empty cache", () => {
    const oldData = {
      files: [baseFile],
      binaryFiles: [],
      tree: buildFileTree([baseFile]),
      sourceGeneration: 1,
      latestPublishedRevision: null,
    };
    expect(patchSavedThemeFileInTreeData(undefined, baseFile).patched).toBe(
      false,
    );
    expect(
      patchSavedThemeFileInTreeData(oldData, {
        ...baseFile,
        id: "new-1",
        path: "src/New.tsx",
      }).patched,
    ).toBe(false);
    expect(
      patchSavedThemeFileInTreeData(oldData, {
        ...baseFile,
        id: "pub-1",
        path: "public/robots.txt",
        sourceGeneration: 2,
      }).patched,
    ).toBe(false);
  });

  it("refuses stale generation, stale version, missing generation, or generation gaps (> +1), while accepting idempotent re-application", () => {
    const published = {
      id: "rev-1",
      revisionNumber: 3,
      snapshot: [{ path: baseFile.path, content: baseFile.content }],
    };
    const oldData = {
      files: [{ ...baseFile, version: 3 }],
      binaryFiles: [],
      tree: buildFileTree([{ ...baseFile, version: 3 }]),
      sourceGeneration: 10,
      latestPublishedRevision: published,
    };

    // Missing generation -> fallback to full invalidation.
    expect(
      patchSavedThemeFileInTreeData(oldData, {
        ...baseFile,
        version: 4,
      }).patched,
    ).toBe(false);

    // Stale generation (9 < 10) -> must not overwrite newer cache.
    expect(
      patchSavedThemeFileInTreeData(oldData, {
        ...baseFile,
        version: 4,
        sourceGeneration: 9,
      }).patched,
    ).toBe(false);

    // Generation gap (12 > 10 + 1) -> missed cross-tab write, must refetch.
    expect(
      patchSavedThemeFileInTreeData(oldData, {
        ...baseFile,
        version: 4,
        sourceGeneration: 12,
      }).patched,
    ).toBe(false);

    // Stale file version (2 < 3) even with contiguous generation.
    expect(
      patchSavedThemeFileInTreeData(oldData, {
        ...baseFile,
        version: 2,
        sourceGeneration: 11,
      }).patched,
    ).toBe(false);

    // Different content at the same generation -> must not silently overwrite.
    expect(
      patchSavedThemeFileInTreeData(oldData, {
        ...baseFile,
        content: "changed",
        version: 3,
        sourceGeneration: 10,
      }).patched,
    ).toBe(false);

    // Idempotent second pass (same generation, id, version, content) succeeds.
    const idem = patchSavedThemeFileInTreeData(oldData, {
      ...baseFile,
      version: 3,
      sourceGeneration: 10,
    });
    expect(idem.patched).toBe(true);
    if (!idem.patched) throw new Error("expected patched=true");
    expect(idem.data.sourceGeneration).toBe(10);
    expect(idem.data.latestPublishedRevision).toBe(published);
  });
});

describe("hydrateThemeFileListPublishedRevision", () => {
  it("hydrates same-as-workspace entries from files, fails closed for missing paths, and stays intact across subsequent cache patches", () => {
    const raw = {
      files: [baseFile, siblingFile],
      binaryFiles: [],
      tree: buildFileTree([baseFile, siblingFile]),
      sourceGeneration: 10,
      latestPublishedRevision: {
        id: "rev-1",
        storefrontId: "s1",
        themeId: "t1",
        revisionNumber: 1,
        message: null,
        source: "publish" as const,
        createdBy: null,
        createdAt: "2026-01-01T00:00:00Z",
        snapshot: [
          {
            path: baseFile.path,
            mimeType: baseFile.mimeType,
            isEntry: false,
            encoding: "same-as-workspace" as const,
          },
          {
            path: "src/components/Missing.tsx",
            mimeType: "text/typescript",
            isEntry: false,
            encoding: "same-as-workspace" as const,
          },
          {
            path: siblingFile.path,
            mimeType: siblingFile.mimeType,
            isEntry: false,
            content: "export const b = 1;",
          },
        ],
      },
    };

    const hydrated = hydrateThemeFileListPublishedRevision(raw);
    expect(hydrated.latestPublishedRevision?.snapshot).toEqual([
      {
        path: baseFile.path,
        mimeType: baseFile.mimeType,
        isEntry: false,
        content: baseFile.content,
      },
      {
        path: siblingFile.path,
        mimeType: siblingFile.mimeType,
        isEntry: false,
        content: "export const b = 1;",
      },
    ]);

    // Subsequent #699 incremental patch on baseFile must not mutate published snapshot.
    const patched = patchSavedThemeFileInTreeData(hydrated, {
      ...baseFile,
      content: "export const a = 42;",
      version: 2,
      sourceGeneration: 11,
    });
    expect(patched.patched).toBe(true);
    if (!patched.patched) throw new Error("expected patched=true");
    const states = publishedFileStates(
      patched.data.latestPublishedRevision?.snapshot,
    );
    expect(
      describeThemeSourceChanges(
        patched.data.files.map((f) => ({ path: f.path, content: f.content })),
        states,
      ),
    ).toMatchObject({ changed: true, reason: "modified", path: baseFile.path });
  });
});
