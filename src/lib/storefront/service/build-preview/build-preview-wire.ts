import {
  THEME_BUILD_ARTIFACT_MAX_BYTES,
  THEME_BUILD_OUTPUT_LIMITS,
} from "../../compiler/sandbox-vite-theme-build-runner.types";
import type {
  BuildPreviewArtifact,
  BuildPreviewArtifactFile,
} from "./build-preview-artifact";
import type { BuildPreviewInstanceStart } from "./build-preview-server.types";

/**
 * How a Build Preview start and request cross from the Worker to the local
 * helper process. A request is JSON, with its body as base64. A start is a
 * stream: a build may be 300 MB, so it cannot be one JSON document that
 * either side holds — see `encodeBuildPreviewStart`. Pure, because both
 * runtimes import it; nothing here may need `Buffer` or `node:*`.
 */

export const BUILD_PREVIEW_EXECUTOR_HEADER = "x-morph-build-preview-executor";
/** The executor answered with the instance's own response. */
export const BUILD_PREVIEW_EXECUTOR_ANSWERED = "answered";
/** The executor has no running instance for that id. */
export const BUILD_PREVIEW_EXECUTOR_NOT_RUNNING = "not-running";

/**
 * Headers that describe one connection or one encoding of a body, not the
 * message: dropped at every hop that re-sends a request or a response,
 * because the next hop frames and encodes the body itself — and `fetch` has
 * already decoded the one it read.
 */
const HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "host",
  "content-length",
  "content-encoding",
]);

export function isHopHeader(name: string): boolean {
  return HOP_HEADERS.has(name.toLowerCase());
}

type WireFile = Readonly<{ path: string; sizeBytes: number; sha256: string }>;

/**
 * The head of a start: everything but the files' bytes. The files are
 * described here, in the order their bytes follow.
 */
export type BuildPreviewStartWire = Readonly<{
  v: 1;
  instanceId: string;
  contentOrigin: string;
  contentUpstream?: string;
  artifact: Readonly<
    Omit<BuildPreviewArtifact, "modules" | "assets"> & {
      modules: readonly WireFile[];
      assets: readonly WireFile[];
    }
  >;
}>;

/** The `Content-Type` of a start: the stream below, not JSON. */
export const BUILD_PREVIEW_START_CONTENT_TYPE =
  "application/vnd.morph.build-preview-start";

/** The head is a description of at most 5000 files; this is room to spare. */
const MAX_START_HEAD_BYTES = 8 * 1024 * 1024;

export type BuildPreviewFetchWire = Readonly<{
  instanceId: string;
  method: string;
  path: string;
  headers: readonly (readonly [string, string])[];
  body: string | null;
}>;

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * A start as one stream, so that neither side ever holds the build:
 *
 *   4 bytes   the head's length, big-endian
 *   head      `BuildPreviewStartWire` as JSON
 *   bytes     every module's bytes, then every asset's, in the head's
 *             order, each exactly its `sizeBytes`, nothing between them
 *
 * The files are opened one at a time, each only when the one before it has
 * been sent, and their bytes pass through as storage streams them. When a
 * file cannot be opened or is not the size it was described as, the stream
 * fails and `failure()` gives the reason, which the sender reports instead
 * of the broken connection it caused.
 */
export function encodeBuildPreviewStart(input: BuildPreviewInstanceStart): {
  body: ReadableStream<Uint8Array>;
  failure(): unknown;
} {
  const describe = (file: BuildPreviewArtifactFile): WireFile => ({
    path: file.path,
    sizeBytes: file.sizeBytes,
    sha256: file.sha256,
  });
  const head: BuildPreviewStartWire = {
    v: 1,
    instanceId: input.instanceId,
    contentOrigin: input.contentOrigin,
    ...(input.contentUpstream
      ? { contentUpstream: input.contentUpstream }
      : {}),
    artifact: {
      ...input.artifact,
      modules: input.artifact.modules.map(describe),
      assets: input.artifact.assets.map(describe),
    },
  };
  const files = [...input.artifact.modules, ...input.artifact.assets];
  let failure: unknown;
  let headSent = false;
  let index = 0;
  let remaining = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!headSent) {
          headSent = true;
          const json = new TextEncoder().encode(JSON.stringify(head));
          const chunk = new Uint8Array(4 + json.byteLength);
          new DataView(chunk.buffer).setUint32(0, json.byteLength);
          chunk.set(json, 4);
          controller.enqueue(chunk);
          return;
        }
        for (;;) {
          if (!reader) {
            const file = files[index];
            if (!file) {
              controller.close();
              return;
            }
            remaining = file.sizeBytes;
            const opened = await file.open();
            reader = (
              ArrayBuffer.isView(opened)
                ? new ReadableStream<Uint8Array>({
                    start(inner) {
                      if (opened.byteLength > 0) inner.enqueue(opened);
                      inner.close();
                    },
                  })
                : opened
            ).getReader();
          }
          const { done, value } = await reader.read();
          if (done) {
            if (remaining !== 0) {
              throw new Error(
                `BUILD_PREVIEW_WIRE_SIZE: "${files[index]!.path}" ended ${remaining} bytes short of its described size.`,
              );
            }
            reader = null;
            index += 1;
            continue;
          }
          if (value.byteLength === 0) continue;
          remaining -= value.byteLength;
          if (remaining < 0) {
            throw new Error(
              `BUILD_PREVIEW_WIRE_SIZE: "${files[index]!.path}" is longer than its described size.`,
            );
          }
          controller.enqueue(value);
          return;
        }
      } catch (error) {
        failure = error;
        await reader?.cancel().catch(() => undefined);
        reader = null;
        controller.error(error);
      }
    },
    async cancel() {
      await reader?.cancel().catch(() => undefined);
    },
  });
  return { body, failure: () => failure };
}

/** Bytes off a connection, as many as asked for at a time. */
function byteSource(
  source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
) {
  const iterator =
    "getReader" in source
      ? (() => {
          const reader = source.getReader();
          return {
            next: () => reader.read(),
          } as Pick<AsyncIterator<Uint8Array>, "next">;
        })()
      : source[Symbol.asyncIterator]();
  let held: Uint8Array | null = null;
  let ended = false;

  /** Up to `max` bytes, or null at the end. */
  const read = async (max: number): Promise<Uint8Array | null> => {
    while (!held || held.byteLength === 0) {
      if (ended) return null;
      const next = await iterator.next();
      if (next.done) {
        ended = true;
        return null;
      }
      held = next.value as Uint8Array;
    }
    if (held.byteLength <= max) {
      const all: Uint8Array = held;
      held = null;
      return all;
    }
    const part = held.subarray(0, max);
    held = held.subarray(max);
    return part;
  };
  const exactly = async (length: number): Promise<Uint8Array | null> => {
    const out = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      const piece = await read(length - filled);
      if (!piece) return null;
      out.set(piece, filled);
      filled += piece.byteLength;
    }
    return out;
  };
  return { read, exactly };
}

const limit = (detail: string) =>
  new Error(`BUILD_PREVIEW_WIRE_LIMIT: ${detail}`);

function readWireFiles(value: unknown, label: string): WireFile[] {
  if (!Array.isArray(value)) {
    throw new Error(`BUILD_PREVIEW_WIRE_HEAD: ${label} is not a list.`);
  }
  return value.map((entry) => {
    const file = entry as Partial<WireFile> | null;
    if (
      !file ||
      typeof file.path !== "string" ||
      typeof file.sha256 !== "string" ||
      !Number.isSafeInteger(file.sizeBytes) ||
      (file.sizeBytes as number) < 0
    ) {
      throw new Error(`BUILD_PREVIEW_WIRE_HEAD: a file of ${label} is not described.`);
    }
    if ((file.sizeBytes as number) > THEME_BUILD_OUTPUT_LIMITS.maxFileBytes) {
      throw limit(
        `"${file.path}" is described as ${file.sizeBytes} bytes; a build's file is at most ${THEME_BUILD_OUTPUT_LIMITS.maxFileBytes}.`,
      );
    }
    return {
      path: file.path,
      sizeBytes: file.sizeBytes as number,
      sha256: file.sha256,
    };
  });
}

/**
 * Reads a start off its stream. The head is read and held; each file's
 * `open()` then gives the next `sizeBytes` of the same stream, so the files
 * must be opened in the head's order — modules, then assets — and each read
 * to its end before the next (`BUILD_PREVIEW_WIRE_ORDER` otherwise). What
 * a build may hold bounds what is accepted, from the head, before any file
 * is read. `finish()` reads past whatever was left unread.
 */
export async function decodeBuildPreviewStart(
  source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
): Promise<{ start: BuildPreviewInstanceStart; finish(): Promise<void> }> {
  const bytes = byteSource(source);
  const prefix = await bytes.exactly(4);
  if (!prefix) throw new Error("BUILD_PREVIEW_WIRE_TRUNCATED: no head.");
  const headLength = new DataView(
    prefix.buffer,
    prefix.byteOffset,
    prefix.byteLength,
  ).getUint32(0);
  if (headLength > MAX_START_HEAD_BYTES) {
    throw limit(`a head of ${headLength} bytes.`);
  }
  const headBytes = await bytes.exactly(headLength);
  if (!headBytes) throw new Error("BUILD_PREVIEW_WIRE_TRUNCATED: in the head.");
  let head: BuildPreviewStartWire;
  try {
    head = JSON.parse(new TextDecoder().decode(headBytes));
  } catch {
    throw new Error("BUILD_PREVIEW_WIRE_HEAD: the head is not JSON.");
  }
  if (
    !head ||
    head.v !== 1 ||
    typeof head.instanceId !== "string" ||
    typeof head.contentOrigin !== "string" ||
    !head.artifact ||
    typeof head.artifact !== "object"
  ) {
    throw new Error("BUILD_PREVIEW_WIRE_HEAD: not a start this helper reads.");
  }
  const described = [
    ...readWireFiles(head.artifact.modules, "modules"),
    ...readWireFiles(head.artifact.assets, "assets"),
  ];
  const moduleCount = head.artifact.modules.length;
  if (described.length > THEME_BUILD_OUTPUT_LIMITS.maxFiles) {
    throw limit(
      `${described.length} files; a build holds at most ${THEME_BUILD_OUTPUT_LIMITS.maxFiles}.`,
    );
  }
  const total = described.reduce((sum, file) => sum + file.sizeBytes, 0);
  // An artifact holds its output and one copy of the binary inputs the
  // build copied into it; the runner held it to its own inputs exactly.
  if (total > THEME_BUILD_ARTIFACT_MAX_BYTES) {
    throw limit(
      `${total} bytes; a build holds at most ${THEME_BUILD_ARTIFACT_MAX_BYTES}.`,
    );
  }

  let next = 0;
  let reading = false;
  const files = described.map(
    (file, position): BuildPreviewArtifactFile => ({
      ...file,
      async open() {
        if (position !== next || reading) {
          throw new Error(
            `BUILD_PREVIEW_WIRE_ORDER: "${file.path}" was opened out of turn; a start's files are read in the order they travel in.`,
          );
        }
        reading = true;
        let remaining = file.sizeBytes;
        const done = (controller: ReadableStreamDefaultController<Uint8Array>) => {
          reading = false;
          next = position + 1;
          controller.close();
        };
        return new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              if (remaining === 0) return done(controller);
              const piece = await bytes.read(remaining);
              if (!piece) {
                controller.error(
                  new Error(
                    `BUILD_PREVIEW_WIRE_TRUNCATED: the start ended ${remaining} bytes into "${file.path}".`,
                  ),
                );
                return;
              }
              remaining -= piece.byteLength;
              controller.enqueue(piece);
              if (remaining === 0) done(controller);
            },
          },
          { highWaterMark: 0 },
        );
      },
    }),
  );

  return {
    start: {
      instanceId: head.instanceId,
      contentOrigin: head.contentOrigin,
      ...(typeof head.contentUpstream === "string" && head.contentUpstream
        ? { contentUpstream: head.contentUpstream }
        : {}),
      artifact: {
        ...head.artifact,
        modules: files.slice(0, moduleCount),
        assets: files.slice(moduleCount),
      },
    },
    async finish() {
      // No more than was described can be left: past that, the sender is
      // not sending a start, and the caller drops the connection.
      let allowance = total + 1;
      for (;;) {
        const piece = await bytes.read(64 * 1024);
        if (!piece) return;
        allowance -= piece.byteLength;
        if (allowance < 0) {
          throw limit("more bytes than the start described.");
        }
      }
    },
  };
}
