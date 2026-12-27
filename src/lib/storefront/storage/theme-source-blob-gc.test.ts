// @vitest-environment node
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import {
  DEFAULT_SOURCE_BLOB_GC_GRACE_MS,
  planUnreferencedThemeSourceBlobCleanup,
} from "./theme-source-blob-gc";

let db: Awaited<ReturnType<typeof openMigratedD1>>;

beforeAll(async () => {
  db = await openMigratedD1("source-blob-gc", { r2: true });
}, 240000);

afterAll(async () => {
  await db?.dispose();
});

const digest = (char: string) => char.repeat(64);

it("reports only unreferenced blobs older than the grace window and never deletes", async () => {
  const nowMs = Date.parse("2026-12-27T12:00:00.000Z");
  const oldDate = new Date(nowMs - DEFAULT_SOURCE_BLOB_GC_GRACE_MS - 60_000);
  const recentDate = new Date(nowMs - DEFAULT_SOURCE_BLOB_GC_GRACE_MS + 60_000);

  const dActiveBinary = digest("a");
  const dActiveTextBlob = digest("b");
  const dHistoricalRev = digest("c");
  const dActiveBuildSoftDeletedRev = digest("d");
  const dGraceProtected = digest("e");
  const dMissingTimestamp = digest("f");
  const dOrphanOld = digest("1");

  await db.d1
    .prepare(
      "INSERT INTO storefronts (id,sales_channel_id,name,status,created_at,updated_at) VALUES ('s','ch','Store','active','now','now')",
    )
    .run();
  await db.d1
    .prepare(
      "INSERT INTO storefront_themes (id,storefront_id,name,status,source_generation,framework,created_at,updated_at) VALUES ('t','s','Theme','draft',1,'astro','now','now')",
    )
    .run();
  await db.d1
    .prepare(
      `INSERT INTO storefront_theme_files
         (id,storefront_id,theme_id,path,content,mime_type,is_entry,version,encoding,blob_digest,size_bytes,created_at,updated_at)
       VALUES
         ('f-bin','s','t','public/a.png','','image/png',0,1,'binary',?,10,'now','now'),
         ('f-txt','s','t','src/data/big.json','','application/json',0,1,'utf8-blob',?,20,'now','now')`,
    )
    .bind(dActiveBinary, dActiveTextBlob)
    .run();

  const revHistManifest = JSON.stringify({
    version: 1,
    files: [
      {
        path: "src/data/old.json",
        digest: dHistoricalRev,
        sizeBytes: 30,
        mimeType: "application/json",
        isEntry: false,
        encoding: "utf8-blob",
      },
    ],
  });
  const revBuildManifest = JSON.stringify({
    version: 1,
    files: [
      {
        path: "src/data/inflight.json",
        digest: dActiveBuildSoftDeletedRev,
        sizeBytes: 40,
        mimeType: "application/json",
        isEntry: false,
        encoding: "utf8-blob",
      },
    ],
  });
  await db.d1
    .prepare(
      `INSERT INTO storefront_theme_revisions
         (id,storefront_id,theme_id,revision_number,message,snapshot,source_manifest,created_at,updated_at,deleted_at)
       VALUES
         ('rev-hist','s','t',1,'hist','[]',?,'now','now',NULL),
         ('rev-build','s','t',2,'build','[]',?,'now','now','deleted')`,
    )
    .bind(revHistManifest, revBuildManifest)
    .run();
  await db.d1
    .prepare(
      `INSERT INTO storefront_theme_builds
         (id,storefront_id,theme_id,source_revision_id,status,created_at,updated_at)
       VALUES
         ('build-1','s','t','rev-build','building','now','now')`,
    )
    .run();

  const objects = [
    { key: `theme-source/${dActiveBinary}`, size: 10, uploaded: oldDate },
    { key: `theme-source/${dActiveTextBlob}`, size: 20, uploaded: oldDate },
    { key: `theme-source/${dHistoricalRev}`, size: 30, uploaded: oldDate },
    {
      key: `theme-source/${dActiveBuildSoftDeletedRev}`,
      size: 40,
      uploaded: oldDate,
    },
    { key: `theme-source/${dGraceProtected}`, size: 50, uploaded: recentDate },
    { key: `theme-source/${dMissingTimestamp}`, size: 60 },
    { key: `theme-source/${dOrphanOld}`, size: 70, uploaded: oldDate },
    { key: `theme-source/not-a-digest.txt`, size: 99, uploaded: oldDate },
  ];

  const deleteSpy = vi.fn();
  const bucket = {
    delete: deleteSpy,
    async list(options?: { limit?: number; cursor?: string }) {
      const start = options?.cursor ? Number(options.cursor) : 0;
      const pageSize = Math.min(options?.limit ?? 1000, 3); // Force pagination across 3 calls.
      const slice = objects.slice(start, start + pageSize);
      const next = start + slice.length;
      return {
        objects: slice,
        truncated: next < objects.length,
        ...(next < objects.length ? { cursor: String(next) } : {}),
      };
    },
  };

  const report = await planUnreferencedThemeSourceBlobCleanup({
    d1: db.d1,
    bucket,
    nowMs,
  });

  expect(report.dryRun).toBe(true);
  expect(report.r2ListCalls).toBe(3);
  expect(report.totalScannedObjects).toBe(8);
  expect(report.ignoredNonDigestObjects).toBe(1);
  expect(report.activeFileDigestCount).toBe(2);
  expect(report.revisionDigestCount).toBe(1);
  expect(report.activeBuildDigestCount).toBe(1);
  expect(report.referencedDigestCount).toBe(4);
  expect(report.referencedObjectCount).toBe(4);
  expect(report.graceProtectedObjectCount).toBe(2);
  expect(report.unreferencedCandidates).toEqual([
    {
      key: `theme-source/${dOrphanOld}`,
      digest: dOrphanOld,
      sizeBytes: 70,
      uploadedAt: oldDate.toISOString(),
    },
  ]);
  expect(report.reclaimableBytes).toBe(70);
  expect(deleteSpy).not.toHaveBeenCalled();
});
