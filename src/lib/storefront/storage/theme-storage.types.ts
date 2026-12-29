import type {
  MergedStagedImportSession,
  StageImportBatchItem,
  StagedImportBatchResult,
} from "./theme-source-import-staging";
import type { SourcePack } from "./theme-source-pack";
import type { ThemeBinaryCopyRequest } from "./theme-binary-copies";
import type {
  ThemeBinaryCommitRequest,
  ThemeBinaryFileWritten,
} from "./theme-binary-commit";
import type {
  StagedThemeTextBlob,
  ThemeTextBlobCommitRequest,
  ThemeTextBlobFileWritten,
} from "./theme-text-blob-commit";
import type { RouteDocumentRollbackPlan } from "../route-document-moves";
import type {
  StorefrontThemeBinaryFileDTO,
  StorefrontThemeFileDTO,
  StorefrontThemeListedPublishedRevisionDTO,
  StorefrontThemeUtf8BlobFileDTO,
  StorefrontThemeWorkspaceEntryDTO,
  ThemeSourceRevisionManifest,
  StorefrontThemeRevisionDTO,
} from "@/lib/storefront/dto/storefront-theme-file.dto";
import type { ThemeSourceIndex } from "../theme-source-index";
import type { Pagination } from "@/lib/db/server-result";

export type ThemeSourceBlob = {
  digest: string;
  content: string | Uint8Array;
  mimeType: string;
};

/** Backend-neutral storage contract for immutable content-addressed source bytes. */
export interface ThemeSourceBlobStore {
  putImmutable(blob: ThemeSourceBlob): Promise<boolean | void>;
  getImmutable(digest: string): Promise<Uint8Array | null>;
  /**
   * Whether bytes are stored under `digest`, without reading them. Absent on
   * a store that cannot tell cheaply; the caller then puts, which is
   * idempotent anyway.
   */
  hasImmutable?(digest: string): Promise<boolean>;
  /**
   * The Theme's source pack (theme-source-pack.ts): bytes by digest, none of
   * them checked. Absent on a store without one; the caller then reads every
   * blob by itself, as it does for a file the pack lacks.
   */
  readPack?(scope: ThemeSourcePackScope): Promise<SourcePack>;
  writePack?(
    scope: ThemeSourcePackScope,
    files: ReadonlyMap<string, Uint8Array>,
  ): Promise<void>;
}

export type ThemeSourcePackScope = Readonly<{
  storefrontId: string;
  themeId: string;
}>;

export type ThemeSourceWriteTiming = Readonly<{
  manifestMs: number;
  dalWriteMs: number;
  d1SqlMs: number;
}>;

export type SaveThemeSourceFileOptions = {
  expectedSourceGeneration: number;
  expectedFileId?: string;
  expectedVersion?: number;
  expectMissing?: boolean;
  /** Identifies one editor history replay if its save response is lost. */
  writeAttemptId?: string;
  createRevision?: boolean;
  revisionMessage?: string;
  createdBy?: string;
  /** Internal R2 manifest prepared before an OCC-protected atomic batch. */
  sourceManifest?: ThemeSourceRevisionManifest;
  sourceIndex?: ThemeSourceIndex;
  /**
   * Commit only while the Theme records this preview runtime, checked in the
   * same batch as the source generation. Set by the Starter writes whose
   * files need the full Start preview (`PREVIEW_RUNTIME_START_REQUIRED`).
   */
  requirePreviewRuntime?: "start";
  /** Caller-supplied workspace snapshot to avoid re-reading all Theme rows in D1. */
  workspaceSnapshot?: readonly StorefrontThemeWorkspaceEntryDTO[];
  /** Optional write timing telemetry callback. */
  onTiming?: (timing: ThemeSourceWriteTiming) => void;
};

export type SaveThemeSourceFilesBatchItem = {
  path: string;
  content: string;
  expectedFileId?: string;
  expectedVersion?: number;
  expectMissing?: boolean;
  mimeType?: string;
  /** Causal receipt attached to this single file mutation, if any. */
  writeAttemptId?: string;
};

export type SaveThemeSourceFilesBatchOptions = {
  sourceImport?: boolean;
  expectedSourceGeneration: number;
  /**
   * Paths to remove once the writes land, in the same transaction.
   *
   * Moving a file is a write at its new path and a removal at the old one.
   * Splitting those into two calls would leave the Theme duplicated or missing
   * a file for as long as the gap lasts, and permanently if the second fails.
   */
  deletions?: Array<{
    path: string;
    expectedFileId: string;
    expectedVersion: number;
  }>;
  /** Route source moves; the DAL derives paths and verifies both file changes. */
  routePathMoves?: ReadonlyArray<{
    fromSourcePath: string;
    toSourcePath: string;
  }>;
  /**
   * Binary files placed at new paths in the same transaction; see
   * `planThemeBinaryCopies`. A move adds the source to `deletions`.
   */
  binaryCopies?: ReadonlyArray<ThemeBinaryCopyRequest>;
  /**
   * Binary files whose bytes were staged by digest (`stageBinaryFile`),
   * written in the same transaction: one generation check, one bump. See
   * `planThemeBinaryCommit`.
   */
  binaryFiles?: ReadonlyArray<ThemeBinaryCommitRequest>;
  /**
   * Large non-`public/` UTF-8 text files staged in R2 (`op=stage-text`),
   * committed atomically as `encoding = 'utf8-blob'` pointer rows.
   */
  textBlobs?: ReadonlyArray<ThemeTextBlobCommitRequest>;
  createRevision?: boolean;
  revisionMessage?: string;
  createdBy?: string;
  /** Internal R2 manifest prepared before an OCC-protected atomic batch. */
  sourceManifest?: ThemeSourceRevisionManifest;
  sourceIndex?: ThemeSourceIndex;
  /**
   * Commit only while the Theme records this preview runtime, checked in the
   * same batch as the source generation. Set by the Starter writes whose
   * files need the full Start preview (`PREVIEW_RUNTIME_START_REQUIRED`).
   */
  requirePreviewRuntime?: "start";
  /** Caller-supplied workspace snapshot to avoid re-reading all Theme rows in D1. */
  workspaceSnapshot?: readonly StorefrontThemeWorkspaceEntryDTO[];
  /** Optional write timing telemetry callback. */
  onTiming?: (timing: ThemeSourceWriteTiming) => void;
};

export type CreateThemeRevisionOptions = {
  expectedSourceGeneration: number;
  message?: string;
  source?: "manual" | "ai" | "publish" | "rollback";
  createdBy?: string;
  sourceManifest?: ThemeSourceRevisionManifest;
  sourceIndex?: ThemeSourceIndex;
  /**
   * Explicitly replaces the revision's confirmed build-time external assets
   * lock (used by controlled acquisition / explicit asset refresh). Omit to
   * preserve the latest revision's confirmed assets automatically.
   */
  externalAssets?: ThemeSourceRevisionManifest["externalAssets"];
  /**
   * With `externalAssets`: the revision whose list they were merged into, or
   * null when there was none. A list changed since refuses the write
   * (`CONFLICT_EXTERNAL_ASSETS_CHANGED`) instead of dropping the other save.
   */
  externalAssetsBaseRevisionId?: string | null;
};

export type RollbackThemeRevisionOptions = {
  expectedSourceGeneration: number;
  createdBy?: string;
  sourceManifest?: ThemeSourceRevisionManifest;
  sourceIndex?: ThemeSourceIndex;
};

/**
 * Storage boundary for the mutable, editor-facing theme workspace.
 *
 * Callers depend on this contract rather than on D1/Drizzle rows so the
 * implementation can later move to a workspace/filesystem backend without
 * changing Monaco, Visual Editor, or AI authoring call sites.
 */
/** A file served as it is from `public/`, as its bytes. */
export type SaveThemeBinaryFileInput = Readonly<{
  path: string;
  bytes: Uint8Array;
  expectedFileId?: string;
  expectedVersion?: number;
  expectMissing?: boolean;
}>;

export type SaveThemeBinaryFileOptions = Readonly<{
  expectedSourceGeneration: number;
  createdBy?: string;
  /**
   * Whether this write may put a binary file under `src/`
   * (`THEME_SOURCE_ASSET_DIRECTORY`). Off, only `public/` is accepted, as
   * before. Storage and builds hold such files already; no user-facing entry
   * passes this until the Live Preview and Code mode handle them too
   * (docs/astro-theme-plan.md 5.2.5).
   */
  allowSourceAssets?: boolean;
}>;

/** What staging a binary file's bytes answers with. */
export type StagedThemeBinary = Readonly<{
  path: string;
  digest: string;
  sizeBytes: number;
  mimeType: string;
  /** False when bytes under this digest were already stored. */
  stored: boolean;
}>;

export interface ThemeSourceStore {
  initStarterTheme(
    storefrontId: string,
    themeId: string,
    createdBy?: string,
  ): Promise<StorefrontThemeFileDTO[]>;

  listFiles(
    storefrontId: string,
    themeId: string,
  ): Promise<StorefrontThemeFileDTO[]>;

  /** Every file the workspace holds, source and binary. */
  getWorkspaceSnapshot(
    storefrontId: string,
    themeId: string,
  ): Promise<StorefrontThemeWorkspaceEntryDTO[]>;

  getFileByPath(
    storefrontId: string,
    themeId: string,
    path: string,
  ): Promise<StorefrontThemeFileDTO | null>;

  /** A binary file's reference by path; null for a source file or none. */
  getBinaryFileByPath(
    storefrontId: string,
    themeId: string,
    path: string,
  ): Promise<StorefrontThemeBinaryFileDTO | null>;

  /** A `utf8-blob` file's reference by path; null for inline/binary or none. */
  getTextBlobFileByPath?(
    storefrontId: string,
    themeId: string,
    path: string,
  ): Promise<StorefrontThemeUtf8BlobFileDTO | null>;

  saveFile(
    storefrontId: string,
    themeId: string,
    path: string,
    content: string,
    mimeType: string | undefined,
    options: SaveThemeSourceFileOptions,
  ): Promise<StorefrontThemeFileDTO & { sourceGeneration?: number }>;

  saveFilesBatch(
    storefrontId: string,
    themeId: string,
    files: SaveThemeSourceFilesBatchItem[],
    options: SaveThemeSourceFilesBatchOptions,
  ): Promise<
    StorefrontThemeFileDTO[] & {
      sourceGeneration?: number;
      /** What a `binaryFiles` commit wrote, by path. */
      binaryFiles?: ThemeBinaryFileWritten[];
      /** What a `textBlobs` commit wrote, by path. */
      textBlobs?: ThemeTextBlobFileWritten[];
    }
  >;

  deleteFile(
    storefrontId: string,
    themeId: string,
    path: string,
    expectedFileId: string,
    expectedVersion: number,
    options: {
      expectedSourceGeneration: number;
      sourceIndex?: ThemeSourceIndex;
      /**
       * Refuse the delete unless the pre-delete revision is written in the
       * same batch. Without it, a workspace that cannot be snapshotted is
       * still deleted from, with no revision; a page delete, whose only way
       * back is that revision, sets it.
       */
      requireRevision?: boolean;
      revisionMessage?: string;
      createdBy?: string;
      /** Caller-supplied workspace snapshot to avoid re-reading all Theme rows in D1. */
      workspaceSnapshot?: readonly StorefrontThemeWorkspaceEntryDTO[];
      /** Optional write timing telemetry callback. */
      onTiming?: (timing: ThemeSourceWriteTiming) => void;
    },
  ): Promise<boolean>;

  /**
   * Persist immutable blobs for a server-owned multi-boundary migration.
   * The caller still performs the OCC-protected D1 transaction afterwards.
   */
  prepareSourceRevisionManifest(
    files: readonly StorefrontThemeWorkspaceEntryDTO[],
  ): Promise<ThemeSourceRevisionManifest>;

  /**
   * Stores bytes under `public/` after checking them against the public
   * file contract. The one write path for binary files: the development
   * upload entry (`theme-binary-upload.ts`) reaches it today, and the
   * editor's upload must reach it the same way.
   */
  saveBinaryFile(
    storefrontId: string,
    themeId: string,
    file: SaveThemeBinaryFileInput,
    options: SaveThemeBinaryFileOptions,
  ): Promise<StorefrontThemeBinaryFileDTO & { sourceGeneration: number }>;

  /**
   * Puts a binary file's bytes in the blob store under their digest, after
   * the checks that need no workspace: the path's location and format, the
   * bytes against the format, the per-file size. Idempotent, and skips the
   * put when the digest is already stored. It touches no Theme row, so it
   * checks no generation; the write that names the digest
   * (`saveFilesBatch` with `binaryFiles`) checks everything again.
   */
  stageBinaryFile(file: {
    sourceImport?: boolean;
    skipExistenceCheck?: boolean;
    path: string;
    bytes: Uint8Array;
  }): Promise<StagedThemeBinary>;

  /**
   * Validates and stages one large non-`public/` UTF-8 text file in R2 under
   * its SHA-256 digest (`op=stage-text`). Does not mutate D1.
   */
  stageTextBlobFile?(file: {
    skipExistenceCheck?: boolean;
    path: string;
    bytes: Uint8Array;
  }): Promise<StagedThemeTextBlob>;

  /**
   * Verifies and stages a bounded batch (<= 250 items) of a large-site import,
   * writing only new SHA-256 blobs and recording one server-owned receipt.
   */
  stageImportBatch?(args: {
    storefrontId: string;
    themeId: string;
    sessionId: string;
    batchId: string;
    createdBy: string;
    expectedSourceGeneration?: number;
    items: readonly StageImportBatchItem[];
  }): Promise<StagedImportBatchResult>;

  /**
   * Commits a staged import session atomically in ONE D1 batch from its
   * server-owned receipts (zero per-file R2 GET/PUT at commit time).
   */
  commitStagedImportSession?(args: {
    storefrontId: string;
    themeId: string;
    sessionId: string;
    batchIds: readonly string[];
    batchDigests?: Readonly<Record<string, string>>;
    expectedSourceGeneration: number;
    createdBy: string;
    revisionMessage?: string;
    nowMs?: number;
  }): Promise<{
    sourceGeneration: number;
    sourceManifestBytes: number;
    receiptCount: number;
    merged: MergedStagedImportSession;
  }>;

  /**
   * Checks whether an import session already committed when the HTTP commit
   * response was lost, so the client never blindly resends an import.
   */
  checkImportSessionStatus?(args: {
    storefrontId: string;
    themeId: string;
    sessionId: string;
    expectedSourceGeneration: number;
  }): Promise<
    | { status: "committed"; sourceGeneration: number; revisionNumber: number }
    | { status: "not-committed"; sourceGeneration: number }
    | { status: "superseded"; sourceGeneration: number }
  >;

  /**
   * Which of these digests have no bytes stored, so a client uploads only
   * those. Advice, not a check: a commit reads every digest it names.
   */
  missingBinaryDigests(digests: readonly string[]): Promise<string[]>;

  /**
   * A binary file's bytes, by digest. The blob store's read checks them
   * against it, so what comes back is the file the workspace names or an
   * error — never other bytes.
   */
  readBinaryFile(digest: string): Promise<Uint8Array>;

  getSourceGeneration(
    storefrontId: string,
    themeId: string,
  ): Promise<number | null>;

  /**
   * The source files and their generation as one consistent read, for a
   * guard that judges a write and then saves it against that generation.
   * Null when the Theme is not this storefront's.
   */
  getSourceSnapshot(
    storefrontId: string,
    themeId: string,
  ): Promise<{
    framework: string | null;
    sourceGeneration: number;
    files: StorefrontThemeFileDTO[];
  } | null>;

  /**
   * Every workspace entry (source and binary references) paired with its
   * `sourceGeneration` in one consistent read; null when ownership/soft-delete
   * checks fail.
   */
  getWorkspaceSnapshotWithGeneration(
    storefrontId: string,
    themeId: string,
  ): Promise<{
    sourceGeneration: number;
    externalAssets?: ThemeSourceRevisionManifest["externalAssets"];
    entries: StorefrontThemeWorkspaceEntryDTO[];
  } | null>;

  /**
   * UTF-8 source files (plus any binary paths under routes directories) paired
   * with `sourceGeneration` in one consistent read; null when ownership or
   * soft-delete checks fail.
   */
  getSourceFilesWithGeneration?(
    storefrontId: string,
    themeId: string,
  ): Promise<{
    sourceGeneration: number;
    files: StorefrontThemeFileDTO[];
    binaryRoutePaths: string[];
  } | null>;
}

/**
 * Storage boundary for immutable theme source revisions.
 *
 * `materializeRevision` returns the complete immutable revision snapshot used
 * by the build pipeline. The caller does not need to know whether that
 * snapshot came from a D1 JSON column, R2 objects, Cloudflare Artifacts, etc.
 * Its binary files are references (digest and size): their bytes are neither
 * read nor checked here, but by `ThemeSourceStore.readBinaryFile` when loaded.
 */
export interface ThemeRevisionStore {
  createRevision(
    storefrontId: string,
    themeId: string,
    options: CreateThemeRevisionOptions,
  ): Promise<StorefrontThemeRevisionDTO>;

  getRevision(
    storefrontId: string,
    themeId: string,
    revisionId: string,
  ): Promise<StorefrontThemeRevisionDTO | null>;

  /**
   * With `needed`, the snapshot holds only the files whose path it accepts,
   * and only those are read.
   */
  materializeRevision(
    storefrontId: string,
    themeId: string,
    revisionId: string,
    needed?: (path: string) => boolean,
  ): Promise<StorefrontThemeRevisionDTO>;

  /**
   * One text file of an immutable revision, by its path: its content, or
   * null when the revision holds no text file there.
   *
   * For a reader that needs one file and not the build's whole snapshot: of a
   * revision stored as blobs only that file's blob is read.
   * `getRevision().snapshot` is not this: it is empty for such a revision.
   */
  readRevisionTextFile(
    storefrontId: string,
    themeId: string,
    revisionId: string,
    path: string,
  ): Promise<string | null>;

  listRevisions(
    storefrontId: string,
    themeId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<{
    revisions: StorefrontThemeRevisionDTO[];
    pagination: Pagination;
  }>;

  /**
   * One revision by its number, with its file contents actually present.
   *
   * Shared by the rollback preview and the rollback itself: describing a
   * rollback with one read and performing it with another is how a preview
   * comes to promise something the apply does not do.
   */
  materializeRevisionByNumber(
    storefrontId: string,
    themeId: string,
    revisionNumber: number,
  ): Promise<StorefrontThemeRevisionDTO>;

  /**
   * The route-owned documents rolling back to a revision would carry back to
   * the paths their routes had then, or why it cannot.
   */
  planRouteDocumentRollback(
    storefrontId: string,
    themeId: string,
    revision: Readonly<{
      sourceGeneration: number | null;
      paths: readonly string[];
    }>,
  ): Promise<RouteDocumentRollbackPlan>;

  rollbackToRevision(
    storefrontId: string,
    themeId: string,
    revisionNumber: number,
    options: RollbackThemeRevisionOptions,
  ): Promise<StorefrontThemeFileDTO[]>;

  getLatestPublishedRevision(
    storefrontId: string,
    themeId: string,
    /** Editor diff only. Binary references describe the seal, not blob availability. */
    options: {
      compareWith: ReadonlyMap<string, string>;
      compareBlobDigests?: ReadonlyMap<string, string>;
      omitMatchingContent: true;
    },
  ): Promise<StorefrontThemeListedPublishedRevisionDTO | null>;
  getLatestPublishedRevision(
    storefrontId: string,
    themeId: string,
    /** Editor diff only. Binary references describe the seal, not blob availability. */
    options?: {
      compareWith: ReadonlyMap<string, string>;
      compareBlobDigests?: ReadonlyMap<string, string>;
      omitMatchingContent?: false;
    },
  ): Promise<StorefrontThemeRevisionDTO | null>;
}
