import {
  isBinaryThemeFile,
  type StorefrontThemeWorkspaceEntryDTO,
} from "../dto/storefront-theme-file.dto";
import {
  checkThemePublicFiles,
  checkThemeBinaryPath,
  describeThemePublicProblem,
  isThemeBinaryPath,
} from "../theme-public-files";

/**
 * A binary file to write in a batch whose bytes were staged apart: the path,
 * and the digest of the bytes the client put in the blob store
 * (`stageBinaryFile`).
 *
 * The digest is the whole claim. What the bytes are is read back from the
 * blob store and judged again at the commit, never taken from the client.
 * Preconditions are those of any other file write: absent (`expectMissing`),
 * or this id at this version.
 */
export type ThemeBinaryCommitRequest = Readonly<{
  path: string;
  digest: string;
  expectedFileId?: string;
  expectedVersion?: number;
  expectMissing?: boolean;
}>;

/** A request the server has judged, carrying what it read from the bytes. */
export type ResolvedThemeBinaryFile = Readonly<{
  path: string;
  blobDigest: string;
  sizeBytes: number;
  mimeType: string;
  /** Set for a replacement: the row it must still be, id and version. */
  expectedFileId?: string;
  expectedVersion?: number;
  expectMissing: boolean;
}>;

/** A binary file a commit wrote: the row it left. */
export type ThemeBinaryFileWritten = Readonly<{
  path: string;
  id: string;
  version: number;
}>;

export const THEME_BINARY_COMMIT_REFUSALS = {
  notStaged: "BINARY_NOT_STAGED",
} as const;

/**
 * Checks every file of a binary commit against the workspace and against
 * each other, and the binary set the whole commit leaves behind.
 *
 * Only `public/` is written here. Every per-file rule of a single upload
 * holds for each file (`checkThemeBinaryPath` with the Theme's routes), and
 * the directory's limits hold for the result, as for any other write:
 * counts, total size and case collisions, `public/` and `src/` together. One
 * file refused refuses the commit; nothing is judged apart.
 *
 * `verified` carries what the caller read from each file's staged bytes: the
 * size, once the bytes passed `checkThemePublicBytes`. Errors about a file
 * that is not what the commit expected carry `CONFLICT_VERSION_MISMATCH`,
 * which the write already reports as a conflict.
 */
export function planThemeBinaryCommit(args: {
  sourceImport?: boolean;
  entries: readonly StorefrontThemeWorkspaceEntryDTO[];
  requests: readonly ThemeBinaryCommitRequest[];
  verified: ReadonlyMap<string, { sizeBytes: number; mimeType?: string }>;
  /** Route paths of the Theme (`themeBinaryRoutePaths`). */
  routePaths: readonly string[];
}):
  | { ok: true; files: ResolvedThemeBinaryFile[] }
  | { ok: false; message: string } {
  const byPath = new Map(args.entries.map((entry) => [entry.path, entry]));
  const seen = new Set<string>();
  const resolved: ResolvedThemeBinaryFile[] = [];
  const refuse = (path: string, text: string) => ({
    ok: false as const,
    message: `THEME_PUBLIC_FILE_REFUSED: ${path}: ${text}`,
  });

  for (const request of args.requests) {
    if (seen.has(request.path)) {
      return refuse(request.path, "The path is named more than once.");
    }
    seen.add(request.path);

    const expectsExisting =
      Boolean(request.expectedFileId) && request.expectedVersion !== undefined;
    if (Boolean(request.expectMissing) === expectsExisting) {
      return {
        ok: false,
        message: `INVALID_WRITE_PRECONDITION: "${request.path}" requires either expectedFileId+expectedVersion or expectMissing=true.`,
      };
    }
    const existing = byPath.get(request.path);
    if (request.expectMissing ? existing : !isCurrent(existing, request)) {
      return {
        ok: false,
        message: `CONFLICT_VERSION_MISMATCH: "${request.path}" changed, or its path is taken.`,
      };
    }

    if (!args.sourceImport && !request.path.startsWith("public/")) {
      return refuse(request.path, "Only files under public/ are written here.");
    }
    const check = checkThemeBinaryPath(request.path, args.routePaths);
    if (!check.ok) {
      return refuse(request.path, describeThemePublicProblem(check.reason));
    }
    const read = args.verified.get(request.path);
    if (!read) {
      return {
        ok: false,
        message: `${THEME_BINARY_COMMIT_REFUSALS.notStaged}: "${request.path}" has no staged bytes under ${request.digest}.`,
      };
    }
    resolved.push({
      path: request.path,
      blobDigest: request.digest,
      sizeBytes: read.sizeBytes,
      mimeType: read.mimeType ?? check.mimeType,
      ...(expectsExisting
        ? {
            expectedFileId: request.expectedFileId,
            expectedVersion: request.expectedVersion,
            expectMissing: false,
          }
        : { expectMissing: true }),
    });
  }

  const written = new Set(resolved.map((file) => file.path));
  const setCheck = checkThemePublicFiles(
    [
      ...args.entries
        .filter(
          (entry) =>
            isBinaryThemeFile(entry) &&
            isThemeBinaryPath(entry.path) &&
            !written.has(entry.path),
        )
        .map((entry) => ({
          path: entry.path,
          size: isBinaryThemeFile(entry) ? entry.sizeBytes : 0,
        })),
      ...resolved.map((file) => ({ path: file.path, size: file.sizeBytes })),
    ],
    args.routePaths,
  );
  if (!setCheck.ok) {
    return {
      ok: false,
      message: `THEME_PUBLIC_FILE_REFUSED: ${setCheck.problems
        .map(
          (problem) =>
            `${problem.path}: ${describeThemePublicProblem(problem.reason)}`,
        )
        .join(" ")}`,
    };
  }
  return { ok: true, files: resolved };
}

function isCurrent(
  entry: StorefrontThemeWorkspaceEntryDTO | undefined,
  request: ThemeBinaryCommitRequest,
): boolean {
  return (
    entry !== undefined &&
    isBinaryThemeFile(entry) &&
    entry.id === request.expectedFileId &&
    entry.version === request.expectedVersion
  );
}
