import {
  isUtf8BlobThemeFile,
  type StorefrontThemeWorkspaceEntryDTO,
} from "../dto/storefront-theme-file.dto";
import {
  classify,
  IMPORT_MAX_TEXT_BLOB_FILE_BYTES,
  IMPORT_MAX_TOTAL_TEXT_BYTES,
} from "../source-import";
import { isThemePublicPath } from "../theme-public-files";

/**
 * A large non-`public/` UTF-8 text file whose bytes were staged in the
 * immutable R2 blob store apart from the JSON commit body (`op=stage-text`).
 *
 * The commit reads each digest back from R2, validates SHA-256 integrity,
 * strict UTF-8 decoding (no null bytes), path classification, and size quotas
 * before writing any D1 pointer row.
 */
export type ThemeTextBlobCommitRequest = Readonly<{
  path: string;
  digest: string;
  expectedFileId?: string;
  expectedVersion?: number;
  expectMissing?: boolean;
}>;

export type ResolvedThemeTextBlobFile = Readonly<{
  path: string;
  blobDigest: string;
  sizeBytes: number;
  mimeType: string;
  expectedFileId?: string;
  expectedVersion?: number;
  expectMissing: boolean;
}>;

export type ThemeTextBlobFileWritten = Readonly<{
  path: string;
  id: string;
  version: number;
}>;

export type StagedThemeTextBlob = Readonly<{
  path: string;
  digest: string;
  sizeBytes: number;
  mimeType: string;
  stored: boolean;
}>;

export const THEME_TEXT_BLOB_REFUSALS = {
  notStaged: "TEXT_BLOB_NOT_STAGED",
  refused: "THEME_TEXT_BLOB_REFUSED",
} as const;

export function detectTextBlobMimeType(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".json") || lower.endsWith(".jsonc")) return "application/json";
  if (lower.endsWith(".md") || lower.endsWith(".mdx")) return "text/markdown";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".xml") || lower.endsWith(".svg")) return "application/xml";
  if (lower.endsWith(".css")) return "text/css";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx") || lower.endsWith(".mts") || lower.endsWith(".cts")) {
    return "text/typescript";
  }
  if (lower.endsWith(".js") || lower.endsWith(".jsx") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return "text/javascript";
  }
  if (lower.endsWith(".sql")) return "application/sql";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "application/yaml";
  return "text/plain";
}

/**
 * Validates every staged `utf8-blob` request against the workspace and
 * against each other (path validity, non-`public/`, uniqueness, preconditions,
 * per-file 25 MiB limit, and total text 256 MiB ceiling across kept entries).
 */
export function planThemeTextBlobCommit(args: {
  entries: readonly StorefrontThemeWorkspaceEntryDTO[];
  requests: readonly ThemeTextBlobCommitRequest[];
  verified: ReadonlyMap<string, { sizeBytes: number }>;
  /** Total UTF-8 bytes of inline text files being written in the same batch. */
  inlineTextBytes: number;
  /** When true, full-site replace ignores entries outside this batch. */
  fullReplace?: boolean;
}):
  | { ok: true; files: ResolvedThemeTextBlobFile[] }
  | { ok: false; message: string } {
  const byPath = new Map(args.entries.map((entry) => [entry.path, entry]));
  const seen = new Set<string>();
  const resolved: ResolvedThemeTextBlobFile[] = [];
  const refuse = (path: string, text: string) => ({
    ok: false as const,
    message: `${THEME_TEXT_BLOB_REFUSALS.refused}: ${path}: ${text}`,
  });

  let blobTotalBytes = 0;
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

    if (isThemePublicPath(request.path) || classify(request.path) !== "text") {
      return refuse(
        request.path,
        "Only valid non-public text paths may be stored as utf8-blob.",
      );
    }

    const existing = byPath.get(request.path);
    if (
      request.expectMissing
        ? existing
        : !existing ||
          existing.id !== request.expectedFileId ||
          existing.version !== request.expectedVersion
    ) {
      return {
        ok: false,
        message: `CONFLICT_VERSION_MISMATCH: "${request.path}" changed, or its path is taken.`,
      };
    }

    const read = args.verified.get(request.path);
    if (!read) {
      return {
        ok: false,
        message: `${THEME_TEXT_BLOB_REFUSALS.notStaged}: "${request.path}" has no staged bytes under ${request.digest}.`,
      };
    }
    if (read.sizeBytes > IMPORT_MAX_TEXT_BLOB_FILE_BYTES) {
      return refuse(
        request.path,
        `File exceeds the ${IMPORT_MAX_TEXT_BLOB_FILE_BYTES} byte utf8-blob limit.`,
      );
    }
    blobTotalBytes += read.sizeBytes;
    resolved.push({
      path: request.path,
      blobDigest: request.digest,
      sizeBytes: read.sizeBytes,
      mimeType: detectTextBlobMimeType(request.path),
      ...(expectsExisting
        ? {
            expectedFileId: request.expectedFileId,
            expectedVersion: request.expectedVersion,
            expectMissing: false,
          }
        : { expectMissing: true }),
    });
  }

  let keptBlobBytes = 0;
  if (!args.fullReplace) {
    for (const entry of args.entries) {
      if (isUtf8BlobThemeFile(entry) && !seen.has(entry.path)) {
        keptBlobBytes += entry.sizeBytes;
      }
    }
  }
  const totalTextBytes = args.inlineTextBytes + keptBlobBytes + blobTotalBytes;
  if (totalTextBytes > IMPORT_MAX_TOTAL_TEXT_BYTES) {
    return refuse(
      resolved[0]?.path ?? "(batch)",
      `Total text size (${totalTextBytes} bytes) exceeds the ${IMPORT_MAX_TOTAL_TEXT_BYTES} byte limit.`,
    );
  }
  return { ok: true, files: resolved };
}
