import {
  type StorefrontThemeBinaryFileDTO,
  type StorefrontThemeFileDTO,
  type StorefrontThemeFileTreeNode,
  type StorefrontThemeListedPublishedRevisionDTO,
  type StorefrontThemeRevisionDTO,
  type StorefrontThemeUtf8BlobFileDTO,
} from "@/lib/storefront/dto/storefront-theme-file.dto";
import {
  buildFileTree,
  hydrateThemeFileListPublishedRevision,
} from "@/lib/storefront/theme-file-tree";

/** The part of the Theme file list a committed page changes. */
export type ThemeFilesSnapshot = {
  files: StorefrontThemeFileDTO[];
  binaryFiles?: StorefrontThemeBinaryFileDTO[];
  textBlobFiles?: StorefrontThemeUtf8BlobFileDTO[];
  tree: StorefrontThemeFileTreeNode[];
  sourceGeneration: number;
  latestPublishedRevision?:
    | StorefrontThemeListedPublishedRevisionDTO
    | StorefrontThemeRevisionDTO
    | null;
};

/**
 * A page the server has already committed, as the create response states it:
 * the route, the file it wrote (id and version included) and the generation
 * that write produced. Nothing here is the editor's own guess.
 */
export type CommittedPage = {
  routePath: string;
  sourcePath: string;
  file: StorefrontThemeFileDTO;
  /** The generation the write produced. */
  sourceGeneration: number;
  /** The generation the write was held to: the editor's before the write. */
  expectedSourceGeneration: number;
};

/**
 * Reads a create-page response as a committed page, or null when it does not
 * state one in full. A response that omits the file (an older server) or whose
 * file is not the page it names is not trusted: the editor then waits for the
 * file list as it always did.
 */
export function committedPageFromResponse(
  data: {
    routePath?: unknown;
    sourcePath?: unknown;
    sourceGeneration?: unknown;
    file?: unknown;
  },
  expectedSourceGeneration: number | undefined,
): CommittedPage | null {
  if (typeof expectedSourceGeneration !== "number") return null;
  if (
    typeof data.routePath !== "string" ||
    typeof data.sourcePath !== "string" ||
    typeof data.sourceGeneration !== "number"
  ) {
    return null;
  }
  const file = data.file as Partial<StorefrontThemeFileDTO> | undefined | null;
  if (
    !file ||
    file.path !== data.sourcePath ||
    typeof file.id !== "string" ||
    typeof file.version !== "number" ||
    typeof file.content !== "string" ||
    (file as { encoding?: string }).encoding === "binary"
  ) {
    return null;
  }
  return {
    routePath: data.routePath,
    sourcePath: data.sourcePath,
    file: file as StorefrontThemeFileDTO,
    sourceGeneration: data.sourceGeneration,
    expectedSourceGeneration,
  };
}

/**
 * The file list with the committed page in it, or null when the list the
 * editor holds is not exactly the one the write was held to.
 *
 * The write was refused unless the Theme was at `expectedSourceGeneration`, so
 * a list at that generation plus this one file is the Theme as the server now
 * has it. A list at any other generation (older, or one a refetch has already
 * moved past) proves nothing about what else changed, so it is left alone and
 * the full list decides.
 */
export function withCommittedPage<T extends ThemeFilesSnapshot>(
  current: T | undefined,
  committed: CommittedPage,
): T | null {
  if (!current) return null;
  if (current.sourceGeneration !== committed.expectedSourceGeneration) {
    return null;
  }
  if (committed.sourceGeneration <= current.sourceGeneration) return null;
  if (current.files.some((entry) => entry.path === committed.sourcePath)) {
    return null;
  }
  const files = [...current.files, committed.file];
  return {
    ...current,
    files,
    tree: buildFileTree([
      ...files,
      ...(current.binaryFiles ?? []),
      ...(current.textBlobFiles ?? []),
    ]),
    sourceGeneration: committed.sourceGeneration,
  };
}

/**
 * What the cache holds after a full file list arrives in the background.
 *
 * A list read at an older generation than the one already held, or than the
 * page's own, is a response that was in flight before the write and arrived
 * after it: taking it would take the committed page out of the editor. It is
 * dropped. A list at the same or a newer generation is the server's own state
 * and replaces what is held, including a page another tab has since removed.
 */
export function mergeRefreshedThemeFiles<T extends ThemeFilesSnapshot>(
  current: T | undefined,
  incoming: T,
  committedGeneration = 0,
): T {
  const hydrated = hydrateThemeFileListPublishedRevision(incoming) as T;
  if (!current) return hydrated;
  if (hydrated.sourceGeneration < committedGeneration) return current;
  if (hydrated.sourceGeneration < current.sourceGeneration) return current;
  return hydrated;
}
