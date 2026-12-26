import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pullSandboxFiles,
  reuseWorkspaceBinaries,
  SANDBOX_BINARY_REUSE_SCRIPT,
  SANDBOX_FILE_PULL_SCRIPT,
  type SandboxFilePullPlan,
} from "./sandbox-file-pull";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const TOKEN = "a".repeat(64);

describe("the container's own file reads", () => {
  let root: string;
  let server: Server;
  let bodies: Buffer[];
  let inFlight: number;
  let most: number;
  let asked: string[];

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "morph-pull-"));
    bodies = [];
    inFlight = most = 0;
    asked = [];
    server = createServer((request, response) => {
      if (request.headers["x-morph-transfer"] !== TOKEN) {
        response.writeHead(403).end();
        return;
      }
      asked.push(request.url!);
      inFlight += 1;
      most = Math.max(most, inFlight);
      setTimeout(() => {
        inFlight -= 1;
        const [first, last = first] = request.url!.slice(1).split("-").map(Number);
        const named = bodies.slice(first!, last! + 1);
        const body = named.length > 0 ? Buffer.concat(named) : undefined;
        if (!body) response.writeHead(404).end();
        else response.writeHead(200, { "content-length": body.length }).end(body);
      }, 5);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(root, { recursive: true, force: true });
  });

  const run = (
    plan: Omit<SandboxFilePullPlan, "origin" | "token">,
    token = TOKEN,
    env = process.env,
  ) => {
    const script = path.join(root, "pull.cjs");
    const planPath = path.join(root, "plan.json");
    writeFileSync(script, SANDBOX_FILE_PULL_SCRIPT);
    writeFileSync(
      planPath,
      JSON.stringify({
        origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        token,
        ...plan,
      }),
    );
    return new Promise<{ code: number; stdout: string; stderr: string; left: boolean }>((done) =>
      execFile(process.execPath, [script, planPath], { env }, (error, stdout, stderr) =>
        done({
          code: error ? Number(error.code) : 0,
          stdout,
          stderr,
          left: existsSync(planPath) || existsSync(script),
        }),
      ),
    );
  };
  const file = (index: number, target: string, bytes = bodies[index]!) => ({
    index,
    path: path.join(root, target),
    sizeBytes: bytes.length,
    sha256: sha256(bytes),
  });

  it("writes every file, many at a time, and removes itself and its plan", async () => {
    bodies = Array.from({ length: 120 }, (_, i) => Buffer.alloc(i * 1000, i));
    // None beside the one listed before it, so each is its own request.
    const files = bodies.map((_, i) => file(i, `out/d${i % 3}/f ${i}.bin`)).reverse();
    expect(await run({ files })).toMatchObject({ code: 0, stderr: "", left: false });
    files.reverse();
    files.forEach((f, i) => expect(readFileSync(f.path).equals(bodies[i]!)).toBe(true));
    // Each read waits on a round trip, not on bandwidth.
    expect(most).toBeGreaterThan(8);
    expect(most).toBeLessThanOrEqual(24);
  });

  it("moves what the container was started with into place, and asks for the rest", async () => {
    bodies = ["one", "two", "three", "four"].map((text) => Buffer.from(text));
    const kept = path.join(root, "kept");
    mkdirSync(kept);
    const hold = (i: number, bytes = bodies[i]!) =>
      writeFileSync(path.join(kept, sha256(bodies[i]!)), bytes);
    hold(0);
    // One of another size is not that file.
    hold(1, Buffer.from("tw"));
    const files = [
      file(0, "out/a"),
      file(1, "out/b"),
      file(2, "out/c"),
      file(3, "out/d"),
      // The same bytes a second time.
      { ...file(0, "out/again") },
    ];
    const ran = await run({ kept, files });
    expect(ran).toMatchObject({ code: 0, stderr: "" });
    expect(files.map((f) => readFileSync(f.path, "utf8"))).toEqual([
      "one", "two", "three", "four", "one",
    ]);
    expect(asked).toEqual(["/1-3"]);
    expect(JSON.parse(ran.stdout)).toEqual({ keptFiles: 2, keptMs: expect.any(Number) });
    expect(existsSync(path.join(kept, sha256(bodies[0]!)))).toBe(false);
  });

  it("asks for every file where the container was started with none", async () => {
    bodies = [Buffer.from("one"), Buffer.from("two")];
    const files = bodies.map((_, i) => file(i, `out/${i}`));
    expect(await run({ kept: path.join(root, "absent"), files })).toMatchObject({ code: 0 });
    expect(asked).toEqual(["/0-1"]);
  });

  it("moves an archive that is unpacked already, and reads it where it is not", async () => {
    const plan = archive();
    const kept = path.join(root, "kept-archive");
    mkdirSync(kept);
    writeFileSync(path.join(kept, "held"), "held");
    const directory = path.join(root, "new", "place");
    expect(await run({ archive: { ...plan, directory, kept } })).toMatchObject({
      code: 0,
      stdout: '{"keptArchive":1}',
    });
    expect(readFileSync(path.join(directory, "held"), "utf8")).toBe("held");
    expect(asked).toEqual([]);

    const read = await run({ archive: { ...plan, kept } });
    expect(read).toMatchObject({ code: 0, stderr: "" });
    expect(asked.length).toBeGreaterThan(0);
  });

  // What overlayfs answers for a directory of a lower layer: a snapshot in
  // Docker (2026-12-23).
  it("copies an unpacked archive that cannot be moved", async () => {
    const plan = archive();
    const kept = path.join(root, "kept-archive");
    mkdirSync(path.join(kept, "deps"), { recursive: true });
    writeFileSync(path.join(kept, "deps", "held"), "held");
    const refuse = path.join(root, "refuse.cjs");
    writeFileSync(
      refuse,
      'require("node:fs").renameSync = () => { throw new Error("EXDEV"); };',
    );
    const directory = path.join(root, "new", "place");
    const ran = await run({ archive: { ...plan, directory, kept } }, TOKEN, {
      ...process.env,
      NODE_OPTIONS: `--require=${refuse}`,
    });
    expect(ran).toMatchObject({ code: 0, stdout: '{"keptArchive":1}' });
    expect(readFileSync(path.join(directory, "deps", "held"), "utf8")).toBe("held");
    expect(asked).toEqual([]);
  });

  // One answer takes about 0.2 s on Cloudflare: 737 of a site's 971 files
  // were under 100 kB and took most of the time (2026-12-23).
  it("asks for small files that follow each other together, each checked", async () => {
    bodies = [
      ...Array.from({ length: 70 }, (_, i) => Buffer.alloc(i, i)),
      Buffer.alloc(1_500_000, 1),
      Buffer.alloc(1_500_000, 2),
    ];
    const files = bodies.map((_, i) => file(i, `out/f${i}`));
    expect(await run({ files })).toMatchObject({ code: 0, stderr: "" });
    files.forEach((f, i) => expect(readFileSync(f.path).equals(bodies[i]!)).toBe(true));
    expect([...asked].sort()).toEqual(["/0-31", "/32-63", "/64-69", "/70", "/71"]);

    const wrong = files.slice(0, 5).map((f) => ({ ...f }));
    wrong[3]!.sha256 = sha256(Buffer.from("other"));
    expect((await run({ files: wrong })).stderr).toContain("MORPH_PULL_DIGEST");
    const short = files.slice(0, 5).map((f) => ({ ...f }));
    short[4]!.sizeBytes += 1;
    expect((await run({ files: short })).stderr).toContain("MORPH_PULL_SIZE");
  });

  it("copies files it read earlier, each checked again", async () => {
    const bytes = Buffer.from("abc");
    const held = path.join(root, "held");
    mkdirSync(held);
    writeFileSync(path.join(held, sha256(bytes)), bytes);
    const files = [file(0, "out/a.png", bytes), file(0, "out/deep/b.png", bytes)];
    expect((await run({ from: held, files })).code).toBe(0);
    files.forEach((f) => expect(readFileSync(f.path).equals(bytes)).toBe(true));
    expect(readFileSync(path.join(held, sha256(bytes))).equals(bytes)).toBe(true);
    writeFileSync(path.join(held, sha256(bytes)), "abd");
    expect((await run({ from: held, files })).stderr).toContain("MORPH_PULL_DIGEST");
    rmSync(path.join(held, sha256(bytes)));
    expect((await run({ from: held, files })).code).toBe(1);
  });

  it("fails on bytes that are not the file's", async () => {
    bodies = [Buffer.from("abc")];
    const wrong = { ...file(0, "out/a"), sha256: sha256(Buffer.from("abd")) };
    const result = await run({ files: [wrong] });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("MORPH_PULL_DIGEST");
    const short = { ...file(0, "out/a"), sizeBytes: 2 };
    expect((await run({ files: [short] })).code).toBe(1);
  });

  it("fails when a read is refused, without naming the token", async () => {
    bodies = [Buffer.from("abc")];
    const result = await run({ files: [file(0, "out/a")] }, "b".repeat(64));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("MORPH_PULL_STATUS_403");
    expect(result.stderr).not.toContain("b".repeat(64));
  });

  const archive = (count = 2, compression: "gzip" | "zstd" = "gzip") => {
    const source = path.join(root, "source");
    mkdirSync(path.join(source, "node_modules/p"), { recursive: true });
    writeFileSync(path.join(source, "node_modules/p/index.js"), Buffer.alloc(300_000, "x"));
    const tar = execFileSync("tar", ["-cf", "-", "-C", source, "node_modules"]);
    const whole = compression === "zstd" ? zstdCompressSync(tar) : gzipSync(tar);
    const at = Math.ceil(whole.length / count);
    bodies = Array.from({ length: count }, (_, i) => whole.subarray(i * at, (i + 1) * at));
    return {
      directory: path.join(root, "unpacked"),
      compression,
      sha256: sha256(whole),
      parts: bodies.map((bytes, index) => ({
        index,
        sizeBytes: bytes.length,
        sha256: sha256(bytes),
      })),
    };
  };

  it.each(["gzip", "zstd"] as const)("unpacks a %s archive from its parts, in order", async (compression) => {
    const plan = archive(7, compression);
    expect(await run({ archive: plan })).toMatchObject({ code: 0 });
    expect(
      readFileSync(path.join(plan.directory, "node_modules/p/index.js")).length,
    ).toBe(300_000);
  });

  it("reads an archive's parts ahead, no more than a bounded number held", async () => {
    const plan = archive(60);
    expect(await run({ archive: plan })).toMatchObject({ code: 0, stderr: "" });
    expect(most).toBeGreaterThan(4);
    expect(most).toBeLessThanOrEqual(10);
  });

  // What bsdtar does: the archive's end is in it before its last bytes are.
  it.each([
    ["has exited", "exit 0"],
    ["takes no more, and exits later", "exec 0<&-; sleep 0.3; exit 0"],
  ])("checks the whole archive when tar %s before the last part", async (_name, does) => {
    const plan = archive(60);
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "tar"), `#!/bin/sh\n${does}\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    expect(await run({ archive: plan }, TOKEN, env)).toMatchObject({ code: 0, stderr: "" });
    const whole = { ...plan, sha256: "0".repeat(64) };
    expect((await run({ archive: whole }, TOKEN, env)).stderr).toContain("MORPH_PULL_ARCHIVE_DIGEST");
    writeFileSync(path.join(bin, "tar"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
    expect((await run({ archive: plan }, TOKEN, env)).stderr).toContain("MORPH_PULL_TAR_2");
  });

  it("fails a zstd archive that ends early or is not one, with its digests right", async () => {
    const plan = archive(1, "zstd");
    for (const bytes of [bodies[0]!.subarray(0, -20), Buffer.from("not an archive")]) {
      bodies = [bytes];
      const part = { index: 0, sizeBytes: bytes.length, sha256: sha256(bytes) };
      const result = await run({
        archive: { ...plan, sha256: part.sha256, parts: [part] },
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("MORPH_PULL_TAR_");
    }
  });

  it("says how long it waited for reads and for the unpacking", async () => {
    const result = await run({ archive: archive() });
    expect(JSON.parse(result.stdout)).toEqual({
      readWaitMs: expect.any(Number),
      unpackWaitMs: expect.any(Number),
    });
    bodies = [Buffer.from("abc")];
    expect((await run({ files: [file(0, "out/a")] })).stdout).toBe("");
  });

  it("fails an archive whose part or whole is not the recorded one", async () => {
    const plan = archive();
    const part = { ...plan, parts: [plan.parts[0]!, { ...plan.parts[1]!, sha256: "0".repeat(64) }] };
    expect((await run({ archive: part })).stderr).toContain("MORPH_PULL_DIGEST");
    const whole = { ...plan, sha256: "0".repeat(64) };
    expect((await run({ archive: whole })).stderr).toContain("MORPH_PULL_ARCHIVE_DIGEST");
    // One recorded by its parts alone is checked by those.
    const { sha256: _whole, ...byParts } = plan;
    expect(await run({ archive: byParts })).toMatchObject({ code: 0, stderr: "" });
    const { sha256: _other, ...badPart } = part;
    expect((await run({ archive: badPart })).stderr).toContain("MORPH_PULL_DIGEST");
  });

  it("leaves no tar behind that still writes once a part was refused", async () => {
    const plan = archive();
    const bin = path.join(root, "bin");
    const late = path.join(root, "late");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "tar"),
      `#!/bin/sh\ncat > /dev/null\nsleep 0.3\ntouch '${late}'\n`,
      { mode: 0o755 },
    );
    const part = { ...plan, parts: [plan.parts[0]!, { ...plan.parts[1]!, sha256: "0".repeat(64) }] };
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    expect((await run({ archive: part }, TOKEN, env)).stderr).toContain("MORPH_PULL_DIGEST");
    await new Promise((done) => setTimeout(done, 600));
    expect(existsSync(late)).toBe(false);
  });
});

describe("pullSandboxFiles", () => {
  const wanted = {
    files: [{ key: "theme-source/k", path: "/tmp/stage/a", sizeBytes: 3, sha256: "1".repeat(64) }],
    archive: {
      directory: "/opt/x",
      compression: "zstd" as const,
      sha256: "2".repeat(64),
      parts: [{ key: "theme-deps/p", sizeBytes: 4, sha256: "3".repeat(64) }],
    },
  };
  const session = (exitCode = 0, token: string | null = TOKEN) => {
    const written = new Map<string, string>();
    return {
      written,
      writeFile: vi.fn(async (file: string, content: string) => void written.set(file, content)),
      exec: vi.fn(async (_command: string) => ({
        success: exitCode === 0,
        exitCode,
        stderr: exitCode ? "MORPH_PULL_DIGEST" : "",
      })),
      openFileTransfer: vi.fn(async () => token),
    };
  };

  it("opens a transfer of exactly these objects and gives the container no key", async () => {
    const s = session();
    expect(await pullSandboxFiles(s, wanted)).toBe(true);
    expect(s.openFileTransfer).toHaveBeenCalledWith([
      { key: "theme-source/k", sizeBytes: 3 },
      { key: "theme-deps/p", sizeBytes: 4 },
    ]);
    const command = /^node (\S+) (\S+)$/.exec(s.exec.mock.calls[0]![0])!;
    expect(s.written.get(command[1]!)).toBe(SANDBOX_FILE_PULL_SCRIPT);
    expect(JSON.parse(s.written.get(command[2]!)!)).toEqual({
      origin: "http://files.morph.internal",
      token: TOKEN,
      files: [{ index: 0, path: "/tmp/stage/a", sizeBytes: 3, sha256: "1".repeat(64) }],
      archive: {
        directory: "/opt/x",
        compression: "zstd",
        sha256: "2".repeat(64),
        parts: [{ index: 1, sizeBytes: 4, sha256: "3".repeat(64) }],
      },
    });
    expect([...s.written.values()].join()).not.toContain("theme-source/k");
  });

  it("says where the container may hold them, in a transfer that opened only", async () => {
    const s = session();
    const held = { ...wanted, kept: "/opt/k", archive: { ...wanted.archive, kept: "/opt/v" } };
    await pullSandboxFiles(s, held);
    const plan = JSON.parse([...s.written.values()].find((text) => text.startsWith("{"))!);
    expect(plan).toMatchObject({ kept: "/opt/k", archive: { kept: "/opt/v" } });
    // None opens once Theme code may have run and changed what is there.
    const closed = session(0, null);
    expect(await pullSandboxFiles(closed, held)).toBe(false);
    expect(closed.written.size).toBe(0);
  });

  it("lists files by size, so the small ones follow each other", async () => {
    const s = session();
    const at = (key: string, sizeBytes: number) => ({ key, path: `/tmp/${key}`, sizeBytes, sha256: "1".repeat(64) });
    await pullSandboxFiles(s, { files: [at("big", 9), at("small", 1), at("middle", 5)] });
    expect(s.openFileTransfer).toHaveBeenCalledWith([
      { key: "small", sizeBytes: 1 },
      { key: "middle", sizeBytes: 5 },
      { key: "big", sizeBytes: 9 },
    ]);
    const plan = JSON.parse([...s.written.values()].find((text) => text.startsWith("{"))!);
    expect(plan.files.map((f: { index: number; path: string }) => [f.index, f.path])).toEqual([
      [0, "/tmp/small"],
      [1, "/tmp/middle"],
      [2, "/tmp/big"],
    ]);
  });

  it("answers false, for the caller to write the files, where no transfer opens or the reads fail", async () => {
    const closed = session(0, null);
    expect(await pullSandboxFiles(closed, wanted)).toBe(false);
    expect(closed.exec).not.toHaveBeenCalled();
    const { openFileTransfer: _none, ...without } = session();
    expect(await pullSandboxFiles(without, wanted)).toBe(false);
    expect(await pullSandboxFiles(session(1), wanted)).toBe(false);
  });

  it("logs the container's own split of the time, and nothing else it printed", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const logged = async (stdout: string) => {
      const s = session();
      s.exec.mockResolvedValue({ success: true, exitCode: 0, stderr: "", stdout } as never);
      expect(await pullSandboxFiles(s, wanted)).toBe(true);
      return JSON.parse(info.mock.calls.at(-1)![0] as string);
    };
    expect(await logged('{"readWaitMs":12,"unpackWaitMs":34,"token":"x"}')).toMatchObject({
      readWaitMs: 12,
      unpackWaitMs: 34,
    });
    expect(info.mock.calls.at(-1)![0]).not.toContain('"token"');
    expect(await logged("not json")).not.toHaveProperty("readWaitMs");
    info.mockRestore();
  });

  it("does not hide a container that failed", async () => {
    const s = session();
    s.exec.mockRejectedValue(new Error("container gone"));
    await expect(pullSandboxFiles(s, wanted)).rejects.toThrow("container gone");
  });
});

describe("reuseWorkspaceBinaries", () => {
  it("reuses only regular files matching sizeBytes and sha256, and skips tampered/wrong-size/symlink/missing files", async () => {
    const testRoot = mkdtempSync(path.join(tmpdir(), "morph-reuse-test-"));
    try {
      const goodBytes = Buffer.from("hello-binary-world");
      const goodHash = sha256(goodBytes);
      const badBytes = Buffer.from("tampered-bytes!!!!");
      const goodFrom = path.join(testRoot, "ws/good.png");
      const tamperedFrom = path.join(testRoot, "ws/tampered.png");
      const wrongSizeFrom = path.join(testRoot, "ws/size.png");
      const linkFrom = path.join(testRoot, "ws/link.png");
      const missingFrom = path.join(testRoot, "ws/missing.png");
      const goodTo = path.join(testRoot, "stage/good.png");
      const tamperedTo = path.join(testRoot, "stage/tampered.png");
      const wrongSizeTo = path.join(testRoot, "stage/size.png");
      const linkTo = path.join(testRoot, "stage/link.png");
      const missingTo = path.join(testRoot, "stage/missing.png");

      mkdirSync(path.join(testRoot, "ws"), { recursive: true });
      writeFileSync(goodFrom, goodBytes);
      writeFileSync(tamperedFrom, badBytes);
      writeFileSync(wrongSizeFrom, Buffer.from("short"));
      symlinkSync(goodFrom, linkFrom);

      const scriptPath = path.join(testRoot, "reuse.cjs");
      const planPath = path.join(testRoot, "reuse.json");
      const files = [
        { from: goodFrom, path: goodTo, sizeBytes: goodBytes.length, sha256: goodHash },
        { from: tamperedFrom, path: tamperedTo, sizeBytes: goodBytes.length, sha256: goodHash },
        { from: wrongSizeFrom, path: wrongSizeTo, sizeBytes: goodBytes.length, sha256: goodHash },
        { from: linkFrom, path: linkTo, sizeBytes: goodBytes.length, sha256: goodHash },
        { from: missingFrom, path: missingTo, sizeBytes: goodBytes.length, sha256: goodHash },
      ];
      const written = new Map<string, string>();
      const mockSession = {
        writeFile: vi.fn(async (file: string, content: string) => {
          written.set(file, content);
          writeFileSync(file.endsWith(".cjs") ? scriptPath : planPath, content);
        }),
        exec: vi.fn(async () => {
          const stdout = execFileSync(process.execPath, [scriptPath, planPath], {
            encoding: "utf8",
          });
          return {
            success: true,
            exitCode: 0,
            stdout,
            stderr: "",
          };
        }),
      };

      const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
      try {
        const result = await reuseWorkspaceBinaries(mockSession, files);
        expect([...result.reused]).toEqual([goodTo]);
        expect(written.get([...written.keys()][0]!)).toBe(
          SANDBOX_BINARY_REUSE_SCRIPT,
        );
        expect(readFileSync(goodTo)).toEqual(goodBytes);
        expect(existsSync(tamperedTo)).toBe(false);
        expect(existsSync(wrongSizeTo)).toBe(false);
        expect(existsSync(linkTo)).toBe(false);
        expect(existsSync(missingTo)).toBe(false);
      } finally {
        info.mockRestore();
      }
    } finally {
      rmSync(testRoot, { recursive: true, force: true });
    }
  });

  it("fails closed with empty reused set on exec failure", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const result = await reuseWorkspaceBinaries(
        {
          writeFile: vi.fn(async () => undefined),
          exec: vi.fn(async () => ({
            success: false,
            exitCode: 1,
            stdout: "",
            stderr: "boom",
          })),
        },
        [
          {
            from: "/workspace/public/a.png",
            path: "/tmp/stage/public/a.png",
            sizeBytes: 3,
            sha256: "a".repeat(64),
          },
        ],
      );
      expect(result.reused.size).toBe(0);
    } finally {
      info.mockRestore();
    }
  });
});
