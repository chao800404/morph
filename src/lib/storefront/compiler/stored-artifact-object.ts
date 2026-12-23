import { artifactStorageKey } from "./artifact-storage-key.mjs";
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
 * What the storage keeps of one object under a build's prefix, as a listing
 * gives it: no request is made for the object itself.
 */
export type StoredArtifactRecord = Readonly<{
  size: number | null;
  /**
   * The SHA-256 recorded when the object was put, or null when none was (or
   * when the storage's two records of it disagree, which is no record).
   */
  sha256: string | null;
  /** The MIME type the object itself carries, or null if the storage gave none. */
  contentType: string | null;
  httpEtag: string | null;
}>;

/**
 * At most this many listing pages are read for one build. A build holds at
 * most 5000 files and a page up to 1000 objects; a listing that has not
 * ended by here is not one of a build, and is refused rather than followed.
 */
export const STORED_ARTIFACT_LISTING_MAX_PAGES = 200;

/**
 * The most known paths one run of a listing is read for. Under a page's 1000
 * objects, so a run stays one request with a few objects beside the known
 * ones (the manifest), and a listing costs about what it did read in order.
 */
const STORED_ARTIFACT_LISTING_RUN = 900;

/** Objects a run may meet beside the ones it is read for: up to a page. */
const STORED_ARTIFACT_LISTING_SLACK = 100;

/** A place in the storage's order just before `path`. */
function placeBefore(path: string): string {
  return Array.from(path).slice(0, -1).join("");
}

/**
 * The sets at most this large are checked one object at a time: a listing of
 * the whole prefix would cost more requests than they do.
 */
export const STORED_ARTIFACT_LISTING_MIN_FILES = 16;

const SHA256_HEX = /^[0-9a-f]{64}$/i;

/**
 * Every object under `prefix/`, by its path below the prefix, with the
 * SHA-256 recorded for it at its put: about one request per 1000 objects,
 * where asking for each object's record is one request per object, and a
 * Worker invocation has a bounded number of those. Null when the bucket
 * cannot list.
 *
 * The SHA-256 is the storage's own (`checksums`, what `put(..., { sha256 })`
 * was checked against) where the listing carries it, and otherwise the one
 * the artifact store wrote beside the object in the same put
 * (`customMetadata.sha256`). Both were recorded at write time and an object
 * under a build's prefix is created once, never replaced. When both are
 * there and disagree, the object has no usable record.
 */
export async function listStoredArtifactRecords(
  bucket: R2BucketLike,
  prefix: string,
  /**
   * The paths the caller asks for, where it knows them. A long listing is
   * then read as several shorter ones at the same time, each from one of
   * these paths to a later one, and nothing before the first or after the
   * last is read; an object that is none of them may be left out of the
   * answer.
   */
  paths: Iterable<string> = [],
): Promise<Map<string, StoredArtifactRecord> | null> {
  if (typeof bucket.list !== "function") return null;
  const base = `${prefix}/`;
  const records = new Map<string, StoredArtifactRecord>();
  // The storage lists in the order of the keys' UTF-8 bytes.
  const bytes = new Map([...paths].map((path) => [path, Buffer.from(path)]));
  const ordered = [...bytes.keys()].sort((a, b) =>
    Buffer.compare(bytes.get(a)!, bytes.get(b)!),
  );
  const runs: { after?: string; until?: string; limit?: number }[] = [];
  for (let at = 0; at < ordered.length; at += STORED_ARTIFACT_LISTING_RUN) {
    const run = ordered.slice(at, at + STORED_ARTIFACT_LISTING_RUN);
    runs.push({
      after: at === 0 ? placeBefore(run[0]!) : ordered[at - 1]!,
      until: run.at(-1)!,
      limit: run.length + STORED_ARTIFACT_LISTING_SLACK,
    });
  }
  // No path is known: the whole listing.
  if (runs.length === 0) runs.push({});

  /** Everything after `after`, at least up to and including `until`. */
  const listRun = async ({
    after,
    until,
    limit,
  }: (typeof runs)[number]): Promise<void> => {
    const last = until === undefined ? null : bytes.get(until)!;
    let cursor: string | undefined;
    for (let page = 0; page < STORED_ARTIFACT_LISTING_MAX_PAGES; page += 1) {
      const listed = await bucket.list!({
        prefix: base,
        include: ["customMetadata", "httpMetadata"],
        ...(limit === undefined ? {} : { limit }),
        ...(cursor
          ? { cursor }
          : after === undefined
            ? {}
            : { startAfter: base + after }),
      });
      let reached = false;
      for (const object of listed.objects ?? []) {
        if (typeof object.key !== "string" || !object.key.startsWith(base)) {
          continue;
        }
        const path = object.key.slice(base.length);
        const own = storedObjectSha256(object);
        const written = object.customMetadata?.sha256;
        const beside =
          typeof written === "string" && SHA256_HEX.test(written)
            ? written.toLowerCase()
            : null;
        records.set(path, {
          size: typeof object.size === "number" ? object.size : null,
          sha256: own !== null && beside !== null && own !== beside
            ? null
            : (own ?? beside),
          contentType: typeof object.httpMetadata?.contentType === "string"
            ? object.httpMetadata.contentType
            : null,
          httpEtag: typeof object.httpEtag === "string" ? object.httpEtag : null,
        });
        reached ||= last !== null && Buffer.compare(Buffer.from(path), last) >= 0;
      }
      if (!listed.truncated || reached) return;
      if (!listed.cursor || listed.cursor === cursor) break;
      cursor = listed.cursor;
    }
    throw new Error(
      `STORED_ARTIFACT_LISTING: The listing of "${prefix}" did not end.`,
    );
  };
  await Promise.all(runs.map(listRun));
  return records;
}

export type StoredArtifactSetExpectation = StoredArtifactExpectation &
  Readonly<{
    /** The object's ETag as the manifest recorded it at the put, if it did. */
    r2Etag?: string;
  }>;

/** Checks one file of a build's prefix against the manifest's record of it. */
export type StoredArtifactVerifier = (
  path: string,
  expected: StoredArtifactSetExpectation,
) => Promise<"OK" | "MISSING" | "MISMATCH">;

/**
 * A check of `fileCount` files under one build's prefix that costs a listing
 * rather than a request per file (`listStoredArtifactRecords`). The verdicts
 * are those of `verifyStoredArtifact`:
 *
 * - no object at the path: `MISSING`;
 * - a recorded SHA-256 or size that is not the manifest's, or an ETag that
 *   is not the one the manifest recorded at the put: `MISMATCH`;
 * - an object with no usable record: checked on its own, by its own record
 *   or its bytes, exactly as `verifyStoredArtifact` does.
 *
 * A small set, or a bucket that cannot list, is checked one file at a time.
 */
export async function storedArtifactVerifier(
  bucket: R2BucketLike,
  prefix: string,
  fileCount: number,
  files: readonly { path: string; storedBuildId?: string }[] = [],
): Promise<StoredArtifactVerifier> {
  const refs = files.filter(file => file.storedBuildId !== undefined);
  if (refs.length) {
    const paths = new Map<string, string>();
    const held = new Map<string, { path: string }[]>();
    for (const file of refs) {
      const key = artifactStorageKey(prefix, file.path, file.storedBuildId);
      const origin = key.slice(0, -file.path.length - 1);
      paths.set(file.path, origin);
      const there = held.get(origin);
      if (there) there.push({ path: file.path });
      else held.set(origin, [{ path: file.path }]);
    }
    const [local, ...others] = await Promise.all([
      storedArtifactVerifier(
        bucket,
        prefix,
        Math.max(0, fileCount - refs.length),
        files.filter((file) => file.storedBuildId === undefined),
      ),
      ...[...held].map(async ([origin, there]) =>
        [origin, await storedArtifactVerifier(bucket, origin, there.length, there)] as const),
    ]);
    const verifiers = new Map(others);
    return (path, expected) => {
      const origin = paths.get(path);
      return (origin ? verifiers.get(origin)! : local)(path, expected);
    };
  }
  const alone: StoredArtifactVerifier = (path, expected) =>
    verifyStoredArtifact(bucket, `${prefix}/${path}`, expected);
  if (fileCount <= STORED_ARTIFACT_LISTING_MIN_FILES) return alone;
  const records = await listStoredArtifactRecords(
    bucket,
    prefix,
    files.map((file) => file.path),
  );
  if (records === null) return alone;
  return async (path, expected) => {
    const record = records.get(path);
    if (!record) return "MISSING";
    if (record.sha256 === null) return alone(path, expected);
    return record.sha256 === expected.sha256.toLowerCase() &&
      record.size === expected.sizeBytes &&
      (expected.r2Etag === undefined ||
        record.httpEtag === null ||
        record.httpEtag === expected.r2Etag)
      ? "OK"
      : "MISMATCH";
  };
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
  let piece: Uint8Array | undefined;
  let filled = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let offset = 0;
      while (offset < value.byteLength) {
        piece ??= new Uint8Array(chunkBytes);
        const take = Math.min(chunkBytes - filled, value.byteLength - offset);
        piece.set(value.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === chunkBytes) {
          yield piece;
          piece = undefined;
          filled = 0;
        }
      }
    }
    // A pack can keep many tails alive. A subarray would pin a full part each.
    if (piece && filled > 0) yield piece.slice(0, filled);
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
