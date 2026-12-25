import {
  contentFieldsSidecarPath,
  isContentFieldsSidecarPath,
} from "@/lib/storefront/ast/theme-content-fields-declaration";
import type { PreviewSyncFile } from "@/lib/storefront/preview-sync-guard";
import type { ThemeWorkspaceFileState } from "@/lib/storefront/store/theme-workspace-store";

/**
 * Which files a tab sends to the shared preview, and from which version.
 *
 * Most syncs hand over the tab's whole file set — the first sync after a
 * preview starts, every keystroke in Code mode, and most Design edits. But the
 * preview already holds everything saved (a start writes it from the
 * database), and other tabs write into it too. So a tab sends only the files
 * that are its to write: ones it has changed from its saved copy, and ones it
 * has put something else into the preview for and now has to put back. A file
 * it never touched is left alone; its copy may be older than what another tab
 * has saved since.
 *
 * Each file carries the saved version this tab holds. It is not advanced for
 * a save still in flight: that save may yet lose to another tab that took the
 * same version number, and claiming it early let this tab's older copy pass
 * as the newer one. A tab whose own save has landed but not yet returned is
 * refused for a moment instead, and sends again once it has (see
 * `awaitsOwnSave`).
 */
export type PreviewSyncEntry = Readonly<{
  content: string;
  baseVersion: number | null;
}>;

export type PlanPreviewSyncOptions = Readonly<{
  /** Writes currently in flight on the same preview instance, by path. */
  inFlight?: ReadonlyMap<string, PreviewSyncEntry>;
  /**
   * Paths whose latest preview write is still unsettled (in flight or waiting
   * to retry). They bypass the `untouched` skip so an undo back to saved text
   * still supersedes an older pending edit, unless `inFlight` matches the exact
   * same `{ content, baseVersion }`.
   */
  unsettledPaths?: ReadonlySet<string>;
}>;

export function planPreviewSync(
  files: readonly { path: string; content: string }[],
  workspace: Readonly<Record<string, ThemeWorkspaceFileState>>,
  /** What this tab last wrote into the preview, by path. */
  written: ReadonlyMap<string, string | PreviewSyncEntry>,
  /** Paths returned by a successful source write in this tab, not all saved files. */
  justSavedPaths: ReadonlySet<string> = new Set(),
  options?: PlanPreviewSyncOptions,
): PreviewSyncFile[] {
  const inFlight = options?.inFlight;
  const unsettledPaths = options?.unsettledPaths;
  const planned: PreviewSyncFile[] = [];
  for (const file of files) {
    const state = workspace[file.path];
    const next = planFile(file, state);
    const explicitResend = justSavedPaths.has(file.path);
    if (!explicitResend) {
      const pending = inFlight?.get(file.path);
      if (
        pending &&
        pending.content === next.content &&
        pending.baseVersion === next.baseVersion
      ) {
        continue;
      }
      if (!unsettledPaths?.has(file.path)) {
        const lastWritten = written.get(file.path);
        const lastContent =
          typeof lastWritten === "string" ? lastWritten : lastWritten?.content;
        const lastVersion =
          typeof lastWritten === "string" ? undefined : lastWritten?.baseVersion;
        const untouched =
          state !== undefined &&
          file.content === state.serverContent &&
          (lastContent === undefined || lastContent === file.content);
        const alreadyWritten =
          lastVersion !== undefined &&
          lastContent === next.content &&
          lastVersion === next.baseVersion;
        if (untouched || alreadyWritten) continue;
      }
    }
    planned.push(next);
  }
  return withContentFieldsCompanions(planned, files, workspace);
}

function planFile(
  file: { path: string; content: string },
  state: ThemeWorkspaceFileState | undefined,
): PreviewSyncFile {
  return {
    path: file.path,
    content: file.content,
    baseVersion: state?.serverExists ? state.serverVersion : null,
  };
}

/**
 * A component and its `<Name>.fields.ts` travel together.
 *
 * The preview marks a component's fields from both files, and a sync is
 * prepared from the files it carries. Sending one alone marks it from half
 * its declaration: a changed component loses its fields, a changed
 * declaration leaves the component marked for the old ones. The companion
 * goes at the version this tab holds, so the preview still refuses it if
 * another tab has saved it since.
 */
function withContentFieldsCompanions(
  planned: PreviewSyncFile[],
  files: readonly { path: string; content: string }[],
  workspace: Readonly<Record<string, ThemeWorkspaceFileState>>,
): PreviewSyncFile[] {
  const plannedPaths = new Set(planned.map((file) => file.path));
  const byPath = new Map(files.map((file) => [file.path, file]));
  const componentForSidecar = new Map<string, string>();
  for (const file of files) {
    const sidecar = contentFieldsSidecarPath(file.path);
    if (sidecar && byPath.has(sidecar)) componentForSidecar.set(sidecar, file.path);
  }
  const companions: PreviewSyncFile[] = [];
  for (const file of planned) {
    const companionPath = isContentFieldsSidecarPath(file.path)
      ? componentForSidecar.get(file.path)
      : contentFieldsSidecarPath(file.path);
    if (!companionPath || plannedPaths.has(companionPath)) continue;
    const companion = byPath.get(companionPath);
    if (!companion) continue;
    plannedPaths.add(companionPath);
    companions.push(planFile(companion, workspace[companionPath]));
  }
  return [...planned, ...companions];
}

/**
 * Whether a refused sync may only be waiting on this tab's own save.
 *
 * True when every refused file is being saved by this tab right now: its save
 * may already have landed, making the version it holds look old. Worth one
 * more attempt once the save returns — if it lost to another tab, that attempt
 * is refused as well, and that answer is the real one.
 */
export function awaitsOwnSave(
  stalePaths: readonly string[],
  workspace: Readonly<Record<string, ThemeWorkspaceFileState>>,
): boolean {
  return (
    stalePaths.length > 0 &&
    stalePaths.every((path) => workspace[path]?.saveState === "saving")
  );
}

/** Resolves once none of `paths` is being saved, or after `timeoutMs`. */
export function waitForOwnSaves(
  readWorkspace: () => Readonly<Record<string, ThemeWorkspaceFileState>>,
  paths: readonly string[],
  { intervalMs = 100, timeoutMs = 10_000 } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const check = () => {
      const workspace = readWorkspace();
      const saving = paths.some(
        (path) => workspace[path]?.saveState === "saving",
      );
      if (!saving || Date.now() >= deadline) resolve();
      else setTimeout(check, intervalMs);
    };
    check();
  });
}
