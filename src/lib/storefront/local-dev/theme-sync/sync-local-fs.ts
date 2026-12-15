import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import {
  decodeSyncText,
  detectLineEnding,
  syncContentHash,
  textForLocal,
} from "./sync-content";
import {
  THEME_SYNC_CONFLICT_SUFFIX,
  themeSyncBinaryPathExclusion,
  themeSyncPathExclusion,
} from "./sync-paths";
import { THEME_PUBLIC_LIMITS } from "../../theme-public-files";
import { THEME_SYNC_LIMITS } from "./sync-protocol";
import type { IgnoreSource, LocalScanEntry, LocalSkip, SyncLocalFolder } from "./sync-session";

/**
 * The local side of sync on disk.
 *
 * Writes go to a temporary file beside the target and are renamed over it,
 * so a dev server watching the folder never reads half a file. Nothing is
 * deleted outright: a file sync removes is moved under `.morph/trash/`, and
 * one a restore overwrites is copied there first.
 *
 * `.morphignore` lists more paths to leave alone, one per line: an exact
 * path, a folder ending in `/`, or `*.ext`. Lines starting with `#` are
 * comments.
 */

export const SYNC_DIRECTORY = ".morph";

/** A problem in the local folder itself, not in Morph or the network. */
export class LocalSyncFolderError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LocalSyncFolderError";
  }
}

type IgnoreRule =
  | { kind: "exact"; path: string }
  | { kind: "prefix"; path: string }
  | { kind: "extension"; ext: string };

export function parseMorphIgnore(text: string): IgnoreRule[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line): IgnoreRule => {
      const path = line.replace(/^\.?\//, "");
      if (path.startsWith("*.")) return { kind: "extension", ext: path.slice(1) };
      if (path.endsWith("/")) return { kind: "prefix", path };
      return { kind: "exact", path };
    });
}

export function isIgnored(path: string, rules: readonly IgnoreRule[]): boolean {
  return rules.some((rule) =>
    rule.kind === "exact"
      ? path === rule.path
      : rule.kind === "prefix"
        ? path.startsWith(rule.path)
        : path.endsWith(rule.ext),
  );
}

/**
 * The rules a scan applies. A `.morphignore` that is there, even empty, is
 * the rule. One that is missing falls back to the rules of the last sync,
 * when there were any: a file that went away (an editor rewriting it, a
 * checkout, a slip) must not let what it kept out be sent to Morph. An
 * empty file is how rules are cleared.
 */
export function resolveIgnoreRules(fileText: string | null, whenAbsent?: string) {
  const fallback = fileText === null ? parseMorphIgnore(whenAbsent ?? "") : [];
  const source: IgnoreSource =
    fileText !== null ? "file" : fallback.length > 0 ? "last-sync" : "none";
  const text = fileText ?? (source === "last-sync" ? whenAbsent! : "");
  const rules = source === "last-sync" ? fallback : parseMorphIgnore(text);
  return {
    source,
    text,
    ignored: (path: string) => isIgnored(path, rules),
    // The source too: rules read from the file and the same rules carried
    // over from the last sync are not the same state of the folder.
    key: JSON.stringify([source, rules]),
    rules,
  };
}

const toSyncPath = (root: string, absolute: string) =>
  relative(root, absolute).split(sep).join(posix.sep);

export function createLocalSyncFolder(root: string): SyncLocalFolder & {
  ignoreRules(): Promise<IgnoreRule[]>;
} {
  const absolute = (path: string) => join(root, ...path.split("/"));

  /**
   * The `.morphignore` text, or null when there is none (what that means is
   * `resolveIgnoreRules`'s to say). One that is there but cannot be read
   * fails the scan: read as no rules, a path just ignored and removed here
   * would be deleted in Morph.
   */
  async function ignoreFileText(): Promise<string | null> {
    try {
      return await fs.readFile(join(root, ".morphignore"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new LocalSyncFolderError(
        `.morphignore could not be read, so nothing was synced: ${(error as Error).message}`,
        { cause: error },
      );
    }
  }

  async function ignoreRules(): Promise<IgnoreRule[]> {
    return parseMorphIgnore((await ignoreFileText()) ?? "");
  }

  async function scan(options: { whenAbsent?: string } = {}) {
    const files = new Map<string, LocalScanEntry>();
    const skipped: LocalSkip[] = [];
    const ignore = resolveIgnoreRules(await ignoreFileText(), options.whenAbsent);
    const { rules } = ignore;
    async function walk(directory: string) {
      const entries = await fs.readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        const full = join(directory, entry.name);
        const path = toSyncPath(root, full);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (themeSyncPathExclusion(`${path}/x.ts`) === "local-only") continue;
          if (isIgnored(`${path}/`, rules)) continue;
          await walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        if (isIgnored(path, rules)) continue;
        const exclusion = themeSyncPathExclusion(path);
        if (exclusion === "local-only") continue;
        if (exclusion) {
          skipped.push({ path, reason: "not-synced", detail: exclusion });
          continue;
        }
        const stat = await fs.stat(full);
        if (stat.size > THEME_SYNC_LIMITS.maxFileBytes) {
          skipped.push({ path, reason: "too-large" });
          continue;
        }
        const text = decodeSyncText(new Uint8Array(await fs.readFile(full)));
        if (text === null) {
          skipped.push({ path, reason: "not-utf8" });
          continue;
        }
        files.set(path, { text, hash: await syncContentHash(text) });
      }
    }
    await walk(root);
    return {
      files,
      skipped,
      ignored: ignore.ignored,
      ignoreKey: ignore.key,
      ignoreSource: ignore.source,
      ignoreText: ignore.text,
    };
  }

  /**
   * `public/`'s files and the SHA-256 of their bytes. Morph's own file
   * contract decides what it accepts; a file over its size limit is left
   * out here rather than read whole to be refused.
   */
  async function scanBinaries(options: { ignored: (path: string) => boolean }) {
    const files = new Map<string, { digest: string; sizeBytes: number }>();
    const skipped: LocalSkip[] = [];
    async function walk(directory: string) {
      const entries = await fs
        .readdir(directory, { withFileTypes: true })
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        });
      for (const entry of entries) {
        const full = join(directory, entry.name);
        const path = toSyncPath(root, full);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (themeSyncPathExclusion(`${path}/x.ts`) === "local-only") continue;
          if (options.ignored(`${path}/`)) continue;
          await walk(full);
          continue;
        }
        if (!entry.isFile() || options.ignored(path)) continue;
        if (themeSyncBinaryPathExclusion(path) !== null) continue;
        const stat = await fs.stat(full);
        if (stat.size > THEME_PUBLIC_LIMITS.maxFileBytes) {
          skipped.push({ path, reason: "too-large" });
          continue;
        }
        const bytes = await fs.readFile(full);
        files.set(path, {
          digest: createHash("sha256").update(bytes).digest("hex"),
          sizeBytes: bytes.byteLength,
        });
      }
    }
    await walk(absolute("public"));
    return { files, skipped };
  }

  async function readBinary(path: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await fs.readFile(absolute(path)));
    } catch {
      return null;
    }
  }

  async function read(path: string): Promise<string | null> {
    try {
      return decodeSyncText(new Uint8Array(await fs.readFile(absolute(path))));
    } catch {
      return null;
    }
  }

  async function writeAtomically(target: string, text: string) {
    await fs.mkdir(dirname(target), { recursive: true });
    const temporary = `${target}.morph-tmp`;
    await fs.writeFile(temporary, text, "utf8");
    await fs.rename(temporary, target);
  }

  async function write(path: string, text: string) {
    const existing = await read(path);
    const ending = existing === null ? "lf" : detectLineEnding(existing);
    await writeAtomically(absolute(path), textForLocal(text, ending));
  }

  function trashPath(path: string) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    return join(root, SYNC_DIRECTORY, "trash", stamp, ...path.split("/"));
  }

  async function remove(path: string) {
    const target = trashPath(path);
    await fs.mkdir(dirname(target), { recursive: true });
    await fs.rename(absolute(path), target);
  }

  async function backup(path: string) {
    try {
      await fs.access(absolute(path));
    } catch {
      return;
    }
    const target = trashPath(path);
    await fs.mkdir(dirname(target), { recursive: true });
    await fs.copyFile(absolute(path), target);
  }

  async function writeConflictCopy(path: string, remoteText: string) {
    const target = absolute(`${path}${THEME_SYNC_CONFLICT_SUFFIX}`);
    const existing = await fs.readFile(target, "utf8").catch(() => null);
    if (existing === remoteText) return;
    await writeAtomically(target, remoteText);
  }

  async function removeConflictCopy(path: string) {
    await fs.rm(absolute(`${path}${THEME_SYNC_CONFLICT_SUFFIX}`), { force: true });
  }

  return {
    scan,
    scanBinaries,
    readBinary,
    read,
    write,
    remove,
    backup,
    writeConflictCopy,
    removeConflictCopy,
    ignoreRules,
  };
}
