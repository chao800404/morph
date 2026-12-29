import {
  isBinaryThemeFile,
  isUtf8BlobThemeFile,
  type StorefrontThemeWorkspaceEntryDTO,
  type ThemeSourceRevisionManifest,
  type ThemeSourceRevisionManifestFile,
} from "@/lib/storefront/dto/storefront-theme-file.dto";
import {
  validateExternalAssetManifestEntries,
  type ThemeExternalAssetManifestEntry,
} from "@/lib/storefront/external-assets/external-asset-types";
import { D1_SAFE_MANIFEST_MAX_BYTES } from "@/lib/storefront/source-import-client-plan";
import {
  calculateThemeSourceSha256,
} from "./cloudflare-r2-theme-source-blob-store";
import type { ThemeSourceBlobStore } from "./theme-storage.types";

/** At most this many blob puts run at once while a revision is persisted. */
export const THEME_SOURCE_BLOB_PUT_CONCURRENCY = 8;

export type PersistThemeSourceRevisionBlobsOptions = {
  /**
   * Digests the same Theme's latest committed R2 manifest names. Their blobs
   * were written before that manifest was committed and nothing deletes
   * `theme-source/` blobs, so they are not put again. Leave undefined when
   * there is no previous manifest (or it is a legacy snapshot): every blob
   * is then put.
   */
  knownDigests?: ReadonlySet<string>;
  /**
   * Confirmed build-time external assets carried with this revision. Omitted
   * from the serialized manifest when empty so normal sites stay byte-identical.
   */
  externalAssets?: readonly ThemeExternalAssetManifestEntry[];
};

async function runBounded<T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const item = items[next]!;
      next += 1;
      try {
        await run(item);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    () => worker(),
  );
  // Every worker settles before the first failure is rethrown, so no put is
  // still running once the caller has given up on the revision.
  const results = await Promise.allSettled(workers);
  const rejected = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (rejected) throw rejected.reason;
}

/**
 * Builds and persists a deterministic source manifest from a workspace read.
 * The caller must still perform the D1 ownership/OCC write afterwards; an
 * aborted write may leave harmless, unreferenced immutable blobs for GC.
 *
 * Any failed put fails the whole call, so no manifest naming a missing blob
 * is ever returned.
 */
export async function persistThemeSourceRevisionBlobs(
  files: readonly StorefrontThemeWorkspaceEntryDTO[],
  blobStore: ThemeSourceBlobStore,
  options: PersistThemeSourceRevisionBlobsOptions = {},
): Promise<ThemeSourceRevisionManifest> {
  const manifestFiles: ThemeSourceRevisionManifestFile[] = [];
  const pending = new Map<
    string,
    { digest: string; content: string; mimeType: string }
  >();

  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    // A binary file's bytes went into the blob store when it was uploaded,
    // under the digest the workspace records. The manifest names them; it
    // never digests the empty string the row keeps in place of content.
    if (isBinaryThemeFile(file)) {
      manifestFiles.push({
        path: file.path,
        digest: file.blobDigest,
        sizeBytes: file.sizeBytes,
        mimeType: file.mimeType,
        isEntry: file.isEntry,
        encoding: "binary",
      });
      continue;
    }
    if (isUtf8BlobThemeFile(file)) {
      // Already validated & stored immutably in R2 during staging.
      manifestFiles.push({
        path: file.path,
        digest: file.blobDigest,
        sizeBytes: file.sizeBytes,
        mimeType: file.mimeType,
        isEntry: file.isEntry,
        encoding: "utf8-blob",
      });
      continue;
    }
    const digest = calculateThemeSourceSha256(file.content);
    const sizeBytes = new TextEncoder().encode(file.content).byteLength;
    if (!options.knownDigests?.has(digest) && !pending.has(digest)) {
      pending.set(digest, {
        digest,
        content: file.content,
        mimeType: file.mimeType,
      });
    }
    manifestFiles.push({
      path: file.path,
      digest,
      sizeBytes,
      mimeType: file.mimeType,
      isEntry: file.isEntry,
    });
  }

  await runBounded(
    [...pending.values()],
    THEME_SOURCE_BLOB_PUT_CONCURRENCY,
    async (blob) => {
      await blobStore.putImmutable(blob);
    },
  );

  const validatedExternalAssets =
    options.externalAssets && options.externalAssets.length > 0
      ? validateExternalAssetManifestEntries(options.externalAssets)
      : undefined;
  const manifest: ThemeSourceRevisionManifest = {
    version: 1,
    algorithm: "sha256",
    files: manifestFiles,
    ...(validatedExternalAssets
      ? { externalAssets: validatedExternalAssets }
      : {}),
  };
  if (validatedExternalAssets) {
    const encodedBytes = new TextEncoder().encode(
      JSON.stringify(manifest),
    ).byteLength;
    if (encodedBytes > D1_SAFE_MANIFEST_MAX_BYTES) {
      throw new Error(
        `MANIFEST_TOO_LARGE: Serialized sourceManifest (${encodedBytes.toLocaleString("en-US")} bytes) exceeds the safe D1 limit (${D1_SAFE_MANIFEST_MAX_BYTES.toLocaleString("en-US")} bytes).`,
      );
    }
  }
  return manifest;
}
