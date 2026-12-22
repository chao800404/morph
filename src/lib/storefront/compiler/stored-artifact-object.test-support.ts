import { createHash } from "node:crypto";
import type { R2BucketLike } from "./cloudflare-r2-theme-build-artifact-store";

/**
 * A stand-in for the artifact bucket that counts what is taken out of it.
 *
 * `pulled` is every byte the storage handed over: a stream piece when it is
 * asked for, or the whole file at once when `arrayBuffer()` is called. `sunk`
 * is what the test's far end has received. `maxInFlight` is the most that was
 * ever between the two — bytes this process was holding. A path that reads a
 * build before passing it on shows the build's size there; a path that
 * streams shows a piece. Test-only.
 */
export class StorageMeter {
  pulled = 0;
  sunk = 0;
  maxInFlight = 0;
  /** Files read whole (`arrayBuffer()` / `text()`), by key. */
  readonly readWhole: string[] = [];

  pull(bytes: number): void {
    this.pulled += bytes;
    this.maxInFlight = Math.max(this.maxInFlight, this.pulled - this.sunk);
  }

  sink(bytes: number): void {
    this.sunk += bytes;
  }
}

/** Deterministic bytes for a file, made a piece at a time. */
export function patternBytes(
  seed: number,
  offset: number,
  length: number,
): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    const position = offset + i;
    out[i] = (position * 31 + (position >>> 8) * 7 + seed) & 0xff;
  }
  return out;
}

const PIECE = 64 * 1024;

export function patternSha256(seed: number, size: number): string {
  const hash = createHash("sha256");
  for (let offset = 0; offset < size; offset += PIECE) {
    hash.update(patternBytes(seed, offset, Math.min(PIECE, size - offset)));
  }
  return hash.digest("hex");
}

export type MeteredFile = {
  size: number;
  seed: number;
  /** The SHA-256 of the stored bytes. */
  sha256: string;
  contentType?: string;
  /**
   * What the storage recorded as the object's SHA-256: the real one by
   * default, `null` for an object stored without one, or another value for
   * an object that is not the file the manifest names.
   */
  recordedSha256?: string | null;
  /**
   * The SHA-256 the artifact store wrote beside the object
   * (`customMetadata.sha256`): the real one by default, `null` for an
   * object put without it, or another value.
   */
  metadataSha256?: string | null;
};

export function meteredFile(
  seed: number,
  size: number,
  extra: Partial<MeteredFile> = {},
): MeteredFile {
  return { size, seed, sha256: patternSha256(seed, size), ...extra };
}

function hexToArrayBuffer(hex: string): ArrayBuffer {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes.buffer;
}

export function meteredBucket(
  meter: StorageMeter,
  files: Map<string, MeteredFile | string>,
  options: {
    pieceBytes?: number;
    /** Objects a listing page holds; R2 gives at most 1000. */
    listPageSize?: number;
    /** False for a bucket that cannot list. */
    list?: boolean;
    /** False for a listing that carries no `checksums`, only metadata. */
    listChecksums?: boolean;
  } = {},
) {
  const pieceBytes = options.pieceBytes ?? PIECE;
  const listPageSize = options.listPageSize ?? 1000;
  /** `list` holds one entry per page asked for: the number of objects in it. */
  const calls = {
    get: [] as string[],
    head: [] as string[],
    list: [] as number[],
    cancelled: 0,
  };

  const record = (file: MeteredFile) => {
    const recorded =
      file.recordedSha256 === undefined ? file.sha256 : file.recordedSha256;
    const beside =
      file.metadataSha256 === undefined ? file.sha256 : file.metadataSha256;
    return {
      size: file.size,
      httpEtag: `"etag-${file.sha256.slice(0, 8)}"`,
      httpMetadata: file.contentType ? { contentType: file.contentType } : {},
      customMetadata: beside === null ? {} : { sha256: beside },
      ...(recorded === null
        ? {}
        : { checksums: { sha256: hexToArrayBuffer(recorded) } }),
    };
  };

  const list = async (
    request: {
      prefix?: string;
      cursor?: string;
      startAfter?: string;
      include?: string[];
    } = {},
  ) => {
    const keys = [...files.keys()]
      .filter((key) => key.startsWith(request.prefix ?? ""))
      .sort();
    const after = request.startAfter;
    const first =
      after === undefined ? 0 : keys.findIndex((key) => key > after);
    const start = request.cursor
      ? Number(request.cursor)
      : first < 0
        ? keys.length
        : first;
    const page = keys.slice(start, start + listPageSize);
    calls.list.push(page.length);
    const end = start + page.length;
    return {
      objects: page.map((key) => {
        const file = files.get(key)!;
        if (typeof file === "string") return { key, size: file.length };
        const { customMetadata, checksums, httpMetadata: _http, ...rest } =
          record(file) as ReturnType<typeof record> & {
            checksums?: { sha256: ArrayBuffer };
          };
        return {
          key,
          ...rest,
          ...(request.include?.includes("customMetadata")
            ? { customMetadata }
            : {}),
          ...(options.listChecksums !== false && checksums ? { checksums } : {}),
        };
      }),
      ...(end < keys.length
        ? { truncated: true, cursor: String(end) }
        : { truncated: false }),
    };
  };

  const bucket = {
    ...(options.list === false ? {} : { list }),
    async head(key: string) {
      calls.head.push(key);
      const file = files.get(key);
      if (file === undefined) return null;
      if (typeof file === "string") return { size: file.length };
      return record(file);
    },
    async get(key: string) {
      calls.get.push(key);
      const file = files.get(key);
      if (file === undefined) return null;
      if (typeof file === "string") {
        // Small text (a manifest, a Worker config): read whole, by design.
        const bytes = new TextEncoder().encode(file);
        return {
          body: null,
          size: bytes.byteLength,
          arrayBuffer: async () => bytes.buffer.slice(0) as ArrayBuffer,
          text: async () => file,
        };
      }
      let offset = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (offset >= file.size) {
              controller.close();
              return;
            }
            const length = Math.min(pieceBytes, file.size - offset);
            meter.pull(length);
            controller.enqueue(patternBytes(file.seed, offset, length));
            offset += length;
          },
          cancel() {
            calls.cancelled += 1;
          },
        },
        { highWaterMark: 0 },
      );
      const whole = () => {
        meter.readWhole.push(key);
        meter.pull(file.size);
        return patternBytes(file.seed, 0, file.size);
      };
      return {
        ...record(file),
        body,
        arrayBuffer: async () => whole().buffer as ArrayBuffer,
        text: async () => new TextDecoder().decode(whole()),
      };
    },
  };
  return { bucket: bucket as unknown as R2BucketLike, calls };
}
