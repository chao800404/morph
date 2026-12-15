import { env } from "cloudflare:workers";
import { imageMimeFromHeader } from "./image-mime";

export const staffMime = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "model/gltf-binary",
];
const objectKey = (generation: string) => "private/staff-assets/" + generation;
export class InvalidAsset extends Error {}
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
    seen = 0;
  const header = new Uint8Array(12);
  const checked = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, out) {
        total += chunk.byteLength;
        if (total > size) throw new InvalidAsset();
        if (seen < header.length) {
          const take = Math.min(header.length - seen, chunk.byteLength);
          header.set(chunk.subarray(0, take), seen);
          seen += take;
          if (seen < header.length) return;
          if (!matchingHeader(header, mime, size)) throw new InvalidAsset();
          out.enqueue(header);
          chunk = chunk.subarray(take);
        }
        if (chunk.length) out.enqueue(chunk);
      },
      flush() {
        if (total !== size || seen < 12) throw new InvalidAsset();
      },
    }),
  );
  const options = { sha256: digest, httpMetadata: { contentType: mime } };
  const key = objectKey(generation);
  if (typeof FixedLengthStream === "undefined") {
    return env.R2_BUCKET.put(key, checked, options);
  }
  const stream = new FixedLengthStream(size);
  const abort = new AbortController();
  const piping = checked.pipeTo(stream.writable, { signal: abort.signal });
  try {
    const [object] = await Promise.all([
      env.R2_BUCKET.put(key, stream.readable, options),
      piping,
    ]);
    return object;
  } catch (error) {
    abort.abort();
    throw error;
  }
}
export const deleteObject = (generation: string) =>
  env.R2_BUCKET.delete(objectKey(generation));
export const readObject = (generation: string) =>
  env.R2_BUCKET.get(objectKey(generation));
