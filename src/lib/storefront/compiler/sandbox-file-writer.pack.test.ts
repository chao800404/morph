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
