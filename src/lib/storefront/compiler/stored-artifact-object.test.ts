// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { R2BucketLike } from "./cloudflare-r2-theme-build-artifact-store";
import {
  listStoredArtifactRecords,
  openStoredArtifact,
  storedArtifactChunks,
  storedArtifactVerifier,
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

/** A bucket that lists as R2 does: by UTF-8 bytes, a page at a time. */
function listingBucket(keys: readonly string[], pageSize = 1000) {
  const sha256 = "ab".repeat(32);
  const ordered = [...keys].sort((a, b) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  );
  const asked: string[] = [];
  let waiting = 0;
  let mostAtOnce = 0;
  const bucket = {
    async list(options: {
      prefix: string;
      cursor?: string;
      startAfter?: string;
      limit?: number;
    }) {
      const size = Math.min(pageSize, options.limit ?? pageSize);
      asked.push(options.cursor ?? options.startAfter ?? "");
      waiting += 1;
      mostAtOnce = Math.max(mostAtOnce, waiting);
      await new Promise((resolve) => setTimeout(resolve, 5));
      waiting -= 1;
      const after = options.cursor ?? options.startAfter;
      const under = ordered.filter(
        (key) =>
          key.startsWith(options.prefix) &&
          (after === undefined ||
            Buffer.compare(Buffer.from(key), Buffer.from(after)) > 0),
      );
      const objects = under.slice(0, size).map((key) => ({
        key,
        size: 3,
        httpEtag: `"${key.length}"`,
        customMetadata: { sha256 },
      }));
      return {
        objects,
        truncated: under.length > size,
        ...(under.length > size ? { cursor: objects.at(-1)!.key } : {}),
      };
    },
  } as unknown as R2BucketLike;
  return { bucket, asked, sha256, mostAtOnce: () => mostAtOnce };
}

describe("a build's stored files, listed", () => {
  const paths = Array.from({ length: 2100 }, (_, index) =>
    index % 3 === 0
      ? `client/圖片/${index}.webp`
      : index % 3 === 1
        ? `client/_astro/${index}.js`
        : `client/\u{1f5bc}/${index}.png`,
  );

  it("reads a long listing as several at the same time, and finds the same files", async () => {
    const keys = [...paths, "client/not-asked-for.txt"].map((path) => `b/${path}`);
    const known = listingBucket(keys);
    const records = await listStoredArtifactRecords(known.bucket, "b", paths);
    const whole = await listStoredArtifactRecords(listingBucket(keys).bucket, "b");
    expect(whole!.size).toBe(paths.length + 1);
    for (const path of paths) expect(records!.get(path)).toEqual(whole!.get(path));
    expect(known.mostAtOnce()).toBe(3);
    // As many requests as runs: none of them reads on into the next one's,
    // and as many as the pages of the listing read in order.
    expect(known.asked).toHaveLength(3);
  });

  it("reads nothing before the first file it is asked for, nor after the last", async () => {
    // A build that later ones took over the middle of: what comes before and
    // after is many pages nobody asks for.
    const others = ["client/a", "client/z"].flatMap((directory) =>
      Array.from({ length: 3000 }, (_, index) => `${directory}/${index}.js`),
    );
    const wanted = Array.from({ length: 5 }, (_, index) => `client/m/${index}.js`);
    const listing = listingBucket(
      [...others, ...wanted].map((path) => `b/${path}`),
    );
    const records = await listStoredArtifactRecords(listing.bucket, "b", wanted);
    for (const path of wanted) expect(records!.get(path)?.size).toBe(3);
    expect(listing.asked).toHaveLength(1);
    expect(records!.size).toBeLessThan(110);
  });

  it("follows a run whose files are more than one page away", async () => {
    // Short pages, as R2 gives them where the metadata is large.
    const { bucket } = listingBucket(paths.map((path) => `b/${path}`), 90);
    const records = await listStoredArtifactRecords(bucket, "b", paths);
    expect([...records!.keys()].sort()).toEqual([...paths].sort());
  });

  it("leaves out a file the storage does not hold", async () => {
    const { bucket } = listingBucket(paths.slice(1).map((path) => `b/${path}`));
    const records = await listStoredArtifactRecords(bucket, "b", paths);
    expect(records!.has(paths[0]!)).toBe(false);
    expect(records!.size).toBe(paths.length - 1);
  });

  it("asks every build a file is stored under at the same time", async () => {
    const builds = "storefronts/s/themes/t/builds";
    const at = (index: number) => `${builds}/${["one", "two", "three"][index % 3]}`;
    const files = Array.from({ length: 300 }, (_, index) => ({
      path: `runtime/client/_astro/${index}.js`,
      storedBuildId: ["one", "two", undefined][index % 3],
    }));
    const listing = listingBucket(files.map((file, index) => `${at(index)}/${file.path}`));
    const verify = await storedArtifactVerifier(listing.bucket, `${builds}/three`, files.length, files);
    expect(listing.mostAtOnce()).toBe(3);
    for (const file of files) {
      expect(
        await verify(file.path, { sizeBytes: 3, sha256: listing.sha256 }),
      ).toBe("OK");
    }
  });
});
