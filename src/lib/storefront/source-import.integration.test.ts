// @vitest-environment node
import { afterAll, beforeAll, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import JSZip from "jszip";
import { createHash } from "node:crypto";
import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import { planImport, zipEntries } from "./source-import";
import { commitImport } from "./service/source-import";
import { themePreviewWorkspaceInput } from "./service/theme-preview-workspace-files";
import {
  assertPublishPublicFiles,
  findMissingRevisionTextBlobs,
} from "./service/publish-public-files-check";
import { normalizeRevisionSnapshot } from "./compiler/theme-build-materializer";
import { computeThemeInputHash } from "./compiler/theme-compiler-hasher";
const r2Counts = { get: 0, put: 0, head: 0, list: 0, delete: 0 };
function resetR2Counts() {
  r2Counts.get = 0;
  r2Counts.put = 0;
  r2Counts.head = 0;
  r2Counts.list = 0;
  r2Counts.delete = 0;
}
function countingR2(bucket: R2Bucket): R2Bucket {
  return new Proxy(bucket, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (
        key === "get" ||
        key === "put" ||
        key === "head" ||
        key === "list" ||
        key === "delete"
      ) {
        return (...args: unknown[]) => {
          r2Counts[key] += 1;
          return value.apply(target, args);
        };
      }
      return value.bind(target);
    },
  });
}

const bindings = env as unknown as { MORPH_THEME_TEXT_BLOB_WRITES?: string };
const previousMode = bindings.MORPH_THEME_TEXT_BLOB_WRITES;
let db: Awaited<ReturnType<typeof openMigratedD1>>;
beforeAll(async () => {
  bindings.MORPH_THEME_TEXT_BLOB_WRITES = "1";
  db = await openMigratedD1("source-import", { r2: true });
  (env as unknown as { R2_BUCKET: R2Bucket }).R2_BUCKET = countingR2(db.r2!);
}, 240000);
afterAll(async () => {
  if (previousMode === undefined) delete bindings.MORPH_THEME_TEXT_BLOB_WRITES;
  else bindings.MORPH_THEME_TEXT_BLOB_WRITES = previousMode;
  await db?.dispose();
});
it("imports a zip atomically and leaves the previous revision readable", async () => {
  const { d1ThemeSourceStore: store, d1ThemeRevisionStore: history } =
    await import("./storage/d1-theme-storage");
  await db.d1
    .prepare(
      "INSERT INTO storefronts (id,sales_channel_id,name,status,created_at,updated_at) VALUES ('s','channel','Store','active','now','now')",
    )
    .run();
  await db.d1
    .prepare(
      "INSERT INTO storefront_themes (id,storefront_id,name,status,source_generation,framework,created_at,updated_at) VALUES ('t','s','Theme','draft',1,'astro','now','now')",
    )
    .run();
  await store.saveFilesBatch(
    "s",
    "t",
    [{ path: "old.ts", content: "old", expectMissing: true }],
    { expectedSourceGeneration: 1, createRevision: true },
  );
  const zip = new JSZip();
  for (const p of [
    "src/pages/index.astro",
    "migrations/001.sql",
    "public/robots.txt",
    ".env",
    ".dev.vars.prod",
  ])
    zip.file("site/" + p, "sample");
  zip.file(
    "site/src/a.png",
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  zip.file(
    "site/src/favicon.ico",
    await zip.file("site/src/a.png")!.async("uint8array"),
  );
  const plan = await planImport(
    await zipEntries(await zip.generateAsync({ type: "arraybuffer" })),
  );
  const files = await Promise.all(
    plan.files.map(async (f) =>
      "content" in f
        ? f
        : {
            path: f.path,
            digest: (
              await store.stageBinaryFile({
                path: f.path,
                bytes: await f.read(),
                sourceImport: true,
              })
            ).digest,
          },
    ),
  );
  const input = {
    storefrontId: "s",
    themeId: "t",
    expectedSourceGeneration: 2,
    files,
  };
  await expect(
    commitImport(
      store,
      {
        ...input,
        files: [
          ...files,
          { path: "public/missing.png", digest: "0".repeat(64) },
        ],
      },
      "actor",
    ),
  ).rejects.toThrow();
  expect(
    (await store.getWorkspaceSnapshotWithGeneration("s", "t"))?.entries.map(
      (f) => f.path,
    ),
  ).toEqual(["old.ts"]);
  const race = await Promise.allSettled([
    commitImport(store, input, "actor"),
    commitImport(store, input, "actor"),
  ]);
  expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  await expect(commitImport(store, input, "actor")).rejects.toThrow();
  const { revisions } = await history.listRevisions("s", "t");
  expect(revisions).toHaveLength(2);
  const read = async (index: number) =>
    (await history.materializeRevision(
      "s",
      "t",
      revisions[index]!.id,
    ))!.snapshot
      .map((f) => f.path)
      .sort();
  expect(await read(0)).toEqual([
    "migrations/001.sql",
    "public/robots.txt",
    "src/a.png",
    "src/favicon.ico",
    "src/pages/index.astro",
  ]);
  expect(await read(1)).toEqual(["old.ts"]);
  expect(revisions[0]!.createdBy).toBe("actor");
  await commitImport(
    store,
    {
      ...input,
      expectedSourceGeneration: 3,
      files: files.map((f) =>
        "content" in f ? { ...f, content: "changed" } : f,
      ),
    },
    "actor",
  );
  const latest = await store.getWorkspaceSnapshotWithGeneration("s", "t");
  expect(
    latest?.entries.find((f) => f.path === "migrations/001.sql"),
  ).toMatchObject({ content: "changed", version: 2 });
  expect(latest?.entries.find((f) => f.path === "src/a.png")).toMatchObject({
    version: 2,
  });
}, 60000);
it("refuses a batch that deletes and writes the same binary path, changing nothing", async () => {
  const { d1ThemeSourceStore: store } =
    await import("./storage/d1-theme-storage");
  await db.d1
    .prepare(
      "INSERT INTO storefronts (id,sales_channel_id,name,status,created_at,updated_at) VALUES ('s3','channel3','Store','active','now','now')",
    )
    .run();
  await db.d1
    .prepare(
      "INSERT INTO storefront_themes (id,storefront_id,name,status,source_generation,framework,created_at,updated_at) VALUES ('t3','s3','Theme','draft',1,'tanstack-start','now','now')",
    )
    .run();
  const first = await store.stageBinaryFile({
    path: "public/a.txt",
    bytes: new TextEncoder().encode("first"),
  });
  const second = await store.stageBinaryFile({
    path: "public/a.txt",
    bytes: new TextEncoder().encode("second"),
  });
  await store.saveFilesBatch("s3", "t3", [], {
    expectedSourceGeneration: 1,
    binaryFiles: [
      { path: "public/a.txt", digest: first.digest, expectMissing: true },
    ],
  });
  const before = await store.getWorkspaceSnapshotWithGeneration("s3", "t3");
  const existing = before!.entries.find((e) => e.path === "public/a.txt")!;
  const deletion = {
    path: "public/a.txt",
    expectedFileId: existing.id,
    expectedVersion: existing.version,
  };
  for (const rewrite of [
    {
      path: "public/a.txt",
      digest: second.digest,
      expectedFileId: existing.id,
      expectedVersion: existing.version,
    },
    { path: "public/a.txt", digest: second.digest, expectMissing: true },
  ]) {
    await expect(
      store.saveFilesBatch("s3", "t3", [], {
        expectedSourceGeneration: before!.sourceGeneration,
        deletions: [deletion],
        binaryFiles: [rewrite],
      }),
    ).rejects.toThrow("INVALID_INPUT");
  }
  const after = await store.getWorkspaceSnapshotWithGeneration("s3", "t3");
  expect(after?.sourceGeneration).toBe(before!.sourceGeneration);
  expect(after?.entries).toEqual(before!.entries);
}, 60000);
it("can switch nearly a thousand public paths together under one generation", async () => {
  const { d1ThemeSourceStore: store } =
    await import("./storage/d1-theme-storage");
  await db.d1
    .prepare(
      "INSERT INTO storefronts (id,sales_channel_id,name,status,created_at,updated_at) VALUES ('s2','channel2','Store','active','now','now')",
    )
    .run();
  await db.d1
    .prepare(
      "INSERT INTO storefront_themes (id,storefront_id,name,status,source_generation,framework,created_at,updated_at) VALUES ('t2','s2','Theme','draft',1,'tanstack-start','now','now')",
    )
    .run();
  const { digest } = await store.stageBinaryFile({
    path: "public/test.txt",
    bytes: new TextEncoder().encode("test"),
    sourceImport: true,
  });
  const files = Array.from({ length: 971 }, (_, i) => ({
    path: "public/" + i + ".txt",
    digest,
  }));
  await commitImport(
    store,
    {
      storefrontId: "s2",
      themeId: "t2",
      expectedSourceGeneration: 1,
      files: [
        ...files,
        { path: "src/routes/index.tsx", content: "export default 1" },
      ],
    },
    "actor",
  );
  const snapshot = await store.getWorkspaceSnapshotWithGeneration("s2", "t2");
  expect(snapshot?.sourceGeneration).toBe(2);
  expect(snapshot?.entries).toHaveLength(972);
}, 60000);

it("supports utf8-blob end-to-end: overwrite utf8<->utf8-blob, rename, delete-recreate, concurrent tab OCC, preview, build hash, publish missing check, and rollback", async () => {
  const { d1ThemeSourceStore: store, d1ThemeRevisionStore: history } =
    await import("./storage/d1-theme-storage");
  const sha = (bytes: Uint8Array | string) =>
    createHash("sha256").update(bytes).digest("hex");

  await db.d1
    .prepare(
      "INSERT INTO storefronts (id,sales_channel_id,name,status,created_at,updated_at) VALUES ('s4','ch4','Store','active','now','now')",
    )
    .run();
  await db.d1
    .prepare(
      "INSERT INTO storefront_themes (id,storefront_id,name,status,source_generation,framework,created_at,updated_at) VALUES ('t4','s4','Theme','draft',1,'astro','now','now')",
    )
    .run();

  const enc = new TextEncoder();
  const bigV1 = enc.encode(JSON.stringify({ v: 1, pad: "x".repeat(1200 * 1024) }));
  const bigV2 = enc.encode(JSON.stringify({ v: 2, pad: "y".repeat(1200 * 1024) }));
  const bigV1Digest = sha(bigV1);
  const bigV2Digest = sha(bigV2);
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const pngDigest = (
    await store.stageBinaryFile({
      path: "public/logo.png",
      bytes: pngBytes,
      sourceImport: true,
    })
  ).digest;

  // Stage v1 utf8-blob and verify missingBinaryDigests recognizes it (resumable staging).
  const stagedV1 = await store.stageTextBlobFile!({
    path: "src/data/big.json",
    bytes: bigV1,
  });
  expect(stagedV1.digest).toBe(bigV1Digest);
  expect(
    await store.missingBinaryDigests([bigV1Digest, bigV2Digest]),
  ).toEqual([bigV2Digest]);

  // Refuses unstaged utf8-blob atomically without mutating workspace or generation.
  await expect(
    commitImport(
      store,
      {
        storefrontId: "s4",
        themeId: "t4",
        expectedSourceGeneration: 1,
        files: [
          { path: "src/pages/index.astro", content: "<html>v1</html>" },
          { path: "src/data/big.json", digest: bigV2Digest, encoding: "utf8-blob" },
        ],
      },
      "actor",
    ),
  ).rejects.toThrow();
  expect(await store.getSourceGeneration("s4", "t4")).toBe(1);

  // Turning off the writer must stop even previously uploaded digests.
  delete bindings.MORPH_THEME_TEXT_BLOB_WRITES;
  try {
    await expect(store.stageTextBlobFile!({
      path: "src/data/big.json", bytes: bigV1,
    })).rejects.toThrow(/THEME_TEXT_BLOB_REFUSED: .*paused/);
    await expect(commitImport(store, {
      storefrontId: "s4", themeId: "t4", expectedSourceGeneration: 1,
      files: [
        { path: "src/pages/index.astro", content: "<p>old</p>" },
        { path: "src/data/big.json", digest: bigV1Digest, encoding: "utf8-blob" },
      ],
    }, "actor")).rejects.toThrow(/THEME_TEXT_BLOB_REFUSED: .*paused/);
    expect(await store.getSourceGeneration("s4", "t4")).toBe(1);
  } finally {
    bindings.MORPH_THEME_TEXT_BLOB_WRITES = "1";
  }

  // Import #1: inline utf8 + utf8-blob + binary + file to rename + file to delete.
  const gen1 = await commitImport(
    store,
    {
      storefrontId: "s4",
      themeId: "t4",
      expectedSourceGeneration: 1,
      files: [
        { path: "package.json", content: '{"name":"t4","type":"module"}' },
        { path: "astro.config.mjs", content: "export default {};\n" },
        { path: "src/pages/index.astro", content: "<html>v1</html>" },
        { path: "src/data/big.json", digest: bigV1Digest, encoding: "utf8-blob" },
        { path: "src/data/flip.json", content: '{"mode":"inline"}' },
        { path: "src/data/old-name.json", content: '{"r":1}' },
        { path: "src/data/ephemeral.json", content: '{"e":1}' },
        { path: "public/logo.png", digest: pngDigest },
      ],
    },
    "actor",
  );
  expect(gen1).toBe(2);
  const snap1 = (await store.getWorkspaceSnapshotWithGeneration("s4", "t4"))!;
  const bigEntry1 = snap1.entries.find((e) => e.path === "src/data/big.json")!;
  const flipEntry1 = snap1.entries.find((e) => e.path === "src/data/flip.json")!;
  const ephEntry1 = snap1.entries.find((e) => e.path === "src/data/ephemeral.json")!;
  expect(bigEntry1).toMatchObject({ encoding: "utf8-blob", blobDigest: bigV1Digest, version: 1 });
  expect(flipEntry1).toMatchObject({ version: 1 });

  // Live Preview materializes utf8-blob as binary ref with exact SHA-256.
  const previewInput = themePreviewWorkspaceInput(snap1.entries, (d) =>
    store.readBinaryFile(d),
  );
  const previewBig = previewInput.files.find((f) => f.path === "src/data/big.json");
  expect(previewBig).toEqual({
    path: "src/data/big.json",
    binary: { digest: bigV1Digest, sizeBytes: bigV1.byteLength },
  });
  expect(
    sha(
      await previewInput.loadBinary(
        (previewBig as { binary: { digest: string; sizeBytes: number } }).binary,
        "src/data/big.json",
      ),
    ),
  ).toBe(bigV1Digest);

  // Concurrent tab save during import: stale generation import is refused.
  const tabSave = await store.saveFilesBatch(
    "s4",
    "t4",
    [
      {
        path: "src/pages/index.astro",
        content: "<html>tab-edit</html>",
        expectedFileId: snap1.entries.find((e) => e.path === "src/pages/index.astro")!.id,
        expectedVersion: 1,
      },
    ],
    { expectedSourceGeneration: gen1! },
  );
  await expect(
    commitImport(
      store,
      {
        storefrontId: "s4",
        themeId: "t4",
        expectedSourceGeneration: gen1!,
        files: [{ path: "src/pages/index.astro", content: "<html>stale-import</html>" }],
      },
      "actor",
    ),
  ).rejects.toThrow(/changed/i);

  // Import #2: flip utf8-blob -> utf8 AND utf8 -> utf8-blob preserving ids & bumping versions,
  // rename old-name.json -> new-name.json, delete ephemeral.json.
  const stagedFlip = await store.stageTextBlobFile!({
    path: "src/data/flip.json",
    bytes: bigV2,
  });
  const gen2 = await commitImport(
    store,
    {
      storefrontId: "s4",
      themeId: "t4",
      expectedSourceGeneration: tabSave.sourceGeneration!,
      files: [
        { path: "src/pages/index.astro", content: "<html>v2</html>" },
        { path: "src/data/big.json", content: '{"mode":"now-inline"}' },
        { path: "src/data/flip.json", digest: stagedFlip.digest, encoding: "utf8-blob" },
        { path: "src/data/new-name.json", content: '{"r":1}' },
        { path: "public/logo.png", digest: pngDigest },
      ],
    },
    "actor",
  );
  const snap2 = (await store.getWorkspaceSnapshotWithGeneration("s4", "t4"))!;
  const bigEntry2 = snap2.entries.find((e) => e.path === "src/data/big.json")!;
  const flipEntry2 = snap2.entries.find((e) => e.path === "src/data/flip.json")!;
  expect(bigEntry2.id).toBe(bigEntry1.id);
  expect(bigEntry2.version).toBe(2);
  expect(bigEntry2).toMatchObject({ content: '{"mode":"now-inline"}' });
  expect(flipEntry2.id).toBe(flipEntry1.id);
  expect(flipEntry2.version).toBe(2);
  expect(flipEntry2).toMatchObject({ encoding: "utf8-blob", blobDigest: bigV2Digest });
  expect(snap2.entries.find((e) => e.path === "src/data/old-name.json")).toBeUndefined();
  expect(snap2.entries.find((e) => e.path === "src/data/new-name.json")).toBeDefined();
  expect(snap2.entries.find((e) => e.path === "src/data/ephemeral.json")).toBeUndefined();

  // Import #3: delete-then-recreate ephemeral.json (fresh active row).
  const gen3 = await commitImport(
    store,
    {
      storefrontId: "s4",
      themeId: "t4",
      expectedSourceGeneration: gen2!,
      files: [
        { path: "src/pages/index.astro", content: "<html>v3</html>" },
        { path: "src/data/ephemeral.json", content: '{"e":2}' },
        { path: "src/data/flip.json", digest: stagedFlip.digest, encoding: "utf8-blob" },
        { path: "public/logo.png", digest: pngDigest },
      ],
    },
    "actor",
  );
  const snap3 = (await store.getWorkspaceSnapshotWithGeneration("s4", "t4"))!;
  const ephEntry3 = snap3.entries.find((e) => e.path === "src/data/ephemeral.json")!;
  expect(ephEntry3.id).not.toBe(ephEntry1.id);
  expect(ephEntry3.version).toBe(1);

  // Build snapshot normalization & inputHash include textBlobFiles; missing R2 blob fails publish check.
  const { revisions } = await history.listRevisions("s4", "t4");
  const revV1 = revisions[revisions.length - 1]!;
  const matV1 = (await history.materializeRevision("s4", "t4", revV1.id))!;
  const normV1 = normalizeRevisionSnapshot(matV1.snapshot, revV1.id, {
    framework: "astro",
    astroThemes: true,
  });
  expect(normV1.textBlobFiles).toEqual([
    {
      path: "src/data/big.json",
      digest: bigV1Digest,
      sizeBytes: bigV1.byteLength,
      mimeType: "application/json",
    },
  ]);
  const hashWith = computeThemeInputHash(
    {
      files: normV1.files,
      binaryFiles: normV1.binaryFiles,
      textBlobFiles: normV1.textBlobFiles,
      entry: normV1.entry,
      framework: "astro",
    },
    { id: "c", version: "1" },
  );
  const hashWithout = computeThemeInputHash(
    {
      files: normV1.files,
      binaryFiles: normV1.binaryFiles,
      entry: normV1.entry,
      framework: "astro",
    },
    { id: "c", version: "1" },
  );
  expect(hashWith).not.toBe(hashWithout);

  // Publish check passes when R2 has blob, and refuses when missing or placed under public/.
  await expect(
    assertPublishPublicFiles(
      {
        getRevision: async () => matV1,
        readBlob: (d) => store.readBinaryFile(d),
        hasBlob: async (d) => (await store.missingBinaryDigests([d])).length === 0,
      },
      revV1.id,
    ),
  ).resolves.toBeUndefined();
  expect(
    await findMissingRevisionTextBlobs(
      {
        getRevision: async () => matV1,
        readBlob: (d) => store.readBinaryFile(d),
        hasBlob: async () => false,
      },
      revV1.id,
    ),
  ).toEqual([expect.stringContaining("src/data/big.json")]);
  await expect(
    assertPublishPublicFiles(
      {
        getRevision: async () => ({
          ...matV1,
          sourceManifest: undefined,
          snapshot: [
            ...matV1.snapshot,
            {
              path: "public/bad.json",
              encoding: "utf8-blob",
              blobDigest: bigV1Digest,
              sizeBytes: bigV1.byteLength,
              mimeType: "application/json",
              isEntry: false,
            },
          ],
        }),
        readBlob: (d) => store.readBinaryFile(d),
      },
      revV1.id,
    ),
  ).rejects.toThrow(/public\/bad\.json/);

  // Rollback back to revision 1 restores utf8, utf8-blob, and binary with exact SHA-256.
  bindings.MORPH_THEME_TEXT_BLOB_WRITES = "0";
  try {
    await history.rollbackToRevision("s4", "t4", revV1.revisionNumber, {
      expectedSourceGeneration: gen3!,
    });
    const rolled = (await store.getWorkspaceSnapshotWithGeneration("s4", "t4"))!;
    const rolledBig = rolled.entries.find((e) => e.path === "src/data/big.json")!;
    expect(rolledBig).toMatchObject({ encoding: "utf8-blob", blobDigest: bigV1Digest });
    expect(sha(await store.readBinaryFile(bigV1Digest))).toBe(bigV1Digest);
    expect(rolled.entries.find((e) => e.path === "src/data/flip.json")).toMatchObject({
      content: '{"mode":"inline"}',
    });
    expect(rolled.entries.find((e) => e.path === "public/logo.png")).toMatchObject({
      encoding: "binary",
      blobDigest: pngDigest,
    });
  } finally {
    bindings.MORPH_THEME_TEXT_BLOB_WRITES = "1";
  }
}, 90000);

it("covers skipExistenceCheck HEAD elimination, duplicate replay, OCC conflict, missing R2 blob, and atomic rollback on mid-batch failure", async () => {
  const { d1ThemeSourceStore: store, d1ThemeRevisionStore: history } =
    await import("./storage/d1-theme-storage");
  const sha = (bytes: Uint8Array | string) =>
    createHash("sha256").update(bytes).digest("hex");

  await db.d1
    .prepare(
      "INSERT INTO storefronts (id,sales_channel_id,name,status,created_at,updated_at) VALUES ('s5','ch5','Store','active','now','now')",
    )
    .run();
  await db.d1
    .prepare(
      "INSERT INTO storefront_themes (id,storefront_id,name,status,source_generation,framework,created_at,updated_at) VALUES ('t5','s5','Theme','draft',1,'astro','now','now')",
    )
    .run();

  const enc = new TextEncoder();
  const payloadA = enc.encode(JSON.stringify({ a: "x".repeat(1_100_000) }));
  const payloadB = enc.encode(JSON.stringify({ b: "y".repeat(1_100_000) }));
  const digestA = sha(payloadA);
  const digestB = sha(payloadB);

  // 1. Interrupted upload resume: stage A with skipExistenceCheck=true (0 HEAD calls!), leave B unstaged.
  resetR2Counts();
  const stagedA = await store.stageTextBlobFile!({
    path: "src/data/a.json",
    bytes: payloadA,
    skipExistenceCheck: true,
  });
  expect(stagedA.stored).toBe(true);
  expect(stagedA.digest).toBe(digestA);
  expect(r2Counts.head).toBe(0);

  // Re-staging identical bytes with skipExistenceCheck=true returns stored=false (verified idempotent) with 0 HEADs.
  const restagedA = await store.stageTextBlobFile!({
    path: "src/data/a.json",
    bytes: payloadA,
    skipExistenceCheck: true,
  });
  expect(restagedA.stored).toBe(false);
  expect(r2Counts.head).toBe(0);

  // Resumable check reports only B missing and proves the R2 HEAD spy is active.
  expect(await store.missingBinaryDigests([digestA, digestB])).toEqual([
    digestB,
  ]);
  expect(r2Counts.head).toBe(2);

    // 2. Atomic mid-batch failure recovery: missing B leaves generation & rows unchanged.
    await expect(
      commitImport(
        store,
        {
          storefrontId: "s5",
          themeId: "t5",
          expectedSourceGeneration: 1,
          files: [
            { path: "package.json", content: '{"name":"s5"}' },
            { path: "astro.config.mjs", content: "export default {};" },
            { path: "src/pages/index.astro", content: "<h1>v1</h1>" },
            { path: "src/data/a.json", digest: digestA, encoding: "utf8-blob" },
            { path: "src/data/b.json", digest: digestB, encoding: "utf8-blob" },
          ],
        },
        "actor",
      ),
    ).rejects.toThrow();
    expect(await store.getSourceGeneration("s5", "t5")).toBe(1);
    expect(
      (await store.getWorkspaceSnapshotWithGeneration("s5", "t5"))?.entries,
    ).toHaveLength(0);
    expect((await history.listRevisions("s5", "t5")).revisions).toHaveLength(0);

    // 3. Stage B, commit v1, then verify duplicate submission race settles 1 fulfilled / 1 rejected + sequential replay rejected.
    await store.stageTextBlobFile!({
      path: "src/data/b.json",
      bytes: payloadB,
      skipExistenceCheck: true,
    });
    const importV1 = {
      storefrontId: "s5",
      themeId: "t5",
      expectedSourceGeneration: 1,
      files: [
        { path: "package.json", content: '{"name":"s5"}' },
        { path: "astro.config.mjs", content: "export default {};" },
        { path: "src/pages/index.astro", content: "<h1>v1</h1>" },
        { path: "src/data/a.json", digest: digestA, encoding: "utf8-blob" as const },
        { path: "src/data/b.json", digest: digestB, encoding: "utf8-blob" as const },
      ],
    };
    const race = await Promise.allSettled([
      commitImport(store, importV1, "actor"),
      commitImport(store, importV1, "actor"),
    ]);
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(race.filter((r) => r.status === "rejected")).toHaveLength(1);
    await expect(commitImport(store, importV1, "actor")).rejects.toThrow();

    // 4. Chunked UTF-8 validation rejects invalid UTF-8 and NUL bytes inside stageTextBlobFile.
    await expect(
      store.stageTextBlobFile!({
        path: "src/data/nul.json",
        bytes: enc.encode('{"bad":"\0"}'),
        skipExistenceCheck: true,
      }),
    ).rejects.toThrow(/without null bytes/i);
    await expect(
      store.stageTextBlobFile!({
        path: "src/data/badutf8.json",
        bytes: new Uint8Array([0xff, 0xfe]),
        skipExistenceCheck: true,
      }),
    ).rejects.toThrow(/UTF-8/i);

    // 5. Missing R2 blob at publish check refuses cleanly (simulating lost R2 object on rev 1).
    const { revisions } = await history.listRevisions("s5", "t5");
    const rev1 = revisions[0]!;
    const matRev1 = (await history.materializeRevision("s5", "t5", rev1.id))!;
    await db.r2!.delete(`theme-source/${digestB}`);
    await expect(
      assertPublishPublicFiles(
        {
          getRevision: async () => matRev1,
          readBlob: (d) => store.readBinaryFile(d),
          hasBlob: async (d) =>
            (await store.missingBinaryDigests([d])).length === 0,
        },
        rev1.id,
      ),
    ).rejects.toThrow(/PUBLISH_TEXT_BLOB_MISSING.*src\/data\/b\.json/s);

    // Restore blob and verify publish check + rollback round-trip both pass with exact SHA-256.
    await store.stageTextBlobFile!({
      path: "src/data/b.json",
      bytes: payloadB,
      skipExistenceCheck: true,
    });
    await expect(
      assertPublishPublicFiles(
        {
          getRevision: async () => matRev1,
          readBlob: (d) => store.readBinaryFile(d),
          hasBlob: async (d) =>
            (await store.missingBinaryDigests([d])).length === 0,
        },
        rev1.id,
      ),
    ).resolves.toBeUndefined();
    const gen2 = await commitImport(
      store,
      {
        storefrontId: "s5",
        themeId: "t5",
        expectedSourceGeneration: 2,
        files: [
          { path: "package.json", content: '{"name":"s5"}' },
          { path: "astro.config.mjs", content: "export default {};" },
          { path: "src/pages/index.astro", content: "<h1>v2</h1>" },
        ],
      },
      "actor",
    );
    await history.rollbackToRevision("s5", "t5", rev1.revisionNumber, {
      expectedSourceGeneration: gen2!,
    });
    const restored = await store.getWorkspaceSnapshotWithGeneration("s5", "t5");
    expect(restored?.entries.find((e) => e.path === "src/data/a.json")).toMatchObject({
      encoding: "utf8-blob",
      blobDigest: digestA,
    });
    expect(sha(await store.readBinaryFile(digestB))).toBe(digestB);
}, 90000);

it("supports server-verified staged batch receipts with SHA-256 deduplication, zero commit-time R2 blob I/O, and fail-closed scope/actor/expiry checks", async () => {
  const { randomUUID } = await import("node:crypto");
  const { d1ThemeSourceStore: store, d1ThemeRevisionStore: history } =
    await import("./storage/d1-theme-storage");
  const sha = (bytes: Uint8Array | string) =>
    createHash("sha256").update(bytes).digest("hex");

  await db.d1
    .prepare(
      "INSERT INTO storefronts (id,sales_channel_id,name,status,created_at,updated_at) VALUES ('s6','ch6','Store','active','now','now')",
    )
    .run();
  await db.d1
    .prepare(
      "INSERT INTO storefront_themes (id,storefront_id,name,status,source_generation,framework,created_at,updated_at) VALUES ('t6','s6','Theme','draft',1,'astro','now','now')",
    )
    .run();

  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const bigJson = new TextEncoder().encode(
    JSON.stringify({ payload: "k".repeat(1_100_000) }),
  );
  const indexContent = "<html><body>Staged v1</body></html>";
  const indexDigest = sha(indexContent);
  const bigDigest = sha(bigJson);
  const pngDigest = sha(pngBytes);

  // Never trusts a forged client digest during staging.
  await expect(
    store.stageImportBatch!({
      storefrontId: "s6",
      themeId: "t6",
      sessionId: randomUUID(),
      batchId: "bad-0",
      createdBy: "actor-a",
      items: [{ kind: "utf8-blob", path: "src/data/forged.json", digest: "f".repeat(64) }],
    }),
  ).rejects.toThrow(/TEXT_BLOB_NOT_STAGED/);

  const sessionId = randomUUID();
  const b0 = await store.stageImportBatch!({
    storefrontId: "s6",
    themeId: "t6",
    sessionId,
    batchId: "b-0",
    createdBy: "actor-a",
    items: [
      { kind: "utf8", path: "package.json", content: '{"name":"s6","type":"module"}' },
      { kind: "utf8", path: "astro.config.mjs", content: "export default { /* s6 */ };\n" },
      { kind: "utf8", path: "src/pages/index.astro", content: indexContent },
    ],
  });
  const b1 = await store.stageImportBatch!({
    storefrontId: "s6",
    themeId: "t6",
    sessionId,
    batchId: "b-1",
    createdBy: "actor-a",
    items: [
      { kind: "utf8-blob", path: "src/data/big.json", bytes: bigJson },
      { kind: "binary", path: "public/logo.png", bytes: pngBytes },
    ],
  });
  expect(b0.uploadedBlobs).toBe(3);
  expect(b0.deduplicatedFiles).toBe(0);
  // pngBytes was already stored by an earlier test in the shared R2 bucket,
  // verifying idempotent conditional-PUT deduplication on identical bytes.
  expect(b1.uploadedBlobs).toBe(1);
  expect(b1.deduplicatedFiles).toBe(1);

  // Missing receipt fails closed (interrupted staging cannot commit partially).
  await expect(
    store.commitStagedImportSession!({
      storefrontId: "s6",
      themeId: "t6",
      sessionId,
      batchIds: ["b-0", "b-missing"],
      expectedSourceGeneration: 1,
      createdBy: "actor-a",
    }),
  ).rejects.toThrow(/IMPORT_RECEIPT_MISSING/);

  // Wrong actor / expired receipt fails closed.
  await expect(
    store.commitStagedImportSession!({
      storefrontId: "s6",
      themeId: "t6",
      sessionId,
      batchIds: ["b-0", "b-1"],
      expectedSourceGeneration: 1,
      createdBy: "actor-other",
    }),
  ).rejects.toThrow(/IMPORT_RECEIPT_MISMATCH/);
  await expect(
    store.commitStagedImportSession!({
      storefrontId: "s6",
      themeId: "t6",
      sessionId,
      batchIds: ["b-0", "b-1"],
      expectedSourceGeneration: 1,
      createdBy: "actor-a",
      nowMs: Date.now() + 2 * 60 * 60 * 1000,
    }),
  ).rejects.toThrow(/IMPORT_RECEIPT_EXPIRED/);

  // Receipts verified before a rollback cannot authorize later writes.
  bindings.MORPH_THEME_TEXT_BLOB_WRITES = "0";
  try {
    const scope = {storefrontId: "s6", themeId: "t6", sessionId, createdBy: "actor-a"};
    await expect(store.stageImportBatch!({
      ...scope, batchId: "paused",
      items: [{kind: "utf8-blob", path: "src/data/big.json", digest: bigDigest}],
    })).rejects.toThrow(/THEME_TEXT_BLOB_REFUSED: .*paused/);
    await expect(store.commitStagedImportSession!({
      ...scope, batchIds: ["b-0", "b-1"], expectedSourceGeneration: 1,
    })).rejects.toThrow(/THEME_TEXT_BLOB_REFUSED: .*paused/);
    expect(await store.getSourceGeneration("s6", "t6")).toBe(1);
  } finally {
    bindings.MORPH_THEME_TEXT_BLOB_WRITES = "1";
  }

  // Valid commit succeeds and verifies zero per-file R2 writes/reads during commit.
  resetR2Counts();
  const committed1 = await store.commitStagedImportSession!({
    storefrontId: "s6",
    themeId: "t6",
    sessionId,
    batchIds: ["b-0", "b-1"],
    expectedSourceGeneration: 1,
    createdBy: "actor-a",
  });
  expect(committed1.sourceGeneration).toBe(2);
  expect(r2Counts.get).toBe(2); // ONLY the 2 batch receipts!
  expect(r2Counts.put).toBe(0); // ZERO R2 writes at commit!
  expect(r2Counts.head).toBe(0); // ZERO R2 HEAD calls at commit!

  // Re-import identical digests: 100% deduplicated (0 blob PUTs, 0 blob GETs!).
  const session2 = randomUUID();
  const dedupBatch = await store.stageImportBatch!({
    storefrontId: "s6",
    themeId: "t6",
    sessionId: session2,
    batchId: "b-0",
    createdBy: "actor-a",
    items: [
      { kind: "utf8", path: "package.json", content: '{"name":"s6","type":"module"}' },
      { kind: "utf8", path: "astro.config.mjs", content: "export default { /* s6 */ };\n" },
      { kind: "utf8", path: "src/pages/index.astro", digest: indexDigest },
      { kind: "utf8-blob", path: "src/data/big.json", digest: bigDigest },
      { kind: "binary", path: "public/logo.png", digest: pngDigest },
    ],
  });
  expect(dedupBatch.uploadedBlobs).toBe(0);
  expect(dedupBatch.verifiedFromR2).toBe(0);
  expect(dedupBatch.deduplicatedFiles).toBe(5);

  const committed2 = await store.commitStagedImportSession!({
    storefrontId: "s6",
    themeId: "t6",
    sessionId: session2,
    batchIds: ["b-0"],
    expectedSourceGeneration: 2,
    createdBy: "actor-a",
  });
  expect(committed2.sourceGeneration).toBe(3);

  // Stale OCC replay rejected; rollback restores rev 1 cleanly.
  await expect(
    store.commitStagedImportSession!({
      storefrontId: "s6",
      themeId: "t6",
      sessionId: session2,
      batchIds: ["b-0"],
      expectedSourceGeneration: 2,
      createdBy: "actor-a",
    }),
  ).rejects.toThrow(/CONFLICT_SOURCE_GENERATION/);

  const { revisions } = await history.listRevisions("s6", "t6");
  expect(revisions).toHaveLength(2);
  await history.rollbackToRevision("s6", "t6", revisions[1]!.revisionNumber, {
    expectedSourceGeneration: 3,
  });
  const rolled = await store.getWorkspaceSnapshotWithGeneration("s6", "t6");
  expect(rolled?.entries).toHaveLength(5);
  expect(rolled?.entries.find((e) => e.path === "src/data/big.json")).toMatchObject({
    encoding: "utf8-blob",
    blobDigest: bigDigest,
  });
}, 90000);

it("rejects tampered receipts, mismatched generations, concurrent double commits, and supports checkImportSessionStatus + oversized streamed refs", async () => {
  const { randomUUID } = await import("node:crypto");
  const { d1ThemeSourceStore: store } = await import("./storage/d1-theme-storage");

  await db.d1
    .prepare(
      "INSERT INTO storefronts (id,sales_channel_id,name,status,created_at,updated_at) VALUES ('s7','ch7','Store','active','now','now')",
    )
    .run();
  await db.d1
    .prepare(
      "INSERT INTO storefront_themes (id,storefront_id,name,status,source_generation,framework,created_at,updated_at) VALUES ('t7','s7','Theme','draft',1,'astro','now','now')",
    )
    .run();

  const sessionId = randomUUID();
  const largeText = new TextEncoder().encode(
    JSON.stringify({ huge: "q".repeat(3 * 1024 * 1024) }),
  );
  const streamedText = await store.stageTextBlobFile!({
    path: "src/data/huge.json",
    bytes: largeText,
    skipExistenceCheck: true,
  });

  const b0 = await store.stageImportBatch!({
    storefrontId: "s7",
    themeId: "t7",
    sessionId,
    batchId: "b-0",
    createdBy: "actor-a",
    expectedSourceGeneration: 1,
    items: [
      { kind: "utf8", path: "package.json", content: '{"name":"s7","type":"module"}' },
      { kind: "utf8", path: "astro.config.mjs", content: "export default { /* s7 */ };\n" },
      { kind: "utf8-blob", path: "src/data/huge.json", digest: streamedText.digest },
    ],
  });
  expect(b0.receiptDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(b0.verifiedFromR2).toBe(1);

  // Before commit: status is not-committed.
  expect(
    await store.checkImportSessionStatus!({
      storefrontId: "s7",
      themeId: "t7",
      sessionId,
      expectedSourceGeneration: 1,
    }),
  ).toEqual({ status: "not-committed", sourceGeneration: 1 });

  // Wrong pinned receipt digest fails closed.
  await expect(
    store.commitStagedImportSession!({
      storefrontId: "s7",
      themeId: "t7",
      sessionId,
      batchIds: ["b-0"],
      batchDigests: { "b-0": "0".repeat(64) },
      expectedSourceGeneration: 1,
      createdBy: "actor-a",
    }),
  ).rejects.toThrow(/IMPORT_RECEIPT_TAMPERED/);

  // Wrong expectedSourceGeneration fails closed against receipt's generation.
  await expect(
    store.commitStagedImportSession!({
      storefrontId: "s7",
      themeId: "t7",
      sessionId,
      batchIds: ["b-0"],
      batchDigests: { "b-0": b0.receiptDigest },
      expectedSourceGeneration: 99,
      createdBy: "actor-a",
    }),
  ).rejects.toThrow(/IMPORT_RECEIPT_MISMATCH/);

  // Tamper R2 receipt content directly while keeping key -> IMPORT_RECEIPT_TAMPERED.
  const rawReceipt = await db.r2!.get(b0.receiptKey);
  const parsedReceipt = JSON.parse(await rawReceipt!.text());
  parsedReceipt.entries[0].content = '{"name":"evil","type":"module"}';
  await db.r2!.put(b0.receiptKey, JSON.stringify(parsedReceipt), {
    customMetadata: rawReceipt!.customMetadata,
  });
  await expect(
    store.commitStagedImportSession!({
      storefrontId: "s7",
      themeId: "t7",
      sessionId,
      batchIds: ["b-0"],
      batchDigests: { "b-0": b0.receiptDigest },
      expectedSourceGeneration: 1,
      createdBy: "actor-a",
    }),
  ).rejects.toThrow(/IMPORT_RECEIPT_TAMPERED/);

  // Re-stage clean receipt, then race two concurrent commits: 1 fulfilled, 1 rejected.
  const cleanB0 = await store.stageImportBatch!({
    storefrontId: "s7",
    themeId: "t7",
    sessionId,
    batchId: "b-0",
    createdBy: "actor-a",
    expectedSourceGeneration: 1,
    items: [
      { kind: "utf8", path: "package.json", content: '{"name":"s7","type":"module"}' },
      { kind: "utf8", path: "astro.config.mjs", content: "export default { /* s7 */ };\n" },
      { kind: "utf8-blob", path: "src/data/huge.json", digest: streamedText.digest },
    ],
  });
  const race = await Promise.allSettled([
    store.commitStagedImportSession!({
      storefrontId: "s7",
      themeId: "t7",
      sessionId,
      batchIds: ["b-0"],
      batchDigests: { "b-0": cleanB0.receiptDigest },
      expectedSourceGeneration: 1,
      createdBy: "actor-a",
    }),
    store.commitStagedImportSession!({
      storefrontId: "s7",
      themeId: "t7",
      sessionId,
      batchIds: ["b-0"],
      batchDigests: { "b-0": cleanB0.receiptDigest },
      expectedSourceGeneration: 1,
      createdBy: "actor-a",
    }),
  ]);
  expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(race.filter((r) => r.status === "rejected")).toHaveLength(1);

  // After commit: status is committed; a different session at gen 1 reports superseded.
  expect(
    await store.checkImportSessionStatus!({
      storefrontId: "s7",
      themeId: "t7",
      sessionId,
      expectedSourceGeneration: 1,
    }),
  ).toMatchObject({ status: "committed", sourceGeneration: 2, revisionNumber: 1 });
  expect(
    await store.checkImportSessionStatus!({
      storefrontId: "s7",
      themeId: "t7",
      sessionId: randomUUID(),
      expectedSourceGeneration: 1,
    }),
  ).toEqual({ status: "superseded", sourceGeneration: 2 });
}, 90000);

it("preserves only Pages configuration as inline public text from staged import through publish checks", async ({ onTestFinished }) => {
  delete bindings.MORPH_THEME_TEXT_BLOB_WRITES;
  onTestFinished(() => {
    bindings.MORPH_THEME_TEXT_BLOB_WRITES = "1";
  });
  const { randomUUID } = await import("node:crypto");
  const { d1ThemeSourceStore: store, d1ThemeRevisionStore: history } =
    await import("./storage/d1-theme-storage");
  await db.d1
    .prepare(
      "INSERT INTO storefronts (id,sales_channel_id,name,status,created_at,updated_at) VALUES ('pages-store','pages-channel','Store','active','now','now')",
    )
    .run();
  await db.d1
    .prepare(
      "INSERT INTO storefront_themes (id,storefront_id,name,status,source_generation,framework,created_at,updated_at) VALUES ('pages-theme','pages-store','Theme','draft',1,'astro','now','now')",
    )
    .run();
  const scope = {
    storefrontId: "pages-store",
    themeId: "pages-theme",
    createdBy: "actor",
    sessionId: randomUUID(),
  };
  const configs = [
    { path: "public/_headers", content: "/*\n  X-Test: test\n" },
    { path: "public/_redirects", content: "/old /new 301\n" },
    {
      path: "public/_routes.json",
      content: '{"version":1,"include":["/*"],"exclude":[]}',
    },
  ];
  for (const path of [
    "public/_headers.svg",
    "public/nested/_headers",
    "public/_worker.js",
  ]) {
    await expect(
      store.stageImportBatch!({
        ...scope,
        batchId: "bad",
        items: [{ kind: "utf8", path, content: "invalid" }],
      }),
    ).rejects.toThrow(/INVALID_INPUT/);
  }
  await store.stageImportBatch!({
    ...scope,
    batchId: "config",
    items: [
      ...configs,
      { path: "astro.config.mjs", content: "export default {};" },
      { path: "package.json", content: '{"name":"pages","type":"module"}' },
      { path: "src/pages/index.astro", content: "<p>Pages</p>" },
    ].map((file) => ({ kind: "utf8" as const, ...file })),
  });
  await store.commitStagedImportSession!({
    ...scope,
    batchIds: ["config"],
    expectedSourceGeneration: 1,
  });
  const { revisions } = await history.listRevisions("pages-store", "pages-theme");
  const rev = (await history.materializeRevision(
    "pages-store",
    "pages-theme",
    revisions[0]!.id,
  ))!;
  const result = normalizeRevisionSnapshot(rev.snapshot, rev.id, {
    framework: "astro",
    astroThemes: true,
  });
  for (const file of configs)
    expect(result.files).toContainEqual(expect.objectContaining(file));
  await expect(
    assertPublishPublicFiles(
      {
        getRevision: async () => rev,
        readBlob: (digest) => store.readBinaryFile(digest),
        hasBlob: async () => false,
      },
      rev.id,
    ),
  ).resolves.toBeUndefined();
  const again = await store.stageImportBatch!({
    ...scope,
    sessionId: randomUUID(),
    batchId: "reuse",
    items: configs.map(({ path, content }) => ({
      kind: "utf8" as const,
      path,
      digest: createHash("sha256").update(content).digest("hex"),
    })),
  });
  expect(again.deduplicatedFiles).toBe(3);
});
