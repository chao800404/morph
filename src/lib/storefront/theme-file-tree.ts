import {
  isBlobBackedThemeFile,
  type StorefrontThemeFileDTO,
  type StorefrontThemeFileTreeNode,
  type StorefrontThemeListedPublishedRevisionDTO,
  type StorefrontThemeRevisionDTO,
  type StorefrontThemeWorkspaceEntryDTO,
  type ThemeRevisionFile,
} from "./dto/storefront-theme-file.dto";
import { isThemePublicPath } from "./theme-public-files";

/**
 * The file tree of a workspace. Client-safe (no server imports) because the
 * editor extends the tree it already holds when the server confirms a new
 * page, and must build it the way the server list does.
 */
export function buildFileTree(
  files: readonly StorefrontThemeWorkspaceEntryDTO[],
): StorefrontThemeFileTreeNode[] {
  const root: StorefrontThemeFileTreeNode[] = [];

  for (const file of files) {
    const parts = file.path.split("/");
    let currentLevel = root;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      // `"a//b".split("/")` yields an empty segment, which would create an
      // unnamed tree node that no path can address.
      if (!part) continue;
      const isFile = i === parts.length - 1;
      const currentPath = parts.slice(0, i + 1).join("/");

      const found = currentLevel.find((node) => node.name === part);
      const existing: StorefrontThemeFileTreeNode = found ?? {
        name: part,
        path: currentPath,
        isDirectory: !isFile,
        mimeType: isFile ? file.mimeType : undefined,
        size: isFile
          ? isBlobBackedThemeFile(file)
            ? file.sizeBytes
            : file.content.length
          : undefined,
        ...(isFile && isBlobBackedThemeFile(file)
          ? { encoding: file.encoding }
          : {}),
        children: isFile ? undefined : [],
      };
      if (!found) currentLevel.push(existing);

      if (!isFile && existing.children) {
        currentLevel = existing.children;
      }
    }
  }

  // Sort: directories first, then alphabetical
  const sortNodes = (nodes: StorefrontThemeFileTreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.isDirectory && !b.isDirectory) return -1;
      if (!a.isDirectory && b.isDirectory) return 1;
      return a.name.localeCompare(b.name);
    });
    for (const node of nodes) {
      if (node.children) {
        sortNodes(node.children);
      }
    }
  };

  sortNodes(root);
  return root;
}

/**
 * Immutably updates an existing text file leaf's `size` and `mimeType` in the
 * cached tree without rebuilding untouched branches. Returns the original array
 * reference when the path is missing or nothing changed.
 */
export function updateFileTreeNode(
  nodes: readonly StorefrontThemeFileTreeNode[],
  saved: { path: string; content: string; mimeType?: string | null },
): StorefrontThemeFileTreeNode[] {
  const parts = saved.path.split("/").filter(Boolean);
  if (parts.length === 0) return nodes as StorefrontThemeFileTreeNode[];

  const patchLevel = (
    level: readonly StorefrontThemeFileTreeNode[],
    depth: number,
  ): readonly StorefrontThemeFileTreeNode[] => {
    const part = parts[depth]!;
    const index = level.findIndex((node) => node.name === part);
    if (index === -1) return level;
    const target = level[index]!;
    const isLeaf = depth === parts.length - 1;
    if (isLeaf) {
      if (target.isDirectory) return level;
      const nextSize = saved.content.length;
      const nextMimeType = saved.mimeType ?? target.mimeType;
      if (target.size === nextSize && target.mimeType === nextMimeType) {
        return level;
      }
      const next = level.slice();
      next[index] = { ...target, size: nextSize, mimeType: nextMimeType };
      return next;
    }
    if (!target.children) return level;
    const nextChildren = patchLevel(target.children, depth + 1);
    if (nextChildren === target.children) return level;
    const next = level.slice();
    next[index] = {
      ...target,
      children: nextChildren as StorefrontThemeFileTreeNode[],
    };
    return next;
  };

  return patchLevel(nodes, 0) as StorefrontThemeFileTreeNode[];
}

export type ThemeFilesTreeCacheShape<
  TFile extends StorefrontThemeFileDTO = StorefrontThemeFileDTO,
  TBinary = unknown,
  TRevision = unknown,
> = {
  files: TFile[];
  binaryFiles?: TBinary;
  tree: StorefrontThemeFileTreeNode[];
  sourceGeneration: number;
  latestPublishedRevision?: TRevision;
};

/**
 * Hydrates `encoding: "same-as-workspace"` markers in a listed published
 * revision from `data.files` before caching, reusing each file's JS string
 * reference without sending duplicate unchanged text over the wire. Fails
 * closed if a marked path is unexpectedly absent from `data.files`.
 */
export function hydrateThemeFileListPublishedRevision<
  T extends {
    files: readonly Pick<StorefrontThemeFileDTO, "path" | "content">[];
    latestPublishedRevision?:
      | StorefrontThemeListedPublishedRevisionDTO
      | StorefrontThemeRevisionDTO
      | null;
  },
>(
  data: T,
): Omit<T, "latestPublishedRevision"> & {
  latestPublishedRevision: StorefrontThemeRevisionDTO | null | undefined;
} {
  const revision = data.latestPublishedRevision;
  if (!revision?.snapshot?.length) {
    return data as Omit<T, "latestPublishedRevision"> & {
      latestPublishedRevision: StorefrontThemeRevisionDTO | null | undefined;
    };
  }
  const hasMarker = revision.snapshot.some(
    (entry) => entry.encoding === "same-as-workspace",
  );
  if (!hasMarker) {
    return data as Omit<T, "latestPublishedRevision"> & {
      latestPublishedRevision: StorefrontThemeRevisionDTO | null | undefined;
    };
  }
  const contentByPath = new Map(
    data.files.map((file) => [file.path, file.content]),
  );
  const snapshot: ThemeRevisionFile[] = [];
  for (const entry of revision.snapshot) {
    if (entry.encoding === "same-as-workspace") {
      const content = contentByPath.get(entry.path);
      if (content === undefined) continue;
      snapshot.push({
        path: entry.path,
        mimeType: entry.mimeType,
        isEntry: entry.isEntry,
        content,
      });
    } else {
      snapshot.push(entry);
    }
  }
  return {
    ...data,
    latestPublishedRevision: {
      ...revision,
      snapshot,
    },
  };
}

/**
 * Incrementally patches an existing non-public text file in the cached
 * `storefrontThemeFileQueries.tree(...)` payload, keeping `binaryFiles` and
 * `latestPublishedRevision` intact. Returns `patched: false` when the caller
 * must fall back to invalidation (cold cache, newly created file, or public
 * path).
 */
export function patchSavedThemeFileInTreeData<
  T extends ThemeFilesTreeCacheShape,
>(
  old: T | undefined,
  saved: StorefrontThemeFileDTO & { sourceGeneration?: number | null },
): { patched: true; data: T } | { patched: false; data: T | undefined } {
  if (!old?.files || isThemePublicPath(saved.path)) {
    return { patched: false, data: old };
  }
  const index = old.files.findIndex((file) => file.path === saved.path);
  if (index === -1) {
    return { patched: false, data: old };
  }
  const existing = old.files[index]!;
  // Reject stale file version for the same row id (never overwrite newer cache).
  if (existing.id === saved.id && saved.version < existing.version) {
    return { patched: false, data: old };
  }
  // Require an exact server generation to prove no cross-tab write was missed:
  // - `old.sourceGeneration + 1`: normal contiguous single-file save.
  // - `old.sourceGeneration` with identical id/version/content: idempotent
  //   second pass after `visual-editor-shell.tsx` already applied this save.
  // Missing generation, stale generation, or a gap (> +1) falls back to full
  // invalidation so cross-tab changes are never silently hidden.
  const incomingGen = saved.sourceGeneration;
  if (
    typeof incomingGen !== "number" ||
    !Number.isSafeInteger(incomingGen) ||
    incomingGen < 1
  ) {
    return { patched: false, data: old };
  }
  const isContiguous = incomingGen === old.sourceGeneration + 1;
  const isIdempotentSameSave =
    incomingGen === old.sourceGeneration &&
    existing.id === saved.id &&
    existing.version === saved.version &&
    existing.content === saved.content;
  if (!isContiguous && !isIdempotentSameSave) {
    return { patched: false, data: old };
  }
  if (isIdempotentSameSave) {
    const nextTree = updateFileTreeNode(old.tree, saved);
    return {
      patched: true,
      data: nextTree === old.tree ? old : { ...old, tree: nextTree },
    };
  }
  const nextFiles = old.files.slice();
  nextFiles[index] = { ...existing, ...saved };
  const nextTree = updateFileTreeNode(old.tree, saved);
  return {
    patched: true,
    data: {
      ...old,
      sourceGeneration: incomingGen,
      files: nextFiles,
      tree: nextTree,
    },
  };
}
