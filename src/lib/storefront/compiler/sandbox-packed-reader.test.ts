// @vitest-environment node
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SANDBOX_PACK_MAX_FILES } from "./sandbox-file-writer";
import {
  sandboxCheckReader,
  sandboxPackedReader,
  type SandboxListedFile,
} from "./sandbox-packed-reader";
import { patternBytes } from "./stored-artifact-object.test-support";

/**
 * A build's files read out of a sandbox several to a call.
 *
 * Every call to a sandbox is a request the invocation makes, and a Worker
 * invocation makes at most 10,000 by default. A build leaves up to 5000
 * files, and each is already one put to storage, so a read per file from the
 * container as well would be the whole budget. The join is run here by a
 * real shell over real files; the calls are counted by the session.
 */

const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "morph-read-pack-"));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A directory of files, a real `sh`, and a count of what was asked of it. */
function shellSession(name: string, files: ReadonlyArray<[string, Uint8Array]>) {
  const base = join(root, name);
  const dist = join(base, "dist");
  for (const [path, bytes] of files) {
    mkdirSync(dirname(join(dist, path)), { recursive: true });
    writeFileSync(join(dist, path), bytes);
  }
  const calls = { exec: [] as string[], readBytes: [] as string[] };
  const listed: SandboxListedFile[] = files.map(([path, bytes]) => ({
    path,
    size: bytes.byteLength,
    sha256: sha(bytes),
  }));
  return {
    dist,
    pack: join(base, "pack"),
    listed,
    calls,
    session: {
      exec(command: string) {
        calls.exec.push(command);
        return new Promise<{ success: boolean; exitCode: number; stderr: string }>(
          (resolve) => {
            execFile("sh", ["-c", command], (error, _stdout, stderr) => {
              const exitCode =
                error && typeof error.code === "number"
                  ? error.code
                  : error
                    ? 1
                    : 0;
              resolve({ success: exitCode === 0, exitCode, stderr });
            });
          },
        );
      },
      async readBytes(path: string) {
        calls.readBytes.push(path);
        return new Uint8Array(readFileSync(path));
      },
    },
  };
}

const FILES: Array<[string, Uint8Array]> = [
  ["index.html", new TextEncoder().encode("<!doctype html><p>home</p>\n")],
  ["assets/empty.txt", new Uint8Array(0)],
  // Every byte value, a NUL and newlines among them.
  ["assets/all.bin", Uint8Array.from({ length: 1024 }, (_, i) => i % 256)],
  // Names a shell would read: a space, a quote, a substitution.
  ["assets/big scene's $(id).glb", patternBytes(3, 0, 70_000)],
  ["assets/deep/er/x.css", patternBytes(4, 0, 4097)],
  ["assets/last.bin", patternBytes(5, 0, 1)],
];

describe("a run of listed files, joined by a real shell", () => {
  it("hands back every file byte for byte, in one command and one read", async () => {
    const box = shellSession("exact", FILES);
    const read = sandboxPackedReader(box.session, {
      root: box.dist,
      files: box.listed,
      packPath: box.pack,
    });
    for (const [path, bytes] of FILES) {
      expect(await read(path), path).toEqual(bytes);
    }
    expect(box.calls.exec).toHaveLength(1);
    expect(box.calls.readBytes).toEqual([box.pack]);
  });

  it("isolates overlapping shell packs and still rejects changed bytes in either lane", async () => {
    const box = shellSession("overlap", FILES);
    writeFileSync(join(box.dist, FILES[2]![0]), new Uint8Array(1024));
    writeFileSync(join(box.dist, FILES[4]![0]), new Uint8Array(4097));
    const read = sandboxPackedReader(box.session, {
      root: box.dist, files: box.listed, packPath: box.pack,
      maxPackFiles: 2, overlapPacks: true,
    });
    const results = await Promise.allSettled(FILES.map(([path]) => read(path)));
    for (const [index, result] of results.entries()) {
      if (index === 2 || index === 4) {
        expect(result).toMatchObject({ status: "rejected", reason: expect.objectContaining({
          message: expect.stringContaining("ARTIFACT_HASH_MISMATCH"),
        }) });
      } else {
        expect(result).toEqual({ status: "fulfilled", value: FILES[index]![1] });
      }
    }
    expect(box.calls.exec).toHaveLength(3);
  });

  it("refuses a file whose bytes changed after the listing, and gives the others", async () => {
    const box = shellSession("changed", FILES);
    // Same length, other bytes: only its hash can tell.
    writeFileSync(join(box.dist, "assets/deep/er/x.css"), patternBytes(9, 0, 4097));
    const read = sandboxPackedReader(box.session, {
      root: box.dist,
      files: box.listed,
      packPath: box.pack,
    });
    await expect(read("assets/deep/er/x.css")).rejects.toThrow(
      /^ARTIFACT_HASH_MISMATCH: Artifact "assets\/deep\/er\/x\.css"/,
    );
    expect(await read("index.html")).toEqual(FILES[0]![1]);
    expect(await read("assets/last.bin")).toEqual(FILES[5]![1]);
  });

  it("uses nothing of a run whose length is not the listed one: each file is then its own read", async () => {
    const box = shellSession("grew", FILES);
    const grown = patternBytes(9, 0, 4098);
    writeFileSync(join(box.dist, "assets/deep/er/x.css"), grown);
    const read = sandboxPackedReader(box.session, {
      root: box.dist,
      files: box.listed,
      packPath: box.pack,
    });
    // Handed on as read, for the caller's own check against the listing to
    // refuse, as when every file had its own read; never a piece cut at the
    // wrong place.
    expect(await read("index.html")).toEqual(FILES[0]![1]);
    expect(await read("assets/deep/er/x.css")).toEqual(grown);
    expect(box.calls.readBytes).toContain(join(box.dist, "index.html"));
    expect(box.calls.readBytes).toContain(
      join(box.dist, "assets/deep/er/x.css"),
    );
  });

  it("fails when a listed file is no longer there", async () => {
    const box = shellSession("gone", FILES);
    rmSync(join(box.dist, "assets/all.bin"));
    const read = sandboxPackedReader(box.session, {
      root: box.dist,
      files: box.listed,
      packPath: box.pack,
    });
    await expect(read("index.html")).rejects.toThrow(/^ARTIFACT_UNREADABLE: /);
  });

  it("refuses a path the listing does not hold", async () => {
    const box = shellSession("unlisted", FILES);
    const read = sandboxPackedReader(box.session, {
      root: box.dist,
      files: box.listed,
      packPath: box.pack,
    });
    await expect(read("../secret")).rejects.toThrow(/^ARTIFACT_UNREADABLE: /);
    expect(box.calls.exec).toEqual([]);
    expect(box.calls.readBytes).toEqual([]);
  });
});

/** A sandbox of files held in memory, counting what is asked of it. */
function countingSession(files: ReadonlyMap<string, Uint8Array>) {
  const calls = { exec: 0, readBytes: 0, largest: 0 };
  let pack: Uint8Array | null = null;
  let packPath = "";
  return {
    calls,
    session: {
      async exec(command: string) {
        calls.exec += 1;
        const words = [...command.matchAll(/'([^']*)'/g)].map((m) => m[1]!);
        packPath = words.at(-1)!;
        pack = Buffer.concat(words.slice(0, -1).map((path) => files.get(path)!));
        return { success: true, exitCode: 0, stderr: "" };
      },
      async readBytes(path: string) {
        calls.readBytes += 1;
        const bytes = path === packPath ? pack! : files.get(path)!;
        calls.largest = Math.max(calls.largest, bytes.byteLength);
        return new Uint8Array(bytes);
      },
    },
  };
}

describe("how many calls a build's files cost a sandbox to read", () => {
  const PART = 3 * 1024 * 1024;

  it("reads 5000 small files in a few hundred calls, not 5000", async () => {
    const files = new Map<string, Uint8Array>();
    const listed: SandboxListedFile[] = [];
    for (let index = 0; index < 5000; index += 1) {
      const bytes = patternBytes(index, 0, 256 + (index % 64));
      files.set(`/w/dist/assets/f-${index}.bin`, bytes);
      listed.push({
        path: `assets/f-${index}.bin`,
        size: bytes.byteLength,
        sha256: sha(bytes),
      });
    }
    const box = countingSession(files);
    const read = sandboxPackedReader(box.session, {
      root: "/w/dist",
      files: listed,
      packPath: "/tmp/pack",
    });
    for (const file of listed) {
      const bytes = await read(file.path);
      expect(bytes.byteLength).toBe(file.size);
    }
    const packs = Math.ceil(5000 / SANDBOX_PACK_MAX_FILES);
    expect(box.calls).toMatchObject({ exec: packs, readBytes: packs });
    expect(box.calls.exec + box.calls.readBytes).toBeLessThan(200);
  });

  it("never reads more than a part at once, and a larger file on its own", async () => {
    const files = new Map<string, Uint8Array>();
    const listed: SandboxListedFile[] = [];
    const add = (name: string, size: number, seed: number) => {
      const bytes = patternBytes(seed, 0, size);
      files.set(`/w/dist/${name}`, bytes);
      listed.push({ path: name, size, sha256: sha(bytes) });
    };
    for (let index = 0; index < 10; index += 1) {
      add(`m-${index}.bin`, 1024 * 1024, index);
    }
    add("large.bin", PART + 1, 20);
    add("after.bin", 10, 21);
    const box = countingSession(files);
    const read = sandboxPackedReader(box.session, {
      root: "/w/dist",
      files: listed,
      packPath: "/tmp/pack",
    });
    for (const file of listed) {
      expect(sha(await read(file.path))).toBe(file.sha256);
    }
    // Three runs of three megabytes, each a join and a read; then the tenth
    // megabyte, the large file and the last one, each with no neighbour that
    // fits beside it: a read of its own.
    expect(box.calls.exec).toBe(3);
    expect(box.calls.readBytes).toBe(6);
    expect(box.calls.largest).toBe(PART + 1);
  });

  it("holds one pack: a read out of order fetches the run that starts at its file", async () => {
    const files = new Map<string, Uint8Array>();
    const listed: SandboxListedFile[] = [];
    for (let index = 0; index < 200; index += 1) {
      const bytes = patternBytes(index, 0, 100);
      files.set(`/w/dist/f-${index}`, bytes);
      listed.push({ path: `f-${index}`, size: 100, sha256: sha(bytes) });
    }
    const box = countingSession(files);
    const read = sandboxPackedReader(box.session, {
      root: "/w/dist",
      files: listed,
      packPath: "/tmp/pack",
    });
    // All at once, as a store with several reads in flight would ask.
    const all = await Promise.all(listed.map((file) => read(file.path)));
    all.forEach((bytes, index) => expect(sha(bytes)).toBe(listed[index]!.sha256));
    expect(box.calls.exec).toBe(Math.ceil(200 / SANDBOX_PACK_MAX_FILES));
    expect(sha(await read("f-150"))).toBe(listed[150]!.sha256);
    expect(sha(await read("f-3"))).toBe(listed[3]!.sha256);
  });
});

it("overlaps two requested packs without mixing paths or fetching unrequested packs", async () => {
  const files = Array.from({ length: 10 }, (_, i) => ({
    path: "f" + i, size: 1, sha256: sha(new Uint8Array([i])),
  }));
  const packs = new Map<string, Uint8Array>();
  const active = new Set<string>();
  let peak = 0;
  let joins = 0;
  const read = sandboxPackedReader({
    async exec(command) {
      const [left, right, destination] = [...command.matchAll(/'([^']+)'/g)].map(m => m[1]!);
      expect(active.has(destination!)).toBe(false);
      joins++;
      packs.set(destination!, Uint8Array.of(Number(left!.slice(-1)), Number(right!.slice(-1))));
      return { success: true };
    },
    async readBytes(path) {
      active.add(path);
      peak = Math.max(peak, active.size);
      await new Promise(resolve => setTimeout(resolve, path.endsWith("-1") ? 1 : 8));
      active.delete(path);
      return packs.get(path)!;
    },
  }, { root: "/out", files, packPath: "/tmp/pack", maxPackFiles: 2, overlapPacks: true });
  const buffers = await Promise.all(files.slice(0, 8).map(file => read(file.path)));
  expect(buffers.map(bytes => bytes[0])).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(joins).toBe(4);
  expect(peak).toBe(2);
});

describe("the reader of the checks before anything is stored", () => {
  it("gives a Worker's modules, asked for one after another, in one read, and any other file on its own", async () => {
    const text = (value: string) => new TextEncoder().encode(value);
    const files: Array<[string, Uint8Array]> = [
      ...Array.from(
        { length: 40 },
        (_, i): [string, Uint8Array] => [
          `runtime/server/chunks/m${i}.mjs`,
          text(`export default ${i};`),
        ],
      ),
      ["runtime/server/wrangler.json", text("{}")],
      ["client/index.html", text("<p>home</p>")],
    ];
    const box = shellSession("checks", files);
    const read = sandboxCheckReader(box.session, {
      root: box.dist,
      files: box.listed,
      packPath: box.pack,
    });
    for (const [path, bytes] of files) {
      expect(await read(path), path).toEqual(bytes);
    }
    expect(box.calls.exec).toHaveLength(1);
    expect(box.calls.readBytes).toEqual([
      box.pack,
      join(box.dist, "runtime/server/wrangler.json"),
      join(box.dist, "client/index.html"),
    ]);
  });

  it("still refuses a module that is not the listed one", async () => {
    const box = shellSession("checks-changed", [
      ["a.mjs", patternBytes(1, 0, 90)],
      ["b.mjs", patternBytes(2, 0, 90)],
    ]);
    writeFileSync(join(box.dist, "b.mjs"), patternBytes(7, 0, 90));
    const read = sandboxCheckReader(box.session, {
      root: box.dist,
      files: box.listed,
      packPath: box.pack,
    });
    expect(await read("a.mjs")).toEqual(patternBytes(1, 0, 90));
    await expect(read("b.mjs")).rejects.toThrow(/^ARTIFACT_HASH_MISMATCH/);
  });
});
