/**
 * Writing a file into a Cloudflare Sandbox, text or bytes.
 *
 * The SDK's `writeFile` takes a string, which it stores as UTF-8 unless told
 * the string is base64 (`@cloudflare/sandbox` 0.12: `content: string |
 * ReadableStream`, and the stream form only on the RPC transport). Handing it
 * a `Uint8Array` does not fail: the array is turned into a string of
 * comma-separated numbers and written as that, so an image arrives as text
 * and nothing says so. Every byte write therefore goes through here, and the
 * session types in this directory describe `writeFile` as the SDK does —
 * string only — so the compiler refuses one that does not.
 */

import { createHash } from "node:crypto";
import {
  discardStoredArtifactBody,
  storedArtifactChunks,
  type StoredArtifactBody,
} from "./stored-artifact-object";

/** A session's `writeFile`, as the SDK declares it. */
export type SandboxFileWriter = {
  writeFile(
    path: string,
    content: string,
    options?: { encoding?: string },
  ): Promise<unknown>;
};

export async function writeSandboxWorkspaceFile(
  session: SandboxFileWriter,
  path: string,
  content: string | Uint8Array,
): Promise<void> {
  if (typeof content === "string") {
    await session.writeFile(path, content);
    return;
  }
  await session.writeFile(path, encodeBase64(content), { encoding: "base64" });
}

export function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    "base64",
  );
}

/**
 * The most of one file a single `writeFile` carries. A call holds the bytes,
 * their base64 (a third larger) and the SDK's own copy of that string in its
 * request, so a 25 MiB file written in one call costs the isolate several
 * times its size out of 128 MB. In parts it costs this much, whatever the
 * file's size. A multiple of 3, so a part's base64 has no padding to spare.
 */
export const SANDBOX_WRITE_PART_BYTES = 3 * 1024 * 1024;

/** A session that can also run a command, to join a file's parts. */
export type SandboxPartsWriter = SandboxFileWriter & {
  exec(
    command: string,
  ): Promise<{ success?: boolean; exitCode?: number; stderr?: string }>;
};

/** A string as one shell word: no character of it is the shell's. */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function dirnameOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

/**
 * Writes one stored file into a sandbox without holding it.
 *
 * A file that fits one part is written in one call, as before. A larger one
 * travels as parts under `partsDirectory` (outside the tree being laid out,
 * so a part can never be mistaken for a file of the build), and the sandbox
 * joins them, removes them and — when the file's SHA-256 is known — checks
 * the joined file against it, all in one command whose failure fails the
 * write. The body must be exactly `sizeBytes`.
 */
export async function writeSandboxWorkspaceStream(
  session: SandboxPartsWriter,
  args: Readonly<{
    path: string;
    body: StoredArtifactBody;
    sizeBytes: number;
    /** Checked inside the sandbox once the parts are joined. */
    sha256?: string;
    partsDirectory: string;
    partBytes?: number;
  }>,
): Promise<void> {
  const partBytes = args.partBytes ?? SANDBOX_WRITE_PART_BYTES;
  const wrongSize = (actual: string) =>
    new Error(
      `SANDBOX_FILE_SIZE: "${args.path}" is ${actual}, not the ${args.sizeBytes} bytes it was described as.`,
    );
  const chunks = storedArtifactChunks(args.body, partBytes);

  if (args.sizeBytes <= partBytes) {
    let only: Uint8Array = new Uint8Array(0);
    let pieces = 0;
    try {
      for await (const piece of chunks) {
        pieces += 1;
        if (pieces > 1) throw wrongSize(`over ${partBytes} bytes`);
        only = piece;
      }
    } finally {
      await discardStoredArtifactBody(args.body);
    }
    if (only.byteLength !== args.sizeBytes) {
      throw wrongSize(`${only.byteLength} bytes`);
    }
    await session.writeFile(args.path, encodeBase64(only), {
      encoding: "base64",
    });
    return;
  }

  const parts: string[] = [];
  let written = 0;
  const removeParts = async () => {
    if (parts.length === 0) return;
    await session
      .exec(`rm -f ${parts.map(shellSingleQuote).join(" ")}`)
      .catch(() => undefined);
  };
  try {
    for await (const piece of chunks) {
      written += piece.byteLength;
      if (written > args.sizeBytes) throw wrongSize(`over ${args.sizeBytes} bytes`);
      const part = `${args.partsDirectory}/part-${parts.length}`;
      parts.push(part);
      await session.writeFile(part, encodeBase64(piece), { encoding: "base64" });
    }
    if (written !== args.sizeBytes) throw wrongSize(`${written} bytes`);
  } catch (error) {
    await discardStoredArtifactBody(args.body);
    await removeParts();
    throw error;
  }

  const quotedParts = parts.map(shellSingleQuote).join(" ");
  const target = shellSingleQuote(args.path);
  const check = args.sha256
    ? ` && [ "$(sha256sum < ${target} | head -c 64)" = "${args.sha256.toLowerCase()}" ]`
    : "";
  if (args.sha256 && !/^[0-9a-f]{64}$/i.test(args.sha256)) {
    await removeParts();
    throw new Error(`SANDBOX_FILE_SHA256: "${args.path}" has no usable SHA-256.`);
  }
  const joined = await session.exec(
    `mkdir -p ${shellSingleQuote(dirnameOf(args.path))} && cat ${quotedParts} > ${target} && rm -f ${quotedParts}${check}`,
  );
  if (!(joined.success ?? joined.exitCode === 0)) {
    await removeParts();
    throw new Error(
      `SANDBOX_FILE_NOT_WRITTEN: "${args.path}" was not joined from its ${parts.length} parts into the file it was described as${
        joined.stderr ? `: ${joined.stderr.slice(0, 300)}` : "."
      }`,
    );
  }
}

/** The most files one pack carries, whatever their size. */
export const SANDBOX_PACK_MAX_FILES = 64;
/** The most characters of one unpack command; a file's paths are in it twice. */
const SANDBOX_UNPACK_COMMAND_CHARS = 48_000;

const SHA256_HEX = /^[0-9a-f]{64}$/i;

// Hashed in the same turn (as `calculateArtifactSha256` does): a layout's
// writes then follow one another with nothing between them but the calls.
function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export type SandboxPackedFile = Readonly<{
  path: string;
  sizeBytes: number;
  /** Lowercase hex; what the file must hash to where it lands. */
  sha256: string;
}>;

/**
 * The command that cuts a pack into its files: each file is the pack's next
 * `sizeBytes`, taken by its offset (`tail -c +N | head -c N`, which does not
 * depend on where another command left a shared descriptor), written to its
 * path and held there to its SHA-256. The pack is removed whether or not
 * the files were what they should be; one file that is not fails the
 * command. `&&` throughout, never `set -e`: the command runs in a session's
 * shell, whose options are not this command's to change.
 */
export function sandboxUnpackCommand(
  pack: string,
  files: readonly SandboxPackedFile[],
): string {
  const quotedPack = shellSingleQuote(pack);
  const directories = [
    ...new Set(files.map((file) => dirnameOf(file.path))),
  ].map(shellSingleQuote);
  let offset = 1;
  const steps = files.map((file) => {
    const target = shellSingleQuote(file.path);
    // An empty file is made by the shell itself: `head -c 0` is refused by
    // BSD head ("illegal byte count"), and the container's tools are not
    // promised to be GNU's. `tail -c +N` is POSIX.
    const cut =
      file.sizeBytes === 0
        ? ":"
        : `tail -c +${offset} ${quotedPack} | head -c ${file.sizeBytes}`;
    const step = `${cut} > ${target} && [ "$(sha256sum < ${target} | head -c 64)" = "${file.sha256}" ]`;
    offset += file.sizeBytes;
    return step;
  });
  return `{ mkdir -p ${directories.join(" ")} && ${steps.join(" && ")}; }; unpacked=$?; rm -f ${quotedPack}; [ "$unpacked" -eq 0 ]`;
}

// Live Preview has Node in its container. For a full pack the portable
// command would spawn hundreds of processes. Use one process, retaining
// the on-disk digest check for each destination. Only data travels in argv.
// On smaller packs Node startup can outweigh the subprocess savings.
const PREVIEW_NODE_MIN_FILES = 16;
const PREVIEW_UNPACK = `// morph:unpack-preview
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { dirname } = require("node:path");
const [pack, files] = JSON.parse(process.argv[1]);
try {
  const size = files.reduce((n, file) => n + file.sizeBytes, 0);
  if (fs.statSync(pack).size !== size) throw Error("Unexpected pack size");
  const input = fs.openSync(pack, "r");
  const bytes = Buffer.alloc(Math.max(...files.map(file => file.sizeBytes)));
  const dirs = new Set();
  function read(fd, length) {
    let offset = 0;
    while (offset < length) {
      const n = fs.readSync(fd, bytes, offset, length - offset, null);
      if (!n) throw Error("Truncated file");
      offset += n;
    }
    return bytes.subarray(0, length);
  }
  for (const { path, sizeBytes, sha256 } of files) {
    const dir = dirname(path);
    if (!dirs.has(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      dirs.add(dir);
    }
    fs.writeFileSync(path, read(input, sizeBytes));
    const output = fs.openSync(path, "r");
    if (fs.fstatSync(output).size !== sizeBytes ||
        createHash("sha256").update(read(output, sizeBytes)).digest("hex") !== sha256) {
      throw Error("File verification failed");
    }
    fs.closeSync(output);
  }
  fs.closeSync(input);
} finally {
  fs.unlinkSync(pack);
}
`;

function previewUnpackCommand(
  pack: string,
  files: readonly SandboxPackedFile[],
): string {
  const data = shellSingleQuote(JSON.stringify([pack, files]));
  const command = `node -e ${shellSingleQuote(PREVIEW_UNPACK)} ${data}`;
  return Buffer.byteLength(command) <= SANDBOX_UNPACK_COMMAND_CHARS
    ? command
    : sandboxUnpackCommand(pack, files);
}

/** Stored files written into a sandbox, small ones several to a call. */
export type SandboxPackedWriter = Readonly<{
  /**
   * Takes one file. A file over a part's size is written at once, in parts
   * (`writeSandboxWorkspaceStream`); a smaller one is read here and waits
   * for the pack it travels in, so the body given is read to its end before
   * this resolves. The body must be exactly `sizeBytes`.
   */
  write(file: {
    path: string;
    body: StoredArtifactBody;
    sizeBytes: number;
    sha256?: string;
  }): Promise<void>;
  /** Wait for started writes without sending the unfinished pack. */
  drain(): Promise<void>;
  /** Writes whatever is waiting. Nothing is in the sandbox for sure before. */
  flush(): Promise<void>;
}>;

/**
 * Writes stored files into a sandbox in as few calls as their bytes allow.
 *
 * Every call to a sandbox is a request the invocation makes, and an
 * invocation has a bounded number of them (10,000 by default) beside the
 * one to storage that each file already costs. A build may be 5000 files,
 * most of them small, so one call per file is half that budget. Small files
 * are therefore gathered into a pack of at most a part's bytes
 * (`SANDBOX_WRITE_PART_BYTES`, what one call carried already) and at most
 * `SANDBOX_PACK_MAX_FILES` files: one `writeFile` for the pack under
 * `partsDirectory`, one command that cuts it into its files and checks each
 * against its SHA-256 (`sandboxUnpackCommand`). A file with no known
 * SHA-256 is checked against the one of the bytes sent. A pack of one file
 * is that file, written as it always was.
 *
 * At most flushConcurrency packs (one part each) are in flight or waiting.
 */
export function sandboxPackedWriter(
  session: SandboxPartsWriter,
  options: Readonly<{
    partsDirectory: string;
    partBytes?: number;
    maxPackFiles?: number;
    /** Maximum packs uploaded and unpacked concurrently (default 1: serial). */
    flushConcurrency?: number;
    nodeUnpack?: boolean;
  }>,
): SandboxPackedWriter {
  const partBytes = options.partBytes ?? SANDBOX_WRITE_PART_BYTES;
  const maxPackFiles = options.maxPackFiles ?? SANDBOX_PACK_MAX_FILES;
  const flushConcurrency = Math.max(1, Math.floor(options.flushConcurrency ?? 1));
  let waiting: Array<{ path: string; bytes: Uint8Array; sha256?: string }> = [];
  let waitingBytes = 0;
  let waitingChars = 0;
  let packs = 0;
  const inFlight = new Set<Promise<void>>();
  let firstError: { value: unknown } | undefined;

  const flushPack = async (
    files: Array<{ path: string; bytes: Uint8Array; sha256?: string }>,
    totalBytes: number,
  ): Promise<void> => {
    if (files.length === 0) return;
    if (files.length === 1) {
      const only = files[0]!;
      files.length = 0;
      let encoded: string | null = encodeBase64(only.bytes);
      only.bytes = new Uint8Array(0);
      await session.writeFile(only.path, encoded, {
        encoding: "base64",
      });
      encoded = null;
      return;
    }
    let packed: Uint8Array | null = new Uint8Array(totalBytes);
    const described: SandboxPackedFile[] = [];
    let offset = 0;
    for (const file of files) {
      packed.set(file.bytes, offset);
      offset += file.bytes.byteLength;
      described.push({
        path: file.path,
        sizeBytes: file.bytes.byteLength,
        sha256: file.sha256 ?? sha256Hex(file.bytes),
      });
    }
    files.length = 0;
    const pack = `${options.partsDirectory}/pack-${packs}`;
    packs += 1;
    let encoded: string | null = encodeBase64(packed);
    packed = null;
    await session.writeFile(pack, encoded, { encoding: "base64" });
    encoded = null;
    const unpacked = await session
      .exec(
        options.nodeUnpack && described.length >= PREVIEW_NODE_MIN_FILES
          ? previewUnpackCommand(pack, described)
          : sandboxUnpackCommand(pack, described),
      )
      .catch(async (error: unknown) => {
        await session
          .exec(`rm -f ${shellSingleQuote(pack)}`)
          .catch(() => undefined);
        throw error;
      });
    if (!(unpacked.success ?? unpacked.exitCode === 0)) {
      throw new Error(
        `SANDBOX_FILE_NOT_WRITTEN: The ${described.length} files from "${described[0]!.path}" on were not written as the files they were described as${
          unpacked.stderr ? `: ${unpacked.stderr.slice(0, 300)}` : "."
        }`,
      );
    }
  };

  const takeWaiting = () => {
    const files = waiting;
    const totalBytes = waitingBytes;
    waiting = [];
    waitingBytes = 0;
    waitingChars = 0;
    return { files, totalBytes };
  };

  const settleInFlight = async (): Promise<void> => {
    if (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
    if (firstError) {
      const error = firstError.value;
      firstError = undefined;
      throw error;
    }
  };

  const startFlush = (): void => {
    const { files, totalBytes } = takeWaiting();
    if (files.length === 0) return;
    const task = flushPack(files, totalBytes)
      .catch((error: unknown) => {
        if (!firstError) firstError = { value: error };
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  };

  const flush = async (): Promise<void> => {
    if (flushConcurrency <= 1) {
      const { files, totalBytes } = takeWaiting();
      await flushPack(files, totalBytes);
      return;
    }
    startFlush();
    await settleInFlight();
  };

  return {
    flush,
    async drain() {
      await Promise.allSettled([...inFlight]);
    },
    async write(file) {
      if (file.sha256 !== undefined && !SHA256_HEX.test(file.sha256)) {
        await discardStoredArtifactBody(file.body);
        throw new Error(
          `SANDBOX_FILE_SHA256: "${file.path}" has no usable SHA-256.`,
        );
      }
      if (file.sizeBytes > partBytes) {
        // What waits is written first: a pack and a part are not both held.
        await flush();
        await writeSandboxWorkspaceStream(session, {
          ...file,
          partsDirectory: options.partsDirectory,
          partBytes,
        });
        return;
      }
      const wrongSize = (actual: string) =>
        new Error(
          `SANDBOX_FILE_SIZE: "${file.path}" is ${actual}, not the ${file.sizeBytes} bytes it was described as.`,
        );
      let only: Uint8Array = new Uint8Array(0);
      let pieces = 0;
      try {
        // Size the allocation to this file. Otherwise up to 64 tiny streams
        // can pin 64 full parts (192 MiB) while the pack is waiting.
        const chunkBytes = Math.max(1, file.sizeBytes);
        for await (const piece of storedArtifactChunks(file.body, chunkBytes)) {
          pieces += 1;
          if (pieces > 1) throw wrongSize(`over ${file.sizeBytes} bytes`);
          only = piece;
        }
      } finally {
        await discardStoredArtifactBody(file.body);
      }
      if (only.byteLength !== file.sizeBytes) {
        throw wrongSize(`${only.byteLength} bytes`);
      }
      const chars = 2 * file.path.length + 160;
      if (
        waiting.length > 0 &&
        (waitingBytes + only.byteLength > partBytes ||
          waiting.length >= maxPackFiles ||
          waitingChars + chars > SANDBOX_UNPACK_COMMAND_CHARS)
      ) {
        if (flushConcurrency <= 1) {
          await flush();
        } else {
          if (firstError) await settleInFlight();
          startFlush();
          if (inFlight.size >= flushConcurrency) {
            await Promise.race(inFlight);
            if (firstError) await settleInFlight();
          }
        }
      }
      waiting.push({
        path: file.path,
        bytes: only.buffer.byteLength === only.byteLength ? only : new Uint8Array(only),
        ...(file.sha256 ? { sha256: file.sha256.toLowerCase() } : {}),
      });
      waitingBytes += only.byteLength;
      waitingChars += chars;
    },
  };
}

/** Files and directories written into a sandbox in as few calls as they allow. */
export type SandboxBulkWriter = Readonly<{
  /** Creates directories (`mkdir -p`), as many to a command as fit one. */
  mkdirs(directories: readonly string[]): Promise<void>;
  /**
   * Takes one file: text as its UTF-8 bytes, bytes as they are. Small files
   * wait for the pack they travel in (`sandboxPackedWriter`).
   */
  write(file: {
    path: string;
    content: string | Uint8Array;
    /** The SHA-256 the file must have where it lands, when it is known. */
    sha256?: string;
  }): Promise<void>;
  /** Writes whatever is waiting. */
  flush(): Promise<void>;
  /** Removes the directory packs and parts waited in. Never throws. */
  close(): Promise<void>;
}>;

/**
 * A workspace laid out in a sandbox without a call per file or per
 * directory: every call is a request the invocation makes, and laying out
 * 5000 files one call each, beside one fetch from storage each, is all an
 * invocation may make (10,000 by default). Directories are made several to
 * a command; files go through `sandboxPackedWriter`, whose packs and parts
 * wait under `partsDirectory`, a directory of this writer's own outside the
 * tree being laid out, made on first use and removed by `close`.
 */
export function sandboxBulkWriter(
  session: SandboxPartsWriter,
  options: Readonly<{
    partsDirectory: string;
    partBytes?: number;
    maxPackFiles?: number;
    flushConcurrency?: number;
    nodeUnpack?: boolean;
  }>,
): SandboxBulkWriter {
  const packed = sandboxPackedWriter(session, options);
  const run = async (command: string, what: string) => {
    const answered = await session.exec(command);
    if (!(answered.success ?? answered.exitCode === 0)) {
      throw new Error(
        `SANDBOX_DIRECTORY_NOT_MADE: ${what}${
          answered.stderr ? `: ${answered.stderr.slice(0, 300)}` : "."
        }`,
      );
    }
  };
  let ready: Promise<void> | undefined;
  const mkdirs = async (directories: readonly string[]) => {
    let command = "";
    let first = "";
    const send = async () => {
      if (!command) return;
      await run(`mkdir -p${command}`, `The directories from "${first}" on were not made`);
      command = "";
    };
    for (const directory of new Set(directories)) {
      const quoted = ` ${shellSingleQuote(directory)}`;
      if (command && command.length + quoted.length > SANDBOX_UNPACK_COMMAND_CHARS) {
        await send();
      }
      if (!command) first = directory;
      command += quoted;
    }
    await send();
  };
  // With the first directories asked for, when there are any: one command.
  const prepare = (also: readonly string[] = []) =>
    (ready ??= mkdirs([options.partsDirectory, ...also]));

  return {
    async mkdirs(directories) {
      if (ready) {
        await ready;
        await mkdirs(directories);
        return;
      }
      await prepare(directories);
    },
    async write(file) {
      await prepare();
      const bytes =
        typeof file.content === "string"
          ? new TextEncoder().encode(file.content)
          : file.content;
      await packed.write({
        path: file.path,
        body: bytes,
        sizeBytes: bytes.byteLength,
        ...(file.sha256 ? { sha256: file.sha256 } : {}),
      });
    },
    flush: () => packed.flush(),
    async close() {
      if (!ready) return;
      // On abort, preserve the original failure and never race a late unpack.
      await packed.drain();
      await session
        .exec(`rm -rf ${shellSingleQuote(options.partsDirectory)}`)
        .catch(() => undefined);
    },
  };
}
