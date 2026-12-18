// @vitest-environment node
import { afterAll, beforeAll, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import { commitImport } from "./service/source-import";
import { MAX_IMPORT_TEXT_FILES } from "./source-import";
import { THEME_PUBLIC_LIMITS } from "./theme-public-files";

/**
 * What one import commit costs a Worker invocation, counted at the bindings.
 *
 * Cloudflare Workers Paid: 10,000 subrequests per invocation by default, and
 * R2 and D1 binding calls are subrequests
 * (https://developers.cloudflare.com/workers/platform/limits/). D1: 1,000
 * queries per invocation, a batch counts as one, 100 bound parameters per
 * statement (https://developers.cloudflare.com/d1/platform/limits/).
 *
 * The import's real case (守拙) is ~971 binaries with distinct bytes and
 * ~175 text files. This runs a scaled-down set with every binary distinct
 * (one shared digest hides the per-digest read) at two sizes, and holds the
 * cost to a per-file line: R2 calls grow by at most one per binary and two
 * per text file, D1 calls do not grow with the set, and the write is one
 * batch. The design note (handoff 2026-12-18 source-import-scale-note.md)
 * extrapolates that line to the real case and to the 5,000-file cap.
 */

type Counts = {
  r2: number;
  r2ByMethod: Record<string, number>;
  d1Queries: number;
  d1Batches: number;
  largestBatch: number;
};
const counts: Counts = {
  r2: 0,
  r2ByMethod: {},
  d1Queries: 0,
  d1Batches: 0,
  largestBatch: 0,
};
function resetCounts() {
  counts.r2 = 0;
  counts.r2ByMethod = {};
  counts.d1Queries = 0;
  counts.d1Batches = 0;
  counts.largestBatch = 0;
}

function countingR2(bucket: R2Bucket): R2Bucket {
  return new Proxy(bucket, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        counts.r2 += 1;
        counts.r2ByMethod[String(key)] =
          (counts.r2ByMethod[String(key)] ?? 0) + 1;
        return value.apply(target, args);
      };
    },
  });
}

const statementTargets = new WeakMap<object, D1PreparedStatement>();
function countingStatement(
  statement: D1PreparedStatement,
): D1PreparedStatement {
  const proxy = new Proxy(statement, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key === "bind")
        return (...args: unknown[]) =>
          countingStatement(value.apply(target, args));
      if (key === "run" || key === "all" || key === "first" || key === "raw")
        return (...args: unknown[]) => {
          counts.d1Queries += 1;
          return value.apply(target, args);
        };
      return value.bind(target);
    },
  });
  statementTargets.set(proxy, statement);
  return proxy;
}
function countingD1(database: D1Database): D1Database {
  return new Proxy(database, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key === "prepare")
        return (...args: unknown[]) =>
          countingStatement(value.apply(target, args));
      if (key === "batch")
        return (statements: D1PreparedStatement[]) => {
          counts.d1Queries += 1;
          counts.d1Batches += 1;
          counts.largestBatch = Math.max(
            counts.largestBatch,
            statements.length,
          );
          return value.call(
            target,
            statements.map((s) => statementTargets.get(s) ?? s),
          );
        };
      if (key === "exec")
        return (...args: unknown[]) => {
          counts.d1Queries += 1;
          return value.apply(target, args);
        };
      return value.bind(target);
    },
  });
}

let db: Awaited<ReturnType<typeof openMigratedD1>>;
beforeAll(async () => {
  db = await openMigratedD1("source-import-scale", { r2: true });
  const bindings = env as unknown as {
    R2_BUCKET: R2Bucket;
    DATABASE: D1Database;
  };
  bindings.R2_BUCKET = countingR2(db.r2!);
  bindings.DATABASE = countingD1(db.d1);
}, 240000);
afterAll(async () => {
  await db?.dispose();
});

async function measure(id: string, binaries: number, texts: number) {
  const { d1ThemeSourceStore: store } =
    await import("./storage/d1-theme-storage");
  await db.d1
    .prepare(
      "INSERT INTO storefronts (id,sales_channel_id,name,status,created_at,updated_at) VALUES (?1,?2,'Store','active','now','now')",
    )
    .bind("s" + id, "channel" + id)
    .run();
  await db.d1
    .prepare(
      "INSERT INTO storefront_themes (id,storefront_id,name,status,source_generation,framework,created_at,updated_at) VALUES (?1,?2,'Theme','draft',1,'astro','now','now')",
    )
    .bind("t" + id, "s" + id)
    .run();
  // An earlier workspace the import replaces: a text file and a binary.
  const old = await store.stageBinaryFile({
    path: "public/old.txt",
    bytes: new TextEncoder().encode("old " + id),
  });
  await store.saveFilesBatch(
    "s" + id,
    "t" + id,
    [{ path: "old.ts", content: "old", expectMissing: true }],
    {
      expectedSourceGeneration: 1,
      createRevision: true,
      binaryFiles: [
        { path: "public/old.txt", digest: old.digest, expectMissing: true },
      ],
    },
  );
  // Staging is one request per file, each its own invocation; not counted.
  const files: Array<
    { path: string; content: string } | { path: string; digest: string }
  > = [];
  for (let i = 0; i < binaries; i += 1) {
    const path = "public/asset-" + i + ".txt";
    const { digest } = await store.stageBinaryFile({
      path,
      bytes: new TextEncoder().encode(id + " distinct bytes " + i),
      sourceImport: true,
    });
    files.push({ path, digest });
  }
  for (let i = 0; i < texts; i += 1)
    files.push({
      path: "src/components/c" + i + ".ts",
      content: "export const c" + i + " = " + JSON.stringify(id + i) + ";",
    });
  files.push({ path: "astro.config.mjs", content: "export default {};" });
  resetCounts();
  await commitImport(
    store,
    {
      storefrontId: "s" + id,
      themeId: "t" + id,
      expectedSourceGeneration: 2,
      files,
    },
    "actor",
  );
  const measured = { ...counts, r2ByMethod: { ...counts.r2ByMethod } };
  const snapshot = await store.getWorkspaceSnapshotWithGeneration(
    "s" + id,
    "t" + id,
  );
  expect(snapshot?.sourceGeneration).toBe(3);
  expect(snapshot?.entries).toHaveLength(binaries + texts + 1);
  return measured;
}

it("keeps one import commit's binding calls on a per-file line far under the Worker limits", async () => {
  const small = await measure("a", 60, 15);
  const large = await measure("b", 120, 30);
  console.info("source import commit cost", JSON.stringify({ small, large }));
  // D1 calls do not grow with the set (a batch is one query), and there are
  // few of them: far under 1,000 queries per invocation.
  expect(large.d1Queries).toBe(small.d1Queries);
  expect(large.d1Queries).toBeLessThanOrEqual(10);
  expect(large.d1Batches).toBeLessThanOrEqual(2);
  // R2: one read per distinct binary (the commit's verified read) and one
  // put per new text blob, plus a read when that put finds the blob already
  // stored (a digest another Theme or revision holds): the third run's
  // astro.config.mjs does. Nothing else.
  for (const [run, b, t] of [
    [small, 60, 15],
    [large, 120, 30],
  ] as const) {
    expect(run.r2ByMethod.get ?? 0).toBeLessThanOrEqual(b + (t + 1));
    expect(run.r2ByMethod.put ?? 0).toBeLessThanOrEqual(t + 1);
    expect(run.r2).toBeLessThanOrEqual(b + 2 * (t + 1));
    // The write batch: about two statements a file, guard and mutation.
    expect(run.largestBatch).toBeLessThanOrEqual(2 * (b + t + 1) + 20);
  }
  // Extrapolated with that line: the real case (~971 binaries, ~176 text)
  // and the worst the import's caps allow (5,000 files, at most
  // MAX_IMPORT_TEXT_FILES of them text) stay under the 10,000 subrequests a
  // Paid invocation gets by default.
  const subrequests = (b: number, t: number) => b + 2 * t + large.d1Queries;
  expect(subrequests(971, 176)).toBeLessThan(2_000);
  expect(
    subrequests(
      THEME_PUBLIC_LIMITS.maxFiles - MAX_IMPORT_TEXT_FILES,
      MAX_IMPORT_TEXT_FILES,
    ),
  ).toBeLessThan(10_000);
}, 240000);
