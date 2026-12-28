import { THEME_SOURCE_BLOB_PREFIX } from "./cloudflare-r2-theme-source-blob-store";

/**
 * Dry-run planner for unreferenced immutable blobs under `theme-source/`.
 *
 * Strictly read-only by design: this module MUST NOT call `delete()` on R2.
 * Before any object may be considered a cleanup candidate, it must be absent
 * from:
 * 1. Every active (non-deleted) `storefront_theme_files` row (`binary` or `utf8-blob`).
 * 2. Every non-deleted `storefront_theme_revisions.source_manifest` (preserving full history & rollback).
 * 3. Every in-flight build's `source_revision_id` manifest (`queued` or `building`), even if its revision were soft-deleted.
 * 4. The upload grace window (`graceWindowMs`, default 24 hours), protecting in-flight resumable imports.
 */

export const DEFAULT_SOURCE_BLOB_GC_GRACE_MS = 24 * 60 * 60 * 1000;

const DIGEST_KEY_PREFIX = `${THEME_SOURCE_BLOB_PREFIX}/`;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export type SourceBlobGcR2Object = Readonly<{
  key: string;
  size: number;
  uploaded?: Date | string | number;
}>;

export type SourceBlobGcR2Bucket = Readonly<{
  list(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{
    objects: readonly SourceBlobGcR2Object[];
    truncated: boolean;
    cursor?: string;
  }>;
}>;

export type SourceBlobGcD1 = Readonly<{
  prepare(query: string): {
    all<T = Record<string, unknown>>(): Promise<{ results?: readonly T[] }>;
  };
}>;

export type SourceBlobGcCandidate = Readonly<{
  key: string;
  digest: string;
  sizeBytes: number;
  uploadedAt: string | null;
}>;

export type SourceBlobGcDryRunReport = Readonly<{
  dryRun: true;
  prefix: string;
  graceWindowMs: number;
  r2ListCalls: number;
  totalScannedObjects: number;
  ignoredNonDigestObjects: number;
  referencedDigestCount: number;
  activeFileDigestCount: number;
  revisionDigestCount: number;
  activeBuildDigestCount: number;
  referencedObjectCount: number;
  graceProtectedObjectCount: number;
  unreferencedCandidates: readonly SourceBlobGcCandidate[];
  reclaimableBytes: number;
}>;

function collectManifestDigests(
  rawManifest: string | null | undefined,
  into: Set<string>,
): void {
  if (!rawManifest) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawManifest);
  } catch {
    // Unparseable manifest: do NOT guess — callers should investigate before any future delete.
    return;
  }
  const parsedObj = parsed as {
    files?: unknown;
    externalAssets?: unknown;
  } | null;
  if (Array.isArray(parsedObj?.files)) {
    for (const entry of parsedObj.files) {
      const digest = (entry as { digest?: unknown } | null)?.digest;
      if (typeof digest === "string" && SHA256_PATTERN.test(digest)) {
        into.add(digest);
      }
    }
  }
  if (Array.isArray(parsedObj?.externalAssets)) {
    for (const entry of parsedObj.externalAssets) {
      const digest = (entry as { digest?: unknown } | null)?.digest;
      if (typeof digest === "string" && SHA256_PATTERN.test(digest)) {
        into.add(digest);
      }
    }
  }
}

function uploadedMs(value: Date | string | number | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Computes a complete dry-run report of unreferenced R2 blobs under
 * `theme-source/` without issuing any delete operation.
 */
export async function planUnreferencedThemeSourceBlobCleanup(args: {
  d1: SourceBlobGcD1;
  bucket: SourceBlobGcR2Bucket;
  nowMs?: number;
  graceWindowMs?: number;
  pageSize?: number;
}): Promise<SourceBlobGcDryRunReport> {
  const nowMs = args.nowMs ?? Date.now();
  const graceWindowMs = args.graceWindowMs ?? DEFAULT_SOURCE_BLOB_GC_GRACE_MS;
  const pageSize = Math.min(1000, Math.max(1, args.pageSize ?? 1000));

  const activeDigests = new Set<string>();
  const revisionDigests = new Set<string>();
  const activeBuildDigests = new Set<string>();

  const [activeRows, revRows, buildRows] = await Promise.all([
    args.d1
      .prepare(
        `SELECT DISTINCT blob_digest AS digest
         FROM storefront_theme_files
         WHERE deleted_at IS NULL
           AND encoding IN ('binary', 'utf8-blob')
           AND blob_digest IS NOT NULL`,
      )
      .all<{ digest: string | null }>(),
    args.d1
      .prepare(
        `SELECT source_manifest AS sourceManifest
         FROM storefront_theme_revisions
         WHERE deleted_at IS NULL
           AND source_manifest IS NOT NULL`,
      )
      .all<{ sourceManifest: string | null }>(),
    args.d1
      .prepare(
        `SELECT r.source_manifest AS sourceManifest
         FROM storefront_theme_builds b
         INNER JOIN storefront_theme_revisions r ON r.id = b.source_revision_id
         WHERE b.status IN ('queued', 'building')
           AND r.source_manifest IS NOT NULL`,
      )
      .all<{ sourceManifest: string | null }>(),
  ]);

  for (const row of activeRows.results ?? []) {
    if (typeof row.digest === "string" && SHA256_PATTERN.test(row.digest)) {
      activeDigests.add(row.digest);
    }
  }
  for (const row of revRows.results ?? []) {
    collectManifestDigests(row.sourceManifest, revisionDigests);
  }
  for (const row of buildRows.results ?? []) {
    collectManifestDigests(row.sourceManifest, activeBuildDigests);
  }

  const allReferenced = new Set<string>([
    ...activeDigests,
    ...revisionDigests,
    ...activeBuildDigests,
  ]);

  let cursor: string | undefined;
  let r2ListCalls = 0;
  let totalScannedObjects = 0;
  let ignoredNonDigestObjects = 0;
  let referencedObjectCount = 0;
  let graceProtectedObjectCount = 0;
  let reclaimableBytes = 0;
  const unreferencedCandidates: SourceBlobGcCandidate[] = [];

  do {
    r2ListCalls += 1;
    const page = await args.bucket.list({
      prefix: DIGEST_KEY_PREFIX,
      limit: pageSize,
      ...(cursor ? { cursor } : {}),
    });
    for (const obj of page.objects) {
      totalScannedObjects += 1;
      const digest = obj.key.startsWith(DIGEST_KEY_PREFIX)
        ? obj.key.slice(DIGEST_KEY_PREFIX.length)
        : "";
      if (!SHA256_PATTERN.test(digest)) {
        ignoredNonDigestObjects += 1;
        continue;
      }
      if (allReferenced.has(digest)) {
        referencedObjectCount += 1;
        continue;
      }
      const uploadedAtMs = uploadedMs(obj.uploaded);
      // Fail safe: if upload time is missing/unreadable OR within grace window, protect it.
      if (uploadedAtMs === null || nowMs - uploadedAtMs < graceWindowMs) {
        graceProtectedObjectCount += 1;
        continue;
      }
      unreferencedCandidates.push({
        key: obj.key,
        digest,
        sizeBytes: obj.size,
        uploadedAt: new Date(uploadedAtMs).toISOString(),
      });
      reclaimableBytes += obj.size;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  return {
    dryRun: true,
    prefix: DIGEST_KEY_PREFIX,
    graceWindowMs,
    r2ListCalls,
    totalScannedObjects,
    ignoredNonDigestObjects,
    referencedDigestCount: allReferenced.size,
    activeFileDigestCount: activeDigests.size,
    revisionDigestCount: revisionDigests.size,
    activeBuildDigestCount: activeBuildDigests.size,
    referencedObjectCount,
    graceProtectedObjectCount,
    unreferencedCandidates,
    reclaimableBytes,
  };
}
