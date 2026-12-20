// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { createHash } from "node:crypto";
import { readSandboxUnpackCommand } from "./sandbox-file-sink.test-support";
import {
  encodeBase64,
  sandboxBulkWriter,
  writeSandboxWorkspaceFile,
  type SandboxFileWriter,
} from "./sandbox-file-writer";
import {
  isBinaryWorkspaceFile,
  materializeThemeSandboxWorkspace,
  planThemeSandboxWorkspace,
  WORKSPACE_BINARY_CONCURRENCY,
  type ThemeWorkspaceFile,
  type ThemeWorkspaceWriter,
} from "./theme-sandbox-workspace";

/**
 * Binary files through the workspace a Theme is served and built from.
 *
 * A plan names binary files by reference and holds no bytes; the bytes are
 * loaded only as each file is written, a bounded number at a time; and a
 * Cloudflare Sandbox is handed them as base64, the only form its `writeFile`
 * stores as bytes.
 */

const ROUTE = {
  path: "src/routes/index.tsx",
  content: `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/")({ component: () => null });
`,
};
const ROOT = {
  path: "src/routes/__root.tsx",
  content: `import { Outlet, createRootRoute } from "@tanstack/react-router";
export const Route = createRootRoute({ component: () => <Outlet /> });
`,
};

function png(size: number, fill = 7) {
  const bytes = new Uint8Array(size).fill(fill);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return bytes;
}

const image = (
  path: string,
  digest: string,
  sizeBytes = 16,
): ThemeWorkspaceFile => ({
  path,
  binary: { digest, sizeBytes },
});

function plan(files: readonly ThemeWorkspaceFile[]) {
  const result = planThemeSandboxWorkspace({
    files,
    entry: ROUTE.path,
    buildId: "binary-test",
    approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
    mode: "build",
  });
  if (!result.ok) throw new Error(result.errorMessage);
  return result;
}

/** A writer that records what reached it, and when. */
function recordingWriter() {
  const written = new Map<string, string | Uint8Array>();
  const writer: ThemeWorkspaceWriter = {
    async writeFile(path, content) {
      written.set(path, content);
    },
    async mkdir() {},
  };
  return { written, writer };
}

describe("planning a workspace with binary files", () => {
  it("names each binary file by reference, and holds none of its bytes", () => {
    const result = plan([
      ROOT,
      ROUTE,
      image("public/images/hero.png", "a".repeat(64), 5_000_000),
    ]);
    const hero = result.workspaceFiles.find(
      (file) => file.path === "/workspace/public/images/hero.png",
    );
    expect(hero).toEqual({
      path: "/workspace/public/images/hero.png",
      binary: { digest: "a".repeat(64), sizeBytes: 5_000_000 },
    });
    for (const file of result.workspaceFiles) {
      if (isBinaryWorkspaceFile(file)) continue;
      expect(typeof file.content).toBe("string");
    }
  });

  it("fingerprints a binary file by its digest", () => {
    const one = plan([ROOT, ROUTE, image("public/a.png", "a".repeat(64))]);
    const same = plan([ROOT, ROUTE, image("public/a.png", "a".repeat(64))]);
    const other = plan([ROOT, ROUTE, image("public/a.png", "b".repeat(64))]);
    expect(same.workspaceFingerprint).toBe(one.workspaceFingerprint);
    expect(other.workspaceFingerprint).not.toBe(one.workspaceFingerprint);
  });
});

describe("materialising binary files", () => {
  it("loads each file as it is written, and never holds more than the bound", async () => {
    const files = Array.from({ length: 7 }, (_, index) =>
      image(`/workspace/public/i${index}.png`, `${index}`.repeat(64), 32),
    );
    const { written, writer } = recordingWriter();
    let maxHeld = 0;
    const loaded: string[] = [];

    await materializeThemeSandboxWorkspace(writer, files, {
      loadBinary: async (_ref, path) => {
        loaded.push(path);
        // Slow enough that every slot fills while earlier loads are pending.
        await new Promise((resolve) => setTimeout(resolve, 5));
        return png(32);
      },
      onBinaryHeld: (held) => {
        maxHeld = Math.max(maxHeld, held);
      },
    });

    expect(maxHeld).toBe(WORKSPACE_BINARY_CONCURRENCY);
    expect(WORKSPACE_BINARY_CONCURRENCY).toBe(2);
    expect(loaded).toHaveLength(7);
    for (const file of files) {
      expect(written.get(file.path)).toEqual(png(32));
    }
  });

  it("refuses bytes of another size than the plan recorded", async () => {
    const { writer } = recordingWriter();
    await expect(
      materializeThemeSandboxWorkspace(
        writer,
        [image("/workspace/public/a.png", "a".repeat(64), 32)],
        { loadBinary: async () => png(31) },
      ),
    ).rejects.toThrow("BINARY_SIZE_MISMATCH");
  });

  it("refuses to lay out a binary file it cannot read", async () => {
    const { writer } = recordingWriter();
    await expect(
      materializeThemeSandboxWorkspace(writer, [
        image("/workspace/public/a.png", "a".repeat(64)),
      ]),
    ).rejects.toThrow("BINARY_LOADER_MISSING");
  });
});

describe("writing into a Cloudflare Sandbox", () => {
  function sandbox() {
    const calls: Array<{ path: string; content: string; encoding?: string }> =
      [];
    const session: SandboxFileWriter = {
      async writeFile(path, content, options) {
        calls.push({ path, content, encoding: options?.encoding });
      },
    };
    return { calls, session };
  }

  it("passes text as it is", async () => {
    const { calls, session } = sandbox();
    await writeSandboxWorkspaceFile(session, "/workspace/a.ts", "export {};");
    expect(calls).toEqual([
      { path: "/workspace/a.ts", content: "export {};", encoding: undefined },
    ]);
  });

  it("hands bytes over as base64, which decodes to the same bytes", async () => {
    const { calls, session } = sandbox();
    // Near the per-file limit, so the encoding is exercised at the size it
    // will see; and a view into a larger buffer, as a blob read can return.
    const backing = new Uint8Array(5 * 1024 * 1024 + 16);
    backing.set(png(5 * 1024 * 1024, 3), 8);
    const bytes = backing.subarray(8, 8 + 5 * 1024 * 1024);

    await writeSandboxWorkspaceFile(session, "/workspace/public/a.png", bytes);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.encoding).toBe("base64");
    const decoded = new Uint8Array(Buffer.from(calls[0]!.content, "base64"));
    expect(decoded.byteLength).toBe(bytes.byteLength);
    expect(Buffer.compare(decoded, bytes)).toBe(0);
  });

  it("encodes exactly the viewed bytes of a shared buffer", () => {
    const backing = new Uint8Array([9, 1, 2, 3, 9]);
    expect(encodeBase64(backing.subarray(1, 4))).toBe(
      Buffer.from([1, 2, 3]).toString("base64"),
    );
  });
});

describe("materialising into a writer that takes several files to a call", () => {
  const sha = (bytes: Uint8Array) =>
    createHash("sha256").update(bytes).digest("hex");
  const bytesOf = (index: number) => {
    const bytes = png(300, index % 251);
    new DataView(bytes.buffer).setUint32(8, index);
    return bytes;
  };

  /** A sandbox that answers everything and keeps what it was asked. */
  function bulkWriter(options: { unpackFails?: boolean } = {}) {
    const calls = { writeFile: 0, exec: 0, mkdir: 0 };
    const commands: string[] = [];
    const session = {
      async writeFile() {
        calls.writeFile += 1;
      },
      async exec(command: string) {
        calls.exec += 1;
        commands.push(command);
        const failed = options.unpackFails && readSandboxUnpackCommand(command);
        return { success: !failed, exitCode: failed ? 1 : 0, stderr: "" };
      },
    };
    const writer: ThemeWorkspaceWriter = {
      async writeFile() {
        calls.writeFile += 1;
      },
      async mkdir() {
        calls.mkdir += 1;
      },
      openBulk: () =>
        sandboxBulkWriter(session, { partsDirectory: "/tmp/morph-parts" }),
    };
    return { calls, commands, writer };
  }

  it("lays out 5000 binary files and 600 source files in a few hundred calls, loading each once", async () => {
    const binaries = Array.from({ length: 5000 }, (_, index) => {
      const bytes = bytesOf(index);
      return {
        bytes,
        file: image(
          `/workspace/public/images/d-${index % 400}/i-${index}.png`,
          sha(bytes),
          bytes.byteLength,
        ),
      };
    });
    const byDigest = new Map(
      binaries.map((entry) => [sha(entry.bytes), entry.bytes]),
    );
    const sources = Array.from({ length: 600 }, (_, index) => ({
      path: `/workspace/src/components/c-${index % 50}/C${index}.tsx`,
      content: `export const C${index} = () => <p>${"x".repeat(900)}</p>;\n`,
    }));
    const box = bulkWriter();
    let loads = 0;
    let maxHeld = 0;

    await materializeThemeSandboxWorkspace(
      box.writer,
      [...sources, ...binaries.map((entry) => entry.file)],
      {
        loadBinary: async (ref) => {
          loads += 1;
          return byDigest.get(ref.digest)!;
        },
        onBinaryHeld: (held) => {
          maxHeld = Math.max(maxHeld, held);
        },
      },
    );

    expect(loads).toBe(5000);
    expect(maxHeld).toBeLessThanOrEqual(WORKSPACE_BINARY_CONCURRENCY);
    // A call per file and per directory would be 5600 + 450 + 1.
    const total = box.calls.writeFile + box.calls.exec + box.calls.mkdir;
    expect(total).toBeLessThan(400);
    // Every file is in exactly one pack, a binary one under the digest the
    // plan names it by: the container refuses bytes that are not that file.
    const cut = box.commands.flatMap(
      (command) => readSandboxUnpackCommand(command)?.files ?? [],
    );
    expect(cut).toHaveLength(5600);
    expect(new Set(cut.map((file) => file.path)).size).toBe(5600);
    const cutByPath = new Map(cut.map((file) => [file.path, file]));
    for (const entry of binaries) {
      expect(cutByPath.get(entry.file.path)).toMatchObject({
        size: entry.bytes.byteLength,
        sha256: sha(entry.bytes),
      });
    }
    // The writer's own directory is removed at the end.
    expect(box.commands.at(-1)).toBe("rm -rf '/tmp/morph-parts'");
  });

  it("refuses bytes of another size than the plan recorded, and removes what it began", async () => {
    const box = bulkWriter();
    await expect(
      materializeThemeSandboxWorkspace(
        box.writer,
        [{ ...ROUTE, path: `/workspace/${ROUTE.path}` }, image("/workspace/public/a.png", "a".repeat(64), 33)],
        { loadBinary: async () => png(32) },
      ),
    ).rejects.toThrow(/^BINARY_SIZE_MISMATCH: /);
    expect(box.commands.at(-1)).toBe("rm -rf '/tmp/morph-parts'");
    expect(box.commands.some((command) => readSandboxUnpackCommand(command))).toBe(
      false,
    );
  });

  it("fails when the container does not find the files it cut to be the ones described", async () => {
    const box = bulkWriter({ unpackFails: true });
    const one = bytesOf(1);
    const two = bytesOf(2);
    await expect(
      materializeThemeSandboxWorkspace(
        box.writer,
        [
          image("/workspace/public/a.png", sha(one), one.byteLength),
          image("/workspace/public/b.png", sha(two), two.byteLength),
        ],
        { loadBinary: async (ref) => (ref.digest === sha(one) ? one : two) },
      ),
    ).rejects.toThrow(/^SANDBOX_FILE_NOT_WRITTEN: /);
    expect(box.commands.at(-1)).toBe("rm -rf '/tmp/morph-parts'");
  });

  it("reads small binary files concurrently up to maxBinaryConcurrency within binaryByteBudget", async () => {
    const binaries = Array.from({ length: 8 }, (_, index) => {
      const bytes = bytesOf(index);
      return {
        bytes,
        file: image(
          `/workspace/public/images/s-${index}.png`,
          sha(bytes),
          bytes.byteLength,
        ),
      };
    });
    const byDigest = new Map(
      binaries.map((entry) => [sha(entry.bytes), entry.bytes]),
    );
    const box = bulkWriter();
    let inFlight = 0;
    let maxInFlight = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const pending = materializeThemeSandboxWorkspace(
      box.writer,
      binaries.map((entry) => entry.file),
      {
        binaryByteBudget: 12 * 1024 * 1024,
        maxBinaryConcurrency: 6,
        loadBinary: async (ref) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          if (maxInFlight === 6) release();
          await gate;
          try {
            return byDigest.get(ref.digest)!;
          } finally {
            inFlight -= 1;
          }
        },
      },
    );
    await Promise.race([
      gate,
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error(`Expected 6 concurrent loads, got ${maxInFlight}`)), 1000),
      ),
    ]);
    await pending;
    expect(maxInFlight).toBe(6);
  });

  it("keeps large binary files serial when two would exceed binaryByteBudget", async () => {
    const size = 8 * 1024 * 1024;
    const makeLarge = (fill: number) => {
      const bytes = new Uint8Array(size).fill(fill);
      bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      return { bytes, digest: sha(bytes) };
    };
    const first = makeLarge(1);
    const second = makeLarge(2);
    const box = bulkWriter();
    let inFlight = 0;
    let maxInFlight = 0;

    await materializeThemeSandboxWorkspace(
      box.writer,
      [
        image("/workspace/public/a.bin", first.digest, size),
        image("/workspace/public/b.bin", second.digest, size),
      ],
      {
        binaryByteBudget: 12 * 1024 * 1024,
        maxBinaryConcurrency: 6,
        loadBinary: async (ref) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 15));
          try {
            return ref.digest === first.digest ? first.bytes : second.bytes;
          } finally {
            inFlight -= 1;
          }
        },
      },
    );
    expect(maxInFlight).toBe(1);
  });
});
