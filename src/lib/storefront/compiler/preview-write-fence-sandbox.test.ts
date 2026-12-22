// @vitest-environment node
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  readdirSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
  openSync,
  fstatSync,
  closeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
} from "vitest";
import {
  fenceLedgerRouteGate,
  fenceLedgerStaleServer,
  fencedWriteScriptSource,
  PREVIEW_FENCE_INLINE_EXEC_MAX_BYTES,
  runFencedWriteInSandbox,
  type FenceSandbox,
  type FencedWriteRequest,
  type FencedWriteResult,
} from "./preview-write-fence-sandbox";

/**
 * The container script, run by a real `node` against a temporary directory:
 * the same source the preview container receives, only with its ledger and
 * lock moved out of `/tmp`.
 */
let dir: string;
let root: string;
let scriptSource: string;
let ledger: string;
let counter = 0;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "morph-fence-"));
  root = path.join(dir, "workspace");
  ledger = path.join(dir, "fences.json");
  spawnSync("mkdir", ["-p", path.join(root, "src")]);
  scriptSource = fencedWriteScriptSource({
    ledger,
    lock: path.join(dir, "fences.lock"),
  });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A script and a request of their own, as each production request gets. */
function prepare(request: FencedWriteRequest): string[] {
  const id = counter++;
  const script = path.join(dir, `fence-${id}.cjs`);
  const file = path.join(dir, `request-${id}.json`);
  writeFileSync(script, scriptSource);
  writeFileSync(file, JSON.stringify(request));
  return [script, file];
}

function run(request: FencedWriteRequest): FencedWriteResult {
  const result = spawnSync("node", prepare(request), {
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout);
}

function runAsync(request: FencedWriteRequest): Promise<FencedWriteResult> {
  const args = prepare(request);
  return new Promise((resolve, reject) => {
    const child = spawn("node", args);
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("close", (code) =>
      code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)),
    );
  });
}

const HERO = "src/Hero.tsx";
const readLedger = () =>
  JSON.parse(readFileSync(ledger, "utf8")) as {
    files: Record<string, number>;
    readAt: Record<string, number>;
    generation: number;
  };
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

describe("the container's fenced write", () => {
  it("writes, and records the version written", () => {
    expect(
      run({
        op: "write",
        root,
        files: [{ path: HERO, content: "hero v3", fence: 3 }],
        marker: { path: path.join(root, ".marker"), content: "dirty:x" },
      }),
    ).toEqual({ refused: [], changed: [HERO], unchanged: [] });
    expect(read(HERO)).toBe("hero v3");
    expect(read(".marker")).toBe("dirty:x");
    expect(readLedger().files).toEqual({ [HERO]: 3 });
  });

  it("refuses a write older than one already made, and leaves the file", () => {
    run({
      op: "write",
      root,
      files: [{ path: HERO, content: "hero v4 by A", fence: 4 }],
    });
    expect(
      run({
        op: "write",
        root,
        files: [{ path: HERO, content: "hero v3 edited by B", fence: 3 }],
      }),
    ).toEqual({ refused: [HERO], changed: [], unchanged: [] });
    expect(read(HERO)).toBe("hero v4 by A");
  });

  it("will not write outside its root", () => {
    expect(() =>
      run({
        op: "write",
        root,
        files: [{ path: "../escaped.txt", content: "x", fence: 1 }],
      }),
    ).toThrow(/PREVIEW_FENCE_PATH_ESCAPE/);
  });

  /**
   * The preview's Vite may be compiling the file this write replaces (CI run
   * 47825403903: a route read cut at byte 277 of 304 failed its hot import
   * and reloaded the frame). A rename leaves a reader the old file or the
   * new one; the replaced file is a new inode, where a write in place keeps
   * the inode and is read while it is being rewritten.
   */
  it("replaces a Theme file by one rename, keeping its mode and leaving nothing behind", () => {
    const target = path.join(root, HERO);
    writeFileSync(target, "hero v1");
    chmodSync(target, 0o640);
    const before = statSync(target);

    run({
      op: "write",
      root,
      files: [{ path: HERO, content: "hero v2, longer", fence: 2 }],
    });

    const after = statSync(target);
    expect(read(HERO)).toBe("hero v2, longer");
    expect(after.ino).not.toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o640);
    expect(readdirSync(path.join(root, "src"))).toEqual(["Hero.tsx"]);
  });

  it("creates the temporary file with the mode of the file it replaces, never broader", () => {
    const target = path.join(root, HERO);
    writeFileSync(target, "hero v1");
    chmodSync(target, 0o600);
    // Records each temporary file's mode the moment its write returns,
    // before the script could chmod it.
    const log = path.join(dir, "created-modes.log");
    const preload = path.join(dir, "record-created-modes.cjs");
    writeFileSync(
      preload,
      `const fs = require("node:fs");
const write = fs.writeFileSync;
fs.writeFileSync = function (file, ...rest) {
  const result = write.call(this, file, ...rest);
  if (String(file).endsWith(".morph-write~")) {
    fs.appendFileSync(${JSON.stringify(log)}, require("node:path").basename(String(file)) + " " + (fs.statSync(file).mode & 0o777).toString(8) + "\\n");
  }
  return result;
};
`,
    );

    const result = spawnSync(
      "node",
      [
        "--require",
        preload,
        ...prepare({
          op: "write",
          root,
          files: [{ path: HERO, content: "hero v2, private", fence: 2 }],
        }),
      ],
      { encoding: "utf8" },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(read(HERO)).toBe("hero v2, private");
    const heroTemps = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.startsWith(".Hero.tsx."));
    expect(heroTemps.map((line) => line.split(" ")[1])).toEqual(["600"]);
    expect(statSync(target).mode & 0o777).toBe(0o600);
  });

  it("replaces a file whose name is as long as a filesystem allows", () => {
    // 255 bytes, the one-name limit of ext4 and overlayfs, and within the
    // Theme path schema's 255 characters.
    const name = `${"a".repeat(251)}.tsx`;
    writeFileSync(path.join(root, name), "first");

    run({
      op: "write",
      root,
      files: [{ path: name, content: "second", fence: 1 }],
    });

    expect(read(name)).toBe("second");
  });

  it("ends on the newest version however concurrent writes interleave", async () => {
    // Ten processes race to write versions 1..10 in shuffled order. Whatever
    // order they take the lock in, a lower version can never land after a
    // higher one, so the file ends as version 10.
    const versions = [7, 2, 10, 4, 9, 1, 6, 3, 8, 5];
    const results = await Promise.all(
      versions.map((version) =>
        runAsync({
          op: "write",
          root,
          files: [{ path: HERO, content: `hero v${version}`, fence: version }],
        }),
      ),
    );
    expect(read(HERO)).toBe("hero v10");
    expect(readLedger().files).toEqual({ [HERO]: 10 });
    // Every write either went through or was refused; none half-happened.
    for (const result of results) {
      expect(result.changed.length + result.refused.length).toBe(1);
    }
  });
});

/**
 * A start, as the preview server sends it: files staged beside the
 * workspace, then one request that judges and applies them under the lock.
 */
describe("the container's fenced start", () => {
  const MARKER = () => path.join(root, ".morph-preview-workspace");
  const MANIFEST = () => path.join(root, ".morph-preview-manifest.json");
  let stagings = 0;

  function stage(files: Record<string, string>): string {
    const staging = path.join(dir, `staging-${stagings++}`);
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(staging, file)), { recursive: true });
      writeFileSync(path.join(staging, file), content);
    }
    return staging;
  }

  function startRequest(
    files: Record<string, string>,
    versions: Record<string, number>,
    options: { prune?: string[]; expected?: string | null } = {},
  ): FencedWriteRequest {
    return {
      op: "start",
      root,
      staging: stage(files),
      files: Object.keys(files),
      prune: options.prune ?? [],
      versions,
      marker: {
        path: MARKER(),
        dirty: "dirty:start",
        expected: options.expected ?? null,
      },
      commit: {
        marker: "fingerprint-new",
        manifest: { path: MANIFEST(), content: "manifest-new" },
      },
    };
  }

  it("lays out its files, removes what the plan dropped, records and commits", () => {
    writeFileSync(path.join(root, "src/Old.tsx"), "old");
    const request = startRequest(
      { [HERO]: "hero v2", "src/Other.tsx": "other v1" },
      { [HERO]: 2, "src/Other.tsx": 1 },
      { prune: ["src/Old.tsx"] },
    );

    expect(run(request)).toEqual({
      refused: [],
      changed: [HERO, "src/Other.tsx"],
      unchanged: [],
      committed: true,
    });
    expect(read(HERO)).toBe("hero v2");
    expect(existsSync(path.join(root, "src/Old.tsx"))).toBe(false);
    expect(readLedger().files).toEqual({
      [HERO]: 2,
      "src/Other.tsx": 1,
    });
    expect(read(".morph-preview-workspace")).toBe("fingerprint-new");
    expect(read(".morph-preview-manifest.json")).toBe("manifest-new");
    expect(existsSync((request as { staging: string }).staging)).toBe(false);
  });

  it("replaces an inline file by one rename, leaving nothing behind", () => {
    const target = path.join(root, HERO);
    writeFileSync(target, "hero v1");
    const before = statSync(target);

    const result = run({
      op: "start",
      root,
      staging: null,
      files: [],
      inlineFiles: [{ path: HERO, content: "hero v2, inline" }],
      prune: [],
      versions: { [HERO]: 2 },
      marker: { path: MARKER(), dirty: "dirty:start", expected: null },
      commit: {
        marker: "fingerprint-new",
        manifest: { path: MANIFEST(), content: "manifest-new" },
      },
    } as unknown as FencedWriteRequest);

    expect(result.changed).toEqual([HERO]);
    expect(read(HERO)).toBe("hero v2, inline");
    expect(statSync(target).ino).not.toBe(before.ino);
    expect(readdirSync(path.join(root, "src"))).toEqual(["Hero.tsx"]);
  });

  it("is refused whole when a newer sync has already landed, and changes nothing", () => {
    // The newer save's sync completed first; the start was read before it.
    run({
      op: "write",
      root,
      files: [{ path: HERO, content: "hero v4 saved", fence: 4 }],
      marker: { path: MARKER(), content: "dirty:sync" },
    });
    writeFileSync(path.join(root, "src/Keep.tsx"), "keep");
    const request = startRequest(
      { [HERO]: "hero v3", "src/Other.tsx": "other v1" },
      { [HERO]: 3, "src/Other.tsx": 1 },
      { prune: ["src/Keep.tsx"] },
    );

    expect(run(request)).toEqual({
      refused: [HERO],
      changed: [],
      unchanged: [],
      committed: false,
    });
    expect(read(HERO)).toBe("hero v4 saved");
    // Refused whole: not one of its files, and nothing pruned.
    expect(existsSync(path.join(root, "src/Other.tsx"))).toBe(false);
    expect(read("src/Keep.tsx")).toBe("keep");
    expect(read(".morph-preview-workspace")).toBe("dirty:sync");
    expect(readLedger().files).toEqual({ [HERO]: 4 });
    expect(existsSync((request as { staging: string }).staging)).toBe(false);
  });

  it("applies but does not vouch for a workspace another writer marked since it read", () => {
    writeFileSync(MARKER(), "dirty:sync-after-read");
    const request = startRequest(
      { [HERO]: "hero v2" },
      { [HERO]: 2 },
      { expected: "fingerprint-old" },
    );

    expect(run(request).committed).toBe(false);
    expect(read(HERO)).toBe("hero v2");
    expect(read(".morph-preview-workspace")).toBe("dirty:start");
    expect(existsSync(MANIFEST())).toBe(false);
  });

  type StartRequest = Extract<FencedWriteRequest, { op: "start" }>;
  /** A start that applies only to the disk it read (a route delta). */
  const requiringMarker = (request: FencedWriteRequest): StartRequest => {
    const start = request as StartRequest;
    return { ...start, marker: { ...start.marker, requireExpected: true } };
  };
  /** The ledger with what it vouches for, beside the versions. */
  const readVouched = () =>
    JSON.parse(readFileSync(ledger, "utf8")) as {
      committed?: string;
      routeGate?: unknown;
    };

  it("applies nothing when it requires the marker it read and another writer marked since", () => {
    writeFileSync(MARKER(), "dirty:sync-after-read");
    writeFileSync(path.join(root, "src/Old.tsx"), "old");
    const required = requiringMarker(
      startRequest(
        { [HERO]: "hero v2" },
        { [HERO]: 2 },
        { expected: "fingerprint-old", prune: ["src/Old.tsx"] },
      ),
    );

    expect(run(required)).toEqual({
      refused: [],
      changed: [],
      unchanged: [],
      committed: false,
      markerMismatch: true,
    });
    // Not a file, not the prune, not the marker, not the ledger.
    expect(existsSync(path.join(root, HERO))).toBe(false);
    expect(read("src/Old.tsx")).toBe("old");
    expect(read(".morph-preview-workspace")).toBe("dirty:sync-after-read");
    expect(existsSync(ledger)).toBe(false);
    expect(existsSync(required.staging!)).toBe(false);
  });

  it("applies and commits when the marker it requires still stands", () => {
    writeFileSync(MARKER(), "fingerprint-old");
    const required = requiringMarker(
      startRequest(
        { [HERO]: "hero v2" },
        { [HERO]: 2 },
        { expected: "fingerprint-old" },
      ),
    );

    expect(run(required).committed).toBe(true);
    expect(read(HERO)).toBe("hero v2");
    expect(read(".morph-preview-workspace")).toBe("fingerprint-new");
  });

  it("keeps a route gate with the commit it belongs to, until it is passed or the commit is dropped", () => {
    const gate = {
      id: "gate-1",
      processId: "proc-1",
      added: ["src/routes/about.tsx"],
      removed: [],
    };
    const gated = (expected: string | null = null): StartRequest => ({
      ...(startRequest(
        { [HERO]: "hero v2" },
        { [HERO]: 2 },
        { expected },
      ) as StartRequest),
      gate,
    });
    const kept = { ...gate, marker: "fingerprint-new" };

    expect(run(gated()).committed).toBe(true);
    expect(readVouched().routeGate).toEqual(kept);
    // Another gate's pass is not this one's; a start that writes nothing
    // keeps it.
    run({ op: "gate-passed", id: "gate-0" });
    run({
      op: "start",
      root,
      staging: null,
      files: [],
      prune: [],
      versions: {},
      marker: {
        path: MARKER(),
        dirty: "dirty:start",
        expected: "fingerprint-new",
      },
      commit: null,
    });
    expect(readVouched().routeGate).toEqual(kept);
    run({ op: "gate-passed", id: "gate-1" });
    expect(readVouched().routeGate).toBeUndefined();
    expect(readVouched().committed).toBe("fingerprint-new");

    // Dropped with the commit: a sync's write no longer vouches for it.
    run(gated("fingerprint-new"));
    expect(readVouched().routeGate).toEqual(kept);
    run({
      op: "write",
      root,
      files: [{ path: HERO, content: "hero v3", fence: 3 }],
      marker: { path: MARKER(), content: "dirty:sync" },
    });
    expect(readVouched().routeGate).toBeUndefined();
  });

  it("keeps the ids a gate's removed files had, and reads them back only as file-to-id text", () => {
    const gate = {
      id: "gate-ids",
      processId: "proc-1",
      added: [],
      removed: ["src/routes/about.tsx"],
      removedIds: { "src/routes/about.tsx": "/about" },
    };
    run({
      ...(startRequest(
        { [HERO]: "hero v2" },
        { [HERO]: 2 },
        { expected: null },
      ) as StartRequest),
      gate,
    });
    const ledgerText = readFileSync(ledger, "utf8");
    expect(fenceLedgerRouteGate(ledgerText, "fingerprint-new")).toEqual({
      ...gate,
      marker: "fingerprint-new",
    });

    // Anything that is not a file-to-id map is dropped, never guessed at;
    // the gate itself still stands.
    const stored = JSON.parse(ledgerText) as {
      routeGate: Record<string, unknown>;
    };
    for (const removedIds of [["/about"], { "src/routes/about.tsx": 4 }, "x"]) {
      const read = fenceLedgerRouteGate(
        JSON.stringify({
          ...stored,
          routeGate: { ...stored.routeGate, removedIds },
        }),
        "fingerprint-new",
      );
      expect(read).toEqual({
        id: "gate-ids",
        marker: "fingerprint-new",
        processId: "proc-1",
        added: [],
        removed: ["src/routes/about.tsx"],
      });
    }
  });

  it("lets an equal version through: the later write wins, as for a sync", () => {
    run({
      op: "write",
      root,
      files: [{ path: HERO, content: "hero v3 from tab A", fence: 3 }],
    });
    expect(
      run(startRequest({ [HERO]: "hero v3 from tab B" }, { [HERO]: 3 }))
        .refused,
    ).toEqual([]);
    expect(read(HERO)).toBe("hero v3 from tab B");
  });

  it("will not remove or place a file outside its root", () => {
    expect(() =>
      run(startRequest({}, {}, { prune: ["../outside.txt"] })),
    ).toThrow(/PREVIEW_FENCE_PATH_ESCAPE/);
  });

  it("ends on the newer save whichever of a start and a sync takes the lock first", async () => {
    // An older start (v3) and a newer save's sync (v4) racing, as real
    // processes contending for the one lock. If the sync goes first, the
    // start is refused; if the start goes first, the sync lands after it.
    // Either way the newer content stands.
    for (let round = 0; round < 6; round += 1) {
      rmSync(ledger, { force: true });
      writeFileSync(path.join(root, HERO), "hero v2");
      const [, sync] = await Promise.all([
        runAsync(startRequest({ [HERO]: "hero v3" }, { [HERO]: 3 })),
        runAsync({
          op: "write",
          root,
          files: [{ path: HERO, content: "hero v4", fence: 4 }],
        }),
      ]);
      expect(read(HERO), `round ${round}`).toBe("hero v4");
      expect(sync.refused).toEqual([]);
    }
  });
});

/**
 * The source generation a preview's writes are ordered by, beside each
 * path's version: a start read before a save that a sync has laid out is
 * refused — including when that save created a file the start never knew,
 * which no per-path version can name.
 */
describe("the container's generation watermark", () => {
  const NEW = "src/New.tsx";
  const MARKER = () => path.join(root, ".morph-preview-workspace");
  let stagings = 0;

  function start(
    files: Record<string, string>,
    versions: Record<string, number>,
    generation: number | null,
    prune: string[] = [],
  ): FencedWriteRequest {
    const staging = path.join(dir, `wm-staging-${stagings++}`);
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(staging, file)), { recursive: true });
      writeFileSync(path.join(staging, file), content);
    }
    return {
      op: "start",
      root,
      staging,
      files: Object.keys(files),
      prune,
      versions,
      generation,
      marker: { path: MARKER(), dirty: "dirty:start", expected: null },
      commit: null,
    };
  }

  const sync = (
    file: string,
    content: string,
    fence: number,
    generation: number,
  ) =>
    run({
      op: "write",
      root,
      files: [{ path: file, content, fence }],
      generation,
    });

  it("refuses an older start that would delete a file a newer save created", () => {
    run(start({ [HERO]: "hero v1" }, { [HERO]: 1 }, 4));
    // A newer save (generation 5) created a file; its sync laid it out.
    sync(NEW, "new v1", 1, 5);

    // Read before that save: it has neither the file nor anything older.
    const older = start({ [HERO]: "hero v1" }, { [HERO]: 1 }, 4, [NEW]);
    const result = run(older);

    expect(result.refused).toEqual([]);
    expect(result.staleGeneration).toEqual({ generation: 4, laidOut: 5 });
    expect(read(NEW)).toBe("new v1");
    expect(readLedger()).toEqual({
      files: { [HERO]: 1, [NEW]: 1 },
      readAt: { [HERO]: 4, [NEW]: 5 },
      generation: 5,
    });
    expect(existsSync((older as { staging: string }).staging)).toBe(false);
  });

  it("lets a start after the file's deletion remove it", () => {
    run(start({ [HERO]: "hero v1" }, { [HERO]: 1 }, 4));
    sync(NEW, "new v1", 1, 5);

    // The file was deleted (generation 6); a start read after it prunes it.
    expect(
      run(start({ [HERO]: "hero v1" }, { [HERO]: 1 }, 6, [NEW])).refused,
    ).toEqual([]);
    expect(existsSync(path.join(root, NEW))).toBe(false);
    expect(readLedger().generation).toBe(6);
  });

  it("keeps a file deleted and made again under the same name, against an older start", () => {
    run(start({ [HERO]: "hero v1" }, { [HERO]: 1 }, 6));
    // Created again (generation 7) as version 1 — the same version a
    // deleted file once had, which is why versions alone cannot order it.
    sync(NEW, "new again", 1, 7);

    const result = run(start({ [HERO]: "hero v1" }, { [HERO]: 1 }, 6, [NEW]));
    expect(result.staleGeneration).toEqual({ generation: 6, laidOut: 7 });
    expect(read(NEW)).toBe("new again");
  });

  /**
   * A file deleted and made again under the same name starts over at
   * version 1, so once a version above it was laid out, comparing versions
   * alone refused every later start and sync of the file until the preview
   * restarted (found in a local E2E run, `content-fields-sidecar.spec.ts`).
   * What orders them is the generation each version was read at.
   */
  it("lays out a file made again at a lower version, by a start read after it", () => {
    run(start({ [HERO]: "hero v1" }, { [HERO]: 1 }, 4));
    // Saved twice: version 2, laid out by its sync at generation 5.
    sync(NEW, "new v2", 2, 5);

    // Deleted (generation 6) and made again (generation 7) as version 1.
    const result = run(
      start(
        { [HERO]: "hero v1", [NEW]: "new again" },
        { [HERO]: 1, [NEW]: 1 },
        7,
      ),
    );

    expect(result.refused).toEqual([]);
    expect(result.staleGeneration).toBeUndefined();
    expect(read(NEW)).toBe("new again");
    expect(readLedger().files[NEW]).toBe(1);
    // ...and its next edit syncs.
    expect(sync(NEW, "new again, edited", 1, 7).refused).toEqual([]);
  });

  it("syncs a file made again at a lower version, though another sync already reached its generation", () => {
    run(start({ [HERO]: "hero v1" }, { [HERO]: 1 }, 4));
    sync(NEW, "new v2", 2, 5);
    // Deleted (6), made again as version 1 (7); then the hero was saved (8)
    // and its sync landed first, so the preview has already seen generation 8.
    sync(HERO, "hero v2", 2, 8);

    expect(sync(NEW, "new again", 1, 8).refused).toEqual([]);
    expect(read(NEW)).toBe("new again");
    // A start read at that same generation agrees with what was laid out.
    expect(
      run(
        start(
          { [HERO]: "hero v2", [NEW]: "new again" },
          { [HERO]: 2, [NEW]: 1 },
          8,
        ),
      ).refused,
    ).toEqual([]);
  });

  it("refuses a sync of the deleted file's content, read before it was made again", () => {
    sync(NEW, "new again", 1, 7);
    // Checked at generation 5, when the old file stood at version 2; landing
    // now, its higher version would put the deleted content back.
    expect(sync(NEW, "old new v2, edited", 2, 5).refused).toEqual([NEW]);
    expect(read(NEW)).toBe("new again");
  });

  it("orders a version written with no generation by version alone", () => {
    // Nothing says when it was read, so no generation can outrank it.
    run({
      op: "write",
      root,
      files: [{ path: NEW, content: "new v2", fence: 2 }],
      generation: null,
    });
    expect(sync(NEW, "new again", 1, 9).refused).toEqual([NEW]);
    expect(read(NEW)).toBe("new v2");
  });

  it("raises nothing for a sync refused by its fence", () => {
    // Version 4 written with no generation, so only versions order it. (A
    // version 3 read at generation 9 against one read at 5 is no longer
    // refused at all: checked against the database after version 4 was, it
    // can only be the file made again since — see above.)
    run({
      op: "write",
      root,
      files: [{ path: HERO, content: "hero v4", fence: 4 }],
      generation: null,
    });
    sync(NEW, "new v1", 1, 5);
    expect(sync(HERO, "hero v3", 3, 9).refused).toEqual([HERO]);
    expect(readLedger().generation).toBe(5);
  });

  it("raises nothing for a start that fails halfway", () => {
    sync(HERO, "hero v1", 1, 5);
    const broken = start({ [HERO]: "hero v2" }, { [HERO]: 2 }, 8);
    // A staged file gone before the move: the start fails partway through.
    rmSync(path.join((broken as { staging: string }).staging, HERO));

    expect(() => run(broken)).toThrow();
    expect(readLedger()).toEqual({
      files: { [HERO]: 1 },
      readAt: { [HERO]: 5 },
      generation: 5,
    });
  });

  it("reads a ledger written before generations were kept", () => {
    // What a warm container may still hold: a flat path-to-version map.
    writeFileSync(ledger, JSON.stringify({ [HERO]: 4 }));

    // Its versions still hold — nothing says when they were read, so no
    // generation outranks them...
    expect(run(start({ [HERO]: "hero v3" }, { [HERO]: 3 }, 9)).refused).toEqual(
      [HERO],
    );
    // ...and it has seen no generation, so a current start goes through and
    // leaves it in the new shape.
    expect(run(start({ [HERO]: "hero v4" }, { [HERO]: 4 }, 9)).refused).toEqual(
      [],
    );
    expect(readLedger()).toEqual({
      files: { [HERO]: 4 },
      readAt: { [HERO]: 9 },
      generation: 9,
    });
  });

  it("reads a ledger written before each version's generation was kept", () => {
    writeFileSync(
      ledger,
      JSON.stringify({ files: { [NEW]: 2 }, generation: 5 }),
    );
    // As above: the recorded version is not known to be older than the start.
    expect(
      run(
        start({ [HERO]: "hero v1", [NEW]: "new" }, { [HERO]: 1, [NEW]: 1 }, 7),
      ).refused,
    ).toEqual([NEW]);
  });
});

// docs/astro-theme-plan.md 6.5, 6.6, A6c: the draft content file's own
// requests, under the same lock, run by the same script.
describe("the container's content requests", () => {
  const contentFile = () => path.join(root, ".morph-preview-content.json");
  const instanceFile = () => path.join(dir, "instance");
  const snapshot = (headline: string, contentTicket: number, contentHash = `h-${headline}`) =>
    JSON.stringify({
      templates: { index: { slots: { hero: { headline } }, hiddenSlots: [] } },
      pages: {},
      contentTicket,
      contentHash,
    });
  const content = (headline: string, ticket: number, hash?: string) =>
    run({
      op: "content",
      path: contentFile(),
      instancePath: instanceFile(),
      content: snapshot(headline, ticket, hash),
    } as never) as unknown as { outcome: string; ticket: number; instance: string | null };
  const stamp = (instance: string) =>
    run({
      op: "stamp",
      path: contentFile(),
      instancePath: instanceFile(),
      instance,
    } as never);
  const onDisk = () => JSON.parse(readFileSync(contentFile(), "utf8"));

  it("writes nothing before a server has been stamped", () => {
    expect(content("A", 1)).toEqual({ outcome: "no-server", ticket: 0, instance: null });
    expect(existsSync(contentFile())).toBe(false);
  });

  it("stamps the running server on the file in place, and keeps it beside the lock", () => {
    writeFileSync(contentFile(), snapshot("A", 1));
    stamp("server-1");
    expect(readFileSync(instanceFile(), "utf8")).toBe("server-1");
    expect(onDisk()).toMatchObject({ contentTicket: 1, previewInstance: "server-1" });
  });

  it("keeps the highest ticket, stamps every write, and binds one ticket to one content", () => {
    writeFileSync(contentFile(), snapshot("A", 1));
    stamp("server-1");
    expect(content("C", 3)).toEqual({ outcome: "written", ticket: 3, instance: "server-1" });
    expect(onDisk()).toMatchObject({ contentTicket: 3, previewInstance: "server-1" });
    expect(content("B", 2)).toEqual({ outcome: "superseded", ticket: 3, instance: "server-1" });
    expect(content("C", 3)).toEqual({ outcome: "same", ticket: 3, instance: "server-1" });
    expect(content("E", 3)).toEqual({ outcome: "conflict", ticket: 3, instance: "server-1" });
    expect(onDisk().templates.index.slots.hero.headline).toBe("C");
    expect(
      run({ op: "read", path: contentFile(), instancePath: instanceFile() } as never),
    ).toEqual({ outcome: "read", ticket: 3, instance: "server-1" });
  });

  it("ends on the highest ticket however concurrent syncs interleave", async () => {
    writeFileSync(contentFile(), snapshot("start", 1));
    stamp("server-1");
    const tickets = [7, 2, 10, 4, 9, 3, 6, 8, 5];
    await Promise.all(
      tickets.map((ticket) =>
        runAsync({
          op: "content",
          path: contentFile(),
          instancePath: instanceFile(),
          content: snapshot(`T${ticket}`, ticket),
        } as never),
      ),
    );
    expect(onDisk()).toMatchObject({ contentTicket: 10, previewInstance: "server-1" });
    expect(onDisk().templates.index.slots.hero.headline).toBe("T10");
  });

  it("keeps a newer snapshot over a start's older one, and stamps the server", () => {
    const relative = ".morph-preview-content.json";
    writeFileSync(contentFile(), snapshot("C", 3));
    writeFileSync(instanceFile(), "server-2");
    const staging = path.join(dir, "staging");
    mkdirSync(staging, { recursive: true });
    writeFileSync(path.join(staging, relative), snapshot("A", 2));
    run({
      op: "start",
      root,
      staging,
      files: [relative],
      prune: [],
      versions: {},
      marker: { path: path.join(root, ".marker"), dirty: "dirty:s", expected: null },
      commit: null,
      content: { path: relative, instancePath: instanceFile() },
    });
    expect(onDisk()).toMatchObject({ contentTicket: 3, previewInstance: "server-2" });
    expect(onDisk().templates.index.slots.hero.headline).toBe("C");
  });

  // The running server reads this file while a start restamps it. Written in
  // place, a read between truncate and write sees a partial file, which the
  // preview now refuses (503); by one rename a reader sees the old file or
  // the new one, as a content sync already writes it.
  it.each([
    ["the snapshot it kept", "C", 3, "A", 2],
    ["the snapshot it placed", "A", 2, "C", 3],
  ] as const)(
    "restamps %s by one rename, never in place",
    (_label, placedHeadline, placedTicket, stagedHeadline, stagedTicket) => {
      const relative = ".morph-preview-content.json";
      writeFileSync(contentFile(), snapshot(placedHeadline, placedTicket));
      writeFileSync(instanceFile(), "server-2");
      const staging = path.join(dir, "staging");
      mkdirSync(staging, { recursive: true });
      writeFileSync(
        path.join(staging, relative),
        snapshot(stagedHeadline, stagedTicket),
      );
      // Each file the start could leave in place, by identity: a restamp
      // written into either of them was written in place. Held open, as a
      // reader would, so neither number can be reused by a new file.
      const held = [contentFile(), path.join(staging, relative)].map((file) =>
        openSync(file, "r"),
      );
      const [placedIno, stagedIno] = held.map((fd) => fstatSync(fd).ino);
      onTestFinished(() => held.forEach((fd) => closeSync(fd)));
      run({
        op: "start",
        root,
        staging,
        files: [relative],
        prune: [],
        versions: {},
        marker: { path: path.join(root, ".marker"), dirty: "dirty:s", expected: null },
        commit: null,
        content: { path: relative, instancePath: instanceFile() },
      });
      const after = statSync(contentFile()).ino;
      expect(after).not.toBe(placedIno);
      expect(after).not.toBe(stagedIno);
      expect(onDisk()).toMatchObject({ contentTicket: 3, previewInstance: "server-2" });
      expect(existsSync(`${contentFile()}.next`)).toBe(false);
    },
  );
});

/**
 * Workspace ownership (user, 2026-11-24): "a newer request takes over"
 * takes effect inside the fence's own lock. The ledger records the owner
 * claim (the Durable Object's increasing `seq`, the attempt's ordinal
 * within its request, and its attemptId). A start's claim is registered
 * there; a lower one is refused and writes nothing. The same ledger decides
 * whether a start commits files and whether anyone may write the shared
 * dirty marker, and whether a dev server may be launched.
 */
describe("the container's start ownership", () => {
  const MARKER = () => path.join(root, ".morph-preview-workspace");
  const MANIFEST = () => path.join(root, ".morph-preview-manifest.json");
  let stagings = 0;
  const claim = (seq: number, attemptId: string, attempt = 1) => ({
    seq,
    attempt,
    attemptId,
  });

  function ownedStart(
    files: Record<string, string>,
    owner: ReturnType<typeof claim> | null,
    options: {
      expected?: string | null;
      fingerprint?: string;
      /** The toolchain the workspace's node_modules link should point at. */
      linkTarget?: string;
    } = {},
  ): FencedWriteRequest {
    const staging = path.join(dir, `own-staging-${stagings++}`);
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(staging, file)), { recursive: true });
      writeFileSync(path.join(staging, file), content);
    }
    return {
      op: "start",
      root,
      staging,
      files: Object.keys(files),
      prune: [],
      versions: {},
      marker: {
        path: MARKER(),
        dirty: "dirty:start",
        expected: options.expected ?? null,
      },
      commit: {
        marker: options.fingerprint ?? "fingerprint-new",
        manifest: { path: MANIFEST(), content: "manifest-new" },
      },
      ...(owner ? { claim: owner } : {}),
      ...(options.linkTarget
        ? { link: { path: "node_modules", target: options.linkTarget } }
        : {}),
    } as FencedWriteRequest;
  }
  const register = (owner: ReturnType<typeof claim>) =>
    run({ op: "claim", claim: owner } as FencedWriteRequest);
  const mark = (owner: ReturnType<typeof claim>) =>
    run({
      op: "mark",
      claim: owner,
      marker: { path: MARKER(), content: "dirty:failed" },
    } as FencedWriteRequest);
  /** The serve gate as the dev server's wrapper runs it: its exit status. */
  const serve = (owner: ReturnType<typeof claim>) =>
    spawnSync("node", prepare({ op: "serve", claim: owner } as FencedWriteRequest), {
      encoding: "utf8",
    }).status;
  const ledgerText = () => readFileSync(ledger, "utf8");

  it("registers a claim, and refuses a lower one", () => {
    expect(register(claim(2, "b")).ownership).toBe("owner");
    expect(register(claim(1, "a")).ownership).toBe("superseded");
    expect(JSON.parse(ledgerText()).owner).toEqual(claim(2, "b"));
  });

  it("keeps the dev server its owner is to replace, until an owner names another", () => {
    const start = (owner: ReturnType<typeof claim>, replaces?: string) =>
      run({
        ...ownedStart({ [HERO]: `hero by ${owner.attemptId}` }, owner, {
          expected: existsSync(MARKER()) ? readFileSync(MARKER(), "utf8") : null,
        }),
        ...(replaces ? { replaces } : {}),
      } as FencedWriteRequest);
    const stale = () => fenceLedgerStaleServer(ledgerText());

    expect(start(claim(2, "b"), "proc-1").committed).toBe(true);
    expect(stale()).toBe("proc-1");
    // Not one that owns nothing, nor the launch gate, which names none.
    expect(() =>
      run({ op: "serve", claim: claim(1, "a"), replaces: "proc-0" }),
    ).toThrow("PREVIEW_SERVE_NOT_OWNER");
    expect(serve(claim(2, "b"))).toBe(0);
    register(claim(3, "c"));
    start(claim(3, "c"));
    mark(claim(3, "c"));
    expect(stale()).toBe("proc-1");
    run({ op: "serve", claim: claim(3, "c"), replaces: "proc-2" });
    expect(stale()).toBe("proc-2");
  });

  it("refuses a start with a lower claim than the one registered, and writes nothing", () => {
    writeFileSync(path.join(root, HERO), "hero by b");
    writeFileSync(MARKER(), "fingerprint-b");
    register(claim(2, "b"));
    const before = ledgerText();
    const request = ownedStart({ [HERO]: "hero by a" }, claim(1, "a"), {
      expected: "fingerprint-b",
    });

    const result = run(request);

    expect(result.ownership).toBe("superseded");
    expect(result.committed).toBe(false);
    expect(result.changed).toEqual([]);
    expect(read(HERO)).toBe("hero by b");
    expect(read(".morph-preview-workspace")).toBe("fingerprint-b");
    expect(existsSync(MANIFEST())).toBe(false);
    expect(ledgerText()).toBe(before);
    // Its own staging only is cleared.
    expect(existsSync((request as { staging: string }).staging)).toBe(false);
  });

  it("lets a higher claim take over at its fence, lays out, commits and records what it committed", () => {
    register(claim(1, "a"));
    const result = run(
      ownedStart({ [HERO]: "hero by b" }, claim(2, "b"), {
        fingerprint: "fingerprint-b",
      }),
    );

    expect(result.ownership).toBe("owner");
    expect(result.committed).toBe(true);
    expect(read(HERO)).toBe("hero by b");
    expect(read(".morph-preview-workspace")).toBe("fingerprint-b");
    expect(JSON.parse(ledgerText())).toMatchObject({
      owner: claim(2, "b"),
      committed: "fingerprint-b",
    });
  });

  it("hands over to the retry of the same request (same seq, attempt 2); the first attempt is refused after", () => {
    register(claim(3, "a1"));
    expect(register(claim(3, "a2", 2)).ownership).toBe("owner");
    expect(run(ownedStart({ [HERO]: "late first" }, claim(3, "a1"))).ownership).toBe(
      "superseded",
    );
    expect(existsSync(path.join(root, HERO))).toBe(false);
    expect(mark(claim(3, "a1")).marked).toBe(false);
    expect(serve(claim(3, "a1"))).not.toBe(0);
  });

  it("writes the dirty marker only for the registered owner, and then no longer vouches for the commit", () => {
    run(ownedStart({ [HERO]: "hero by a" }, claim(1, "a"), { fingerprint: "fingerprint-a" }));
    register(claim(2, "b"));

    // A fails after B took over: A's marker is refused.
    const refused = mark(claim(1, "a"));
    expect(refused).toMatchObject({ ownership: "superseded", marked: false });
    expect(read(".morph-preview-workspace")).toBe("fingerprint-a");

    // B, the owner, may mark it; the ledger then vouches for nothing.
    const marked = mark(claim(2, "b"));
    expect(marked).toMatchObject({ ownership: "owner", marked: true });
    expect(read(".morph-preview-workspace")).toBe("dirty:failed");
    expect(JSON.parse(ledgerText()).committed).toBeUndefined();
    expect(JSON.parse(ledgerText()).owner).toEqual(claim(2, "b"));
  });

  it("proves no ownership from a ledger it cannot read: no claim, no start, no marker, no server", () => {
    writeFileSync(MARKER(), "fingerprint-old");
    writeFileSync(ledger, "{ not json");
    const request = ownedStart({ [HERO]: "hero" }, claim(5, "a"), {
      expected: "fingerprint-old",
    });

    expect(register(claim(5, "a")).ownership).toBe("unknown");
    expect(run(request)).toMatchObject({ ownership: "unknown", committed: false, changed: [] });
    expect(mark(claim(5, "a"))).toMatchObject({ ownership: "unknown", marked: false });
    expect(serve(claim(5, "a"))).not.toBe(0);
    expect(existsSync(path.join(root, HERO))).toBe(false);
    expect(read(".morph-preview-workspace")).toBe("fingerprint-old");
    expect(ledgerText()).toBe("{ not json");
    expect(existsSync((request as { staging: string }).staging)).toBe(false);
  });

  it("lets the serve gate pass only for the registered owner", () => {
    register(claim(1, "a"));
    expect(serve(claim(1, "a"))).toBe(0);
    register(claim(2, "b"));
    expect(serve(claim(1, "a"))).not.toBe(0);
    expect(serve(claim(2, "b"))).toBe(0);
    // Nothing registered at all: nothing proves the claim either.
    rmSync(ledger, { force: true });
    expect(serve(claim(2, "b"))).not.toBe(0);
  });

  it("drops what it vouched for once a sync writes, and keeps the owner", () => {
    run(ownedStart({ [HERO]: "hero v1" }, claim(1, "a"), { fingerprint: "fingerprint-a" }));
    run({
      op: "write",
      root,
      files: [{ path: HERO, content: "hero v2", fence: 2 }],
      marker: { path: MARKER(), content: "dirty:sync" },
    });
    expect(JSON.parse(ledgerText()).committed).toBeUndefined();
    expect(JSON.parse(ledgerText()).owner).toEqual(claim(1, "a"));
  });

  /**
   * The toolchain link (follow-up, user 2026-11-24): the workspace's
   * node_modules symlink is made inside the fence, by the owner only, so a
   * start that no longer owns the workspace never removes or replaces it.
   */
  const LINK = () => path.join(root, "node_modules");
  const toolchain = (name: string) => {
    const target = path.join(dir, name, "node_modules");
    mkdirSync(target, { recursive: true });
    return target;
  };

  it("links the workspace to its toolchain under the lock, and leaves a link that already points there", () => {
    const target = toolchain("toolchain-a");
    run(ownedStart({ [HERO]: "hero" }, claim(1, "a"), { linkTarget: target }));
    expect(readlinkSync(LINK())).toBe(target);
    const before = lstatSync(LINK()).ino;

    // The same toolchain again: not removed and made again (no moment
    // without a node_modules under a running dev server).
    run(ownedStart({ [HERO]: "hero" }, claim(1, "a"), { linkTarget: target }));
    expect(readlinkSync(LINK())).toBe(target);
    expect(lstatSync(LINK()).ino).toBe(before);
  });

  it("leaves the owner's link alone for a start whose claim is outranked", () => {
    const ownerTarget = toolchain("toolchain-b");
    const lateTarget = toolchain("toolchain-a");
    run(ownedStart({ [HERO]: "hero by b" }, claim(2, "b"), { linkTarget: ownerTarget }));
    const before = lstatSync(LINK()).ino;

    const late = run(
      ownedStart({ [HERO]: "hero by a" }, claim(1, "a"), { linkTarget: lateTarget }),
    );

    expect(late.ownership).toBe("superseded");
    expect(readlinkSync(LINK())).toBe(ownerTarget);
    expect(lstatSync(LINK()).ino).toBe(before);
  });

  it("refuses a start that carries no claim once an owner is registered", () => {
    register(claim(1, "a"));
    const result = run(ownedStart({ [HERO]: "unclaimed" }, null));
    expect(result.ownership).toBe("superseded");
    expect(existsSync(path.join(root, HERO))).toBe(false);
  });

  it("returns fingerprint, ledger, and manifest snapshot for op: claim only when ownership is granted", () => {
    writeFileSync(MARKER(), "fingerprint-initial");
    writeFileSync(MANIFEST(), JSON.stringify({ files: { [HERO]: 1 } }));

    const ownerResult = run({
      op: "claim",
      claim: claim(2, "b"),
      read: {
        fingerprintPath: MARKER(),
        manifestPath: MANIFEST(),
      },
    });
    expect(ownerResult.ownership).toBe("owner");
    expect(ownerResult.snapshot).toEqual({
      fingerprint: "fingerprint-initial\n".trim(),
      ledger: ledgerText(),
      manifest: JSON.stringify({ files: { [HERO]: 1 } }),
    });

    const supersededResult = run({
      op: "claim",
      claim: claim(1, "a"),
      read: {
        fingerprintPath: MARKER(),
        manifestPath: MANIFEST(),
      },
    });
    expect(supersededResult.ownership).toBe("superseded");
    expect(supersededResult.snapshot).toBeUndefined();

    // Corrupted/unreadable ledger produces "unknown" ownership and no snapshot.
    writeFileSync(ledger, "{not-valid-json");
    const unknownResult = run({
      op: "claim",
      claim: claim(3, "c"),
      read: {
        fingerprintPath: MARKER(),
        manifestPath: MANIFEST(),
      },
    });
    expect(unknownResult.ownership).toBe("unknown");
    expect(unknownResult.snapshot).toBeUndefined();
  });

  it("executes an embedded inline request without a requestPath argv and removes the script file", () => {
    writeFileSync(MARKER(), "fingerprint-inline");
    const request: FencedWriteRequest = {
      op: "claim",
      claim: claim(5, "inline"),
      read: {
        fingerprintPath: MARKER(),
        manifestPath: MANIFEST(),
      },
    };
    const inlineScriptPath = path.join(dir, "inline-fence.cjs");
    writeFileSync(
      inlineScriptPath,
      fencedWriteScriptSource(
        { ledger, lock: path.join(dir, "fences.lock") },
        request,
      ),
    );

    const execResult = spawnSync("node", [inlineScriptPath], {
      encoding: "utf8",
    });
    expect(execResult.status).toBe(0);
    expect(existsSync(inlineScriptPath)).toBe(false);
    const parsed = JSON.parse(execResult.stdout) as FencedWriteResult;
    expect(parsed.ownership).toBe("owner");
    expect(parsed.snapshot).toEqual({
      fingerprint: "fingerprint-inline",
      ledger: ledgerText(),
      manifest: null,
    });
  });
});

/**
 * `runFencedWriteInSandbox` end to end: its command run by a real shell and
 * a real `node`, its files written to the real disk, with the ledger and
 * lock moved into the test's directory. `claim` and `gate-passed` travel in
 * one exec (`node -e`), everything else and anything over the bound as a
 * script file first.
 */
describe("the fence's one-exec transport", () => {
  const MARKER = () => path.join(root, ".morph-preview-workspace");
  const MANIFEST = () => path.join(root, ".morph-preview-manifest.json");
  const claim = (seq: number, attemptId: string, attempt = 1) => ({
    seq,
    attempt,
    attemptId,
  });
  const paths = () => ({ ledger, lock: path.join(dir, "fences.lock") });

  /** The container: each call recorded, each command run by `shell -c`. */
  function container(shell: "sh" | "bash" = "sh") {
    const calls: Array<{ call: "writeFile" | "exec"; arg: string }> = [];
    const sandbox: FenceSandbox = {
      async writeFile(file, content) {
        calls.push({ call: "writeFile", arg: file });
        writeFileSync(file, content);
      },
      async exec(command) {
        calls.push({ call: "exec", arg: command });
        // Run from the test's directory: a relative name the script might
        // touch lands here, where the test can see it.
        const ran = spawnSync(shell, ["-c", command], {
          cwd: dir,
          encoding: "utf8",
        });
        return {
          success: ran.status === 0,
          exitCode: ran.status ?? -1,
          stdout: ran.stdout,
          stderr: ran.stderr,
        };
      },
    };
    return { sandbox, calls };
  }
  const ledgerText = () => readFileSync(ledger, "utf8");

  it("runs claim and gate-passed as one exec and writes no file for them", async () => {
    const { sandbox, calls } = container();
    const owned = await runFencedWriteInSandbox(
      sandbox,
      { op: "claim", claim: claim(1, "a") },
      paths(),
    );
    expect(owned.ownership).toBe("owner");
    await runFencedWriteInSandbox(sandbox, { op: "gate-passed", id: "g" }, paths());

    expect(calls.map((c) => c.call)).toEqual(["exec", "exec"]);
    for (const { arg } of calls) expect(arg.startsWith("node -e '")).toBe(true);
    expect(JSON.parse(ledgerText()).owner).toEqual(claim(1, "a"));
  });

  it("answers a claim exactly as the script-file run does", async () => {
    writeFileSync(MARKER(), "fingerprint-x");
    writeFileSync(MANIFEST(), "manifest-x");
    const request: FencedWriteRequest = {
      op: "claim",
      claim: claim(3, "same"),
      read: { fingerprintPath: MARKER(), manifestPath: MANIFEST() },
    };
    const inline = await runFencedWriteInSandbox(
      container().sandbox,
      request,
      paths(),
    );
    const ledgerAfterInline = ledgerText();
    rmSync(ledger);
    const fromFile = run(request);

    expect(inline).toEqual(fromFile);
    expect(ledgerText()).toBe(ledgerAfterInline);
    expect(inline.snapshot).toEqual({
      fingerprint: "fingerprint-x",
      ledger: ledgerAfterInline,
      manifest: "manifest-x",
    });
  });

  it("takes the script-file path for a request over the bound, with the same answer", async () => {
    const { sandbox, calls } = container();
    const big = claim(1, "x".repeat(PREVIEW_FENCE_INLINE_EXEC_MAX_BYTES));
    const result = await runFencedWriteInSandbox(
      sandbox,
      { op: "claim", claim: big },
      paths(),
    );

    expect(result.ownership).toBe("owner");
    expect(calls.map((c) => c.call)).toEqual(["writeFile", "exec"]);
    expect(calls[1]!.arg).toBe(`node ${calls[0]!.arg}`);
    // The script removed itself, as it always has.
    expect(existsSync(calls[0]!.arg)).toBe(false);
    expect(JSON.parse(ledgerText()).owner).toEqual(big);
  });

  it("keeps the file path for every other op", async () => {
    const { sandbox, calls } = container();
    await runFencedWriteInSandbox(sandbox, { op: "claim", claim: claim(1, "a") }, paths());
    calls.length = 0;
    const served = await runFencedWriteInSandbox(
      sandbox,
      { op: "serve", claim: claim(1, "a") },
      paths(),
    );
    const marked = await runFencedWriteInSandbox(
      sandbox,
      { op: "mark", claim: claim(1, "a"), marker: { path: MARKER(), content: "dirty:x" } },
      paths(),
    );
    expect(served.ownership).toBe("owner");
    expect(marked.marked).toBe(true);
    expect(calls.map((c) => c.call)).toEqual(["writeFile", "exec", "writeFile", "exec"]);
  });

  it("refuses a superseded claim over the one-exec transport and leaves the owner", async () => {
    const { sandbox, calls } = container();
    expect(
      (await runFencedWriteInSandbox(sandbox, { op: "claim", claim: claim(2, "b") }, paths()))
        .ownership,
    ).toBe("owner");
    const before = ledgerText();
    const lower = await runFencedWriteInSandbox(
      sandbox,
      {
        op: "claim",
        claim: claim(1, "a"),
        read: { fingerprintPath: MARKER(), manifestPath: MANIFEST() },
      },
      paths(),
    );
    const retryOfLower = await runFencedWriteInSandbox(
      sandbox,
      { op: "claim", claim: claim(2, "b-old", 0) },
      paths(),
    );

    expect(lower.ownership).toBe("superseded");
    expect(lower.snapshot).toBeUndefined();
    expect(retryOfLower.ownership).toBe("superseded");
    expect(ledgerText()).toBe(before);
    expect(calls.every((c) => c.call === "exec")).toBe(true);
  });

  it("an old gate's pass over the one-exec transport does not clear a newer gate; its own does", async () => {
    const gatedStart = (id: string, marker: string, expected: string | null) =>
      run({
        op: "start",
        root,
        staging: null,
        files: [],
        prune: [],
        versions: {},
        marker: { path: MARKER(), dirty: "dirty:start", expected },
        commit: { marker, manifest: { path: MANIFEST(), content: marker } },
        gate: {
          id,
          processId: "proc-1",
          added: ["src/routes/about.tsx"],
          removed: [],
        },
      } as FencedWriteRequest);
    const gateOf = () =>
      (JSON.parse(ledgerText()) as { routeGate?: { id: string } }).routeGate;
    const { sandbox } = container();

    expect(gatedStart("gate-1", "fingerprint-1", null).committed).toBe(true);
    expect(gatedStart("gate-2", "fingerprint-2", "fingerprint-1").committed).toBe(true);
    expect(gateOf()?.id).toBe("gate-2");

    await runFencedWriteInSandbox(sandbox, { op: "gate-passed", id: "gate-1" }, paths());
    expect(gateOf()?.id).toBe("gate-2");
    await runFencedWriteInSandbox(sandbox, { op: "gate-passed", id: "gate-2" }, paths());
    expect(gateOf()).toBeUndefined();
    expect(JSON.parse(ledgerText()).committed).toBe("fingerprint-2");
  });

  it.each(["sh", "bash"] as const)(
    "carries hostile request text byte for byte and runs none of it (%s)",
    async (shell) => {
      const hostile = [
        "a'b\"c",
        `$(touch ${dir}/pwned-subst)`,
        `\`touch ${dir}/pwned-backtick\``,
        `'; touch ${dir}/pwned-quote; echo '`,
        "$HOME ${PATH} \\ \\n",
        "line one\nline two\r\n\t",
        "   é 😀 \u0001",
      ].join("|");
      // A file the script must never take for its own under `node -e`.
      writeFileSync(path.join(dir, "[eval]"), "not the script");
      // Relative on purpose: run from `dir`, an injected touch lands there.
      const fingerprintPath = path.join(root, "fp'$(touch pwned-path)`x`.txt");
      writeFileSync(fingerprintPath, "fingerprint-hostile");
      const { sandbox, calls } = container(shell);

      const result = await runFencedWriteInSandbox(
        sandbox,
        {
          op: "claim",
          claim: claim(7, hostile),
          read: { fingerprintPath, manifestPath: MANIFEST() },
        },
        paths(),
      );
      await runFencedWriteInSandbox(sandbox, { op: "gate-passed", id: hostile }, paths());

      expect(calls.map((c) => c.call)).toEqual(["exec", "exec"]);
      expect(result.ownership).toBe("owner");
      expect(result.snapshot?.fingerprint).toBe("fingerprint-hostile");
      expect(JSON.parse(ledgerText()).owner).toEqual(claim(7, hostile));
      expect(readdirSync(dir).filter((name) => name.startsWith("pwned"))).toEqual([]);
      expect(readFileSync(path.join(dir, "[eval]"), "utf8")).toBe("not the script");
    },
  );
});

/**
 * Codex A-1 review P1, "a refused restart leaves the old server live": a
 * start records the build configuration identity it was planned for, a sync
 * is written only into a workspace laid out for the identity it names, and a
 * start refused at planning retires what runs, under the same lock and
 * ordering as every start (claims, then the generation watermark).
 */
describe("the container's config binding", () => {
  const MARKER = () => path.join(root, ".morph-preview-workspace");
  const MANIFEST = () => path.join(root, ".morph-preview-manifest.json");
  const contentFile = () => path.join(root, ".morph-preview-content.json");
  const instanceFile = () => path.join(dir, "instance");
  let stagings = 0;
  const claim = (seq: number, attemptId: string) => ({
    seq,
    attempt: 1,
    attemptId,
  });

  function configuredStart(
    config: string | undefined,
    generation: number,
    owner?: ReturnType<typeof claim>,
  ): FencedWriteRequest {
    const staging = path.join(dir, `config-staging-${stagings++}`);
    mkdirSync(path.join(staging, "src"), { recursive: true });
    writeFileSync(path.join(staging, HERO), `hero at ${generation}`);
    return {
      op: "start",
      root,
      staging,
      files: [HERO],
      prune: [],
      versions: { [HERO]: generation },
      generation,
      marker: { path: MARKER(), dirty: "dirty:start", expected: null },
      commit: {
        marker: `fingerprint-${generation}`,
        manifest: { path: MANIFEST(), content: "manifest" },
      },
      ...(owner ? { claim: owner } : {}),
      ...(config === undefined ? {} : { config }),
    } as FencedWriteRequest;
  }
  const write = (config: string | undefined, content: string) =>
    run({
      op: "write",
      root,
      files: [{ path: HERO, content, fence: 99 }],
      generation: 99,
      ...(config === undefined ? {} : { config }),
    } as FencedWriteRequest);
  const retire = (
    generation: number,
    owner?: ReturnType<typeof claim>,
  ): FencedWriteResult =>
    run({
      op: "retire",
      generation,
      config: "retired",
      marker: { path: MARKER(), content: "dirty:retired" },
      ...(owner ? { claim: owner } : {}),
    } as unknown as FencedWriteRequest);
  const ledgerConfig = () =>
    (JSON.parse(readFileSync(ledger, "utf8")) as { config?: unknown }).config;

  it("records the identity a start was planned for, and writes a sync only for that identity", () => {
    run(configuredStart("native:aaa", 5));
    expect(ledgerConfig()).toBe("native:aaa");
    expect(write("native:aaa", "hero synced")).toEqual({
      refused: [],
      changed: [HERO],
      unchanged: [],
    });
    const before = readFileSync(ledger, "utf8");
    expect(write("native:bbb", "hero from a newer config")).toEqual({
      refused: [],
      changed: [],
      unchanged: [],
      configStale: true,
    });
    expect(read(HERO)).toBe("hero synced");
    // Refused whole: not even the ledger moved.
    expect(readFileSync(ledger, "utf8")).toBe(before);
  });

  it("finds a workspace recorded without an identity stale, so a start that forgot it fails loudly", () => {
    run(configuredStart(undefined, 5));
    expect(write("native:aaa", "hero synced")).toMatchObject({
      configStale: true,
      changed: [],
    });
    expect(read(HERO)).toBe("hero at 5");
  });

  it("does not judge a sync that names no identity", () => {
    run(configuredStart("native:aaa", 6));
    expect(write(undefined, "hero again")).toMatchObject({ changed: [HERO] });
  });

  it("retires a workspace for a start refused at planning, and no sync is written into it until a start lays one out", () => {
    run(configuredStart("native:aaa", 5));
    const retired = retire(6);
    expect(retired).toMatchObject({ retired: true });
    expect(ledgerConfig()).toBe("retired");
    expect(readFileSync(MARKER(), "utf8")).toBe("dirty:retired");
    expect(write("native:aaa", "draft for the old server")).toMatchObject({
      configStale: true,
      changed: [],
    });
    expect(read(HERO)).toBe("hero at 5");
    // The next start that is planned lays a workspace out and binds it.
    run(configuredStart("native:ccc", 7));
    expect(write("native:ccc", "hero synced")).toMatchObject({
      changed: [HERO],
    });
  });

  it("never retires a workspace a newer start laid out", () => {
    run(configuredStart("native:aaa", 6));
    expect(retire(5)).toMatchObject({ retired: false });
    expect(ledgerConfig()).toBe("native:aaa");
    expect(write("native:aaa", "hero synced")).toMatchObject({
      changed: [HERO],
    });
  });

  it("never retires a workspace a higher claim owns, and registers its own claim when it is the newest", () => {
    run(configuredStart("native:aaa", 5, claim(4, "newer")));
    expect(retire(5, claim(3, "older"))).toMatchObject({
      retired: false,
      ownership: "superseded",
    });
    expect(ledgerConfig()).toBe("native:aaa");
    expect(retire(5, claim(5, "newest"))).toMatchObject({
      retired: true,
      ownership: "owner",
    });
    expect(ledgerConfig()).toBe("retired");
    // An older start can no longer lay out over it.
    expect(run(configuredStart("native:aaa", 5, claim(4, "newer")))).toMatchObject({
      ownership: "superseded",
    });
  });

  it("refuses a draft content sync into a workspace laid out for another identity", () => {
    run(configuredStart("native:aaa", 5));
    writeFileSync(
      contentFile(),
      JSON.stringify({ contentTicket: 1, contentHash: "h1", templates: {} }),
    );
    writeFileSync(instanceFile(), "server-1");
    const content = (config: string, ticket: number) =>
      run({
        op: "content",
        path: contentFile(),
        instancePath: instanceFile(),
        content: JSON.stringify({
          contentTicket: ticket,
          contentHash: `h${ticket}`,
          templates: {},
        }),
        config,
      } as never) as unknown as { outcome: string; ticket: number };
    expect(content("native:bbb", 2)).toMatchObject({ outcome: "config-stale" });
    expect(
      JSON.parse(readFileSync(contentFile(), "utf8")).contentTicket,
    ).toBe(1);
    expect(content("native:aaa", 3)).toMatchObject({ outcome: "written" });
  });
});
