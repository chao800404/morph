import type { ThemeSourceRevisionManifestFile } from "./dto/storefront-theme-file.dto";
import {
  classify,
  utf8EncodedByteLength,
  type ReadyImport,
} from "./source-import";
import { detectTextBlobMimeType } from "./storage/theme-text-blob-commit";
import { checkThemeBinaryPath } from "./theme-public-files";

/**
 * Pure, browser-safe planning helpers for automatic staged-batch imports.
 * Shared by `EditorSourceImport` (browser), `theme-source-import-staging.ts`
 * (Worker/server), and unit/benchmark tests so thresholds stay in one place.
 */

export const STAGED_IMPORT_FILE_THRESHOLD = 500;
export const STAGED_IMPORT_SIZE_THRESHOLD_BYTES = 4.5 * 1024 * 1024;
export const STAGED_IMPORT_SINGLE_FILE_THRESHOLD_BYTES = 4 * 1024 * 1024;
export const STAGED_IMPORT_TOTAL_RAW_BYTES_THRESHOLD = 32 * 1024 * 1024;
export const STAGED_BATCH_MAX_FILES = 250;
export const STAGED_BATCH_TARGET_JSON_BYTES = Math.floor(4.25 * 1024 * 1024);
export const STAGED_BATCH_STREAM_FILE_THRESHOLD_BYTES = 1024 * 1024;
export const STAGED_BATCH_MAX_STREAMED_VERIFY_BYTES = 25 * 1024 * 1024;
/** Safely under Cloudflare D1's 2,000,000-byte row/string limit. */
export const D1_SAFE_MANIFEST_MAX_BYTES = 1_900_000;

const PLACEHOLDER_DIGEST = "0".repeat(64);

function detectInlineMimeType(path: string): string {
  if (path.endsWith(".tsx") || path.endsWith(".ts")) return "text/typescript";
  if (path.endsWith(".css")) return "text/css";
  if (path.endsWith(".json")) return "application/json";
  return "text/plain";
}

/**
 * Computes the exact UTF-8 byte length of the serialized `sourceManifest` JSON
 * before any hashing or upload happens, matching the sort order and fields
 * written by `readVerifiedImportSessionReceipts`.
 */
export function estimateSerializedSourceManifestBytes(
  files: readonly Readonly<{ path: string; size: number; content?: string }>[],
  textBlobPaths: ReadonlySet<string> = new Set(),
): number {
  const manifestFiles: ThemeSourceRevisionManifestFile[] = [...files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((file) => {
      const kind = classify(file.path);
      if (kind === "binary") {
        const check = checkThemeBinaryPath(file.path);
        return {
          path: file.path,
          digest: PLACEHOLDER_DIGEST,
          sizeBytes: file.size,
          mimeType: check.ok ? check.mimeType : "application/octet-stream",
          isEntry: false,
          encoding: "binary" as const,
        };
      }
      const isTextBlob = textBlobPaths.has(file.path) || !("content" in file);
      if (isTextBlob) {
        return {
          path: file.path,
          digest: PLACEHOLDER_DIGEST,
          sizeBytes: file.size,
          mimeType: detectTextBlobMimeType(file.path),
          isEntry: false,
          encoding: "utf8-blob" as const,
        };
      }
      return {
        path: file.path,
        digest: PLACEHOLDER_DIGEST,
        sizeBytes: file.size,
        mimeType: detectInlineMimeType(file.path),
        isEntry: file.path === "src/pages/index.tsx",
      };
    });

  return utf8EncodedByteLength(
    JSON.stringify({
      version: 1,
      algorithm: "sha256",
      files: manifestFiles,
    }),
  );
}

export type ImportTransportDecision = Readonly<{
  mode: "small-site" | "staged-batch";
  reason: string;
  estimatedManifestBytes: number;
  manifestExceedsLimit: boolean;
}>;

/**
 * Picks the fast single-request path for small sites (`<= 500` files and small
 * payload) and switches to server-verified staged batches when count or size
 * exceeds safe single-request limits. Always checks the D1 1.9 MB manifest cap.
 */
export function chooseImportTransportMode(
  plan: Pick<ReadyImport, "files" | "textStoragePlan">,
): ImportTransportDecision {
  const textBlobPaths = plan.textStoragePlan?.textBlobPaths ?? new Set<string>();
  const estimatedManifestBytes = estimateSerializedSourceManifestBytes(
    plan.files,
    textBlobPaths,
  );
  const manifestExceedsLimit =
    estimatedManifestBytes > D1_SAFE_MANIFEST_MAX_BYTES;

  const fileCount = plan.files.length;
  const estBodyBytes = plan.textStoragePlan?.estimatedRequestBodyBytes ?? 0;
  let totalRawBytes = 0;
  let maxFileBytes = 0;
  for (const file of plan.files) {
    totalRawBytes += file.size;
    if (file.size > maxFileBytes) maxFileBytes = file.size;
  }

  if (fileCount > STAGED_IMPORT_FILE_THRESHOLD) {
    return {
      mode: "staged-batch",
      reason: `File count (${fileCount.toLocaleString("en-US")}) exceeds ${STAGED_IMPORT_FILE_THRESHOLD}.`,
      estimatedManifestBytes,
      manifestExceedsLimit,
    };
  }
  if (estBodyBytes > STAGED_IMPORT_SIZE_THRESHOLD_BYTES) {
    return {
      mode: "staged-batch",
      reason: `Estimated inline JSON payload (${estBodyBytes.toLocaleString("en-US")} bytes) exceeds ${STAGED_IMPORT_SIZE_THRESHOLD_BYTES.toLocaleString("en-US")} bytes.`,
      estimatedManifestBytes,
      manifestExceedsLimit,
    };
  }
  if (maxFileBytes > STAGED_IMPORT_SINGLE_FILE_THRESHOLD_BYTES) {
    return {
      mode: "staged-batch",
      reason: `Single file (${maxFileBytes.toLocaleString("en-US")} bytes) exceeds single-request threshold (${STAGED_IMPORT_SINGLE_FILE_THRESHOLD_BYTES.toLocaleString("en-US")} bytes).`,
      estimatedManifestBytes,
      manifestExceedsLimit,
    };
  }
  if (totalRawBytes > STAGED_IMPORT_TOTAL_RAW_BYTES_THRESHOLD) {
    return {
      mode: "staged-batch",
      reason: `Total import size (${totalRawBytes.toLocaleString("en-US")} bytes) exceeds ${STAGED_IMPORT_TOTAL_RAW_BYTES_THRESHOLD.toLocaleString("en-US")} bytes.`,
      estimatedManifestBytes,
      manifestExceedsLimit,
    };
  }
  if (textBlobPaths.size > 0) {
    return {
      mode: "staged-batch",
      reason: `Import spills ${textBlobPaths.size} text ${textBlobPaths.size === 1 ? "file" : "files"} to R2 utf8-blob.`,
      estimatedManifestBytes,
      manifestExceedsLimit,
    };
  }
  return {
    mode: "small-site",
    reason: "Within single-request fast path limits.",
    estimatedManifestBytes,
    manifestExceedsLimit,
  };
}

export type StagedBatchWireItem =
  | Readonly<{ kind: "utf8"; path: string; content: string }>
  | Readonly<{ kind: "utf8"; path: string; digest: string }>
  | Readonly<{ kind: "utf8-blob"; path: string; bytesBase64: string }>
  | Readonly<{ kind: "utf8-blob"; path: string; digest: string }>
  | Readonly<{ kind: "binary"; path: string; bytesBase64: string }>
  | Readonly<{ kind: "binary"; path: string; digest: string }>;

export type PackableStagedImportItem = Readonly<{
  wire: StagedBatchWireItem;
  /** Raw byte size of a digest-referenced file that the server may read back from R2. */
  streamedBytes?: number;
}>;

export type PackedStagedImportBatch = Readonly<{
  batchId: string;
  items: readonly StagedBatchWireItem[];
  estimatedJsonBytes: number;
  streamedVerifyBytes: number;
}>;

/**
 * Packs prepared items into deterministic `b-000`, `b-001`, ... batches while
 * keeping each batch within:
 * - `<= 250` files
 * - `<= 4.25 MiB` serialized JSON body (safely under the 4.5 MiB server cap)
 * - `<= 25 MiB` summed digest-referenced bytes (a lone 25 MiB file gets its own batch)
 */
export function packStagedImportBatches(
  items: readonly PackableStagedImportItem[],
  envelope: Readonly<{
    storefrontId: string;
    themeId: string;
    sessionId: string;
    expectedSourceGeneration: number;
  }>,
  options?: Readonly<{
    maxFiles?: number;
    maxJsonBytes?: number;
    maxStreamedVerifyBytes?: number;
  }>,
): PackedStagedImportBatch[] {
  const maxFiles = options?.maxFiles ?? STAGED_BATCH_MAX_FILES;
  const maxJsonBytes = options?.maxJsonBytes ?? STAGED_BATCH_TARGET_JSON_BYTES;
  const maxStreamedVerifyBytes =
    options?.maxStreamedVerifyBytes ?? STAGED_BATCH_MAX_STREAMED_VERIFY_BYTES;

  const baseEnvelopeBytes = utf8EncodedByteLength(
    JSON.stringify({
      storefrontId: envelope.storefrontId,
      themeId: envelope.themeId,
      sessionId: envelope.sessionId,
      batchId: "b-999",
      expectedSourceGeneration: envelope.expectedSourceGeneration,
      items: [],
    }),
  );

  const batches: PackedStagedImportBatch[] = [];
  let current: StagedBatchWireItem[] = [];
  let currentJsonBytes = baseEnvelopeBytes;
  let currentStreamedBytes = 0;

  const flush = () => {
    if (current.length === 0) return;
    batches.push({
      batchId: `b-${String(batches.length).padStart(3, "0")}`,
      items: current,
      estimatedJsonBytes: currentJsonBytes,
      streamedVerifyBytes: currentStreamedBytes,
    });
    current = [];
    currentJsonBytes = baseEnvelopeBytes;
    currentStreamedBytes = 0;
  };

  for (const item of items) {
    const itemBytes = utf8EncodedByteLength(JSON.stringify(item.wire)) + 1;
    const itemStreamed = item.streamedBytes ?? 0;

    if (baseEnvelopeBytes + itemBytes > maxJsonBytes) {
      throw new Error(
        `STAGED_ITEM_TOO_LARGE: "${item.wire.path}" (${itemBytes.toLocaleString("en-US")} bytes JSON) exceeds batch limit (${maxJsonBytes.toLocaleString("en-US")} bytes); stream this file separately.`,
      );
    }

    const wouldExceedCount = current.length + 1 > maxFiles;
    const wouldExceedJson = currentJsonBytes + itemBytes > maxJsonBytes;
    const wouldExceedStreamed =
      itemStreamed > 0 &&
      currentStreamedBytes + itemStreamed > maxStreamedVerifyBytes;

    if (
      current.length > 0 &&
      (wouldExceedCount || wouldExceedJson || wouldExceedStreamed)
    ) {
      flush();
    }

    current.push(item.wire);
    currentJsonBytes += itemBytes;
    currentStreamedBytes += itemStreamed;
  }
  flush();
  return batches;
}
