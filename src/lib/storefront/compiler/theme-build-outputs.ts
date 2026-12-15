import {
  calculateArtifactSha256,
  readVerifiedThemeBuildArtifact,
} from "./theme-build-artifact-file";
import type { ThemeBuildArtifactFile } from "./theme-build-runner.types";

/**
 * One file a build left in its workspace, described where it lies: its
 * workspace-relative path, its byte count and sha256 as taken there (the
 * container's `sha256sum`, the local build's disk), and a read that fetches
 * the bytes when called. Nothing of the file is held.
 */
export type ThemeBuildOutputFile = Readonly<
  Pick<ThemeBuildArtifactFile, "path" | "size" | "sha256" | "read">
>;

/**
 * What a build left in its workspace: a listing, and reads on demand.
 *
 * A build may leave thousands of files and hundreds of megabytes, and Core
 * runs in 128 MB, so the workspace is never read whole. Whoever judges a
 * build (the collectors, the leak scan, the SDK proof) asks the listing what
 * exists and reads only the files it scans, one at a time. Every read is
 * checked against the listing's size and sha256, so the bytes a check saw
 * are the bytes that are stored later under the same description.
 */
export interface ThemeBuildOutputs {
  /** How many files are listed. */
  readonly size: number;
  has(path: string): boolean;
  get(path: string): ThemeBuildOutputFile | undefined;
  keys(): IterableIterator<string>;
  values(): IterableIterator<ThemeBuildOutputFile>;
  /**
   * The file's bytes, checked against the listing; `undefined` when the
   * listing has no such file. Rejects when the bytes are not the listed ones
   * or the file is larger than a single read may be.
   */
  read(path: string): Promise<Uint8Array | undefined>;
  /** `read`, decoded as UTF-8. */
  readText(path: string): Promise<string | undefined>;
}

/**
 * What the build judges accept: a listing, or (tests, and the few bounded
 * records a runner reads after a failed build) files already in memory.
 */
export type ThemeBuildOutputsInput =
  ThemeBuildOutputs | ReadonlyMap<string, Uint8Array | string>;

/** One listed file's bytes, checked against its own size and sha256. */
export function readVerifiedThemeBuildOutput(
  file: ThemeBuildOutputFile,
): Promise<Uint8Array> {
  return readVerifiedThemeBuildArtifact(file);
}

/** One listed file's verified bytes as UTF-8 text. */
export async function readThemeBuildOutputText(
  file: ThemeBuildOutputFile,
): Promise<string> {
  return new TextDecoder().decode(await readVerifiedThemeBuildOutput(file));
}

class ListedThemeBuildOutputs implements ThemeBuildOutputs {
  private readonly files = new Map<string, ThemeBuildOutputFile>();

  constructor(
    files: Iterable<ThemeBuildOutputFile>,
    private readonly maxReadBytes: number | undefined,
  ) {
    for (const file of files) this.files.set(file.path, file);
  }

  get size(): number {
    return this.files.size;
  }

  has(path: string): boolean {
    return this.files.has(path);
  }

  get(path: string): ThemeBuildOutputFile | undefined {
    return this.files.get(path);
  }

  keys(): IterableIterator<string> {
    return this.files.keys();
  }

  values(): IterableIterator<ThemeBuildOutputFile> {
    return this.files.values();
  }

  async read(path: string): Promise<Uint8Array | undefined> {
    const file = this.files.get(path);
    if (!file) return undefined;
    if (this.maxReadBytes !== undefined && file.size > this.maxReadBytes) {
      throw new Error(
        `LIMIT_EXCEEDED: ${path} (${file.size} bytes) exceeds the limit of ${this.maxReadBytes} bytes for one file.`,
      );
    }
    return readVerifiedThemeBuildOutput(file);
  }

  async readText(path: string): Promise<string | undefined> {
    const bytes = await this.read(path);
    return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
  }
}

/**
 * A workspace listing as the judges read it. `maxReadBytes` refuses the
 * read of any single file larger than that, whatever asks for it.
 */
export function themeBuildOutputs(
  files: Iterable<ThemeBuildOutputFile>,
  options: Readonly<{ maxReadBytes?: number }> = {},
): ThemeBuildOutputs {
  return new ListedThemeBuildOutputs(files, options.maxReadBytes);
}

/**
 * A file whose bytes are already in memory, described from those bytes. It
 * keeps them alive as long as the file is: for what Core itself wrote (the
 * Worker config a collector moves), tests, and bounded records.
 */
export function heldThemeBuildOutputFile(
  path: string,
  content: Uint8Array | string,
): ThemeBuildOutputFile {
  const bytes =
    typeof content === "string" ? new TextEncoder().encode(content) : content;
  return {
    path,
    size: bytes.byteLength,
    sha256: calculateArtifactSha256(bytes),
    read: async () => bytes,
  };
}

/** Files already in memory, as a listing. */
export function heldThemeBuildOutputs(
  files: ReadonlyMap<string, Uint8Array | string>,
): ThemeBuildOutputs {
  return themeBuildOutputs(
    [...files].map(([path, content]) =>
      heldThemeBuildOutputFile(path, content),
    ),
  );
}

export function asThemeBuildOutputs(
  input: ThemeBuildOutputsInput,
): ThemeBuildOutputs {
  return input instanceof Map
    ? heldThemeBuildOutputs(input as ReadonlyMap<string, Uint8Array | string>)
    : (input as ThemeBuildOutputs);
}

const LISTING_LINE = /^(\d+) ([0-9a-f]{64}) (.+)$/;

/**
 * The command that lists every regular file under `root` (but nothing under
 * `prune`), one `<size> <sha256> <path>` line each, with the size and hash
 * taken in the container. `find -type f` does not follow symbolic links.
 */
export function sandboxListingCommand(root: string, prune?: string): string {
  const scope = prune ? `${root} -path ${prune} -prune -o` : root;
  return `find ${scope} -type f -exec sh -c 'for f; do printf "%s %s %s\\n" "$(stat -c %s "$f")" "$(sha256sum < "$f" | cut -c1-64)" "$f"; done' sh {} +`;
}

/**
 * A `sandboxListingCommand` answer, as files under `root` by their relative
 * path. A line that is not a size, a sha256 and a path under `root` is not
 * skipped: the listing is what every later check and read is held to, so one
 * that cannot be read whole is refused (`DIST_SCAN_FAILED`).
 */
export function parseSandboxListing(
  stdout: string,
  root: string,
): Array<{ path: string; size: number; sha256: string }> {
  const listed: Array<{ path: string; size: number; sha256: string }> = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const match = LISTING_LINE.exec(line);
    const size = match ? Number.parseInt(match[1]!, 10) : Number.NaN;
    if (
      !match ||
      !Number.isSafeInteger(size) ||
      !match[3]!.startsWith(`${root}/`) ||
      match[3]!.length === root.length + 1
    ) {
      throw new Error(
        `DIST_SCAN_FAILED: the workspace listing holds a line that is not a file's size, sha256 and path (${line.slice(0, 120)}).`,
      );
    }
    listed.push({
      path: match[3]!.slice(root.length + 1),
      size,
      sha256: match[2]!,
    });
  }
  return listed;
}

/**
 * Which output limit a build's files exceed, as the build's error, or null
 * for none: decided from the listing's sizes alone, before any file is read.
 */
export function outputLimitExceeded(
  files: readonly Readonly<{ path: string; size: number }>[],
  limits: Readonly<{
    maxOutputFiles: number;
    maxOutputSizeBytes: number;
    maxOutputFileBytes?: number;
  }>,
): string | null {
  if (files.length > limits.maxOutputFiles) {
    return `LIMIT_EXCEEDED: Theme dist output file count (${files.length}) exceeds limit of ${limits.maxOutputFiles}`;
  }
  const maxFileBytes = limits.maxOutputFileBytes;
  if (maxFileBytes !== undefined) {
    const oversized = files.find((file) => file.size > maxFileBytes);
    if (oversized) {
      return `LIMIT_EXCEEDED: Theme dist output file ${oversized.path} (${oversized.size} bytes) exceeds limit of ${maxFileBytes} bytes for one file`;
    }
  }
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  if (totalBytes > limits.maxOutputSizeBytes) {
    return `LIMIT_EXCEEDED: Theme dist output (${totalBytes} bytes) exceeds limit of ${limits.maxOutputSizeBytes} bytes`;
  }
  return null;
}

/** A workspace cleanup that runs once, however many times it is asked. */
export function releaseOnce(release: () => Promise<void>): () => Promise<void> {
  let released: Promise<void> | undefined;
  return () => (released ??= release());
}
