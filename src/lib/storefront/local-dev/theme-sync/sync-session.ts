import { ThemeSyncApiRefusal, type ThemeSyncClient } from "./sync-client";
import { normalizeSyncText, syncContentHash } from "./sync-content";
import { themeSyncPathExclusion } from "./sync-paths";
import {
  MASS_DELETION_THRESHOLD,
  massDeletionWarning,
  planSync,
  remoteChangedTextPaths,
  type SyncAction,
  type SyncBaseEntry,
  type SyncRemoteEntry,
} from "./sync-plan";
import {
  PublicBinaryChangedError,
  planPublicBinaries,
  uploadPublicBinaries,
  type LocalBinaryEntry,
  type PublicBinaryPlan,
} from "./sync-binary";
import { THEME_SYNC_LIMITS } from "./sync-protocol";

/**
 * One local folder kept in step with one Theme's workspace.
 *
 * A cycle reads both sides, plans with `planSync`, and applies the plan:
 * workspace changes are written to disk, local changes are saved in one
 * batch carrying the generation and versions they were planned against.
 * When the workspace moved in between, the save is refused and nothing is
 * written; the next cycle plans again from what is there.
 *
 * The base (`SyncState.files`) only moves for what was actually copied, so a
 * cycle cut short leaves the next one to finish it, never to guess.
 *
 * The folder's `public/` files are not part of that plan. They go up one way
 * after the text is settled, as one commit (`sync-binary.ts`).
 */

export type SyncState = {
  protocol: 1;
  origin: string;
  storefrontId: string;
  themeId: string;
  /** The generation the base was taken at; null before the first cycle. */
  sourceGeneration: number | null;
  files: Record<string, SyncBaseEntry>;
  /**
   * Deletions applied without a developer's explicit yes, kept so that the
   * mass-deletion check counts them against the next plan. Persisted: a
   * restart in the middle of a slow deletion must not start the count over.
   */
  deletionLog?: Array<{
    at: string;
    toWorkspace: number;
    toLocal: number;
    /** Files in the base before this entry's deletions. */
    baseBefore?: number;
  }>;
  /**
   * Set when a mass deletion was refused. While it is set, no plan that
   * deletes anything is applied without an explicit yes — not after waiting,
   * not after a restart, not once the log above has expired. It clears on an
   * explicit yes, or when a plan no longer deletes anything (the files came
   * back), since then there is nothing left that it holds back.
   */
  deletionHold?: { since: string; reason: string };
  /**
   * The `.morphignore` text the last applied cycle read from the file. Set
   * only when a cycle has gone through, never while one is asked about,
   * retried or failed, and never from rules carried over in its absence.
   * A missing file falls back to it; absent (older state), nothing does.
   */
  ignoreHistory?: { text: string };
};

/**
 * Where a scan's `.morphignore` rules came from: the file (even empty), the
 * last sync's rules because the file is missing, or nowhere.
 */
export type IgnoreSource = "file" | "last-sync" | "none";

export type LocalScanEntry = Readonly<{ text: string; hash: string }>;

export type LocalSkip = Readonly<{
  path: string;
  reason: "too-large" | "not-utf8" | "not-synced";
  detail?: string;
}>;

/** The local side, as the session needs it; `sync-local-fs.ts` on disk. */
export interface SyncLocalFolder {
  /**
   * The folder's `public/` files with the SHA-256 of their bytes, leaving
   * out what `ignored` (this cycle's `.morphignore`) and the sync rules
   * keep out. Optional: a folder without it uploads no binary files.
   */
  scanBinaries?(options: { ignored: (path: string) => boolean }): Promise<{
    files: Map<string, LocalBinaryEntry>;
    skipped: LocalSkip[];
  }>;
  /** A `public/` file's bytes, or null when it is gone. */
  readBinary?(path: string): Promise<Uint8Array | null>;
  /**
   * `ignored` is the folder's `.morphignore` as this scan read and applied
   * it. An ignored path is out of sync in both directions: the scan leaves
   * it out, and the session leaves out the workspace's copy and the base
   * entry by the same rules, never by a second read that may differ.
   * `ignoreKey` names those rules: two scans with equal keys applied the
   * same ones, from the same source. A `.morphignore` that is there but
   * unreadable fails the scan; one that is missing is ruled by `whenAbsent`
   * (`resolveIgnoreRules`). `ignoreText` is the text the rules came from.
   */
  scan(options?: { whenAbsent?: string }): Promise<{
    files: Map<string, LocalScanEntry>;
    skipped: LocalSkip[];
    ignored: (path: string) => boolean;
    ignoreKey: string;
    ignoreSource: IgnoreSource;
    ignoreText: string;
  }>;
  /** The file's current text, or null when it is absent or unreadable. */
  read(path: string): Promise<string | null>;
  /** Writes the workspace's text, keeping the file's own line endings. */
  write(path: string, text: string): Promise<void>;
  /** Moves the file aside rather than deleting it outright. */
  remove(path: string): Promise<void>;
  /**
   * Copies the file into the trash, leaving it where it is; nothing when
   * there is no file. Also for a file `read` cannot decode.
   */
  backup(path: string): Promise<void>;
  writeConflictCopy(path: string, remoteText: string): Promise<void>;
  removeConflictCopy(path: string): Promise<void>;
}

export type CyclePlanSummary = Readonly<{
  uploads: string[];
  remoteDeletions: string[];
  downloads: string[];
  localDeletions: string[];
  conflicts: Array<{ path: string; reason: string }>;
  binarySkipped: string[];
  /** `public/` files this cycle uploads, as one commit. */
  binaryUploads?: string[];
  /** Why Morph refused the `public/` set, when it did; nothing was written. */
  binaryRefused?: string;
  localSkipped: LocalSkip[];
  massDeletion: string | null;
  ignoreRulesFrom: IgnoreSource;
}>;

export type CycleResult =
  | Readonly<{ status: "applied"; summary: CyclePlanSummary; sourceGeneration: number }>
  | Readonly<{ status: "declined"; summary: CyclePlanSummary }>
  | Readonly<{ status: "retry"; summary: CyclePlanSummary; reason: string }>;

/**
 * What `restore` would do, shown before it does it.
 *
 * - `replace`: the local file differs from Morph's and is overwritten with
 *   Morph's copy; the local copy is kept in `.morph/trash/` first.
 * - `write`: the file is missing locally and is written from Morph.
 * - `inStep`: already the same text as Morph; only the base is set.
 * - `notInMorph`: named, but Morph holds no such text file; left alone.
 * - `notRestorable`: named, but sync never carries it (binary in Morph, a
 *   path that does not sync, or one `.morphignore` keeps out); left alone.
 * - `ignoreRulesFrom`: where the `.morphignore` rules it applied came from,
 *   as a cycle reports it.
 */
export type RestorePlan = Readonly<{
  replace: string[];
  write: string[];
  inStep: string[];
  notInMorph: string[];
  notRestorable: Array<{ path: string; reason: string }>;
  ignoreRulesFrom: IgnoreSource;
}>;

export type RestoreResult =
  | Readonly<{
      status: "applied";
      plan: RestorePlan;
      /** Changed locally after the plan was shown; left for another run. */
      skipped: string[];
    }>
  | Readonly<{ status: "declined"; plan: RestorePlan }>
  | Readonly<{ status: "retry"; reason: string }>;

export type SyncSessionOptions = Readonly<{
  client: ThemeSyncClient;
  folder: SyncLocalFolder;
  state: SyncState;
  saveState(state: SyncState): Promise<void>;
  /**
   * Asked before a plan is applied when it needs a person: always on the
   * first cycle of a run with anything to do (changes made while sync was
   * not running), and whenever it would delete files en masse.
   */
  confirm(summary: CyclePlanSummary, why: "startup" | "mass-deletion"): Promise<boolean>;
  now?: () => Date;
}>;

function summarize(
  actions: readonly SyncAction[],
  localSkipped: LocalSkip[],
  massDeletion: string | null,
  ignoreRulesFrom: IgnoreSource,
  binaryUploads: string[] = [],
): CyclePlanSummary {
  const of = (kind: SyncAction["kind"]) =>
    actions.filter((action) => action.kind === kind).map((action) => action.path);
  return {
    uploads: of("upload"),
    remoteDeletions: of("delete-remote"),
    downloads: of("download"),
    localDeletions: of("delete-local"),
    conflicts: actions.flatMap((action) =>
      action.kind === "conflict" ? [{ path: action.path, reason: action.reason }] : [],
    ),
    binarySkipped: of("skip-binary"),
    ...(binaryUploads.length > 0 ? { binaryUploads } : {}),
    localSkipped,
    massDeletion,
    ignoreRulesFrom,
  };
}

const hasWork = (summary: CyclePlanSummary) =>
  summary.uploads.length +
    summary.remoteDeletions.length +
    summary.downloads.length +
    summary.localDeletions.length +
    summary.conflicts.length +
    (summary.binaryUploads?.length ?? 0) >
  0;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}

export function createSyncSession(options: SyncSessionOptions) {
  const { client, folder } = options;
  const state = options.state;
  let firstCycle = true;
  const now = () => options.now?.() ?? new Date();

  async function persist() {
    await options.saveState(state);
  }

  /** Deletions applied in the guard's window, oldest dropped. */
  function recentDeletions() {
    const since = now().getTime() - MASS_DELETION_THRESHOLD.windowMs;
    state.deletionLog = (state.deletionLog ?? []).filter(
      (entry) => Date.parse(entry.at) > since,
    );
    const recent = state.deletionLog.reduce(
      (sum, entry) => ({
        toWorkspace: sum.toWorkspace + entry.toWorkspace,
        toLocal: sum.toLocal + entry.toLocal,
      }),
      { toWorkspace: 0, toLocal: 0 },
    );
    // The window opened at its oldest entry; the share is of what was there.
    const windowBase = state.deletionLog[0]?.baseBefore;
    return { recent, windowBase };
  }

  function logDeletions(toWorkspace: number, toLocal: number, baseBefore: number) {
    if (toWorkspace + toLocal === 0) return;
    state.deletionLog = [
      ...(state.deletionLog ?? []),
      { at: now().toISOString(), toWorkspace, toLocal, baseBefore },
    ];
  }

  /**
   * Whether both sides are as the plan saw them: the workspace at the same
   * generation, and the folder holding the same files with the same text
   * under the same `.morphignore` rules.
   */
  async function unchangedSincePlanned(
    generation: number,
    planned: ReadonlyMap<string, LocalScanEntry>,
    plannedIgnoreKey: string,
  ): Promise<boolean> {
    if ((await client.generation()) !== generation) return false;
    const { files, ignored, ignoreKey } = await folder.scan({
      whenAbsent: state.ignoreHistory?.text,
    });
    if (ignoreKey !== plannedIgnoreKey) return false;
    const now = new Map(
      [...files].filter(([path]) => themeSyncPathExclusion(path) === null && !ignored(path)),
    );
    if (now.size !== planned.size) return false;
    for (const [path, entry] of now) {
      if (planned.get(path)?.hash !== entry.hash) return false;
    }
    return true;
  }

  /** Reads the workspace text files that moved, in bounded requests. */
  async function readRemote(paths: readonly string[]) {
    const contents = new Map<string, { id: string; version: number; content: string }>();
    for (const batch of chunks(paths, THEME_SYNC_LIMITS.maxFilesPerRead)) {
      const response = await client.read(batch);
      for (const file of response.files) contents.set(file.path, file);
      if (response.missing.length > 0) {
        throw new ThemeSyncApiRefusal(
          409,
          "SOURCE_GENERATION_CONFLICT",
          "The workspace changed while it was being read.",
        );
      }
    }
    return contents;
  }

  async function runCycle(): Promise<CycleResult> {
    const listed = await client.list();
    const scanned = await folder.scan({ whenAbsent: state.ignoreHistory?.text });
    // `.morphignore` holds on all three sides. Leaving it to the scan alone
    // made an ignored file read as deleted locally, and deleted it in Morph.
    const { ignored } = scanned;
    const remote = new Map<string, SyncRemoteEntry>();
    for (const file of listed.files) {
      if (themeSyncPathExclusion(file.path) === null && !ignored(file.path)) {
        remote.set(file.path, { id: file.id, version: file.version, kind: file.kind });
      }
    }
    const skipped = [...scanned.skipped];
    // The same rules again on whatever the folder reported, so a folder that
    // forgets them cannot send a platform or ignored file up.
    const local = new Map<string, LocalScanEntry>();
    for (const [path, entry] of scanned.files) {
      const exclusion = themeSyncPathExclusion(path);
      if (ignored(path)) continue;
      if (exclusion === null) local.set(path, entry);
      else if (exclusion !== "local-only") {
        skipped.push({ path, reason: "not-synced", detail: exclusion });
      }
    }
    const base = new Map(
      Object.entries(state.files).filter(
        ([path]) => themeSyncPathExclusion(path) === null && !ignored(path),
      ),
    );

    let contents: Map<string, { id: string; version: number; content: string }>;
    try {
      contents = await readRemote(remoteChangedTextPaths(base, remote));
    } catch (error) {
      if (error instanceof ThemeSyncApiRefusal && error.isConflict) {
        return {
          status: "retry",
          summary: summarize([], skipped, null, scanned.ignoreSource),
          reason: error.message,
        };
      }
      throw error;
    }
    const remoteHashes = new Map<string, string>();
    for (const [path, file] of contents) {
      const listedFile = remote.get(path);
      // Read at another version than listed: the workspace moved in between.
      if (!listedFile || listedFile.id !== file.id || listedFile.version !== file.version) {
        return {
          status: "retry",
          summary: summarize([], skipped, null, scanned.ignoreSource),
          reason: "The workspace changed while it was being read.",
        };
      }
      remoteHashes.set(path, await syncContentHash(file.content));
    }

    // `public/`: what Morph lists for it, apart from the text plan.
    let binaryPlan: PublicBinaryPlan | null = null;
    if (folder.scanBinaries && folder.readBinary) {
      const binaries = await folder.scanBinaries({ ignored });
      skipped.push(...binaries.skipped);
      binaryPlan = planPublicBinaries(
        binaries.files,
        listed.binaries.filter((file) => !ignored(file.path)),
      );
    }

    const actions = planSync({ base, local, remote, remoteHashes });
    const window = recentDeletions();
    const plannedDeletions = actions.filter(
      (action) => action.kind === "delete-remote" || action.kind === "delete-local",
    ).length;
    // Nothing left to delete: a refused deletion is no longer pending.
    if (state.deletionHold && plannedDeletions === 0) {
      state.deletionHold = undefined;
      await persist();
    }
    const massDeletion =
      massDeletionWarning({
        actions,
        baseCount: base.size,
        localCount: local.size,
        remoteTextCount: [...remote.values()].filter((file) => file.kind === "text").length,
        recent: window.recent,
        windowBase: window.windowBase,
      }) ??
      (state.deletionHold
        ? `Deletions were stopped at ${state.deletionHold.since} (${state.deletionHold.reason}) and still need a yes: this would delete ${plannedDeletions} files.`
        : null);
    const summary = summarize(
      actions,
      skipped,
      massDeletion,
      scanned.ignoreSource,
      binaryPlan?.uploads.map((upload) => upload.path),
    );

    let deletionsApproved = false;
    let asked = false;
    if (massDeletion) {
      if (!(await options.confirm(summary, "mass-deletion"))) {
        state.deletionHold ??= { since: now().toISOString(), reason: massDeletion };
        await persist();
        return { status: "declined", summary };
      }
      asked = true;
    }
    const startup = firstCycle;
    firstCycle = false;
    if (startup && hasWork(summary) && !massDeletion) {
      if (!(await options.confirm(summary, "startup"))) {
        firstCycle = true;
        return { status: "declined", summary };
      }
      asked = true;
    }

    // A yes is for the plan that was shown. Asking can take minutes; if
    // either side moved meanwhile, that plan is not applied — the next cycle
    // plans from what is there now and asks again. The hold stays. A check
    // that fails (the rules unreadable, Morph unreachable) applies nothing
    // either, so a startup yes is not spent on it: the next plan is asked.
    let unchanged = true;
    if (asked) {
      try {
        unchanged = await unchangedSincePlanned(
          listed.sourceGeneration,
          local,
          scanned.ignoreKey,
        );
      } catch (error) {
        if (startup) firstCycle = true;
        throw error;
      }
    }
    if (!unchanged) {
      if (startup) firstCycle = true;
      return {
        status: "retry",
        summary,
        reason: "Morph or the folder changed while waiting for the answer; planning again.",
      };
    }
    // A path ignored after it was synced loses its base entry: kept, it
    // would turn either side's absence into a deletion once the path is
    // synced again. Without it, each side's copy reads as new to the other.
    // Dropped only here, so a cycle that stops earlier leaves the base as is.
    for (const path of Object.keys(state.files)) {
      if (ignored(path)) delete state.files[path];
    }
    // Approved deletions are the developer's own and are not logged. The hold
    // and the count are cleared only once they have all landed (end of the
    // cycle): if a request fails or its outcome is unknown, the hold stays,
    // and the next cycle reads the workspace back, drops what is already gone,
    // and asks about what is left. The approval is never carried over.
    if (massDeletion) deletionsApproved = true;
    const baseBefore = window.windowBase ?? base.size;
    let deletionsDone = 0;

    // Workspace → local. Each write first checks the local file is still the
    // one the plan saw; one edited since is left for the next cycle.
    for (const action of actions) {
      const scanned = local.get(action.path);
      const unchangedSinceScan = async () => {
        const now = await folder.read(action.path);
        return now === null ? !scanned : scanned !== undefined && (await syncContentHash(now)) === scanned.hash;
      };
      switch (action.kind) {
        case "download": {
          const file = contents.get(action.path);
          if (!file || !(await unchangedSinceScan())) break;
          await folder.write(action.path, file.content);
          state.files[action.path] = {
            id: file.id,
            version: file.version,
            hash: await syncContentHash(file.content),
          };
          break;
        }
        case "delete-local":
          if (!(await unchangedSinceScan())) break;
          await folder.remove(action.path);
          delete state.files[action.path];
          deletionsDone += 1;
          if (!deletionsApproved) logDeletions(0, 1, baseBefore);
          break;
        case "adopt":
          state.files[action.path] = action.entry;
          await folder.removeConflictCopy(action.path);
          break;
        case "forget":
          delete state.files[action.path];
          break;
        case "conflict": {
          const file = contents.get(action.path);
          if (file) await folder.writeConflictCopy(action.path, file.content);
          break;
        }
        default:
          break;
      }
    }
    await persist();

    // Local → workspace, in one batch per request against the listed
    // generation; each later request carries the generation the previous
    // one returned.
    const uploads = actions.filter((action) => action.kind === "upload");
    const deletions = actions.filter((action) => action.kind === "delete-remote");
    let generation = listed.sourceGeneration;
    const requests = chunks(
      [...uploads, ...deletions],
      THEME_SYNC_LIMITS.maxFilesPerSave,
    );
    try {
      for (const batch of requests) {
        const files = batch.flatMap((action) =>
          action.kind === "upload"
            ? [
                {
                  path: action.path,
                  content: normalizeSyncText(local.get(action.path)?.text ?? ""),
                  ...(action.expect
                    ? { expectedFileId: action.expect.id, expectedVersion: action.expect.version }
                    : { expectMissing: true }),
                },
              ]
            : [],
        );
        const removals = batch.flatMap((action) =>
          action.kind === "delete-remote"
            ? [{ path: action.path, expectedFileId: action.remote.id, expectedVersion: action.remote.version }]
            : [],
        );
        const saved = await client.save({
          expectedSourceGeneration: generation,
          files,
          deletions: removals,
        });
        generation = saved.sourceGeneration;
        const savedByPath = new Map(saved.files.map((file) => [file.path, file]));
        for (const action of batch) {
          if (action.kind === "upload") {
            const file = savedByPath.get(action.path);
            const scanned = local.get(action.path);
            if (file && scanned) {
              state.files[action.path] = { id: file.id, version: file.version, hash: scanned.hash };
            }
          } else if (action.kind === "delete-remote") {
            delete state.files[action.path];
          }
        }
        deletionsDone += removals.length;
        if (!deletionsApproved) logDeletions(removals.length, 0, baseBefore);
        await persist();
      }
    } catch (error) {
      if (error instanceof ThemeSyncApiRefusal && error.isConflict) {
        return { status: "retry", summary, reason: error.message };
      }
      throw error;
    }

    // Only when everything planned went through is the base at this
    // generation; otherwise the next poll must see a newer one and re-plan.
    if (requests.length === 0) state.sourceGeneration = listed.sourceGeneration;
    else state.sourceGeneration = generation;
    // Every approved deletion landed: the hold has nothing left to hold.
    // One skipped (its file changed after the scan) keeps it for next time.
    if (deletionsApproved && deletionsDone === plannedDeletions) {
      state.deletionLog = [];
      state.deletionHold = undefined;
    }
    // The rules this cycle went through with become the ones a missing
    // file falls back to; carried-over rules are not recorded again. Part of
    // the save every applied cycle makes, never a save of its own.
    if (scanned.ignoreSource === "file") state.ignoreHistory = { text: scanned.ignoreText };
    await persist();

    // After the text: one commit for every `public/` file that differs. A
    // refusal by Morph's file contract refuses the set and is reported; the
    // text above is already in step either way.
    let finalSummary = summary;
    if (binaryPlan && binaryPlan.uploads.length > 0 && folder.readBinary) {
      try {
        const done = await uploadPublicBinaries({
          client,
          readBinary: (path) => folder.readBinary!(path),
          plan: binaryPlan,
          generation: state.sourceGeneration,
        });
        state.sourceGeneration = done.sourceGeneration;
        await persist();
      } catch (error) {
        if (error instanceof PublicBinaryChangedError) {
          return { status: "retry", summary, reason: error.message };
        }
        if (error instanceof ThemeSyncApiRefusal && error.isConflict) {
          return { status: "retry", summary, reason: error.message };
        }
        if (error instanceof ThemeSyncApiRefusal && error.code === "BINARY_REFUSED") {
          finalSummary = { ...summary, binaryRefused: error.message };
        } else {
          throw error;
        }
      }
    }
    return { status: "applied", summary: finalSummary, sourceGeneration: state.sourceGeneration };
  }

  /**
   * Settles one conflict the way the developer chose. Nothing is copied
   * here: the base is set so that the next cycle copies the chosen side
   * over the other, with the usual preconditions.
   */
  async function resolve(path: string, keep: "local" | "remote"): Promise<void> {
    const listed = await client.list();
    const remote = listed.files.find((file) => file.path === path && file.kind === "text");
    const localText = await folder.read(path);
    if (keep === "local") {
      if (remote) {
        // Base at the workspace's copy with a hash no text has: the local
        // file reads as the only side that changed, and goes up over it.
        state.files[path] = { id: remote.id, version: remote.version, hash: "resolved:keep-local" };
      } else delete state.files[path];
    } else {
      const localHash = localText === null ? "resolved:absent" : await syncContentHash(localText);
      if (remote) {
        // Base at the local text and at no version the workspace holds: the
        // workspace copy reads as the only side that changed, and comes down.
        state.files[path] = { id: remote.id, version: 0, hash: localHash };
      } else if (localText !== null) {
        state.files[path] = { id: "resolved:remote-deleted", version: 0, hash: localHash };
      } else delete state.files[path];
    }
    await folder.removeConflictCopy(path);
    await persist();
  }

  /**
   * Takes files back from Morph after the local copies were deleted or
   * broken, without relinking (docs/local-code-sync.md, "從 Morph 還原").
   *
   * Morph is only read. Each restored file is written from the workspace at
   * the version just read, and the base is set to that version and text, so
   * the next cycle sees both sides in step instead of reading the local
   * deletion or the broken edit as a change to send up. A local copy that is
   * replaced is copied into `.morph/trash/` first.
   *
   * Paths `.morphignore` keeps out are left alone, judged by the same rules
   * a cycle would apply (`scan`, with the last sync's rules when the file is
   * missing): an ignored path is out of sync in both directions, and restore
   * is no exception. A `.morphignore` that cannot be read fails the restore
   * before anything is written.
   *
   * Nothing is written before `confirm` says yes, and a yes is for the plan
   * it was shown: if the workspace generation or the ignore rules moved, the
   * result is `retry` and nothing is written; a file edited locally since the
   * plan is skipped.
   */
  async function restore(
    targets: readonly string[] | "all",
    confirm: (plan: RestorePlan) => Promise<boolean>,
  ): Promise<RestoreResult> {
    const rules = await folder.scan({ whenAbsent: state.ignoreHistory?.text });
    const listed = await client.list();
    const remote = new Map<string, SyncRemoteEntry>();
    for (const file of listed.files) {
      if (themeSyncPathExclusion(file.path) === null) {
        remote.set(file.path, { id: file.id, version: file.version, kind: file.kind });
      }
    }
    const notInMorph: string[] = [];
    const notRestorable: Array<{ path: string; reason: string }> = [];
    const wanted: string[] = [];
    const named =
      targets === "all"
        ? [...remote.keys()].filter((path) => remote.get(path)!.kind === "text")
        : [...new Set(targets.map((path) => path.replace(/\\/g, "/").replace(/^\.\//, "")))];
    for (const path of named.sort()) {
      const exclusion = themeSyncPathExclusion(path);
      const entry = remote.get(path);
      if (exclusion !== null) notRestorable.push({ path, reason: exclusion });
      else if (rules.ignored(path)) notRestorable.push({ path, reason: ".morphignore" });
      else if (!entry) notInMorph.push(path);
      else if (entry.kind === "binary") notRestorable.push({ path, reason: "binary in Morph" });
      else wanted.push(path);
    }

    let contents: Map<string, { id: string; version: number; content: string }>;
    try {
      contents = await readRemote(wanted);
    } catch (error) {
      if (error instanceof ThemeSyncApiRefusal && error.isConflict) {
        return { status: "retry", reason: error.message };
      }
      throw error;
    }
    const restorable = new Map<string, { entry: SyncBaseEntry; content: string; localHash: string | null }>();
    const replace: string[] = [];
    const write: string[] = [];
    const inStep: string[] = [];
    for (const path of wanted) {
      const file = contents.get(path);
      const listedFile = remote.get(path);
      if (!file || !listedFile || listedFile.id !== file.id || listedFile.version !== file.version) {
        return { status: "retry", reason: "The workspace changed while it was being read." };
      }
      const hash = await syncContentHash(file.content);
      const localText = await folder.read(path);
      const localHash = localText === null ? null : await syncContentHash(localText);
      restorable.set(path, {
        entry: { id: file.id, version: file.version, hash },
        content: file.content,
        localHash,
      });
      if (localHash === hash) inStep.push(path);
      else if (localHash === null) write.push(path);
      else replace.push(path);
    }
    const plan: RestorePlan = {
      replace,
      write,
      inStep,
      notInMorph,
      notRestorable,
      ignoreRulesFrom: rules.ignoreSource,
    };

    if (replace.length + write.length > 0) {
      if (!(await confirm(plan))) return { status: "declined", plan };
      // A yes is for the plan shown; Morph or the rules moving meanwhile
      // void it.
      if ((await client.generation()) !== listed.sourceGeneration) {
        return {
          status: "retry",
          reason: "Morph changed while waiting for the answer; nothing was restored.",
        };
      }
      const rescanned = await folder.scan({ whenAbsent: state.ignoreHistory?.text });
      if (rescanned.ignoreKey !== rules.ignoreKey) {
        return {
          status: "retry",
          reason: ".morphignore changed while waiting for the answer; nothing was restored.",
        };
      }
    }

    const skipped: string[] = [];
    for (const [path, planned] of restorable) {
      const now = await folder.read(path);
      const nowHash = now === null ? null : await syncContentHash(now);
      if (nowHash !== planned.localHash) {
        skipped.push(path);
        continue;
      }
      if (nowHash !== planned.entry.hash) {
        // Unconditionally: a file that does not decode reads as absent, and
        // must not be overwritten without a copy.
        await folder.backup(path);
        await folder.write(path, planned.content);
      }
      state.files[path] = planned.entry;
      await folder.removeConflictCopy(path);
      await persist();
    }
    return { status: "applied", plan, skipped };
  }

  return { runCycle, resolve, restore, state };
}
