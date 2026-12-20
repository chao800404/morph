// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  openStoredArtifact,
  storedArtifactChunks,
  storedObjectSha256,
  verifyStoredArtifact,
} from "./stored-artifact-object";
import {
  StorageMeter,
  meteredBucket,
  meteredFile,
  patternBytes,
} from "./stored-artifact-object.test-support";

const MIB = 1024 * 1024;
const LARGEST = 25 * MIB;

describe("a stored artifact file, read without holding it", () => {
  it("hands on the storage's stream when the storage's SHA-256 is the manifest's", async () => {
    const meter = new StorageMeter();
    const file = meteredFile(7, LARGEST);
    const { bucket } = meteredBucket(meter, new Map([["k", file]]));

    const opened = await openStoredArtifact(bucket, "k", {
      sizeBytes: file.size,
      sha256: file.sha256,
    });
    if (!opened.ok) throw new Error(opened.reason);
    expect(opened.verifiedBy).toBe("storage-checksum");
    // Nothing was read to decide that.
    expect(meter.pulled).toBe(0);
    expect(opened.body).toBeInstanceOf(ReadableStream);

    let received = 0;
    for await (const piece of storedArtifactChunks(opened.body, MIB)) {
      received += piece.byteLength;
      meter.sink(piece.byteLength);
    }
    expect(received).toBe(LARGEST);
    expect(meter.readWhole).toEqual([]);
    // One piece being filled and the storage's own piece, never the file.
    expect(meter.maxInFlight).toBeLessThanOrEqual(MIB + 64 * 1024);
  });

  it("refuses a file whose recorded SHA-256 is not the manifest's, without reading it", async () => {
    const meter = new StorageMeter();
    const file = meteredFile(7, 4096, { recordedSha256: "ab".repeat(32) });
    const { bucket, calls } = meteredBucket(meter, new Map([["k", file]]));

    expect(
      await openStoredArtifact(bucket, "k", {
        sizeBytes: file.size,
        sha256: file.sha256,
      }),
    ).toEqual({ ok: false, reason: "MISMATCH" });
    // The bytes are in fact the manifest's; the record is what is trusted,
    // so there is no second opinion from reading them.
    expect(meter.pulled).toBe(0);
    expect(calls.cancelled).toBe(1);
    expect(
      await verifyStoredArtifact(bucket, "k", {
        sizeBytes: file.size,
        sha256: file.sha256,
      }),
    ).toBe("MISMATCH");
    expect(meter.pulled).toBe(0);
  });

  it("refuses a recorded file of another size", async () => {
    const meter = new StorageMeter();
    const file = meteredFile(7, 4096);
    const { bucket } = meteredBucket(meter, new Map([["k", file]]));
    const expected = { sizeBytes: file.size + 1, sha256: file.sha256 };
    expect(await openStoredArtifact(bucket, "k", expected)).toEqual({
      ok: false,
      reason: "MISMATCH",
    });
    expect(await verifyStoredArtifact(bucket, "k", expected)).toBe("MISMATCH");
    expect(meter.pulled).toBe(0);
  });

  it("reads and hashes an object the storage recorded no SHA-256 for", async () => {
    const meter = new StorageMeter();
    const file = meteredFile(3, 4096, { recordedSha256: null });
    const { bucket } = meteredBucket(meter, new Map([["k", file]]));

    const opened = await openStoredArtifact(bucket, "k", {
      sizeBytes: file.size,
      sha256: file.sha256,
    });
    if (!opened.ok) throw new Error(opened.reason);
    expect(opened.verifiedBy).toBe("bytes");
    expect(opened.body).toEqual(patternBytes(3, 0, 4096));

    expect(
      await openStoredArtifact(bucket, "k", {
        sizeBytes: file.size,
        sha256: "0".repeat(64),
      }),
    ).toEqual({ ok: false, reason: "MISMATCH" });
  });

  it("says a file is missing", async () => {
    const { bucket } = meteredBucket(new StorageMeter(), new Map());
    const expected = { sizeBytes: 1, sha256: "0".repeat(64) };
    expect(await openStoredArtifact(bucket, "k", expected)).toEqual({
      ok: false,
      reason: "MISSING",
    });
    expect(await verifyStoredArtifact(bucket, "k", expected)).toBe("MISSING");
  });

  it("verifies 5000 recorded files without fetching one", async () => {
    const meter = new StorageMeter();
    const files = new Map(
      Array.from({ length: 5000 }, (_, index) => [
        `k/${index}`,
        meteredFile(index, 128),
      ]),
    );
    const { bucket, calls } = meteredBucket(meter, files);
    for (const [key, file] of files) {
      expect(
        await verifyStoredArtifact(bucket, key, {
          sizeBytes: file.size,
          sha256: file.sha256,
        }),
      ).toBe("OK");
    }
    expect(calls.get).toEqual([]);
    expect(meter.pulled).toBe(0);
  });

  it("reads the recorded SHA-256 as the storage gives it", () => {
    const bytes = new Uint8Array(32).fill(0xab);
    expect(storedObjectSha256({ checksums: { sha256: bytes.buffer } })).toBe(
      "ab".repeat(32),
    );
    expect(storedObjectSha256({ checksums: { sha256: bytes } })).toBe(
      "ab".repeat(32),
    );
    expect(storedObjectSha256({ checksums: { sha256: "AB".repeat(32) } })).toBe(
      "ab".repeat(32),
    );
    expect(storedObjectSha256({ checksums: {} })).toBeNull();
    expect(storedObjectSha256({})).toBeNull();
    // Not a SHA-256: treated as no record, so the bytes are hashed.
    expect(
      storedObjectSha256({ checksums: { sha256: new Uint8Array(16).buffer } }),
    ).toBeNull();
  });

  it("keeps only the bytes of small streamed files waiting together for a pack", async () => {
    const waiting: Uint8Array[] = [];
    for (let i = 0; i < 64; i++) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(1024));
          controller.close();
        },
      });
      for await (const piece of storedArtifactChunks(body, 64 * 1024)) {
        waiting.push(piece);
      }
    }
    expect(waiting.reduce((sum, piece) => sum + piece.buffer.byteLength, 0)).toBe(64 * 1024);
  });

  it("cuts a body into pieces of one size", async () => {
    const source = patternBytes(1, 0, 10_000);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(source.subarray(0, 1));
        controller.enqueue(source.subarray(1, 7000));
        controller.enqueue(source.subarray(7000));
        controller.close();
      },
    });
    const sizes: number[] = [];
    const joined: number[] = [];
    for await (const piece of storedArtifactChunks(stream, 4096)) {
      sizes.push(piece.byteLength);
      expect(piece.buffer.byteLength).toBe(piece.byteLength);
      joined.push(...piece);
    }
    expect(sizes).toEqual([4096, 4096, 1808]);
    expect(new Uint8Array(joined)).toEqual(source);
  });
});
