/**
 * One object holding the text files of a Theme's source, so that loading a
 * revision is one read instead of one per file.
 *
 * It is a copy to read faster from, never the source: a revision's manifest
 * names every file by digest, whoever takes a file from the pack hashes it
 * against that digest, and a file the pack lacks, or holds wrongly, is read
 * from its own immutable blob. There is one pack per Theme, replaced when it
 * has fallen behind, so it takes no more room as revisions add up.
 */

const MAGIC = "MSP1";
const HEADER_BYTES = 8;
/** A pack is held in memory whole, next to the text it becomes. */
export const SOURCE_PACK_MAX_BYTES = 16 * 1024 * 1024;
/** Below this many files, reading them one by one is as quick. */
export const SOURCE_PACK_MIN_FILES = 12;
/** How many files a load may read on its own before the pack is replaced. */
export const SOURCE_PACK_MAX_MISSES = 8;

export type SourcePack = ReadonlyMap<string, Uint8Array>;

/** `null` when the files are more than one pack may hold. */
export function encodeSourcePack(
  files: ReadonlyMap<string, Uint8Array>,
): Uint8Array | null {
  const index = new TextEncoder().encode(
    JSON.stringify(
      [...files].map(([digest, bytes]) => [digest, bytes.byteLength]),
    ),
  );
  let size = HEADER_BYTES + index.byteLength;
  for (const bytes of files.values()) size += bytes.byteLength;
  if (size > SOURCE_PACK_MAX_BYTES) return null;

  const pack = new Uint8Array(size);
  pack.set(new TextEncoder().encode(MAGIC), 0);
  new DataView(pack.buffer).setUint32(4, index.byteLength);
  pack.set(index, HEADER_BYTES);
  let offset = HEADER_BYTES + index.byteLength;
  for (const bytes of files.values()) {
    pack.set(bytes, offset);
    offset += bytes.byteLength;
  }
  return pack;
}

/**
 * The files of a pack by digest, not yet checked against it. Anything that
 * is not a whole pack reads as an empty one.
 */
export function decodeSourcePack(pack: Uint8Array): SourcePack {
  const files = new Map<string, Uint8Array>();
  if (pack.byteLength < HEADER_BYTES) return files;
  if (new TextDecoder().decode(pack.subarray(0, 4)) !== MAGIC) return files;
  const indexBytes = new DataView(pack.buffer, pack.byteOffset).getUint32(4);
  let offset = HEADER_BYTES + indexBytes;
  if (offset > pack.byteLength) return files;
  let index: unknown;
  try {
    index = JSON.parse(
      new TextDecoder().decode(pack.subarray(HEADER_BYTES, offset)),
    );
  } catch {
    return files;
  }
  if (!Array.isArray(index)) return files;
  for (const entry of index) {
    const [digest, size] = Array.isArray(entry) ? entry : [];
    if (
      typeof digest !== "string" ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      offset + size > pack.byteLength
    ) {
      return new Map();
    }
    files.set(digest, pack.subarray(offset, offset + size));
    offset += size;
  }
  return files;
}
