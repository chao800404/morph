import assert from "node:assert/strict";
import { test } from "node:test";
import { readRunD1WithBusyRetry } from "./verify-published-artifact.mjs";

const busy = () =>
  new Error(
    "D1_ERROR: Failed to parse body as JSON, got: Error: internal error; reference = x",
  );
const noSleep = async () => {};

test("a read that meets a busy database is asked again until it answers", async () => {
  let calls = 0;
  const rows = await readRunD1WithBusyRetry(
    "SELECT 1",
    async () => {
      calls += 1;
      if (calls < 3) throw busy();
      return [{ n: 1 }];
    },
    { sleep: noSleep },
  );
  assert.deepEqual(rows, [{ n: 1 }]);
  assert.equal(calls, 3);
});

test("a read still busy after every attempt fails with the database's error", async () => {
  let calls = 0;
  await assert.rejects(
    readRunD1WithBusyRetry(
      "SELECT 1",
      async () => {
        calls += 1;
        throw busy();
      },
      { sleep: noSleep, attempts: 4 },
    ),
    /internal error/,
  );
  assert.equal(calls, 4);
});

test("any other error is not retried", async () => {
  let calls = 0;
  await assert.rejects(
    readRunD1WithBusyRetry(
      "SELECT 1",
      async () => {
        calls += 1;
        throw new Error("no such table: storefront_releases");
      },
      { sleep: noSleep },
    ),
    /no such table/,
  );
  assert.equal(calls, 1);
});

test("a statement that is not a read is never sent twice", async () => {
  for (const sql of [
    "UPDATE storefronts SET name = ?1",
    "INSERT INTO t VALUES (1)",
    "DELETE FROM t",
    "  with x as (select 1) delete from t",
  ]) {
    let calls = 0;
    await assert.rejects(
      readRunD1WithBusyRetry(
        sql,
        async () => {
          calls += 1;
          throw busy();
        },
        { sleep: noSleep },
      ),
      /internal error/,
    );
    assert.equal(calls, 1, sql);
  }
});

test("a read with leading space or a CTE is a read", async () => {
  for (const sql of ["  select 1", "WITH a AS (SELECT 1) SELECT * FROM a"]) {
    let calls = 0;
    await readRunD1WithBusyRetry(
      sql,
      async () => {
        calls += 1;
        if (calls < 2) throw busy();
        return [];
      },
      { sleep: noSleep },
    );
    assert.equal(calls, 2, sql);
  }
});

test("a fixture write waits for the run's local D1 lock and applies once", async (t) => {
  const { mkdtempSync, mkdirSync, rmSync, readdirSync } =
    await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Worker } = await import("node:worker_threads");
  const { once } = await import("node:events");
  const { writeRunD1, queryLifecycleD1, queryRunD1 } =
    await import("./verify-published-artifact.mjs");
  const persistTo = mkdtempSync(join(tmpdir(), "morph-d1-lock-"));
  const directory = join(persistTo, "v3/d1/miniflare-D1DatabaseObject");
  t.after(() => rmSync(persistTo, { recursive: true, force: true }));
  mkdirSync(directory, { recursive: true });
  await queryRunD1({ persistTo, workDir: persistTo }, "SELECT 1");
  const file = readdirSync(directory).find(
    (name) => name.endsWith(".sqlite") && name !== "metadata.sqlite",
  );
  const writer = new Worker(
    `
    const { parentPort, workerData } = require("node:worker_threads");
    const db = new (require("better-sqlite3"))(workerData);
    db.exec("CREATE TABLE counter (id TEXT PRIMARY KEY, n INTEGER); INSERT INTO counter VALUES ('draft', 0); BEGIN IMMEDIATE");
    parentPort.postMessage("locked");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, 350);
  `,
    { eval: true, workerData: join(directory, file) },
  );
  t.after(() => writer.terminate());
  await once(writer, "message");
  const options = { persistTo, workDir: persistTo };
  const sql = "UPDATE counter SET n=n+1 WHERE id=?1 AND n=?2";
  assert.equal(await writeRunD1(options, sql, "draft", 0), 1);
  assert.equal(await writeRunD1(options, sql, "draft", 0), 0);
  assert.deepEqual(queryLifecycleD1(persistTo, "SELECT n FROM counter"), [
    { n: 1 },
  ]);
  await assert.rejects(
    writeRunD1(options, "UPDATE missing SET n=1"),
    /no such table/,
  );
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(directory, "other.sqlite"), "");
  await assert.rejects(writeRunD1(options, sql, "draft", 1), /Expected one/);
});

test("local artifact GET tolerates a transient workerd lock without retrying missing files or other failures", async () => {
  const { getRunArtifact } = await import("./verify-published-artifact.mjs");
  const locked = new Error("internal error; reference = 3tgm5f1ofm2ctp3k5oa7ktjf");
  const object = { size: 13 };
  const keys = [];
  const bucket = {
    async get(key) {
      keys.push(key);
      if (keys.length === 1) throw locked;
      return object;
    },
  };
  assert.equal(await getRunArtifact(bucket, "manifest.json", noSleep), object);
  assert.deepEqual(keys, ["manifest.json", "manifest.json"]);
  let calls = 0;
  const read = (error) => getRunArtifact({
    async get() {
      calls++;
      if (error) throw error;
      return null;
    },
  }, "file.js", noSleep);
  assert.equal(await read(), null);
  assert.equal(calls, 1);
  await assert.rejects(read(new Error("denied")), /denied/);
  assert.equal(calls, 2);
  await assert.rejects(read(locked), (error) => error === locked);
  assert.equal(calls, 5);
});

test("placeholder style is judged on the statement's code, not its literals or comments", async () => {
  const { usesNumberedPlaceholders } = await import("./verify-published-artifact.mjs");
  assert.equal(usesNumberedPlaceholders("UPDATE t SET a=?1 WHERE b=?2"), true);
  assert.equal(usesNumberedPlaceholders("INSERT INTO t VALUES (?, ?)"), false);
  assert.equal(usesNumberedPlaceholders("SELECT * FROM t"), false);
  // A `?1` inside a literal, quoted name or comment is not a placeholder.
  assert.equal(usesNumberedPlaceholders("INSERT INTO t (s, n) VALUES ('?1', ?)"), false);
  assert.equal(usesNumberedPlaceholders('SELECT "?1" FROM t WHERE n=?'), false);
  assert.equal(usesNumberedPlaceholders("-- ?1\nSELECT * FROM t WHERE n=?"), false);
  assert.equal(usesNumberedPlaceholders("/* ?2 */ SELECT * FROM t WHERE n=?"), false);
  assert.equal(usesNumberedPlaceholders("SELECT '?' FROM t WHERE n=?1"), true);
  // Mixing both is refused rather than bound by a guess.
  assert.throws(
    () => usesNumberedPlaceholders("SELECT * FROM t WHERE a=?1 AND b=?"),
    /mixes numbered and positional/,
  );
});
