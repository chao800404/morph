import { createHash } from "node:crypto";
import type { StorageMeter } from "./stored-artifact-object.test-support";

// A file's bytes cut from the pack, or `:` for a file with none.
const UNPACK_STEP =
  /(?:tail -c \+(\d+) '[^']+' \| head -c (\d+)|:) > '([^']+)' && \[ "\$\(sha256sum < '[^']+' \| head -c 64\)" = "([0-9a-f]{64})" \]/g;
const UNPACK_END = /; rm -f '([^']+)'; \[ "\$unpacked" -eq 0 \]$/;

/**
 * What a `sandboxUnpackCommand` says to do, or null for any other command:
 * the pack, and each file as the bytes of the pack it is. Test-only; the
 * command itself is run by a real shell in `sandbox-file-writer.pack.test.ts`.
 */
export function readSandboxUnpackCommand(command: string): {
  pack: string;
  files: Array<{ offset: number; size: number; path: string; sha256: string }>;
} | null {
  if (command.startsWith("node -e '// morph:unpack-preview")) {
    const [pack, described] = JSON.parse(quotedWords(command)[1]!) as [
      string,
      Array<{ path: string; sizeBytes: number; sha256: string }>,
    ];
    let offset = 0;
    const files = described.map(({ path, sizeBytes, sha256 }) => {
      const file = { path, offset, size: sizeBytes, sha256 };
      offset += sizeBytes;
      return file;
    });
    return { pack, files };
  }
  const steps = [...command.matchAll(UNPACK_STEP)];
  const end = UNPACK_END.exec(command);
  if (steps.length === 0 || !end) return null;
  return {
    pack: end[1]!,
    files: steps.map((step) => ({
      offset: step[1] ? Number(step[1]) - 1 : 0,
      size: step[2] ? Number(step[2]) : 0,
      path: step[3]!,
      sha256: step[4]!,
    })),
  };
}

type PackAwareSession = {
  writeFile(
    path: string,
    content: string,
    options?: { encoding?: string },
  ): Promise<unknown>;
  exec(command: string, ...rest: any[]): Promise<any>;
  mkdir?(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  readFile?(path: string, ...rest: any[]): Promise<any>;
};

const quotedWords = (text: string) =>
  [...text.matchAll(/'((?:[^']|'\\'')*)'/g)].map((match) =>
    match[1]!.replace(/'\\''/g, "'"),
  );

/** The directories of a bulk writer's `mkdir -p 'a' 'b'`, or null. */
export function readSandboxMkdirCommand(command: string): string[] | null {
  return /^mkdir -p( '(?:[^']|'\\'')*')+$/.test(command)
    ? quotedWords(command)
    : null;
}

/** The files and pack of a packed reader's `cat 'a' 'b' > 'pack'`, or null. */
export function readSandboxJoinCommand(
  command: string,
): { files: string[]; pack: string } | null {
  if (!/^cat( '(?:[^']|'\\'')*')+ > '(?:[^']|'\\'')*'$/.test(command)) {
    return null;
  }
  const words = quotedWords(command);
  return { files: words.slice(0, -1), pack: words.at(-1)! };
}

async function readBytesOf(read: unknown): Promise<Uint8Array> {
  const raw =
    read && typeof read === "object" && "content" in read
      ? (read as { content: unknown }).content
      : read;
  if (typeof raw === "string") return new TextEncoder().encode(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw && typeof (raw as any).getReader === "function") {
    return new Uint8Array(await new Response(raw as BodyInit).arrayBuffer());
  }
  if (raw && typeof (raw as any)[Symbol.asyncIterator] === "function") {
    const chunks: Buffer[] = [];
    for await (const chunk of raw as AsyncIterable<Uint8Array>) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  return new Uint8Array(0);
}

/**
 * Puts a container's side of packs in front of a stand-in session that
 * records one call per file, so that it keeps seeing one call per file:
 *
 * - a pack written is held instead of recorded, and the command that cuts
 *   it is answered by writing each of its files to the stand-in as base64
 *   (with `text`, a file that is UTF-8 text is written as that text, the
 *   way a workspace's text files were written one at a time);
 * - a bulk `mkdir -p` is answered by the stand-in's `mkdir`, one directory
 *   at a time, and the removal of a writer's own parts directory by
 *   nothing;
 * - a join of files into a pack to be read is answered by reading each from
 *   the stand-in, and the read of that pack by the joined bytes.
 *
 * The stand-in's own `exec` never sees those commands. A stand-in with an
 * `afterPackStep` has it called when a pack's files have all been written:
 * the end of that one container step. Test-only; the
 * commands themselves are run by a real shell in
 * `sandbox-file-writer.pack.test.ts` and `sandbox-packed-reader.test.ts`.
 */
const packAware = new WeakMap<object, object>();
const packAwareText = new WeakMap<object, object>();

export function sandboxPackAware<T extends object>(
  given: T,
  options: { text?: boolean } = {},
): T {
  const wrapped = options.text ? packAwareText : packAware;
  const known = wrapped.get(given);
  if (known) return known as T;
  // The stand-in is asked for its methods when they are called, so a test
  // that replaces one after this still has its replacement called.
  const session = given as unknown as PackAwareSession;
  const packs = new Map<string, Buffer>();
  const joined = new Map<string, Uint8Array>();
  const ok = { success: true, exitCode: 0, stdout: "", stderr: "" };
  const failed = { success: false, exitCode: 1, stdout: "", stderr: "" };
  const writeFile = async (
    path: string,
    content: string,
    options?: { encoding?: string },
  ) => {
    if (/\/pack-\d+$/.test(path) && options?.encoding === "base64") {
      packs.set(path, Buffer.from(content, "base64"));
      return undefined;
    }
    return session.writeFile(path, content, options);
  };
  const readFile = async (path: string, ...rest: any[]) => {
    const pack = joined.get(path);
    if (pack) return pack;
    return session.readFile!(path, ...rest);
  };
  const exec = async (command: string, ...rest: any[]) => {
    const directories = readSandboxMkdirCommand(command);
    if (directories) {
      for (const directory of directories) {
        if (directory.includes("/morph-workspace-parts-")) continue;
        await session.mkdir?.(directory, { recursive: true });
      }
      return ok;
    }
    if (/^rm -rf '[^']*\/morph-workspace-parts-[^']*'$/.test(command)) {
      return ok;
    }
    const join = readSandboxJoinCommand(command);
    if (join && session.readFile) {
      try {
        const pieces: Uint8Array[] = [];
        for (const file of join.files) {
          pieces.push(
            await readBytesOf(await session.readFile(file, { encoding: "none" })),
          );
        }
        joined.set(join.pack, Buffer.concat(pieces));
        return ok;
      } catch (error) {
        return {
          ...failed,
          stderr: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const unpack = readSandboxUnpackCommand(command);
    if (!unpack) return session.exec(command, ...rest);
    const pack = packs.get(unpack.pack);
    packs.delete(unpack.pack);
    if (!pack) return failed;
    let matches = true;
    for (const file of unpack.files) {
      const bytes = pack.subarray(file.offset, file.offset + file.size);
      const text = options.text ? bytes.toString("utf8") : null;
      if (text !== null && Buffer.from(text, "utf8").equals(bytes)) {
        await session.writeFile(file.path, text);
      } else {
        await session.writeFile(file.path, bytes.toString("base64"), {
          encoding: "base64",
        });
      }
      if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
        matches = false;
      }
    }
    // The pack was one container step, however many writes the stand-in
    // saw: a test that acts between two steps does it from here.
    await (given as { afterPackStep?: () => Promise<void> }).afterPackStep?.();
    return matches ? ok : failed;
  };
  const aware = new Proxy(given, {
    get(target, property, receiver) {
      const own = Reflect.get(target, property, receiver);
      if (typeof own !== "function") return own;
      if (property === "writeFile") return writeFile;
      if (property === "exec") return exec;
      if (property === "readFile") return readFile;
      return own;
    },
  });
  wrapped.set(given, aware);
  return aware;
}

/**
 * A stand-in for a sandbox's file system as `writeFile` and `exec` reach it:
 * it keeps each written file's size and SHA-256 rather than its bytes, joins
 * parts when a command says to (as `cat` in the container does), and records
 * the largest single `writeFile` payload — what the SDK had to carry in one
 * call. Bytes that arrive are counted on the meter as received. Test-only.
 */
export function sandboxFileSink(meter: StorageMeter) {
  const parts = new Map<string, Buffer>();
  const files = new Map<string, { size: number; sha256: string }>();
  const commands: string[] = [];
  const state = { maxWriteChars: 0, writes: 0, execs: 0 };

  const sha = (bytes: Uint8Array) =>
    createHash("sha256").update(bytes).digest("hex");

  return {
    files,
    parts,
    commands,
    state,
    async writeFile(
      path: string,
      content: string,
      options?: { encoding?: string },
    ) {
      if (typeof content !== "string") {
        throw new Error("writeFile takes a string, as the SDK does.");
      }
      state.writes += 1;
      state.maxWriteChars = Math.max(state.maxWriteChars, content.length);
      const bytes =
        options?.encoding === "base64"
          ? Buffer.from(content, "base64")
          : Buffer.from(content, "utf8");
      if (options?.encoding === "base64") meter.sink(bytes.byteLength);
      if (/\/(?:part|pack)-\d+$/.test(path)) {
        parts.set(path, bytes);
        return;
      }
      files.set(path, { size: bytes.byteLength, sha256: sha(bytes) });
    },
    async exec(command: string) {
      commands.push(command);
      state.execs += 1;
      const unpack = readSandboxUnpackCommand(command);
      if (unpack) {
        const pack = parts.get(unpack.pack);
        parts.delete(unpack.pack);
        if (!pack) {
          return { success: false, exitCode: 1, stdout: "", stderr: "" };
        }
        let ok = true;
        for (const file of unpack.files) {
          const bytes = pack.subarray(file.offset, file.offset + file.size);
          const sha256 = sha(bytes);
          files.set(file.path, { size: bytes.byteLength, sha256 });
          if (sha256 !== file.sha256) ok = false;
        }
        return { success: ok, exitCode: ok ? 0 : 1, stdout: "", stderr: "" };
      }
      const joined = /cat ((?:'[^']+' )+)> '([^']+)'/.exec(command);
      if (!joined) return { success: true, exitCode: 0, stdout: "", stderr: "" };
      const hash = createHash("sha256");
      let size = 0;
      for (const [, name] of joined[1]!.matchAll(/'([^']+)'/g)) {
        const part = parts.get(name!);
        if (!part) {
          return {
            success: false,
            exitCode: 1,
            stdout: "",
            stderr: `cat: ${name}: No such file`,
          };
        }
        hash.update(part);
        size += part.byteLength;
        if (command.includes(`rm -f`)) parts.delete(name!);
      }
      const sha256 = hash.digest("hex");
      files.set(joined[2]!, { size, sha256 });
      const expected = /= "([0-9a-f]{64})"/.exec(command)?.[1];
      if (expected && expected !== sha256) {
        return { success: false, exitCode: 1, stdout: "", stderr: "" };
      }
      return { success: true, exitCode: 0, stdout: "", stderr: "" };
    },
  };
}

/**
 * A session that counts the calls made to it, by method: each call to a
 * sandbox is one request of the invocation that makes it. Put it over
 * `sandboxPackAware` to count what a container would be asked, rather than
 * what a stand-in that records one call per file is then shown.
 */
export function countedSandbox<T extends object>(
  session: T,
): { session: T; calls: Record<string, number>; total(): number } {
  const calls: Record<string, number> = {};
  const counted = new Proxy(session, {
    get(target, property, receiver) {
      const own = Reflect.get(target, property, receiver);
      if (typeof own !== "function" || typeof property !== "string") return own;
      return (...args: unknown[]) => {
        calls[property] = (calls[property] ?? 0) + 1;
        return (own as (...rest: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return {
    session: counted,
    calls,
    total: () => Object.values(calls).reduce((sum, count) => sum + count, 0),
  };
}
