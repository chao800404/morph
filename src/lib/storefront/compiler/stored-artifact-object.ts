import type { R2BucketLike } from "./cloudflare-r2-theme-build-artifact-store";

/**
 * Reading one stored artifact file without holding it.
 *
 * A build may be 5000 files and 300 MB, one file 25 MiB, and the process that
 * serves or previews it has 128 MB. So a stored file is handed on as the
 * storage's own stream, and what makes that safe is the storage's record of
 * the file rather than a second read of it: the artifact store puts every
 * file with its SHA-256 (`put(..., { sha256 })`), the storage refuses bytes
 * that do not hash to it and keeps the hash with the object (`checksums`).
 * Comparing that record with the manifest costs no bytes.
 *
 * - The record matches the manifest: the stream is handed on unread.
 * - The record differs: refused. The bytes are not read to see whether they
 *   happen to be right after all — a record that disagrees with the manifest
 *   is not the manifest's file.
 * - There is no record (an object stored before the store recorded one): the
 *   file is read once and hashed, as every file was before. That is a
 *   stricter check, not a weaker one, and it holds one file.
 */

export type StoredArtifactExpectation = Readonly<{
  sizeBytes: number;
  sha256: string;
}>;

/** A stream of the stored bytes, or the bytes when they had to be read. */
export type StoredArtifactBody = ReadableStream<Uint8Array> | Uint8Array;

type StoredObject = NonNullable<Awaited<ReturnType<R2BucketLike["get"]>>>;
type StoredObjectRecord = {
  size?: number;
  checksums?: { sha256?: unknown } | null;
};

export type CheckedStoredArtifact =
  | Readonly<{
      ok: true;
      body: StoredArtifactBody;
      /** What vouched for the bytes: the storage's record, or reading them. */
      verifiedBy: "storage-checksum" | "bytes";
    }>
  | Readonly<{ ok: false }>;

export type OpenedStoredArtifact =
  | Readonly<{
      ok: true;
      body: StoredArtifactBody;
      verifiedBy: "storage-checksum" | "bytes";
    }>
  | Readonly<{ ok: false; reason: "MISSING" | "MISMATCH" }>;

function hex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

/**
 * The SHA-256 the storage recorded for an object, lowercase hex, or null when
 * it recorded none. R2 gives it as an `ArrayBuffer`.
 */
export function storedObjectSha256(
  object: StoredObjectRecord | null | undefined,
): string | null {
  const value = object?.checksums?.sha256;
  if (typeof value === "string") {
    return /^[0-9a-f]{64}$/i.test(value) ? value.toLowerCase() : null;
  }
  let bytes: Uint8Array | null = null;
  if (ArrayBuffer.isView(value)) {
    bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  } else if (
    value !== null &&
    typeof value === "object" &&
    Object.prototype.toString.call(value) === "[object ArrayBuffer]"
  ) {
    bytes = new Uint8Array(value as ArrayBuffer);
  }
  return bytes && bytes.byteLength === 32 ? hex(bytes) : null;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", bytes as BufferSource),
    ),
  );
}

/** Lets go of a body nobody will read. */
export async function discardStoredArtifactBody(
  body: StoredArtifactBody | null | undefined,
): Promise<void> {
  if (!body || ArrayBuffer.isView(body)) return;
  try {
    await body.cancel();
  } catch {
    // Already read, locked or closed: nothing is left to let go of.
  }
}

/**
 * Checks an object already fetched against the manifest's record of it, and
 * gives its body. See the file comment for the three cases.
 */
export async function checkStoredArtifactObject(
  object: StoredObject,
  expected: StoredArtifactExpectation,
): Promise<CheckedStoredArtifact> {
  const recorded = storedObjectSha256(object);
  const stream = (object.body ?? null) as ReadableStream<Uint8Array> | null;
  if (recorded !== null) {
    if (
      recorded !== expected.sha256.toLowerCase() ||
      (typeof object.size === "number" && object.size !== expected.sizeBytes)
    ) {
      await discardStoredArtifactBody(stream);
      return { ok: false };
    }
    if (stream) return { ok: true, body: stream, verifiedBy: "storage-checksum" };
    return {
      ok: true,
      body: new Uint8Array(await object.arrayBuffer()),
      verifiedBy: "storage-checksum",
    };
  }
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (
    bytes.byteLength !== expected.sizeBytes ||
    (await sha256Hex(bytes)) !== expected.sha256.toLowerCase()
  ) {
    return { ok: false };
  }
  return { ok: true, body: bytes, verifiedBy: "bytes" };
}

/** Fetches one stored file and checks it; its body is not read when recorded. */
export async function openStoredArtifact(
  bucket: R2BucketLike,
  key: string,
  expected: StoredArtifactExpectation,
): Promise<OpenedStoredArtifact> {
  const object = await bucket.get(key);
  if (!object) return { ok: false, reason: "MISSING" };
  const checked = await checkStoredArtifactObject(object, expected);
  return checked.ok ? checked : { ok: false, reason: "MISMATCH" };
}

/**
 * Whether a stored file is the manifest's, without fetching it when the
 * storage recorded its hash.
 */
export async function verifyStoredArtifact(
  bucket: R2BucketLike,
  key: string,
  expected: StoredArtifactExpectation,
): Promise<"OK" | "MISSING" | "MISMATCH"> {
  if (typeof bucket.head === "function") {
    const record = await bucket.head(key);
    if (!record) return "MISSING";
    const recorded = storedObjectSha256(record);
    if (recorded !== null) {
      return recorded === expected.sha256.toLowerCase() &&
        record.size === expected.sizeBytes
        ? "OK"
        : "MISMATCH";
    }
  }
  const opened = await openStoredArtifact(bucket, key, expected);
  if (!opened.ok) return opened.reason;
  await discardStoredArtifactBody(opened.body);
  return "OK";
}

/**
 * A body as pieces of exactly `chunkBytes` (the last one shorter), whatever
 * sizes the storage streams in. Holds one piece at a time.
 */
export async function* storedArtifactChunks(
  body: StoredArtifactBody,
  chunkBytes: number,
): AsyncGenerator<Uint8Array, void, void> {
  if (!Number.isInteger(chunkBytes) || chunkBytes < 1) {
    throw new Error("STORED_ARTIFACT_CHUNK_SIZE: chunkBytes must be positive.");
  }
  if (ArrayBuffer.isView(body)) {
    for (let offset = 0; offset < body.byteLength; offset += chunkBytes) {
      yield body.subarray(offset, offset + chunkBytes);
    }
    return;
  }
  const reader = body.getReader();
  let piece = new Uint8Array(chunkBytes);
  let filled = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let offset = 0;
      while (offset < value.byteLength) {
        const take = Math.min(chunkBytes - filled, value.byteLength - offset);
        piece.set(value.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === chunkBytes) {
          yield piece;
          piece = new Uint8Array(chunkBytes);
          filled = 0;
        }
      }
    }
    if (filled > 0) yield piece.subarray(0, filled);
  } finally {
    reader.releaseLock();
  }
}

/** A whole body's bytes, for a file small enough to hold. */
export async function readStoredArtifactBody(
  body: StoredArtifactBody,
): Promise<Uint8Array> {
  if (ArrayBuffer.isView(body)) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}
