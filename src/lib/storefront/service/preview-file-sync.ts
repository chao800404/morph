import {
  stalePreviewSyncPaths,
  type PreviewSyncFile,
  type SavedThemeFile,
} from "../preview-sync-guard";
import { fenceFor } from "../compiler/preview-write-fence";
import { isThemeSourceOnlyPath } from "../compiler/theme-start-toolchain";
import {
  isIgnoredThemeProjectFile,
  isMorphWorkspaceStatePath,
  isReservedWorkspaceSourcePath,
  isWorkspaceGeneratedThemePath,
} from "../compiler/theme-workspace-path";

/**
 * Saved files a preview sync reports as skipped rather than writes: ones the
 * transport generates itself, and ones that stay in the Theme's source only
 * (its own build configuration, its committed route tree). Saving one is not
 * an error; it never reaches the preview's workspace. A Theme's own file
 * under `.morph/records` or `.morph/vite-cache` is one of them: those are
 * where Morph's code in the workspace leaves records for the Host and where
 * a local dev server keeps Vite's cache. So is any other Theme file under
 * `.morph/` or `.wrangler/`, which the native planner reserves whole
 * (`isReservedWorkspaceSourcePath`): a saved
 * `.morph/vite.preview.config.ts` would otherwise replace the generated
 * config of a running own-config preview, and Vite would reload it without
 * any planning. Example variable files and `.npmrc` are source the platform
 * ignores: every workspace plan leaves them out, and a sync skips them too.
 */
export function isPreviewSyncSkippedPath(path: string): boolean {
  return (
    isWorkspaceGeneratedThemePath(path) ||
    isThemeSourceOnlyPath(path) ||
    isIgnoredThemeProjectFile(path) ||
    isMorphWorkspaceStatePath(path) ||
    isReservedWorkspaceSourcePath(path)
  );
}

/**
 * One sync of a tab's files into the shared preview, apart from how the
 * preview is reached.
 *
 * The order is the whole point: the files are checked against what is saved,
 * then prepared, then written. Kept in one place so the handler and its tests
 * run the same sequence, and so the step between the check and the write —
 * the window another request can land in — can be held open in a test.
 */

export type PreviewFileWrite = Readonly<{ path: string; content: string }>;

/**
 * A file as the transport writes it: with the version it is, or was edited
 * from. The transport refuses it if the preview has already been written
 * with a newer one — see `preview-write-fence.ts`.
 */
export type FencedPreviewFileWrite = PreviewFileWrite &
  Readonly<{
    fence: number;
    /**
     * Not sent by the tab: rewritten because another file changed (Morph's
     * hide guard). Ordered by generation, and held rather than refused
     * (`planFencedWrite`).
     */
    derived?: boolean;
  }>;

export type PreviewFileSyncResult =
  | Readonly<{
      ok: true;
      changed: string[];
      unchanged: string[];
      /** Paths the transport generates itself, left as it wrote them. */
      skipped: string[];
    }>
  | Readonly<{ ok: false; stalePaths: string[] }>;

export async function syncPreviewFiles(args: {
  files: readonly PreviewSyncFile[];
  /**
   * The saved files, with the source generation they were read at — one
   * snapshot (`readAtSourceGeneration`). That generation is what the write
   * is stamped with, so it must describe these files and nothing later.
   */
  readSaved(paths: string[]): Promise<{
    files: ReadonlyMap<string, SavedThemeFile>;
    generation: number | null;
    /**
     * Full same-generation source graph, to resolve cross-file bindings, with
     * each file's saved version: a module the passes rewrite although the
     * tab did not send it is written as that version.
     */
    sourceFiles: readonly (PreviewFileWrite & Readonly<{ version?: number }>)[];
  }>;
  /** The passes the workspace was laid out with (bindings, hoisting). */
  prepare(
    files: readonly PreviewFileWrite[],
    sourceFiles: readonly PreviewFileWrite[],
  ): readonly { path: string; content: unknown }[];
  isGenerated(path: string): boolean;
  /**
   * Files Morph generates from the whole snapshot this sync lays out (an
   * Astro site's Hide plan), given every saved text file of that snapshot
   * with the tab's files in place. Written with the sync as derived files,
   * ordered by its generation like any other derived file.
   */
  derive?(
    snapshot: readonly PreviewFileWrite[],
  ): Promise<readonly PreviewFileWrite[]>;
  write(
    files: readonly FencedPreviewFileWrite[],
    /** The generation `readSaved` returned with the files checked here. */
    generation: number | null,
  ): Promise<{
    changed: string[];
    unchanged: string[];
    /** Refused by the fence; nothing was written when this is non-empty. */
    refused?: string[];
  }>;
}): Promise<PreviewFileSyncResult> {
  // All or nothing. A sync written in part would leave the preview showing
  // neither this tab's edit nor the newer save, and the tab would be told its
  // edit had arrived.
  const {
    files: saved,
    generation,
    sourceFiles,
  } = await args.readSaved(args.files.map((file) => file.path));
  const stalePaths = stalePreviewSyncPaths(args.files, saved);
  if (stalePaths.length > 0) return { ok: false, stalePaths };

  // Worked out from the files as sent, before the preview passes rewrite
  // them: the fence says which saved version the content is, and the passes
  // change bytes, not versions.
  const fences = new Map(
    args.files.map((file) => [file.path, fenceFor(file, saved.get(file.path))]),
  );
  // A module rewritten only because another one changed (its hide guard,
  // `prepareChangedSourcesForLivePreview`) is the saved version this same
  // snapshot read.
  const snapshotVersions = new Map(
    sourceFiles.flatMap((file) =>
      typeof file.version === "number"
        ? [[file.path, file.version] as const]
        : [],
    ),
  );

  const skipped: string[] = [];
  const writable: FencedPreviewFileWrite[] = [];
  for (const file of args.prepare(
    args.files.map(({ path, content }) => ({ path, content })),
    sourceFiles,
  )) {
    // Left as the transport generated it. Reported apart from "unchanged":
    // one says the workspace already holds what the editor sent, the other
    // that the editor never owned the file here.
    if (args.isGenerated(file.path)) {
      skipped.push(file.path);
      continue;
    }
    const sent = fences.get(file.path);
    writable.push(
      sent !== undefined
        ? { path: file.path, content: String(file.content), fence: sent }
        : {
            path: file.path,
            content: String(file.content),
            fence: snapshotVersions.get(file.path) ?? 0,
            derived: true,
          },
    );
  }

  if (args.derive) {
    const sent = new Map(args.files.map((file) => [file.path, file.content]));
    const snapshot = [
      ...sourceFiles
        .filter((file) => !sent.has(file.path))
        .map(({ path, content }) => ({ path, content })),
      ...args.files.map(({ path, content }) => ({ path, content })),
    ];
    for (const file of await args.derive(snapshot)) {
      writable.push({
        path: file.path,
        content: file.content,
        fence: 0,
        derived: true,
      });
    }
  }

  // The check above is against the database when it was read; the fence is
  // against every write the preview has taken since, including any that
  // landed after that read. Either refusal means the same to the tab.
  const {
    changed,
    unchanged,
    refused = [],
  } = await args.write(writable, generation);
  if (refused.length > 0) return { ok: false, stalePaths: refused };
  return { ok: true, changed, unchanged, skipped };
}
