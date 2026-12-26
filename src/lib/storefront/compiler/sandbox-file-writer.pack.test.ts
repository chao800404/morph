// @vitest-environment node
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sandboxFileSink } from "./sandbox-file-sink.test-support";
import {
  SANDBOX_PACK_MAX_FILES,
  sandboxBulkWriter,
  sandboxPackedWriter,
  sandboxUnpackCommand,
} from "./sandbox-file-writer";
import {
  StorageMeter,
  patternBytes,
  patternSha256,
} from "./stored-artifact-object.test-support";

/**
 * Small files written into a sandbox several to a call.
 *
 * Every call to a sandbox is a request the invocation makes, and a Worker
 * invocation makes at most 10,000 by default. A build is up to 5000 files,
 * and each already costs one fetch from storage, so a call per file to the
 * container as well would be the whole budget. The command that cuts a pack
 * into its files is run here by a real shell, since no stand-in can say
 * what `tail`, `head` and `sha256sum` do.
 */

const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

let root: string;
let shimPath = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "morph-pack-"));
  // The container has coreutils' `sha256sum`; a machine without it (macOS)
  // gets one made of the `shasum` it has.
  try {
    execFileSync("sh", ["-c", "command -v sha256sum"], { stdio: "ignore" });
  } catch {
    const bin = join(root, "shim-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "sha256sum"), '#!/bin/sh\nexec shasum -a 256 "$@"\n');
    chmodSync(join(bin, "sha256sum"), 0o755);
    shimPath = `${bin}:`;
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A session whose files are a directory and whose commands a real `sh` runs. */
function shellSession(name: string) {
  const base = join(root, name);
  const parts = join(base, "parts");
  mkdirSync(parts, { recursive: true });
  const calls = { writeFile: [] as string[], exec: [] as string[] };
  return {
    base,
    parts,
    calls,
    async writeFile(
      path: string,
      content: string,
      options?: { encoding?: string },
    ) {
      calls.writeFile.push(path);
      if (!path.startsWith(`${base}/`)) throw new Error(`outside: ${path}`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        path,
        options?.encoding === "base64"
          ? Buffer.from(content, "base64")
          : Buffer.from(content, "utf8"),
      );
    },
    exec(command: string) {
      calls.exec.push(command);
      return new Promise<{
        success: boolean;
        exitCode: number;
        stdout: string;
        stderr: string;
      }>((resolve) => {
        execFile(
          "sh",
          ["-c", command],
          { env: { ...process.env, PATH: `${shimPath}${process.env.PATH}` } },
          (error, stdout, stderr) => {
            const exitCode =
              error && typeof error.code === "number" ? error.code : error ? 1 : 0;
            resolve({ success: exitCode === 0, exitCode, stdout, stderr });
          },
        );
      });
    },
  };
}

const allBytes = Uint8Array.from({ length: 1024 }, (_, index) => index % 256);

describe("a pack of small files, cut by a real shell", () => {
  it("lands every file byte for byte, in one write and one command", async () => {
    const session = shellSession("exact");
    const files: Array<[string, Uint8Array]> = [
      ["server/index.js", new TextEncoder().encode("export default {};\n")],
      ["client/empty.txt", new Uint8Array(0)],
      // Every byte value, a NUL and newlines among them.
      ["client/assets/all.bin", allBytes],
      // Names a shell would read: a space, a quote, a substitution.
      ["client/big scene's $(id).glb", patternBytes(3, 0, 70_000)],
      ["client/deep/er/and/deeper/x.css", patternBytes(4, 0, 4097)],
      ["client/last.bin", patternBytes(5, 0, 1)],
    ];
    const writer = sandboxPackedWriter(session, {
      partsDirectory: session.parts,
    });
    for (const [path, bytes] of files) {
      await writer.write({
        path: `${session.base}/${path}`,
        body: bytes,
        sizeBytes: bytes.byteLength,
        // One file with no known SHA-256: held to the bytes that were sent.
        ...(path.endsWith("x.css") ? {} : { sha256: sha(bytes) }),
      });
    }
    // Nothing is in the sandbox for sure until what waits is written.
    expect(session.calls.writeFile).toEqual([]);
    await writer.flush();

    for (const [path, bytes] of files) {
      expect(
        new Uint8Array(readFileSync(`${session.base}/${path}`)),
        path,
      ).toEqual(bytes);
    }
    expect(session.calls.writeFile).toEqual([`${session.parts}/pack-0`]);
    expect(session.calls.exec).toHaveLength(1);
    // The pack is not left behind.
    expect(readdirSync(session.parts)).toEqual([]);
  });

  it("fails, and leaves no pack, when a file does not hash to its SHA-256", async () => {
    const session = shellSession("mismatch");
    const writer = sandboxPackedWriter(session, {
      partsDirectory: session.parts,
    });
    const good = patternBytes(1, 0, 300);
    const other = patternBytes(2, 0, 300);
    await writer.write({
      path: `${session.base}/a.bin`,
      body: good,
      sizeBytes: 300,
      sha256: sha(good),
    });
    await writer.write({
      path: `${session.base}/b.bin`,
      body: other,
      sizeBytes: 300,
      // The manifest's file is not the one storage gave.
      sha256: sha(good),
    });
    await expect(writer.flush()).rejects.toThrow(/SANDBOX_FILE_NOT_WRITTEN/);
    expect(readdirSync(session.parts)).toEqual([]);
  });

  it("fails when the pack is not there to be cut", async () => {
    const session = shellSession("gone");
    const bytes = patternBytes(1, 0, 10);
    const answered = await session.exec(
      sandboxUnpackCommand(`${session.parts}/pack-9`, [
        { path: `${session.base}/a.bin`, sizeBytes: 10, sha256: sha(bytes) },
        { path: `${session.base}/b.bin`, sizeBytes: 0, sha256: sha(new Uint8Array(0)) },
      ]),
    );
    expect(answered.success).toBe(false);
  });

  it("leaves the shell it ran in as it found it", async () => {
    const session = shellSession("options");
    const bytes = patternBytes(1, 0, 10);
    writeFileSync(`${session.parts}/pack-0`, Buffer.concat([bytes, bytes]));
    // A failing command after the unpack still lets the next one run: the
    // unpack turned no shell option on.
    const answered = await session.exec(
      `${sandboxUnpackCommand(`${session.parts}/pack-0`, [
        { path: `${session.base}/a.bin`, sizeBytes: 10, sha256: sha(bytes) },
        { path: `${session.base}/b.bin`, sizeBytes: 10, sha256: sha(bytes) },
      ])}; false; echo still-here`,
    );
    expect(answered.stdout.trim()).toBe("still-here");
    expect(existsSync(`${session.base}/b.bin`)).toBe(true);
  });
});

describe("Live Preview staging packs", () => {
  it("unpacks many files in one process and verifies their bytes on disk", async () => {
    const session = shellSession("preview");
    const writer = sandboxBulkWriter(session, {
      partsDirectory: session.parts,
      nodeUnpack: true,
    });
    const files = Array.from({ length: 64 }, (_, i) => ({
      path: `${session.base}/深い dir/${i} ' $(id).bin`,
      content: i === 0 ? new Uint8Array() : allBytes,
    }));
    try {
      for (const file of files) await writer.write(file);
      await writer.flush();
      const commands = session.calls.exec.filter((cmd) => cmd.startsWith("node -e "));
      expect(commands).toHaveLength(1);
      expect(commands[0]).not.toContain("tail -c");
      expect(session.calls.writeFile).toEqual([`${session.parts}/pack-0`]);
      expect(readdirSync(session.parts)).toEqual([]);
      for (const { path, content } of files) {
        expect(readFileSync(path).equals(content)).toBe(true);
      }
    } finally {
      await writer.close();
    }
  });

  it.each(["digest", "truncated", "extra"])("refuses a pack with a %s mismatch and cleans up", async (failure) => {
    const session = shellSession("preview-" + failure);
    const writeFile = session.writeFile;
    session.writeFile = async (path, content, options) => {
      const bytes = Buffer.from(content, "base64");
      if (failure === "digest") bytes[0] = 77;
      const altered = failure === "extra"
        ? Buffer.concat([bytes, Buffer.from([1])])
        : failure === "truncated" ? bytes.subarray(1) : bytes;
      await writeFile(path, altered.toString("base64"), options);
    };
    const writer = sandboxPackedWriter(session, { partsDirectory: session.parts, nodeUnpack: true });
    for (let i = 0; i < 32; i++) {
      await writer.write({ path: `${session.base}/${i}`, body: allBytes, sizeBytes: allBytes.length });
    }
    await expect(writer.flush()).rejects.toThrow("SANDBOX_FILE_NOT_WRITTEN");
    expect(readdirSync(session.parts)).toEqual([]);
  });
});

describe("how many calls stored files cost a sandbox", () => {
  const PARTS = "/workspace/x.parts";

  it("writes one small file in one call, as before", async () => {
    const sink = sandboxFileSink(new StorageMeter());
    const writer = sandboxPackedWriter(sink, { partsDirectory: PARTS });
    await writer.write({
      path: "/workspace/x/app.js",
      body: patternBytes(1, 0, 5000),
      sizeBytes: 5000,
      sha256: patternSha256(1, 5000),
    });
    await writer.flush();
    expect(sink.state.writes).toBe(1);
    expect(sink.commands).toEqual([]);
    expect(sink.files.get("/workspace/x/app.js")).toEqual({
      size: 5000,
      sha256: patternSha256(1, 5000),
    });
  });

  it("writes 5000 small files in a few hundred calls, not 5000", async () => {
    const sink = sandboxFileSink(new StorageMeter());
    const writer = sandboxPackedWriter(sink, { partsDirectory: PARTS });
    for (let index = 0; index < 5000; index += 1) {
      await writer.write({
        path: `/workspace/x/client/a/${index}.bin`,
        body: patternBytes(index, 0, 512),
        sizeBytes: 512,
        sha256: patternSha256(index, 512),
      });
    }
    await writer.flush();

    expect(sink.files.size).toBe(5000);
    expect(sink.files.get("/workspace/x/client/a/4999.bin")).toEqual({
      size: 512,
      sha256: patternSha256(4999, 512),
    });
    expect(sink.parts.size).toBe(0);
    const packs = Math.ceil(5000 / SANDBOX_PACK_MAX_FILES);
    expect(sink.state.writes + sink.state.execs).toBe(2 * packs);
    expect(sink.state.writes + sink.state.execs).toBeLessThanOrEqual(200);
  });

  it("stays within a few hundred calls for the sizes that pack worst", async () => {
    // The largest build there can be, a 1024th of its size so that it is
    // quick to make: 5000 files, a hundred of them one byte over a part
    // (each two parts and a join) with a one-byte file between every two
    // (each a pack of its own, written before the large file after it).
    const partBytes = 3 * 1024;
    const sink = sandboxFileSink(new StorageMeter());
    const writer = sandboxPackedWriter(sink, {
      partsDirectory: PARTS,
      partBytes,
    });
    let written = 0;
    for (let index = 0; index < 5000; index += 1) {
      const large = index < 200 && index % 2 === 1;
      const size = large ? partBytes + 1 : 1;
      written += size;
      await writer.write({
        path: `/workspace/x/client/${index}.bin`,
        body: patternBytes(index, 0, size),
        sizeBytes: size,
        sha256: patternSha256(index, size),
      });
    }
    await writer.flush();

    expect(written).toBeGreaterThan(100 * partBytes);
    expect(sink.files.size).toBe(5000);
    expect(sink.parts.size).toBe(0);
    expect(sink.state.writes + sink.state.execs).toBeLessThanOrEqual(600);
  });

  it("holds no more than a part's bytes between a pack and a large file", async () => {
    const partBytes = 3 * 1024;
    const meter = new StorageMeter();
    const sink = sandboxFileSink(meter);
    const writer = sandboxPackedWriter(sink, {
      partsDirectory: PARTS,
      partBytes,
    });
    const give = (seed: number, size: number) => {
      meter.pull(size);
      return patternBytes(seed, 0, size);
    };
    await writer.write({ path: "/w/a", body: give(1, 2000), sizeBytes: 2000 });
    await writer.write({ path: "/w/b", body: give(2, 900), sizeBytes: 900 });
    await writer.write({
      path: "/w/large",
      body: give(3, 4 * partBytes),
      sizeBytes: 4 * partBytes,
      sha256: patternSha256(3, 4 * partBytes),
    });
    await writer.flush();
    expect(sink.files.size).toBe(3);
    // The pack went out before the large file was begun.
    expect(sink.commands[0]).toContain("pack-0");
    expect(sink.commands[1]).toContain("/w/large");
  });

  it("refuses a body that is not the size it was described as", async () => {
    const sink = sandboxFileSink(new StorageMeter());
    const writer = sandboxPackedWriter(sink, { partsDirectory: PARTS });
    await expect(
      writer.write({
        path: "/w/short.bin",
        body: patternBytes(1, 0, 10),
        sizeBytes: 11,
      }),
    ).rejects.toThrow(/SANDBOX_FILE_SIZE/);
    await expect(
      writer.write({
        path: "/w/hash.bin",
        body: patternBytes(1, 0, 10),
        sizeBytes: 10,
        sha256: "not-a-hash",
      }),
    ).rejects.toThrow(/SANDBOX_FILE_SHA256/);
    await writer.flush();
    expect(sink.state.writes).toBe(0);
  });
});

describe("the unpack command on tools that are not GNU's", () => {
  // BSD `head` refuses `head -c 0` ("illegal byte count -- 0"), which failed
  // a pack holding an empty file on macOS. The container's tools are GNU's
  // today, and nothing promises they stay so.
  const empty = new Uint8Array(0);
  const a = patternBytes(1, 0, 3);
  const b = patternBytes(2, 0, 2);

  it("never asks head for zero bytes: an empty file is made by the shell", () => {
    const command = sandboxUnpackCommand("/p/pack-0", [
      { path: "/w/a", sizeBytes: 3, sha256: sha(a) },
      { path: "/w/empty", sizeBytes: 0, sha256: sha(empty) },
      { path: "/w/b", sizeBytes: 2, sha256: sha(b) },
    ]);
    expect(command).not.toMatch(/head -c 0(?!\d)/);
    expect(command).toContain(`: > '/w/empty' && [ "$(sha256sum < '/w/empty'`);
    // The file after it starts where the one before it ended.
    expect(command).toContain("tail -c +1 '/p/pack-0' | head -c 3 > '/w/a'");
    expect(command).toContain("tail -c +4 '/p/pack-0' | head -c 2 > '/w/b'");
  });

  it("cuts a pack that starts, ends and is made of empty files", async () => {
    const session = shellSession("empties");
    const files: Array<[string, Uint8Array]> = [
      ["first-empty.txt", empty],
      ["a.bin", a],
      ["mid/empty.txt", empty],
      ["b.bin", b],
      ["last-empty.txt", empty],
    ];
    const writer = sandboxPackedWriter(session, {
      partsDirectory: session.parts,
    });
    for (const [path, bytes] of files) {
      await writer.write({
        path: `${session.base}/${path}`,
        body: bytes,
        sizeBytes: bytes.byteLength,
        sha256: sha(bytes),
      });
    }
    await writer.flush();
    for (const [path, bytes] of files) {
      expect(
        new Uint8Array(readFileSync(`${session.base}/${path}`)),
        path,
      ).toEqual(bytes);
    }

    const only = shellSession("only-empties");
    const onlyWriter = sandboxPackedWriter(only, { partsDirectory: only.parts });
    for (const name of ["x", "y/z"]) {
      await onlyWriter.write({
        path: `${only.base}/${name}`,
        body: empty,
        sizeBytes: 0,
        sha256: sha(empty),
      });
    }
    await onlyWriter.flush();
    expect(readFileSync(`${only.base}/x`).byteLength).toBe(0);
    expect(readFileSync(`${only.base}/y/z`).byteLength).toBe(0);
    expect(only.calls.exec).toHaveLength(1);
  });

  it("refuses an empty file described by another file's SHA-256", async () => {
    const session = shellSession("empty-mismatch");
    const writer = sandboxPackedWriter(session, {
      partsDirectory: session.parts,
    });
    await writer.write({
      path: `${session.base}/a.bin`,
      body: a,
      sizeBytes: 3,
      sha256: sha(a),
    });
    await writer.write({
      path: `${session.base}/empty.txt`,
      body: empty,
      sizeBytes: 0,
      sha256: sha(a),
    });
    await expect(writer.flush()).rejects.toThrow(/SANDBOX_FILE_NOT_WRITTEN/);
  });
});

describe("a workspace laid out several files and directories to a call", () => {
  /** A session that answers everything, and keeps what it was asked. */
  function recorder(answer: { exitCode: number; stderr?: string } = { exitCode: 0 }) {
    const writes: string[] = [];
    const commands: string[] = [];
    return {
      writes,
      commands,
      session: {
        async writeFile(path: string) {
          writes.push(path);
        },
        async exec(command: string) {
          commands.push(command);
          return { success: answer.exitCode === 0, stderr: "", ...answer };
        },
      },
    };
  }

  it("makes the directories, the files and nothing else, by a real shell", async () => {
    const session = shellSession("bulk");
    const parts = `${session.base}/bulk-parts`;
    const bulk = sandboxBulkWriter(session, { partsDirectory: parts });
    await bulk.mkdirs([
      `${session.base}/src/routes`,
      `${session.base}/it's here/$(id)`,
    ]);
    const image = patternBytes(7, 0, 500);
    await bulk.write({
      path: `${session.base}/src/routes/index.tsx`,
      content: "export default () => \"héllo\";\n",
    });
    await bulk.write({
      path: `${session.base}/it's here/$(id)/hero.png`,
      content: image,
      sha256: sha(image),
    });
    await bulk.flush();
    await bulk.close();

    expect(readFileSync(`${session.base}/src/routes/index.tsx`, "utf8")).toBe(
      'export default () => "héllo";\n',
    );
    expect(
      new Uint8Array(readFileSync(`${session.base}/it's here/$(id)/hero.png`)),
    ).toEqual(image);
    // One command for the directories, a pack and its cut, the removal.
    expect(session.calls.exec).toHaveLength(3);
    expect(session.calls.writeFile).toHaveLength(1);
    expect(existsSync(parts)).toBe(false);
  });

  it("lays out 5000 files in 1200 directories in a few hundred calls, not 6200", async () => {
    const box = recorder();
    const bulk = sandboxBulkWriter(box.session, { partsDirectory: "/tmp/parts" });
    await bulk.mkdirs(
      Array.from({ length: 1200 }, (_, index) => `/workspace/public/d-${index}`),
    );
    for (let index = 0; index < 5000; index += 1) {
      await bulk.write({
        path: `/workspace/public/d-${index % 1200}/f-${index}.png`,
        content: patternBytes(index, 0, 300),
      });
    }
    await bulk.flush();
    await bulk.close();
    const packs = Math.ceil(5000 / SANDBOX_PACK_MAX_FILES);
    expect(box.writes).toHaveLength(packs);
    // The directories in one command, a cut per pack, the removal.
    expect(box.commands).toHaveLength(1 + packs + 1);
    expect(box.writes.length + box.commands.length).toBeLessThan(200);
  });

  it("keeps a directories command under the length a shell takes", async () => {
    const box = recorder();
    const bulk = sandboxBulkWriter(box.session, { partsDirectory: "/tmp/parts" });
    const directories = Array.from(
      { length: 2000 },
      (_, index) => `/workspace/${"d".repeat(90)}-${index}`,
    );
    await bulk.mkdirs(directories);
    expect(box.commands.length).toBeGreaterThan(1);
    expect(box.commands.length).toBeLessThan(10);
    for (const command of box.commands) {
      expect(command.length).toBeLessThanOrEqual(48_100);
      expect(command.startsWith("mkdir -p '")).toBe(true);
    }
    const made = box.commands.flatMap((command) =>
      [...command.matchAll(/'([^']*)'/g)].map((match) => match[1]!),
    );
    expect(made).toEqual(["/tmp/parts", ...directories]);
  });

  it("fails when directories were not made, and never on its own removal", async () => {
    const refused = recorder({ exitCode: 1, stderr: "mkdir: Read-only file system" });
    const bulk = sandboxBulkWriter(refused.session, {
      partsDirectory: "/tmp/parts",
    });
    await expect(bulk.mkdirs(["/workspace/a"])).rejects.toThrow(
      /^SANDBOX_DIRECTORY_NOT_MADE: .*Read-only file system/,
    );
    const gone = {
      writeFile: async () => {},
      exec: async (command: string) => {
        if (command.startsWith("rm ")) throw new Error("the container went away");
        return { success: true, exitCode: 0, stderr: "" };
      },
    };
    const closing = sandboxBulkWriter(gone, { partsDirectory: "/tmp/parts" });
    await closing.mkdirs(["/workspace/a"]);
    await expect(closing.close()).resolves.toBeUndefined();
  });

  it("overlaps pack flushes up to flushConcurrency with unique pack paths", async () => {
    const writes: string[] = [];
    const commands: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const session = {
      async writeFile(path: string) {
        writes.push(path);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 25));
        inFlight -= 1;
      },
      async exec(command: string) {
        commands.push(command);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 25));
        inFlight -= 1;
        return { success: true, exitCode: 0, stderr: "" };
      },
    };
    const bulk = sandboxBulkWriter(session, {
      partsDirectory: "/tmp/parts",
      maxPackFiles: 2,
      flushConcurrency: 3,
    });
    for (let index = 0; index < 8; index += 1) {
      await bulk.write({
        path: `/workspace/public/f-${index}.bin`,
        content: patternBytes(index, 0, 128),
      });
    }
    await bulk.flush();
    await bulk.close();
    expect(writes).toHaveLength(4);
    expect(new Set(writes).size).toBe(4);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(3);
  });

  it("waits for all in-flight pack flushes to settle before rejecting on failure", async () => {
    let settled = 0;
    let calls = 0;
    const session = {
      async writeFile() {
        calls += 1;
        const id = calls;
        await new Promise((resolve) => setTimeout(resolve, id === 1 ? 10 : 40));
        settled += 1;
        if (id === 1) throw new Error("pack 0 upload failed");
      },
      async exec() {
        return { success: true, exitCode: 0, stderr: "" };
      },
    };
    const writer = sandboxPackedWriter(session, {
      partsDirectory: "/tmp/parts",
      maxPackFiles: 2,
      flushConcurrency: 3,
    });
    for (let index = 0; index < 6; index += 1) {
      await writer.write({
        path: `/workspace/public/f-${index}.bin`,
        body: patternBytes(index, 0, 64),
        sizeBytes: 64,
      });
    }
    await expect(writer.flush()).rejects.toThrow(/pack 0 upload failed/);
    expect(settled).toBe(3);
  });
});

it("drains started packs before removing staging files on an aborted workspace", async () => {
  const events: string[] = [];
  const bulk = sandboxBulkWriter({
    async exec(cmd) {
      if (cmd.startsWith("rm -rf")) events.push("cleanup");
      return { success: true };
    },
    async writeFile(path) {
      await new Promise(resolve => setTimeout(resolve, 8));
      events.push(path);
    },
  }, { partsDirectory: "/parts", flushConcurrency: 2, maxPackFiles: 1 });
  await bulk.write({ path: "/first", content: "a" });
  await bulk.write({ path: "/waiting", content: "b" });
  await bulk.close();
  expect(events).toEqual(["/first", "cleanup"]);
});
