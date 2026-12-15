// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sandboxFileSink } from "./sandbox-file-sink.test-support";
import {
  SANDBOX_WRITE_PART_BYTES,
  shellSingleQuote,
  writeSandboxWorkspaceStream,
} from "./sandbox-file-writer";
import {
  StorageMeter,
  patternBytes,
  patternSha256,
} from "./stored-artifact-object.test-support";

const MIB = 1024 * 1024;

function streamOf(seed: number, size: number, meter: StorageMeter) {
  let offset = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (offset >= size) return controller.close();
        const length = Math.min(64 * 1024, size - offset);
        meter.pull(length);
        controller.enqueue(patternBytes(seed, offset, length));
        offset += length;
      },
    },
    { highWaterMark: 0 },
  );
}

describe("writing a stored file into a sandbox", () => {
  it("writes a file that fits one part in one call, as before", async () => {
    const meter = new StorageMeter();
    const sink = sandboxFileSink(meter);
    await writeSandboxWorkspaceStream(sink, {
      path: "/workspace/x/app.js",
      body: streamOf(1, 5000, meter),
      sizeBytes: 5000,
      sha256: patternSha256(1, 5000),
      partsDirectory: "/workspace/x.parts",
    });
    expect(sink.state.writes).toBe(1);
    expect(sink.commands).toEqual([]);
    expect(sink.files.get("/workspace/x/app.js")).toEqual({
      size: 5000,
      sha256: patternSha256(1, 5000),
    });
  });

  it("writes a 25 MiB file in parts and has the sandbox join and check them", async () => {
    const meter = new StorageMeter();
    const sink = sandboxFileSink(meter);
    const size = 25 * MIB;
    const sha256 = patternSha256(2, size);
    await writeSandboxWorkspaceStream(sink, {
      path: "/workspace/x/client/scene.glb",
      body: streamOf(2, size, meter),
      sizeBytes: size,
      sha256,
      partsDirectory: "/workspace/x.parts",
    });
    expect(sink.state.writes).toBe(Math.ceil(size / SANDBOX_WRITE_PART_BYTES));
    expect(sink.files.get("/workspace/x/client/scene.glb")).toEqual({
      size,
      sha256,
    });
    expect(sink.parts.size).toBe(0);
    expect(sink.commands).toHaveLength(1);
    expect(sink.commands[0]).toContain(`= "${sha256}"`);
    expect(sink.commands[0]).toContain("mkdir -p '/workspace/x/client'");
    expect(meter.maxInFlight).toBeLessThanOrEqual(
      SANDBOX_WRITE_PART_BYTES + 64 * 1024,
    );
    expect(sink.state.maxWriteChars).toBeLessThanOrEqual(
      Math.ceil(SANDBOX_WRITE_PART_BYTES / 3) * 4,
    );
  });

  it("refuses a body that is not the size it was said to be", async () => {
    for (const [said, actual] of [
      [5000, 4000],
      [4000, 5000],
      [4 * MIB, 4 * MIB - 1],
      [4 * MIB, 4 * MIB + 1],
    ] as const) {
      const meter = new StorageMeter();
      const sink = sandboxFileSink(meter);
      await expect(
        writeSandboxWorkspaceStream(sink, {
          path: "/workspace/x/a.bin",
          body: streamOf(3, actual, meter),
          sizeBytes: said,
          partsDirectory: "/workspace/x.parts",
        }),
      ).rejects.toThrow(/SANDBOX_FILE_SIZE/);
      expect(sink.files.has("/workspace/x/a.bin")).toBe(false);
    }
  });

  it("fails when the sandbox does not join the parts into the recorded file", async () => {
    const meter = new StorageMeter();
    const sink = sandboxFileSink(meter);
    await expect(
      writeSandboxWorkspaceStream(sink, {
        path: "/workspace/x/a.bin",
        body: streamOf(3, 4 * MIB, meter),
        sizeBytes: 4 * MIB,
        sha256: "0".repeat(64),
        partsDirectory: "/workspace/x.parts",
      }),
    ).rejects.toThrow(/SANDBOX_FILE_NOT_WRITTEN/);
  });

  it("takes bytes already held as well as a stream", async () => {
    const meter = new StorageMeter();
    const sink = sandboxFileSink(meter);
    const bytes = patternBytes(4, 0, 4 * MIB);
    await writeSandboxWorkspaceStream(sink, {
      path: "/workspace/x/a.bin",
      body: bytes,
      sizeBytes: bytes.byteLength,
      partsDirectory: "/workspace/x.parts",
    });
    expect(sink.files.get("/workspace/x/a.bin")).toEqual({
      size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  });

  it("quotes a path so no character of it is the shell's", () => {
    expect(shellSingleQuote("/a/b c.txt")).toBe("'/a/b c.txt'");
    expect(shellSingleQuote("/a/it's $(x).txt")).toBe(
      "'/a/it'\\''s $(x).txt'",
    );
  });
});
