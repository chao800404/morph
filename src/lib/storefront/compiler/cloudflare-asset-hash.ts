import { blake3 } from "@noble/hashes/blake3.js";

const CLOUDFLARE_ASSET_HASH_PATTERN = /^[a-f0-9]{32}$/;

// 48 KiB: divisible by 3 so every non-final chunk emits unpadded Base64.
const BASE64_CHUNK_BYTES = 49_152;
const BASE64_ASCII = new TextEncoder().encode(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/",
);
const BASE64_PAD = 61; // "="
const utf8Encoder = new TextEncoder();

export function isValidCloudflareAssetHash(value: unknown): value is string {
  return typeof value === "string" && CLOUDFLARE_ASSET_HASH_PATTERN.test(value);
}

/**
 * Pure JS equivalent of `path.posix.extname(path).slice(1)` so Workers and
 * Node produce the exact same extension suffix for Cloudflare asset hashing.
 */
export function extractCloudflareAssetExtension(path: string): string {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47 /* "/" */) {
    end -= 1;
  }
  if (end === 0) return "";
  const slash = path.lastIndexOf("/", end - 1);
  const start = slash + 1;
  const dot = path.lastIndexOf(".", end - 1);
  if (dot <= start) return "";
  return path.slice(dot + 1, end);
}

function encodeBase64Chunk(
  input: Uint8Array,
  output: Uint8Array,
): Uint8Array {
  let out = 0;
  for (let i = 0; i < input.length; i += 3) {
    const a = input[i]!;
    const hasB = i + 1 < input.length;
    const hasC = i + 2 < input.length;
    const b = hasB ? input[i + 1]! : 0;
    const c = hasC ? input[i + 2]! : 0;
    output[out++] = BASE64_ASCII[a >> 2]!;
    output[out++] = BASE64_ASCII[((a & 0x03) << 4) | (b >> 4)]!;
    output[out++] = hasB
      ? BASE64_ASCII[((b & 0x0f) << 2) | (c >> 6)]!
      : BASE64_PAD;
    output[out++] = hasC ? BASE64_ASCII[c & 0x3f]! : BASE64_PAD;
  }
  return output.subarray(0, out);
}

function bytesToHex16(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < 16; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Computes Cloudflare Workers Static Assets Direct Upload's 32-char lowercase
 * hex BLAKE3 digest: first 16 bytes of `blake3(base64(bytes) + extWithoutDot)`.
 * Encodes in fixed 48 KiB chunks so peak extra memory stays ~64 KiB even for
 * multi-megabyte client assets.
 */
export function calculateCloudflareAssetHash(
  bytes: Uint8Array,
  path: string,
): string {
  const hasher = blake3.create();
  if (bytes.byteLength > 0) {
    const outBuffer = new Uint8Array((BASE64_CHUNK_BYTES / 3) * 4);
    for (let offset = 0; offset < bytes.byteLength; offset += BASE64_CHUNK_BYTES) {
      const slice = bytes.subarray(
        offset,
        Math.min(offset + BASE64_CHUNK_BYTES, bytes.byteLength),
      );
      hasher.update(encodeBase64Chunk(slice, outBuffer));
    }
  }
  const extension = extractCloudflareAssetExtension(path);
  if (extension.length > 0) {
    hasher.update(utf8Encoder.encode(extension));
  }
  return bytesToHex16(hasher.digest());
}
