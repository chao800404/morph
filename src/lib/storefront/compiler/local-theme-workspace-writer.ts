import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { atomicWriteTempName } from "./atomic-write-temp";
import type { ThemeWorkspaceWriter } from "./theme-sandbox-workspace";

/**
 * A Theme workspace on the local disk, in the shape the sandbox already uses.
 *
 * `materializeThemeSandboxWorkspace` takes a writer, not a container — laying
 * out a workspace is writing files and nothing else — so the local preview needs
 * a writer, not a second materializer. Everything the sandbox version gets from
 * the image, this gets from the directory it is given: path containment, the
 * parent-first ordering, and the reconciliation that removes files an older plan
 * left behind while leaving `node_modules`, `.vite` and symlinks alone.
 *
 * The one translation is the root. The materializer works in the container's
 * absolute terms (`/workspace/src/...`), which cannot exist on a developer's
 * machine, so every path is resolved inside `root` and anything that would
 * escape it is refused.
 */
export type LocalThemeWorkspaceWriterOptions = Readonly<{
  /** Directory the workspace lives in. Created when it is first written to. */
  root: string;
}>;

/** The container path prefix the materializer speaks in. */
const WORKSPACE_ROOT = "/workspace";

/**
 * Where a file is written before it is renamed over `target`.
 *
 * Beside the target, so the rename never crosses a filesystem. Named by
 * `atomicWriteTempName`: dot-first and without a module extension, so
 * TanStack's route generator (which skips dotfiles and takes only
 * `.tsx|.ts|.jsx|.js|.vue`) never sees a route in it and no module graph
 * holds it, and short enough beside any valid name. Whatever must not take
 * it for a Theme file skips it by `ATOMIC_WRITE_TEMP_PATTERN`: the preview's
 * Vite watcher (`server.watch.ignored`; chokidar's own `~` filter applies
 * only to its native watcher with `atomic`, never when polling), the route
 * manifest's capture and the dirty-workspace check. The container's fence
 * script names its temporary files with the same function
 * (`fencedWriteScriptSource`).
 */
export function atomicWriteTempPath(target: string): string {
  return path.join(
    path.dirname(target),
    atomicWriteTempName(path.basename(target), randomBytes(6).toString("hex")),
  );
}

/**
 * Replaces a file by one rename, so a watcher (Vite's) never reads it
 * truncated or half written: a reader opens the old file or the new one.
 *
 * Chokidar reports the rename over a watched file as `change`, as a write in
 * place was: its native watcher stats the path and re-watches the new inode,
 * and a polling one sees the path's size or mtime move. The mode of the file
 * replaced is kept, as a write in place kept it: the temporary file is
 * created with it (`wx`, so never through a name that already exists), so a
 * private file's content is never readable more widely, even for a moment.
 * The umask can only take bits away at creation; those are then given back,
 * up to the replaced file's mode and never past it. The temporary file is
 * removed when anything fails.
 *
 * A rename replaces the name: a symlink at `target` is replaced by a regular
 * file rather than written through, and another hard link to the replaced
 * file keeps the old content.
 */
export async function writeFileAtomically(
  target: string,
  content: string | Uint8Array,
): Promise<void> {
  const next = atomicWriteTempPath(target);
  const replaced = await fs.stat(target).catch(() => null);
  const mode = replaced ? replaced.mode & 0o7777 : undefined;
  try {
    await fs.writeFile(next, content, {
      flag: "wx",
      ...(mode === undefined ? {} : { mode }),
    });
    if (mode !== undefined && ((await fs.stat(next)).mode & 0o7777) !== mode) {
      await fs.chmod(next, mode);
    }
    await fs.rename(next, target);
  } catch (error) {
    // `EEXIST`: the name was another's, and nothing of this write is there.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      await fs.rm(next, { force: true }).catch(() => {});
    }
    throw error;
  }
}

export class LocalThemeWorkspaceWriter implements ThemeWorkspaceWriter {
  private readonly root: string;
  private prepared: Promise<void> | null = null;

  constructor(options: LocalThemeWorkspaceWriterOptions) {
    this.root = path.resolve(options.root);
  }

  /**
   * The host path for a workspace path, refusing anything outside the root.
   *
   * The root itself is a legitimate target — the materializer creates it and
   * lists it — so it is answered before the prefix is stripped. Without that,
   * `/workspace` reads as the relative path `workspace` and lands beside the
   * workspace instead of in it, which silently lists an empty directory and
   * skips the reconciliation.
   *
   * Anything else outside the root is refused rather than clamped: a plan that
   * escapes the workspace is a bug upstream, and rewriting it quietly would
   * hide the bug while writing somewhere nobody asked for.
   */
  private resolveInRoot(filePath: string): string {
    if (filePath === WORKSPACE_ROOT) return this.root;
    const relative = filePath.startsWith(`${WORKSPACE_ROOT}/`)
      ? filePath.slice(WORKSPACE_ROOT.length + 1)
      : filePath.startsWith("/")
        ? filePath.slice(1)
        : filePath;
    if (relative === "" || relative.includes("\0")) {
      throw new Error(`Refusing an empty workspace path: ${filePath}`);
    }
    const resolved = path.resolve(this.root, relative);
    if (resolved !== this.root && !resolved.startsWith(this.root + path.sep)) {
      throw new Error(`Refusing a workspace path outside the root: ${filePath}`);
    }
    return resolved;
  }

  /** Where a workspace path lives on this machine; refused as writes are. */
  hostPath(filePath: string): string {
    return this.resolveInRoot(filePath);
  }

  /**
   * The root, created when absent and refused when it is a symbolic link:
   * reconciliation deletes every file a plan does not name, and through a
   * link those would be the files of whatever it points at. Asked once per
   * writer, before its first read or write.
   */
  private async ready(): Promise<void> {
    this.prepared ??= (async () => {
      const refuseLink = async () => {
        if ((await fs.lstat(this.root).catch(() => null))?.isSymbolicLink()) {
          throw new Error(
            `LOCAL_PREVIEW_WORKSPACE_ROOT_LINK: "${this.root}" is a symbolic link; a workspace is a directory of its own.`,
          );
        }
      };
      await refuseLink();
      await fs.mkdir(this.root, { recursive: true });
      await refuseLink();
    })();
    await this.prepared;
  }

  /** By one rename: the dev server may be reading the file it replaces. */
  async writeFile(filePath: string, content: string | Uint8Array): Promise<void> {
    await this.ready();
    await writeFileAtomically(this.resolveInRoot(filePath), content);
  }

  async mkdir(
    dirPath: string,
    options?: { recursive?: boolean },
  ): Promise<void> {
    await this.ready();
    await fs.mkdir(this.resolveInRoot(dirPath), {
      recursive: options?.recursive ?? false,
    });
  }

  /**
   * Present because a workspace that persists needs reconciling.
   *
   * `includeHidden` is ignored on purpose: `readdir` reports dotfiles anyway,
   * and dropping them would make a hidden stale file survive every plan.
   */
  async listFiles(
    dirPath: string,
    options?: { recursive?: boolean; includeHidden?: boolean },
  ): Promise<{
    success: boolean;
    files: ReadonlyArray<{
      absolutePath: string;
      type: "file" | "directory" | "symlink" | "other";
    }>;
  }> {
    await this.ready();
    const resolved = this.resolveInRoot(dirPath);
    const entries = await fs.readdir(resolved, {
      recursive: options?.recursive ?? false,
      withFileTypes: true,
    });
    return {
      success: true,
      files: entries.map((entry) => {
        // `parentPath` is the directory it was found in; `path` is the
        // deprecated alias for it, and only one of them is there to read.
        const parent = (entry as { parentPath?: string }).parentPath ?? resolved;
        const absolute = path.join(parent, entry.name);
        return {
          // Reported in the materializer's terms, so both writers describe the
          // same workspace with the same strings.
          absolutePath:
            WORKSPACE_ROOT +
            absolute
              .slice(this.root.length)
              .split(path.sep)
              .join("/"),
          type: entry.isSymbolicLink()
            ? "symlink"
            : entry.isDirectory()
              ? "directory"
              : entry.isFile()
                ? "file"
                : "other",
        };
      }),
    };
  }

  async deleteFile(filePath: string): Promise<void> {
    await this.ready();
    await fs.rm(this.resolveInRoot(filePath), { force: true });
  }
}
