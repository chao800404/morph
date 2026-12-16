import { env } from "cloudflare:workers";
import { imageMimeFromHeader } from "./image-mime";

export const staffMime = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "model/gltf-binary",
];
const prefix = "private/staff-assets/";
const objectKey = (generation: string) => prefix + generation;
/** The bytes are not the declared type, or not the declared length. */
export class InvalidAsset extends Error {}
/** R2 refused the write: the bytes do not hash to the digest sent with them. */
export class DigestMismatch extends Error {}
// R2's BadDigest, by its error code and by its wording.
const isBadDigest = (error: unknown) =>
  error instanceof Error && /\(10037\)|SHA-256 checksum/i.test(error.message);
function matchingHeader(bytes: Uint8Array, mime: string, size: number) {
  if (mime !== "model/gltf-binary") return mime === imageMimeFromHeader(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, 12);
  return (
    view.getUint32(0) === 0x676c5446 &&
    view.getUint32(4, true) === 2 &&
    view.getUint32(8, true) === size
  );
}

export async function uploadObject(
  generation: string,
  body: ReadableStream<Uint8Array>,
  size: number,
  mime: string,
  digest: string,
) {
  // Never buffer a whole file. Hold the signature until complete, including
  // when the first network chunk is shorter than a format header.
  let total = 0,
    seen = 0,
    invalid = false;
  const refuse = () => {
    invalid = true;
    return new InvalidAsset();
  };
  const header = new Uint8Array(12);
  const checked = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, out) {
        total += chunk.byteLength;
        if (total > size) throw refuse();
        if (seen < header.length) {
          const take = Math.min(header.length - seen, chunk.byteLength);
          header.set(chunk.subarray(0, take), seen);
          seen += take;
          if (seen < header.length) return;
          if (!matchingHeader(header, mime, size)) throw refuse();
          out.enqueue(header);
          chunk = chunk.subarray(take);
        }
        if (chunk.length) out.enqueue(chunk);
      },
      flush() {
        if (total !== size || seen < 12) throw refuse();
      },
    }),
  );
  const options = { sha256: digest, httpMetadata: { contentType: mime } };
  const key = objectKey(generation);
  let put: Promise<R2Object | null>;
  let piping: Promise<void> = Promise.resolve();
  if (typeof FixedLengthStream === "undefined") {
    put = env.R2_BUCKET.put(key, checked, options);
  } else {
    const stream = new FixedLengthStream(size);
    const abort = new AbortController();
    piping = checked.pipeTo(stream.writable, { signal: abort.signal });
    put = env.R2_BUCKET.put(key, stream.readable, options);
    // A write R2 gave up on must not leave the request body being read.
    put.catch(() => abort.abort());
  }
  // Wait for both. When the checks above refuse the bytes, the stream's own
  // error and R2's failure of the write it cut short settle in either order;
  // the answer must be the same whichever comes first.
  const [stored, piped] = await Promise.allSettled([put, piping]);
  if (invalid) throw new InvalidAsset();
  if (stored.status === "rejected")
    throw isBadDigest(stored.reason) ? new DigestMismatch() : stored.reason;
  if (piped.status === "rejected") throw piped.reason;
  return stored.value;
}
export const deleteObject = (generation: string) =>
  env.R2_BUCKET.delete(objectKey(generation));
export const deleteObjects = (generations: string[]) =>
  env.R2_BUCKET.delete(generations.map(objectKey));
/** One page of stored generations, in key order, after `after`. */
export async function listObjects(after: string | null, limit: number) {
  const page = await env.R2_BUCKET.list({
    prefix,
    limit,
    ...(after ? { startAfter: objectKey(after) } : {}),
  });
  return {
    generations: page.objects.map((object) => object.key.slice(prefix.length)),
    more: page.truncated,
  };
}
// Where the orphan reconcile resumes: the last generation it examined.
const cursorKey = "staff-storage/reconcile-after";
export const reconcileCursor = {
  read: () => env.KV.get(cursorKey),
  write: (generation: string) => env.KV.put(cursorKey, generation),
  clear: () => env.KV.delete(cursorKey),
};
export const readObject = (generation: string) =>
  env.R2_BUCKET.get(objectKey(generation));
