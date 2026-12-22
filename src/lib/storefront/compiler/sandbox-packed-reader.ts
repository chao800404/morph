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
 * Each lane holds at most one pack. Reads in listing order (how the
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
    /** Two independent temporary files, used only for concurrent demand. */
    overlapPacks?: boolean;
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

  // Assign whole runs, never individual files, to alternating lanes. This
  // keeps adjacent reads coalesced even when the second pack finishes first.
  // Planning does no I/O. Only a requested file can start a read.
  type Lane = {
    path: string;
    turn: Promise<void>;
    held?: { start: number; end: number; bytes: Uint8Array };
  };
  const lane = (path: string): Lane => ({ path, turn: Promise.resolve() });
  const lanes = [lane(args.packPath)];
  if (args.overlapPacks) lanes.push(lane(args.packPath + "-1"));

  function plan(index: number, limit: number) {
    let end = index;
    let bytes = 0;
    let chars = 0;
    while (end < limit && end - index < maxPackFiles &&
      bytes + args.files[end]!.size <= partBytes) {
      const next = 2 + full(args.files[end]!).length + 4;
      if (end > index && chars + next > JOIN_COMMAND_CHARS) break;
      bytes += args.files[end]!.size;
      chars += next;
      end++;
    }
    return { end: Math.max(index + 1, end), bytes };
  }

  const runs: Array<{ lane: Lane; end: number }> = [];
  if (args.overlapPacks) {
    let next = 0;
    while (runs.length < args.files.length) {
      const { end } = plan(runs.length, args.files.length);
      const run = { lane: lanes[next++ % lanes.length]!, end };
      while (runs.length < end) runs.push(run);
    }
  }

  const read = async (index: number, slot: Lane, limit: number): Promise<Uint8Array> => {
    const file = args.files[index]!;
    let held = slot.held;
    if (!held || index < held.start || index >= held.end) {
      slot.held = undefined;
      held = undefined;
      const { end, bytes } = plan(index, limit);
      if (end - index < 2) return session.readBytes(full(file));
      const run = args.files.slice(index, end);
      const joined = await session.exec(
        `cat ${run.map((entry) => shellSingleQuote(full(entry))).join(" ")} > ${shellSingleQuote(slot.path)}`,
      );
      if (!(joined.success ?? joined.exitCode === 0)) {
        throw new Error(
          `ARTIFACT_UNREADABLE: The ${run.length} files from "${file.path}" on could not be joined to be read${
            joined.stderr ? `: ${joined.stderr.slice(0, 300)}` : "."
          }`,
        );
      }
      const pack = await session.readBytes(slot.path);
      if (pack.byteLength !== bytes) {
        // Some file of the run is no longer the size it was listed as, and
        // the joined bytes cannot say which. Nothing of this pack is used:
        // the file asked for is read on its own, for whoever asked to hold
        // to its own size and hash, so the one that changed is the one
        // refused.
        return session.readBytes(full(file));
      }
      held = { start: index, end, bytes: pack };
      slot.held = held;
    }
    let offset = 0;
    for (let at = held.start; at < index; at += 1) {
      offset += args.files[at]!.size;
    }
    // A copy: what is handed on does not keep the pack alive, or share it.
    return checked(file, held.bytes.slice(offset, offset + file.size));
  };

  return (path) => {
    const index = indexOf.get(path);
    if (index === undefined) {
      return Promise.reject(new Error(`ARTIFACT_UNREADABLE: "${path}" is not a listed file.`));
    }
    const run = runs[index];
    const slot = run?.lane ?? lanes[0]!;
    const mine = slot.turn.then(() => read(index, slot, run?.end ?? args.files.length));
    // Do not retain the previous caller's bytes or poison a lane on failure.
    slot.turn = mine.then(() => undefined, () => undefined);
    return mine;
  };
}

/** What a built Worker is made of. */
const MODULE = /\.(?:[cm]?js|wasm)$/;

/**
 * The reader for the checks that come before anything is stored: they ask
 * for one file after another, among them every module of the Worker, in
 * listing order. Those come several to a call; any other file, a config
 * between hundreds of others, is read on its own.
 */
export function sandboxCheckReader(
  session: SandboxPackedReadSession,
  args: Readonly<{
    root: string;
    files: readonly SandboxListedFile[];
    packPath: string;
  }>,
): (path: string) => Promise<Uint8Array> {
  const modules = args.files.filter((file) => MODULE.test(file.path));
  const paths = new Set(modules.map((file) => file.path));
  const readModule = sandboxPackedReader(session, { ...args, files: modules });
  return (path) =>
    paths.has(path)
      ? readModule(path)
      : session.readBytes(`${args.root}/${path}`);
}
