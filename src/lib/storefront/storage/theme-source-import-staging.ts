import type { R2BucketLike } from "@/lib/storefront/compiler/cloudflare-r2-theme-build-artifact-store";
import type {
  ThemeSourceRevisionManifest,
  ThemeSourceRevisionManifestFile,
} from "@/lib/storefront/dto/storefront-theme-file.dto";
import {
  classify,
  IMPORT_INLINE_SINGLE_TEXT_BYTES,
  IMPORT_INLINE_TOTAL_TEXT_JSON_BYTES,
  IMPORT_MAX_LARGE_SITE_FILES,
  IMPORT_MAX_TEXT_BLOB_FILE_BYTES,
  IMPORT_MAX_TOTAL_TEXT_BYTES,
  MAX_IMPORT_INLINE_TEXT_FILES,
  utf8EncodedByteLength,
} from "@/lib/storefront/source-import";
import {
  D1_SAFE_MANIFEST_MAX_BYTES,
  STAGED_BATCH_MAX_FILES,
} from "@/lib/storefront/source-import-client-plan";
import { checkThemePublicBytes } from "@/lib/storefront/theme-public-bytes";
import {
  checkThemeBinaryPath,
  describeThemePublicProblem,
  isThemePublicPath,
  isThemeSourceAssetPath,
  maxBinaryFileBytesForPath,
  requiresPublicAssetUpload,
  THEME_PUBLIC_LIMITS,
} from "@/lib/storefront/theme-public-files";
import { permitsSourceNul, validateLosslessUtf8SourceBytes } from "@/lib/storefront/utf8-source-validation";
import { calculateThemeSourceSha256 } from "./cloudflare-r2-theme-source-blob-store";
import { detectTextBlobMimeType } from "./theme-text-blob-commit";
import type { ThemeSourceBlobStore } from "./theme-storage.types";

/**
 * Server-owned staged batch verification & receipt store for large-site imports
 * (2,000 / 5,000 / 10,000 files) using ONLY existing Worker + D1 + R2.
 *
 * Security invariants:
 * - Never trusts a client-supplied digest: every digest is either (a) computed
 *   on the server from uploaded bytes, (b) matched against an already-verified
 *   entry in THIS Theme's own latest committed revision / active workspace, or
 *   (c) read back from immutable R2 and fully re-validated during staging.
 * - Receipts are written only by the server under `theme-import-receipts/` and
 *   bound to `(storefrontId, themeId, sessionId, createdBy, expiresAt)`.
 * - The final atomic commit reads only the K receipts (e.g. 40 for 10,000 files)
 *   and commits D1 in ONE atomic batch — zero per-file R2 GET/PUT at commit time.
 */

export const IMPORT_RECEIPT_PREFIX = "theme-import-receipts";
export const IMPORT_STAGE_BATCH_MAX_FILES = STAGED_BATCH_MAX_FILES;
export const IMPORT_RECEIPT_TTL_MS = 60 * 60 * 1000; // 1 hour (inside 24h GC grace)
export { IMPORT_MAX_LARGE_SITE_FILES, D1_SAFE_MANIFEST_MAX_BYTES };
export const IMPORT_STAGE_READ_CONCURRENCY = 8;

export function formatImportSessionRevisionMessage(
  sessionId: string,
  baseMessage?: string,
): string {
  return `${baseMessage ?? "Import site source"} [session:${validateImportSessionId(sessionId)}]`;
}

const SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BATCH_ID_PATTERN = /^[a-z0-9_-]{1,32}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const UTF8_VALIDATION_CHUNK_BYTES = 64 * 1024;
const _utf8Encoder = new TextEncoder();

export function validateImportSessionId(sessionId: string): string {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error(`INVALID_INPUT: Invalid import sessionId "${sessionId}".`);
  }
  return sessionId.toLowerCase();
}

export function validateImportBatchId(batchId: string): string {
  if (!BATCH_ID_PATTERN.test(batchId)) {
    throw new Error(`INVALID_INPUT: Invalid import batchId "${batchId}".`);
  }
  return batchId;
}

export function importReceiptKey(args: {
  storefrontId: string;
  themeId: string;
  sessionId: string;
  batchId: string;
}): string {
  const sessionId = validateImportSessionId(args.sessionId);
  const batchId = validateImportBatchId(args.batchId);
  return `${IMPORT_RECEIPT_PREFIX}/${encodeURIComponent(args.storefrontId)}/${encodeURIComponent(args.themeId)}/${sessionId}/${batchId}.json`;
}

/**
 * Validates UTF-8 encoding and absence of NUL bytes in bounded 64 KiB chunks
 * so checking up to 25 MiB inside a 128 MB Worker isolate never allocates a
 * ~50 MiB UTF-16 string.
 */
export function assertValidUtf8BytesNoNull(bytes: Uint8Array): void {
  if (bytes.includes(0)) throw new Error("null byte");
  const decoder = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  });
  for (
    let offset = 0;
    offset < bytes.byteLength;
    offset += UTF8_VALIDATION_CHUNK_BYTES
  ) {
    const end = Math.min(offset + UTF8_VALIDATION_CHUNK_BYTES, bytes.byteLength);
    decoder.decode(bytes.subarray(offset, end), { stream: true });
  }
  decoder.decode();
}

export type StageImportBatchItem =
  | Readonly<{ kind: "utf8"; path: string; content: string }>
  | Readonly<{ kind: "utf8"; path: string; digest: string }>
  | Readonly<{ kind: "utf8-blob"; path: string; bytes: Uint8Array }>
  | Readonly<{ kind: "utf8-blob"; path: string; digest: string }>
  | Readonly<{ kind: "binary"; path: string; bytes: Uint8Array }>
  | Readonly<{ kind: "binary"; path: string; digest: string }>;

export type VerifiedImportEntry =
  | Readonly<{
      encoding: "utf8";
      path: string;
      digest: string;
      sizeBytes: number;
      mimeType: string;
      content: string;
    }>
  | Readonly<{
      encoding: "utf8-blob" | "binary";
      path: string;
      digest: string;
      sizeBytes: number;
      mimeType: string;
    }>;

export type VerifiedImportBatchReceipt = Readonly<{
  version: 1;
  storefrontId: string;
  themeId: string;
  sessionId: string;
  batchId: string;
  expectedSourceGeneration?: number;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  entries: readonly VerifiedImportEntry[];
}>;

export type StagedImportBatchResult = Readonly<{
  sessionId: string;
  batchId: string;
  receiptKey: string;
  receiptDigest: string;
  entryCount: number;
  uploadedBlobs: number;
  deduplicatedFiles: number;
  verifiedFromR2: number;
  expiresAt: string;
}>;

export type StageImportBatchDeps = Readonly<{
  bucket: R2BucketLike;
  blobStore: ThemeSourceBlobStore;
  hasOwnedTheme(storefrontId: string, themeId: string): Promise<boolean>;
  getLatestManifest(
    storefrontId: string,
    themeId: string,
  ): Promise<ThemeSourceRevisionManifest | null>;
  getActiveInlineByDigests(
    storefrontId: string,
    themeId: string,
    digests: readonly string[],
  ): Promise<ReadonlyMap<string, { content: string; mimeType: string; sizeBytes: number }>>;
}>;

function detectInlineMimeType(path: string): string {
  if (path.endsWith(".tsx") || path.endsWith(".ts")) return "text/typescript";
  if (path.endsWith(".css")) return "text/css";
  if (path.endsWith(".json")) return "application/json";
  return "text/plain";
}

function validateInlineTextContent(path: string, content: string): Uint8Array {
  if (requiresPublicAssetUpload(path) || classify(path) !== "text") {
    throw new Error(`INVALID_INPUT: Invalid text file path "${path}".`);
  }
  if (content.includes("\0")) {
    throw new Error(
      `THEME_TEXT_BLOB_REFUSED: ${path}: A UTF-8 text file without null bytes is required.`,
    );
  }
  const bytes = _utf8Encoder.encode(content);
  if (bytes.byteLength > IMPORT_INLINE_SINGLE_TEXT_BYTES) {
    throw new Error(
      `THEME_TEXT_BLOB_REFUSED: ${path}: Inline text exceeds ${IMPORT_INLINE_SINGLE_TEXT_BYTES} bytes.`,
    );
  }
  const roundTrip = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
  if (roundTrip !== content) {
    throw new Error(
      `THEME_TEXT_BLOB_REFUSED: ${path}: A valid UTF-8 text file is required.`,
    );
  }
  return bytes;
}

/**
 * Verifies one bounded batch of up to 250 import items, writes only NEW
 * SHA-256 blobs to immutable `theme-source/<digest>`, and records ONE
 * server-owned receipt under `theme-import-receipts/...`.
 */
export async function stageVerifiedImportBatch(
  deps: StageImportBatchDeps,
  args: {
    storefrontId: string;
    themeId: string;
    sessionId: string;
    batchId: string;
    createdBy: string;
    expectedSourceGeneration?: number;
    items: readonly StageImportBatchItem[];
    nowMs?: number;
  },
): Promise<StagedImportBatchResult> {
  const sessionId = validateImportSessionId(args.sessionId);
  const batchId = validateImportBatchId(args.batchId);
  if (
    args.items.length === 0 ||
    args.items.length > IMPORT_STAGE_BATCH_MAX_FILES
  ) {
    throw new Error(
      `INVALID_INPUT: A staged import batch must contain 1 to ${IMPORT_STAGE_BATCH_MAX_FILES} files.`,
    );
  }
  const owned = await deps.hasOwnedTheme(args.storefrontId, args.themeId);
  if (!owned) {
    throw new Error("THEME_NOT_FOUND: Theme does not belong to storefront.");
  }

  const latestManifest = await deps.getLatestManifest(
    args.storefrontId,
    args.themeId,
  );
  // A script digest must not vouch for JSON or other NUL-free formats.
  const textKey = (digest: string, path: string) =>
    permitsSourceNul(path) ? "script:" + digest : digest;
  const knownTextDigests = new Map<string, number>();
  const knownBinaryByDigest = new Map<
    string,
    Array<{ mimeType: string; sizeBytes: number }>
  >();
  const allKnownDigests = new Set<string>();
  for (const file of latestManifest?.files ?? []) {
    if (!SHA256_PATTERN.test(file.digest)) continue;
    allKnownDigests.add(file.digest);
    if (file.encoding === "binary") {
      const list = knownBinaryByDigest.get(file.digest);
      const meta = { mimeType: file.mimeType, sizeBytes: file.sizeBytes };
      if (list) list.push(meta);
      else knownBinaryByDigest.set(file.digest, [meta]);
    } else if (file.sizeBytes <= IMPORT_MAX_TEXT_BLOB_FILE_BYTES) {
      knownTextDigests.set(textKey(file.digest, file.path), file.sizeBytes);
    }
  }

  const requestedInlineDigests = [
    ...new Set(
      args.items.flatMap((item) =>
        item.kind === "utf8" && "digest" in item ? [item.digest] : [],
      ),
    ),
  ];
  const activeInlineByDigest =
    requestedInlineDigests.length > 0
      ? await deps.getActiveInlineByDigests(
          args.storefrontId,
          args.themeId,
          requestedInlineDigests,
        )
      : new Map<string, { content: string; mimeType: string; sizeBytes: number }>();

  const seenPaths = new Set<string>();
  const putsByDigest = new Map<
    string,
    { digest: string; content: Uint8Array; mimeType: string }
  >();
  const readsByDigest = new Map<string, "utf8" | "utf8-blob" | "binary">();
  const pendingReads: Array<{
    index: number;
    kind: "utf8" | "utf8-blob" | "binary";
    path: string;
    digest: string;
    mimeType: string;
  }> = [];
  const entries: VerifiedImportEntry[] = new Array(args.items.length);
  let uploadedBlobs = 0;
  let deduplicatedFiles = 0;
  let verifiedFromR2 = 0;

  for (let index = 0; index < args.items.length; index += 1) {
    const item = args.items[index]!;
    if (seenPaths.has(item.path)) {
      throw new Error(`INVALID_INPUT: Duplicate path in batch: "${item.path}".`);
    }
    seenPaths.add(item.path);

    if (item.kind === "utf8") {
      if ("content" in item) {
        const bytes = validateInlineTextContent(item.path, item.content);
        const digest = calculateThemeSourceSha256(bytes);
        const mimeType = detectInlineMimeType(item.path);
        if (allKnownDigests.has(digest) || putsByDigest.has(digest)) {
          deduplicatedFiles += 1;
        } else {
          putsByDigest.set(digest, { digest, content: bytes, mimeType });
        }
        entries[index] = {
          encoding: "utf8",
          path: item.path,
          digest,
          sizeBytes: bytes.byteLength,
          mimeType,
          content: item.content,
        };
      } else {
        if (!SHA256_PATTERN.test(item.digest)) {
          throw new Error(`INVALID_INPUT: Invalid digest for "${item.path}".`);
        }
        const active = activeInlineByDigest.get(item.digest);
        if (active) {
          if (requiresPublicAssetUpload(item.path) || classify(item.path) !== "text") {
            throw new Error(`INVALID_INPUT: Invalid text file path "${item.path}".`);
          }
          deduplicatedFiles += 1;
          entries[index] = {
            encoding: "utf8",
            path: item.path,
            digest: item.digest,
            sizeBytes: active.sizeBytes,
            mimeType: detectInlineMimeType(item.path),
            content: active.content,
          };
        } else {
          if (!readsByDigest.has(item.digest)) {
            readsByDigest.set(item.digest, "utf8");
          }
          pendingReads.push({
            index,
            kind: "utf8",
            path: item.path,
            digest: item.digest,
            mimeType: detectInlineMimeType(item.path),
          });
        }
      }
      continue;
    }

    if (item.kind === "utf8-blob") {
      if (isThemePublicPath(item.path) || classify(item.path) !== "text") {
        throw new Error(
          `THEME_TEXT_BLOB_REFUSED: ${item.path}: Only valid non-public text paths may be staged as utf8-blob.`,
        );
      }
      const mimeType = detectTextBlobMimeType(item.path);
      if ("bytes" in item) {
        if (item.bytes.byteLength > IMPORT_MAX_TEXT_BLOB_FILE_BYTES) {
          throw new Error(
            `THEME_TEXT_BLOB_REFUSED: ${item.path}: File exceeds the ${IMPORT_MAX_TEXT_BLOB_FILE_BYTES} byte limit.`,
          );
        }
        const validation = validateLosslessUtf8SourceBytes(item.bytes, item.path);
        if (!validation.ok) {
          throw new Error(
            `THEME_TEXT_BLOB_REFUSED: ${item.path}: ${validation.reason}`,
          );
        }
        const digest = calculateThemeSourceSha256(item.bytes);
        if (allKnownDigests.has(digest) || putsByDigest.has(digest)) {
          deduplicatedFiles += 1;
        } else {
          putsByDigest.set(digest, { digest, content: item.bytes, mimeType });
        }
        entries[index] = {
          encoding: "utf8-blob",
          path: item.path,
          digest,
          sizeBytes: item.bytes.byteLength,
          mimeType,
        };
      } else {
        if (!SHA256_PATTERN.test(item.digest)) {
          throw new Error(`INVALID_INPUT: Invalid digest for "${item.path}".`);
        }
        const knownSize = knownTextDigests.get(textKey(item.digest, item.path));
        if (knownSize !== undefined) {
          deduplicatedFiles += 1;
          entries[index] = {
            encoding: "utf8-blob",
            path: item.path,
            digest: item.digest,
            sizeBytes: knownSize,
            mimeType,
          };
        } else {
          if (!readsByDigest.has(item.digest)) {
            readsByDigest.set(item.digest, "utf8-blob");
          }
          pendingReads.push({
            index,
            kind: "utf8-blob",
            path: item.path,
            digest: item.digest,
            mimeType,
          });
        }
      }
      continue;
    }

    // binary
    if (classify(item.path) !== "binary") {
      throw new Error(
        `THEME_PUBLIC_FILE_REFUSED: ${item.path}: ${describeThemePublicProblem("not-public")}`,
      );
    }
    const pathCheck = checkThemeBinaryPath(item.path);
    if (!pathCheck.ok) {
      throw new Error(
        `THEME_PUBLIC_FILE_REFUSED: ${item.path}: ${describeThemePublicProblem(pathCheck.reason)}`,
      );
    }
    if ("bytes" in item) {
      const maxBytes = maxBinaryFileBytesForPath(item.path);
      if (item.bytes.byteLength > maxBytes) {
        throw new Error(
          `THEME_PUBLIC_FILE_REFUSED: ${item.path}: ${describeThemePublicProblem(isThemeSourceAssetPath(item.path) ? "source-file-too-large" : "file-too-large")}`,
        );
      }
      const bytesCheck = checkThemePublicBytes(item.path, item.bytes);
      if (!bytesCheck.ok) {
        throw new Error(
          `THEME_PUBLIC_FILE_REFUSED: ${item.path}: ${bytesCheck.message}`,
        );
      }
      const digest = calculateThemeSourceSha256(item.bytes);
      if (allKnownDigests.has(digest) || putsByDigest.has(digest)) {
        deduplicatedFiles += 1;
      } else {
        putsByDigest.set(digest, {
          digest,
          content: item.bytes,
          mimeType: bytesCheck.mimeType ?? pathCheck.mimeType,
        });
      }
      entries[index] = {
        encoding: "binary",
        path: item.path,
        digest,
        sizeBytes: item.bytes.byteLength,
        mimeType: bytesCheck.mimeType ?? pathCheck.mimeType,
      };
    } else {
      if (!SHA256_PATTERN.test(item.digest)) {
        throw new Error(`INVALID_INPUT: Invalid digest for "${item.path}".`);
      }
      const knownMatches = knownBinaryByDigest.get(item.digest);
      const exactKnown = knownMatches?.find(
        (m) => m.mimeType === pathCheck.mimeType,
      );
      if (exactKnown) {
        deduplicatedFiles += 1;
        entries[index] = {
          encoding: "binary",
          path: item.path,
          digest: item.digest,
          sizeBytes: exactKnown.sizeBytes,
          mimeType: pathCheck.mimeType,
        };
      } else {
        if (!readsByDigest.has(item.digest)) {
          readsByDigest.set(item.digest, "binary");
        }
        pendingReads.push({
          index,
          kind: "binary",
          path: item.path,
          digest: item.digest,
          mimeType: pathCheck.mimeType,
        });
      }
    }
  }

  // Run distinct R2 puts with bounded concurrency (IMPORT_STAGE_READ_CONCURRENCY = 8).
  const putsList = [...putsByDigest.values()];
  if (putsList.length > 0) {
    let putCursor = 0;
    const putWorkers = Array.from(
      { length: Math.min(IMPORT_STAGE_READ_CONCURRENCY, putsList.length) },
      async () => {
        while (true) {
          const i = putCursor++;
          if (i >= putsList.length) return;
          const blob = putsList[i]!;
          const created = await deps.blobStore.putImmutable(blob);
          if (created !== false) uploadedBlobs += 1;
          else deduplicatedFiles += 1;
        }
      },
    );
    await Promise.all(putWorkers);
  }

  // Read & SHA-256 verify distinct uncached digest references in parallel.
  const readResults = new Map<string, Uint8Array>();
  const readsList = [...readsByDigest.keys()];
  if (readsList.length > 0) {
    let readCursor = 0;
    const readWorkers = Array.from(
      { length: Math.min(IMPORT_STAGE_READ_CONCURRENCY, readsList.length) },
      async () => {
        while (true) {
          const i = readCursor++;
          if (i >= readsList.length) return;
          const digest = readsList[i]!;
          const bytes = await deps.blobStore.getImmutable(digest);
          if (bytes) readResults.set(digest, bytes);
        }
      },
    );
    await Promise.all(readWorkers);
  }

  for (const pending of pendingReads) {
    const bytes = readResults.get(pending.digest);
    if (!bytes) {
      if (pending.kind === "binary") {
        throw new Error(
          `BINARY_NOT_STAGED: "${pending.path}" has no staged bytes under ${pending.digest}.`,
        );
      }
      throw new Error(
        `TEXT_BLOB_NOT_STAGED: "${pending.path}" has no staged bytes under ${pending.digest}.`,
      );
    }
    verifiedFromR2 += 1;
    if (pending.kind === "utf8") {
      if (bytes.byteLength > IMPORT_INLINE_SINGLE_TEXT_BYTES) {
        throw new Error(
          `THEME_TEXT_BLOB_REFUSED: ${pending.path}: Inline text exceeds ${IMPORT_INLINE_SINGLE_TEXT_BYTES} bytes.`,
        );
      }
      let content: string;
      try {
        assertValidUtf8BytesNoNull(bytes);
        content = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes);
      } catch {
        throw new Error(
          `THEME_TEXT_BLOB_REFUSED: ${pending.path}: A UTF-8 text file without null bytes is required.`,
        );
      }
      entries[pending.index] = {
        encoding: "utf8",
        path: pending.path,
        digest: pending.digest,
        sizeBytes: bytes.byteLength,
        mimeType: pending.mimeType,
        content,
      };
    } else if (pending.kind === "utf8-blob") {
      if (bytes.byteLength > IMPORT_MAX_TEXT_BLOB_FILE_BYTES) {
        throw new Error(
          `THEME_TEXT_BLOB_REFUSED: ${pending.path}: File exceeds the ${IMPORT_MAX_TEXT_BLOB_FILE_BYTES} byte limit.`,
        );
      }
      const validation = validateLosslessUtf8SourceBytes(bytes, pending.path);
      if (!validation.ok) {
        throw new Error(
          `THEME_TEXT_BLOB_REFUSED: ${pending.path}: ${validation.reason}`,
        );
      }
      entries[pending.index] = {
        encoding: "utf8-blob",
        path: pending.path,
        digest: pending.digest,
        sizeBytes: bytes.byteLength,
        mimeType: pending.mimeType,
      };
    } else {
      const maxBytes = maxBinaryFileBytesForPath(pending.path);
      if (bytes.byteLength > maxBytes) {
        throw new Error(
          `THEME_PUBLIC_FILE_REFUSED: ${pending.path}: ${describeThemePublicProblem(isThemeSourceAssetPath(pending.path) ? "source-file-too-large" : "file-too-large")}`,
        );
      }
      const bytesCheck = checkThemePublicBytes(pending.path, bytes);
      if (!bytesCheck.ok) {
        throw new Error(
          `THEME_PUBLIC_FILE_REFUSED: ${pending.path}: ${bytesCheck.message}`,
        );
      }
      entries[pending.index] = {
        encoding: "binary",
        path: pending.path,
        digest: pending.digest,
        sizeBytes: bytes.byteLength,
        mimeType: bytesCheck.mimeType ?? pending.mimeType,
      };
    }
  }

  const nowMs = args.nowMs ?? Date.now();
  const expiresAt = new Date(nowMs + IMPORT_RECEIPT_TTL_MS).toISOString();
  const receipt: VerifiedImportBatchReceipt = {
    version: 1,
    storefrontId: args.storefrontId,
    themeId: args.themeId,
    sessionId,
    batchId,
    ...(args.expectedSourceGeneration !== undefined
      ? { expectedSourceGeneration: args.expectedSourceGeneration }
      : {}),
    createdBy: args.createdBy,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt,
    entries,
  };
  const key = importReceiptKey({
    storefrontId: args.storefrontId,
    themeId: args.themeId,
    sessionId,
    batchId,
  });
  const receiptJsonBytes = _utf8Encoder.encode(JSON.stringify(receipt));
  const receiptDigest = calculateThemeSourceSha256(receiptJsonBytes);
  await deps.bucket.put(key, receiptJsonBytes, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: {
      kind: "theme-import-receipt",
      sessionId,
      batchId,
      expiresAt,
      receiptSha256: receiptDigest,
    },
  });

  return {
    sessionId,
    batchId,
    receiptKey: key,
    receiptDigest,
    entryCount: entries.length,
    uploadedBlobs,
    deduplicatedFiles,
    verifiedFromR2,
    expiresAt,
  };
}

export type MergedStagedImportSession = Readonly<{
  entries: readonly VerifiedImportEntry[];
  inlineFiles: ReadonlyArray<{ path: string; content: string; mimeType: string }>;
  textBlobs: ReadonlyArray<{
    path: string;
    blobDigest: string;
    sizeBytes: number;
    mimeType: string;
  }>;
  binaryFiles: ReadonlyArray<{
    path: string;
    blobDigest: string;
    sizeBytes: number;
    mimeType: string;
  }>;
  sourceManifest: ThemeSourceRevisionManifest;
  sourceManifestBytes: number;
  receiptCount: number;
}>;

/**
 * Reads and merges server-owned batch receipts for an atomic import commit.
 * Fails closed on any missing, expired, corrupted, or cross-scope/cross-actor
 * receipt, duplicate path, binary case collision, or limit violation.
 */
export async function readVerifiedImportSessionReceipts(args: {
  bucket: R2BucketLike;
  storefrontId: string;
  themeId: string;
  sessionId: string;
  batchIds: readonly string[];
  batchDigests?: Readonly<Record<string, string>>;
  expectedSourceGeneration?: number;
  actorUserId: string;
  nowMs?: number;
}): Promise<MergedStagedImportSession> {
  const sessionId = validateImportSessionId(args.sessionId);
  const uniqueBatchIds = [...new Set(args.batchIds.map(validateImportBatchId))];
  if (uniqueBatchIds.length === 0) {
    throw new Error("INVALID_INPUT: At least one staged batchId is required.");
  }
  const nowMs = args.nowMs ?? Date.now();
  const receipts: VerifiedImportBatchReceipt[] = new Array(uniqueBatchIds.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(IMPORT_STAGE_READ_CONCURRENCY, uniqueBatchIds.length) },
    async () => {
      while (true) {
        const index = cursor++;
        if (index >= uniqueBatchIds.length) return;
        const batchId = uniqueBatchIds[index]!;
        const key = importReceiptKey({
          storefrontId: args.storefrontId,
          themeId: args.themeId,
          sessionId,
          batchId,
        });
        const obj = await args.bucket.get(key);
        if (!obj) {
          throw new Error(
            `IMPORT_RECEIPT_MISSING: Staged batch "${batchId}" was not found for session ${sessionId}.`,
          );
        }
        const rawBytes = new Uint8Array(await obj.arrayBuffer());
        const actualSha256 = calculateThemeSourceSha256(rawBytes);
        const expectedMetaSha = obj.customMetadata?.receiptSha256;
        if (expectedMetaSha !== actualSha256) {
          throw new Error(
            `IMPORT_RECEIPT_TAMPERED: Staged batch "${batchId}" receipt failed integrity verification.`,
          );
        }
        const pinnedDigest = args.batchDigests?.[batchId];
        if (pinnedDigest !== undefined && pinnedDigest !== actualSha256) {
          throw new Error(
            `IMPORT_RECEIPT_TAMPERED: Staged batch "${batchId}" receipt digest changed since staging.`,
          );
        }
        let parsed: VerifiedImportBatchReceipt;
        try {
          parsed = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(rawBytes),
          ) as VerifiedImportBatchReceipt;
        } catch {
          throw new Error(
            `IMPORT_RECEIPT_CORRUPT: Staged batch "${batchId}" receipt is not valid JSON.`,
          );
        }
        if (
          !parsed ||
          parsed.version !== 1 ||
          parsed.storefrontId !== args.storefrontId ||
          parsed.themeId !== args.themeId ||
          parsed.sessionId !== sessionId ||
          parsed.batchId !== batchId ||
          parsed.createdBy !== args.actorUserId ||
          !Array.isArray(parsed.entries) ||
          (parsed.expectedSourceGeneration !== undefined &&
            args.expectedSourceGeneration !== undefined &&
            parsed.expectedSourceGeneration !== args.expectedSourceGeneration)
        ) {
          throw new Error(
            `IMPORT_RECEIPT_MISMATCH: Staged batch "${batchId}" receipt failed scope/actor/generation verification.`,
          );
        }
        const expiresMs = Date.parse(parsed.expiresAt);
        if (!Number.isFinite(expiresMs) || nowMs > expiresMs) {
          throw new Error(
            `IMPORT_RECEIPT_EXPIRED: Staged batch "${batchId}" receipt has expired; stage again.`,
          );
        }
        for (const entry of parsed.entries) {
          if (entry && entry.encoding === "utf8") {
            if (
              typeof entry.content !== "string" ||
              calculateThemeSourceSha256(entry.content) !== entry.digest
            ) {
              throw new Error(
                `IMPORT_RECEIPT_TAMPERED: Staged batch "${batchId}" inline entry "${entry.path}" failed digest verification.`,
              );
            }
          }
        }
        receipts[index] = parsed;
      }
    },
  );
  await Promise.all(workers);

  const seenPaths = new Set<string>();
  const seenBinaryLower = new Set<string>();
  const allEntries: VerifiedImportEntry[] = [];
  const inlineFiles: Array<{ path: string; content: string; mimeType: string }> = [];
  const textBlobs: Array<{
    path: string;
    blobDigest: string;
    sizeBytes: number;
    mimeType: string;
  }> = [];
  const binaryFiles: Array<{
    path: string;
    blobDigest: string;
    sizeBytes: number;
    mimeType: string;
  }> = [];
  let inlineJsonBytes = 0;
  let totalTextBytes = 0;
  let totalBinaryBytes = 0;

  for (const receipt of receipts) {
    for (const entry of receipt.entries) {
      if (
        !entry ||
        typeof entry.path !== "string" ||
        typeof entry.digest !== "string" ||
        !SHA256_PATTERN.test(entry.digest) ||
        !Number.isInteger(entry.sizeBytes) ||
        entry.sizeBytes < 0
      ) {
        throw new Error("IMPORT_RECEIPT_CORRUPT: Malformed verified entry.");
      }
      if (seenPaths.has(entry.path)) {
        throw new Error(
          `INVALID_INPUT: Duplicate file path across staged batches: "${entry.path}".`,
        );
      }
      seenPaths.add(entry.path);
      if (allEntries.length + 1 > IMPORT_MAX_LARGE_SITE_FILES) {
        throw new Error(
          `INVALID_INPUT: Staged import exceeds ${IMPORT_MAX_LARGE_SITE_FILES} files.`,
        );
      }
      allEntries.push(entry);

      if (entry.encoding === "binary") {
        const lower = entry.path.toLowerCase();
        if (seenBinaryLower.has(lower)) {
          throw new Error(
            `INVALID_INPUT: Case-colliding binary path across staged batches: "${entry.path}".`,
          );
        }
        seenBinaryLower.add(lower);
        totalBinaryBytes += entry.sizeBytes;
        if (binaryFiles.length + 1 > THEME_PUBLIC_LIMITS.maxFiles) {
          throw new Error(
            `INVALID_INPUT: Binary files exceed ${THEME_PUBLIC_LIMITS.maxFiles}.`,
          );
        }
        if (totalBinaryBytes > THEME_PUBLIC_LIMITS.maxTotalBytes) {
          throw new Error(
            `INVALID_INPUT: Total binary size exceeds ${THEME_PUBLIC_LIMITS.maxTotalBytes} bytes.`,
          );
        }
        binaryFiles.push({
          path: entry.path,
          blobDigest: entry.digest,
          sizeBytes: entry.sizeBytes,
          mimeType: entry.mimeType,
        });
      } else if (entry.encoding === "utf8-blob") {
        totalTextBytes += entry.sizeBytes;
        if (totalTextBytes > IMPORT_MAX_TOTAL_TEXT_BYTES) {
          throw new Error(
            `INVALID_INPUT: Total text size exceeds ${IMPORT_MAX_TOTAL_TEXT_BYTES} bytes.`,
          );
        }
        textBlobs.push({
          path: entry.path,
          blobDigest: entry.digest,
          sizeBytes: entry.sizeBytes,
          mimeType: entry.mimeType,
        });
      } else if (entry.encoding === "utf8") {
        totalTextBytes += entry.sizeBytes;
        if (totalTextBytes > IMPORT_MAX_TOTAL_TEXT_BYTES) {
          throw new Error(
            `INVALID_INPUT: Total text size exceeds ${IMPORT_MAX_TOTAL_TEXT_BYTES} bytes.`,
          );
        }
        if (inlineFiles.length + 1 > MAX_IMPORT_INLINE_TEXT_FILES) {
          throw new Error(
            `INVALID_INPUT: Inline text files exceed ${MAX_IMPORT_INLINE_TEXT_FILES}.`,
          );
        }
        inlineJsonBytes +=
          utf8EncodedByteLength(
            JSON.stringify({ path: entry.path, content: entry.content }),
          ) + 1;
        if (inlineJsonBytes > IMPORT_INLINE_TOTAL_TEXT_JSON_BYTES) {
          throw new Error(
            `INVALID_INPUT: Inline text JSON exceeds ${IMPORT_INLINE_TOTAL_TEXT_JSON_BYTES} bytes.`,
          );
        }
        inlineFiles.push({
          path: entry.path,
          content: entry.content,
          mimeType: entry.mimeType,
        });
      } else {
        throw new Error("IMPORT_RECEIPT_CORRUPT: Unknown entry encoding.");
      }
    }
  }

  if (allEntries.length === 0) {
    throw new Error("INVALID_INPUT: Staged import session contains zero files.");
  }

  const manifestFiles: ThemeSourceRevisionManifestFile[] = [...allEntries]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((entry) => ({
      path: entry.path,
      digest: entry.digest,
      sizeBytes: entry.sizeBytes,
      mimeType: entry.mimeType,
      isEntry: entry.encoding === "utf8" && entry.path === "src/pages/index.tsx",
      ...(entry.encoding === "binary"
        ? { encoding: "binary" as const }
        : entry.encoding === "utf8-blob"
          ? { encoding: "utf8-blob" as const }
          : {}),
    }));

  const sourceManifest: ThemeSourceRevisionManifest = {
    version: 1,
    algorithm: "sha256",
    files: manifestFiles,
  };
  const sourceManifestBytes = utf8EncodedByteLength(
    JSON.stringify(sourceManifest),
  );
  if (sourceManifestBytes > D1_SAFE_MANIFEST_MAX_BYTES) {
    throw new Error(
      `MANIFEST_TOO_LARGE: Serialized sourceManifest (${sourceManifestBytes.toLocaleString("en-US")} bytes) exceeds the safe D1 limit (${D1_SAFE_MANIFEST_MAX_BYTES.toLocaleString("en-US")} bytes).`,
    );
  }

  return {
    entries: allEntries,
    inlineFiles,
    textBlobs,
    binaryFiles,
    sourceManifest,
    sourceManifestBytes,
    receiptCount: receipts.length,
  };
}
