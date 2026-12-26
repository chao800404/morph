// @vitest-environment node
import { afterAll, beforeAll, expect, it } from "vitest";
import JSZip from "jszip";
import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import { planImport, zipEntries } from "./source-import";
import { commitImport } from "./service/source-import";
let db: Awaited<ReturnType<typeof openMigratedD1>>;
beforeAll(async () => {
  db = await openMigratedD1("source-import", { r2: true });
}, 240000);
afterAll(async () => {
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
