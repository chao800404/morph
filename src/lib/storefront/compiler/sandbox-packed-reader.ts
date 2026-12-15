import { createHash } from "node:crypto";
import {
  SANDBOX_PACK_MAX_FILES,
  SANDBOX_WRITE_PART_BYTES,
  shellSingleQuote,
} from "./sandbox-file-writer";

/**
 * Reading a build's files out of a sandbox without a call per file.
 *
 * Every call to a sandbox is a request the invocation makes, and an
 * invocation has a bounded number of them (10,000 by default). A build may
 * leave 5000 files, each of which is also one put to storage, so one read
 * per file is the other half of that budget. The files are known from a
 * listing taken in the sandbox (path, size, SHA-256), so a run of small
 * ones is joined there into one file (`cat`), read in one call and cut here
 * by the listed sizes: two calls for up to `SANDBOX_PACK_MAX_FILES` files
 * or a part's bytes (`SANDBOX_WRITE_PART_BYTES`), whichever comes first.
 *
 * A piece cut from joined bytes is the listing's file or nothing: the
 * joined bytes must be exactly as long as the listed sizes say, and each
 * file's piece must hash to its listed SHA-256, checked here, before it is
 * handed on. A file larger than a part, or alone in its run, is read on its
 * own as before; so is a file of a run whose joined length is not the
 * listed one. Those reads are handed on as they are: the caller checks
 * every read against the listing (`readVerifiedThemeBuildArtifact`), as it
 * did when each file had its own read.
 *
 * One pack is held at a time, so reads in the listing's order (how the
 * store takes them) cost two calls a pack; a read elsewhere fetches the
 * pack that starts at its file.
 */

export type SandboxListedFile = Readonly<{
  path: string;
  size: number;
  sha256: string;
}>;

export type SandboxPackedReadSession = Readonly<{
  /** Runs a command in the sandbox. */
  exec(
    command: string,
  ): Promise<{ success?: boolean; exitCode?: number; stderr?: string }>;
  /** One file of the sandbox, as its bytes exactly as they lie there. */
  readBytes(fullPath: string): Promise<Uint8Array>;
}>;

const sha256Hex = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

/** The most characters of one join command. */
const JOIN_COMMAND_CHARS = 48_000;

export function sandboxPackedReader(
  session: SandboxPackedReadSession,
  args: Readonly<{
    /** The directory the listed paths are relative to. */
    root: string;
    files: readonly SandboxListedFile[];
    /** Where a joined run waits to be read: outside `root`, this reader's own. */
    packPath: string;
    partBytes?: number;
    maxPackFiles?: number;
  }>,
): (path: string) => Promise<Uint8Array> {
  const partBytes = args.partBytes ?? SANDBOX_WRITE_PART_BYTES;
  const maxPackFiles = args.maxPackFiles ?? SANDBOX_PACK_MAX_FILES;
  const indexOf = new Map(args.files.map((file, index) => [file.path, index]));
  const full = (file: SandboxListedFile) => `${args.root}/${file.path}`;

  const checked = (file: SandboxListedFile, bytes: Uint8Array) => {
    if (bytes.byteLength !== file.size) {
      throw new Error(
        `ARTIFACT_SIZE_MISMATCH: Declared size (${file.size}) does not match actual byte count (${bytes.byteLength}) for artifact "${file.path}".`,
      );
    }
    const actual = sha256Hex(bytes);
    if (actual !== file.sha256) {
      throw new Error(
        `ARTIFACT_HASH_MISMATCH: Artifact "${file.path}" read as sha256 ${actual}, not the declared ${file.sha256}.`,
      );
    }
    return bytes;
  };

  /** The pack held: files `[start, end)` of the listing, joined. */
  let held: { start: number; end: number; bytes: Uint8Array } | null = null;
  let turn: Promise<unknown> = Promise.resolve();

  const read = async (path: string): Promise<Uint8Array> => {
    const index = indexOf.get(path);
    if (index === undefined) {
      throw new Error(`ARTIFACT_UNREADABLE: "${path}" is not a listed file.`);
    }
    const file = args.files[index]!;
    if (!held || index < held.start || index >= held.end) {
      held = null;
      let end = index;
      let bytes = 0;
      let chars = 0;
      while (
        end < args.files.length &&
        end - index < maxPackFiles &&
        bytes + args.files[end]!.size <= partBytes
      ) {
        const next = 2 + full(args.files[end]!).length + 4;
        if (end > index && chars + next > JOIN_COMMAND_CHARS) break;
        bytes += args.files[end]!.size;
        chars += next;
        end += 1;
      }
      if (end - index < 2) {
        // Larger than a part, or with no neighbour to travel with: the
        // file's own read, as it always was. Whoever asked holds it to the
        // listing, as it always did.
        return session.readBytes(full(file));
      }
      const run = args.files.slice(index, end);
      const joined = await session.exec(
        `cat ${run.map((entry) => shellSingleQuote(full(entry))).join(" ")} > ${shellSingleQuote(args.packPath)}`,
      );
      if (!(joined.success ?? joined.exitCode === 0)) {
        throw new Error(
          `ARTIFACT_UNREADABLE: The ${run.length} files from "${file.path}" on could not be joined to be read${
            joined.stderr ? `: ${joined.stderr.slice(0, 300)}` : "."
          }`,
        );
      }
      const pack = await session.readBytes(args.packPath);
      if (pack.byteLength !== bytes) {
        // Some file of the run is no longer the size it was listed as, and
        // the joined bytes cannot say which. Nothing of this pack is used:
        // the file asked for is read on its own, for whoever asked to hold
        // to its own size and hash, so the one that changed is the one
        // refused.
        return session.readBytes(full(file));
      }
      held = { start: index, end, bytes: pack };
    }
    let offset = 0;
    for (let at = held.start; at < index; at += 1) {
      offset += args.files[at]!.size;
    }
    // A copy: what is handed on does not keep the pack alive, or share it.
    return checked(file, held.bytes.slice(offset, offset + file.size));
  };

  // One read at a time: there is one pack, here and in the sandbox.
  return (path) => {
    const mine = turn.then(
      () => read(path),
      () => read(path),
    );
    turn = mine.catch(() => undefined);
    return mine;
  };
}
