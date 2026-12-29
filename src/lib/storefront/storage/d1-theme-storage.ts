import {
  classify,
  checkImportFramework,
  isBuildCriticalTextPath,
  refuseLegacyManifestReplace,
  IMPORT_MAX_TEXT_BLOB_FILE_BYTES,
} from "../source-import";
import {
  formatImportSessionRevisionMessage,
  readVerifiedImportSessionReceipts,
  stageVerifiedImportBatch,
  validateImportSessionId,
} from "./theme-source-import-staging";
import {
  detectTextBlobMimeType,
  planThemeTextBlobCommit,
  THEME_TEXT_BLOB_REFUSALS,
  type ResolvedThemeTextBlobFile,
  type StagedThemeTextBlob,
  type ThemeTextBlobCommitRequest,
} from "./theme-text-blob-commit";
import {
  planThemeBinaryCopies,
  themeBinaryRoutePaths,
  type ResolvedThemeBinaryCopy,
} from "./theme-binary-copies";
import {
  planThemeBinaryCommit,
  THEME_BINARY_COMMIT_REFUSALS,
  type ResolvedThemeBinaryFile,
} from "./theme-binary-commit";
import { env } from "cloudflare:workers";
import type { R2BucketLike } from "@/lib/storefront/compiler/cloudflare-r2-theme-build-artifact-store";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import {
  buildFileTree,
  storefrontThemeFileDal,
} from "@/lib/storefront/dal/storefront-theme-file.dal";
import {
  isBinaryThemeFile,
  isBlobBackedThemeFile,
  type StorefrontThemeBinaryFileDTO,
  type StorefrontThemeFileDTO,
  type StorefrontThemeListedPublishedRevisionDTO,
  type StorefrontThemeRevisionDTO,
  type StorefrontThemeWorkspaceEntryDTO,
  type ThemeListedPublishedRevisionFile,
  type ThemeSourceRevisionManifest,
} from "@/lib/storefront/dto/storefront-theme-file.dto";
import { calculateThemeSourceSha256 } from "./cloudflare-r2-theme-source-blob-store";
import {
  SOURCE_PACK_MAX_MISSES,
  SOURCE_PACK_MIN_FILES,
} from "./theme-source-pack";
import {
  checkThemeBinaryPath,
  checkThemePublicFiles,
  describeThemePublicProblem,
  isThemeBinaryPath,
  isThemePublicPath,
} from "@/lib/storefront/theme-public-files";
import { checkThemePublicBytes } from "@/lib/storefront/theme-public-bytes";
import { safeThemeFilePathSchema } from "@/lib/validations/storefront-theme-file";
import { CloudflareR2ThemeSourceBlobStore } from "./cloudflare-r2-theme-source-blob-store";
import {
  parseRevisionTimestamp,
  shouldRecordThemeRevision,
  type ThemeRevisionReason,
} from "@/lib/storefront/editor/theme-revision-policy";
import { persistThemeSourceRevisionBlobs } from "./theme-source-revision-manifest";
import { validateLosslessUtf8SourceBytes } from "@/lib/storefront/utf8-source-validation";
import {
  validateExternalAssetManifestEntries,
} from "../external-assets/external-asset-types";
import {
  deriveThemeSourceIndex,
  type ThemeSourceIndex,
} from "../theme-source-index";
import type {
  SaveThemeBinaryFileInput,
  SaveThemeBinaryFileOptions,
  StagedThemeBinary,
  ThemeSourceBlobStore,
  ThemeRevisionStore,
  ThemeSourceStore,
} from "./theme-storage.types";

const runtimeR2Bucket = (env as unknown as { R2_BUCKET?: R2BucketLike })
  .R2_BUCKET;
const runtimeThemeSourceBlobStore = runtimeR2Bucket
  ? new CloudflareR2ThemeSourceBlobStore(runtimeR2Bucket)
  : undefined;

/** A binary or `utf8-blob` file a batch puts at `to`, as the revision's manifest names it. */
type BlobPlacement = Readonly<{
  to: string;
  blobDigest: string;
  sizeBytes: number;
  mimeType: string;
  encoding?: "binary" | "utf8-blob";
}>;

function nextWorkspaceFilesForRevision(
  storefrontId: string,
  themeId: string,
  currentFiles: readonly StorefrontThemeWorkspaceEntryDTO[],
  files: readonly {
    path: string;
    content: string;
    mimeType?: string;
  }[],
  deletions: readonly { path: string }[],
  blobPlacements: readonly BlobPlacement[] = [],
): StorefrontThemeWorkspaceEntryDTO[] {
  const byPath = new Map<string, StorefrontThemeWorkspaceEntryDTO>(
    currentFiles.map((file) => [file.path, file]),
  );
  for (const deletion of deletions) byPath.delete(deletion.path);
  for (const placement of blobPlacements) {
    if (placement.encoding === "utf8-blob") {
      byPath.set(placement.to, {
        id: `pending:${placement.to}`,
        storefrontId,
        themeId,
        path: placement.to,
        encoding: "utf8-blob",
        blobDigest: placement.blobDigest,
        sizeBytes: placement.sizeBytes,
        mimeType: placement.mimeType,
        isEntry: false,
        version: 1,
        createdAt: "",
        updatedAt: "",
      });
    } else {
      byPath.set(placement.to, {
        id: `pending:${placement.to}`,
        storefrontId,
        themeId,
        path: placement.to,
        encoding: "binary",
        blobDigest: placement.blobDigest,
        sizeBytes: placement.sizeBytes,
        mimeType: placement.mimeType,
        isEntry: false,
        version: 1,
        createdAt: "",
        updatedAt: "",
      });
    }
  }
  for (const file of files) {
    const found = byPath.get(file.path);
    // A source write cannot land on a binary file's path; the guard refuses
    // it. A previous `utf8-blob` row may be replaced by inline `utf8` on import.
    const previous = found && !isBlobBackedThemeFile(found) ? found : undefined;
    byPath.set(file.path, {
      ...(previous ?? {
        id: `pending:${file.path}`,
        storefrontId,
        themeId,
        path: file.path,
        isEntry: file.path === "src/pages/index.tsx",
        version: 1,
        createdAt: "",
        updatedAt: "",
      }),
      path: file.path,
      content: file.content,
      mimeType: file.mimeType ?? previous?.mimeType ?? "text/plain",
    });
  }
  return [...byPath.values()];
}

/**
 * The digests the Theme's latest committed R2 manifest names, whose blobs
 * need not be put again; undefined (put everything) when there is none.
 */
async function latestSourceMetadata(storefrontId: string, themeId: string) {
  const { digests, externalAssets } =
    typeof storefrontThemeFileDal.getLatestRevisionManifestMeta === "function"
      ? await storefrontThemeFileDal.getLatestRevisionManifestMeta(storefrontId, themeId)
      : {
          digests: await storefrontThemeFileDal.getLatestRevisionSourceDigests(storefrontId, themeId),
          externalAssets: undefined,
        };
  return { knownDigests: digests ? new Set(digests) : undefined, externalAssets };
}

async function manifestForWorkspaceMutation(args: {
  storefrontId: string;
  themeId: string;
  files: readonly { path: string; content: string; mimeType?: string }[];
  deletions: readonly { path: string }[];
  binaryCopies?: readonly BlobPlacement[];
  currentFiles?: readonly StorefrontThemeWorkspaceEntryDTO[];
  metadata?: Awaited<ReturnType<typeof latestSourceMetadata>>;
}): Promise<ThemeSourceRevisionManifest> {
  if (!runtimeThemeSourceBlobStore) {
    throw new Error(
      "R2_BUCKET_UNAVAILABLE: New Theme source revisions require immutable R2 source blob storage.",
    );
  }
  // The whole workspace: a revision written from source files alone would
  // leave every binary file out of it.
  const needFiles = args.currentFiles === undefined;
  const [currentFiles, latestMeta] = await Promise.all([
    needFiles
      ? storefrontThemeFileDal.listWorkspaceEntries(
          args.storefrontId,
          args.themeId,
        )
      : Promise.resolve(args.currentFiles!),
    args.metadata ?? latestSourceMetadata(args.storefrontId, args.themeId),
  ]);
  const nextFiles = nextWorkspaceFilesForRevision(
    args.storefrontId,
    args.themeId,
    currentFiles,
    args.files,
    args.deletions,
    args.binaryCopies,
  );
  if (nextFiles.length === 0) {
    throw new Error(
      "EMPTY_THEME_WORKSPACE: Initialize starter theme files before creating a source revision.",
    );
  }
  return persistThemeSourceRevisionBlobs(
    nextFiles,
    runtimeThemeSourceBlobStore,
    latestMeta,
  );
}

async function sourceIndexForWorkspaceMutation(args: {
  storefrontId: string;
  themeId: string;
  expectedSourceGeneration: number;
  files: readonly { path: string; content: string; mimeType?: string }[];
  deletions: readonly { path: string }[];
  currentFiles?: readonly StorefrontThemeWorkspaceEntryDTO[];
}) {
  const currentFiles = args.currentFiles
    ? args.currentFiles.filter(
        (file): file is StorefrontThemeFileDTO => !isBlobBackedThemeFile(file),
      )
    : await storefrontThemeFileDal.listFiles(args.storefrontId, args.themeId);
  const nextFiles = nextWorkspaceFilesForRevision(
    args.storefrontId,
    args.themeId,
    currentFiles,
    args.files,
    args.deletions,
  );
  return deriveThemeSourceIndex({
    files: nextFiles,
    scope: "workspace",
    sourceGeneration: args.expectedSourceGeneration + 1,
  });
}

/**
 * Whether this mutation should leave a revision behind.
 *
 * Decided here rather than taken from the caller: history is what makes a
 * deletion survivable, and a client that never asked for a revision would
 * leave a workspace with no way back. `createRevision: true` still forces one
 * — a rename or an upgrade knows it is a landmark — but declining is not the
 * caller's to decide.
 */
async function shouldRecordRevision(args: {
  storefrontId: string;
  themeId: string;
  reason: ThemeRevisionReason;
}): Promise<boolean> {
  if (args.reason !== "save") return true;
  const lastRevisionAt = await storefrontThemeFileDal.getLatestRevisionAt(
    args.storefrontId,
    args.themeId,
  );
  return shouldRecordThemeRevision({
    reason: "save",
    now: Date.now(),
    lastRevisionAt: parseRevisionTimestamp(lastRevisionAt),
  });
}

/**
 * Current D1-backed implementation of the mutable theme workspace boundary.
 *
 * This intentionally delegates to the existing DAL so source-generation and
 * file-version OCC semantics remain unchanged while callers stop depending on
 * the concrete D1 representation.
 */
/**
 * The revision and source index a write of `files` would record, decided as a
 * save through this store decides them.
 *
 * For writes that change source together with something else in one batch,
 * and so cannot go through `saveFilesBatch`, yet must leave the same history
 * and index behind as any other save.
 */
export async function recordsForWorkspaceSave(args: {
  storefrontId: string;
  themeId: string;
  expectedSourceGeneration: number;
  files: readonly { path: string; content: string; mimeType?: string }[];
  workspaceSnapshot?: readonly StorefrontThemeWorkspaceEntryDTO[];
}) {
  const createRevision = await shouldRecordRevision({
    storefrontId: args.storefrontId,
    themeId: args.themeId,
    reason: "save",
  });
  const [currentFiles, metadata] = await Promise.all([
    args.workspaceSnapshot
      ? Promise.resolve(args.workspaceSnapshot)
      : createRevision
        ? storefrontThemeFileDal.listWorkspaceEntries(
            args.storefrontId,
            args.themeId,
          )
        : storefrontThemeFileDal.listFiles(args.storefrontId, args.themeId),
    createRevision
      ? latestSourceMetadata(args.storefrontId, args.themeId)
      : Promise.resolve(undefined),
  ]);
  const sourceManifest = createRevision
    ? await manifestForWorkspaceMutation({
        ...args,
        deletions: [],
        currentFiles,
        metadata,
      })
    : undefined;
  const sourceIndex = await sourceIndexForWorkspaceMutation({
    ...args,
    deletions: [],
    currentFiles,
  });
  return { createRevision, sourceManifest, sourceIndex };
}

/**
 * Puts one binary file's bytes in the blob store under their SHA-256, the
 * first half of a bulk upload (`ThemeSourceStore.stageBinaryFile`).
 *
 * What needs no workspace is checked here, on the server, for each file: the
 * location, the path and the format it names, the bytes against that format,
 * the per-file size. The Theme's routes and the directory's totals need the
 * workspace and are judged once, for the whole set, by the commit
 * (`planThemeBinaryCommit`), which reads these bytes back and checks them
 * again; this is a gate against storing what could never be committed, not
 * the commit's check. The put is conditional and idempotent, and skipped
 * when the digest is already stored.
 */
export async function stageThemeBinaryFile(
  blobStore: ThemeSourceBlobStore,
  file: {
    path: string;
    bytes: Uint8Array;
    sourceImport?: boolean;
    skipExistenceCheck?: boolean;
  },
): Promise<StagedThemeBinary> {
  if (file.sourceImport ? classify(file.path) !== "binary" : !isThemePublicPath(file.path)) {
    throw new Error(
      `THEME_PUBLIC_FILE_REFUSED: ${file.path}: ${describeThemePublicProblem("not-public")}`,
    );
  }
  const pathCheck = checkThemeBinaryPath(file.path);
  if (!pathCheck.ok) {
    throw new Error(
      `THEME_PUBLIC_FILE_REFUSED: ${file.path}: ${describeThemePublicProblem(pathCheck.reason)}`,
    );
  }
  const bytesCheck = checkThemePublicBytes(file.path, file.bytes);
  if (!bytesCheck.ok) {
    throw new Error(
      `THEME_PUBLIC_FILE_REFUSED: ${file.path}: ${bytesCheck.message}`,
    );
  }
  const sizeCheck = checkThemePublicFiles([
    { path: file.path, size: file.bytes.byteLength },
  ]);
  if (!sizeCheck.ok) {
    throw new Error(
      `THEME_PUBLIC_FILE_REFUSED: ${sizeCheck.problems
        .map(
          (problem) =>
            `${problem.path}: ${describeThemePublicProblem(problem.reason)}`,
        )
        .join(" ")}`,
    );
  }
  const digest = calculateThemeSourceSha256(file.bytes);
  let stored = true;
  if (file.skipExistenceCheck) {
    stored =
      (await blobStore.putImmutable({
        digest,
        content: file.bytes,
        mimeType: bytesCheck.mimeType ?? pathCheck.mimeType,
      })) !== false;
  } else {
    const present = (await blobStore.hasImmutable?.(digest)) === true;
    stored = !present;
    if (!present) {
      await blobStore.putImmutable({
        digest,
        content: file.bytes,
        mimeType: bytesCheck.mimeType ?? pathCheck.mimeType,
      });
    }
  }
  return {
    path: file.path,
    digest,
    sizeBytes: file.bytes.byteLength,
    mimeType: bytesCheck.mimeType ?? pathCheck.mimeType,
    stored,
  };
}

/**
 * Validates and stages one large non-`public/` UTF-8 text file in R2 under its
 * SHA-256 digest (`op=stage-text`). Never mutates D1.
 */
export async function stageThemeTextBlobFile(
  blobStore: ThemeSourceBlobStore,
  file: { path: string; bytes: Uint8Array; skipExistenceCheck?: boolean },
): Promise<StagedThemeTextBlob> {
  if (isThemePublicPath(file.path) || classify(file.path) !== "text") {
    throw new Error(
      `${THEME_TEXT_BLOB_REFUSALS.refused}: ${file.path}: Only valid non-public text paths may be staged as utf8-blob.`,
    );
  }
  if (file.bytes.byteLength > IMPORT_MAX_TEXT_BLOB_FILE_BYTES) {
    throw new Error(
      `${THEME_TEXT_BLOB_REFUSALS.refused}: ${file.path}: File exceeds the ${IMPORT_MAX_TEXT_BLOB_FILE_BYTES} byte limit.`,
    );
  }
  const validation = validateLosslessUtf8SourceBytes(file.bytes, file.path);
  if (!validation.ok) {
    throw new Error(
      `${THEME_TEXT_BLOB_REFUSALS.refused}: ${file.path}: ${validation.reason}`,
    );
  }
  const mimeType = detectTextBlobMimeType(file.path);
  const digest = calculateThemeSourceSha256(file.bytes);
  let stored = true;
  if (file.skipExistenceCheck) {
    stored =
      (await blobStore.putImmutable({
        digest,
        content: file.bytes,
        mimeType,
      })) !== false;
  } else {
    const present = (await blobStore.hasImmutable?.(digest)) === true;
    stored = !present;
    if (!present) {
      await blobStore.putImmutable({
        digest,
        content: file.bytes,
        mimeType,
      });
    }
  }
  return {
    path: file.path,
    digest,
    sizeBytes: file.bytes.byteLength,
    mimeType,
    stored,
  };
}

async function resolveThemeTextBlobCommit(args: {
  blobStore: ThemeSourceBlobStore;
  entries: readonly StorefrontThemeWorkspaceEntryDTO[];
  requests: readonly ThemeTextBlobCommitRequest[];
  inlineTextBytes: number;
  fullReplace?: boolean;
}): Promise<ResolvedThemeTextBlobFile[]> {
  const verified = new Map<string, { sizeBytes: number }>();
  const byDigest = new Map<string, number[]>();
  args.requests.forEach((request, index) => {
    const named = byDigest.get(request.digest);
    if (named) named.push(index);
    else byDigest.set(request.digest, [index]);
  });
  let refusedAt = Number.POSITIVE_INFINITY;
  let refusal: string | undefined;
  for (const [digest, indexes] of byDigest) {
    if (indexes[0]! > refusedAt) break;
    const bytes = await args.blobStore.getImmutable(digest);
    for (const index of indexes) {
      if (index > refusedAt) break;
      const request = args.requests[index]!;
      if (!bytes) {
        refusedAt = index;
        refusal = `${THEME_TEXT_BLOB_REFUSALS.notStaged}: "${request.path}" has no staged bytes under ${request.digest}.`;
        break;
      }
      if (bytes.byteLength > IMPORT_MAX_TEXT_BLOB_FILE_BYTES) {
        refusedAt = index;
        refusal = `${THEME_TEXT_BLOB_REFUSALS.refused}: ${request.path}: File exceeds the ${IMPORT_MAX_TEXT_BLOB_FILE_BYTES} byte limit.`;
        break;
      }
      const validation = validateLosslessUtf8SourceBytes(bytes, request.path);
      if (!validation.ok) {
        refusedAt = index;
        refusal = `${THEME_TEXT_BLOB_REFUSALS.refused}: ${request.path}: ${validation.reason}`;
        break;
      }
      verified.set(request.path, { sizeBytes: bytes.byteLength });
    }
  }
  if (refusal !== undefined) throw new Error(refusal);
  const planned = planThemeTextBlobCommit({
    entries: args.entries,
    requests: args.requests,
    verified,
    inlineTextBytes: args.inlineTextBytes,
    fullReplace: args.fullReplace,
  });
  if (!planned.ok) throw new Error(planned.message);
  return planned.files;
}

/**
 * Judges a binary commit: reads each file's staged bytes back (the blob
 * store checks them against the digest), holds them to the format their
 * path names, then lets `planThemeBinaryCommit` judge the set against the
 * workspace. One refused file refuses all of it.
 *
 * Bytes are read once per digest, not once per file: every read is a
 * request to the blob store, an invocation has a bounded number of them,
 * and a set may name the same bytes at many paths. Each path is still held
 * to its own format against those bytes, and the refusal reported is the
 * one of the first refused file in the order the commit names them.
 */
async function resolveThemeBinaryCommit(args: {
  sourceImport?: boolean;
  blobStore: ThemeSourceBlobStore;
  entries: readonly StorefrontThemeWorkspaceEntryDTO[];
  requests: ReadonlyArray<
    NonNullable<
      Parameters<ThemeSourceStore["saveFilesBatch"]>[3]["binaryFiles"]
    >[number]
  >;
  /** Source files the Theme holds once the batch lands. */
  sourceFiles: readonly { path: string; content: string }[];
  framework: string | null | undefined;
}): Promise<ResolvedThemeBinaryFile[]> {
  const routes = themeBinaryRoutePaths(args.framework, args.sourceFiles);
  if (!routes.ok) throw new Error(routes.message);
  const verified = new Map<string, { sizeBytes: number; mimeType?: string }>();
  const byDigest = new Map<string, number[]>();
  args.requests.forEach((request, index) => {
    const named = byDigest.get(request.digest);
    if (named) named.push(index);
    else byDigest.set(request.digest, [index]);
  });
  // The first refused file, by its place in the commit.
  let refusedAt = Number.POSITIVE_INFINITY;
  let refusal: string | undefined;
  // One digest's bytes in memory at a time. Digests come in the order their
  // first file is named, so once a file is refused, no digest first named
  // after it can hold an earlier refusal, and none of those is read.
  for (const [digest, indexes] of byDigest) {
    if (indexes[0]! > refusedAt) break;
    const bytes = await args.blobStore.getImmutable(digest);
    for (const index of indexes) {
      if (index > refusedAt) break;
      const request = args.requests[index]!;
      if (!bytes) {
        refusedAt = index;
        refusal = `${THEME_BINARY_COMMIT_REFUSALS.notStaged}: "${request.path}" has no staged bytes under ${request.digest}.`;
        break;
      }
      const bytesCheck = checkThemePublicBytes(request.path, bytes);
      if (!bytesCheck.ok) {
        refusedAt = index;
        refusal = `THEME_PUBLIC_FILE_REFUSED: ${request.path}: ${bytesCheck.message}`;
        break;
      }
      verified.set(request.path, { sizeBytes: bytes.byteLength, mimeType: bytesCheck.mimeType });
    }
  }
  if (refusal !== undefined) throw new Error(refusal);
  const planned = planThemeBinaryCommit({
    sourceImport: args.sourceImport,
    entries: args.entries,
    requests: args.requests,
    verified,
    routePaths: routes.paths,
  });
  if (!planned.ok) throw new Error(planned.message);
  return planned.files;
}

/**
 * Stores a file served as it is from `public/`: bytes into the immutable
 * blob store, then the workspace row that names them.
 *
 * Everything the contract says is checked here, on the server, against the
 * workspace as it stands: the path, the bytes (`checkThemePublicBytes`: the
 * format the name says, or for an SVG, `validateSvg`), and the whole
 * directory's limits with this file in it. Every entry that brings new bytes
 * into `public/` — upload, a copy from the media library, an import — comes
 * through here, so none of them can skip a check another makes. The served
 * type is the contract's, from the verified format, never a caller's.
 *
 * The bytes are written first. If the row's guards then refuse the write,
 * they stay behind unreferenced — harmless, since they are immutable and
 * content-addressed, and never collected on the strength of the workspace
 * alone (see `theme-public-dir-plan`).
 */
export async function saveThemeBinaryFile(
  blobStore: ThemeSourceBlobStore,
  args: {
    storefrontId: string;
    themeId: string;
    file: SaveThemeBinaryFileInput;
    options: SaveThemeBinaryFileOptions;
    /**
     * The Theme's recorded framework (`storefront_themes.framework`), which
     * says how its routes are read. Recorded once and never converted, so
     * reading it apart from the write races nothing.
     */
    framework: string | null | undefined;
  },
): Promise<StorefrontThemeBinaryFileDTO & { sourceGeneration: number }> {
  const { storefrontId, themeId, file, options, framework } = args;
  const entries = await storefrontThemeFileDal.listWorkspaceEntries(
    storefrontId,
    themeId,
  );
  const sourceFiles = entries.filter(
    (entry): entry is StorefrontThemeFileDTO => !isBlobBackedThemeFile(entry),
  );
  const routes = themeBinaryRoutePaths(framework, sourceFiles);
  if (!routes.ok) throw new Error(routes.message);
  const routePaths = routes.paths;

  // `public/` always; `src/` only for a caller that opted in, until every
  // reader of a workspace — the Live Preview and Code mode among them — holds
  // such files (docs/astro-theme-plan.md 5.2.5).
  const pathCheck =
    isThemePublicPath(file.path) || options.allowSourceAssets === true
      ? checkThemeBinaryPath(file.path, routePaths)
      : ({ ok: false, reason: "not-public" } as const);
  if (!pathCheck.ok) {
    throw new Error(
      `THEME_PUBLIC_FILE_REFUSED: ${file.path}: ${describeThemePublicProblem(pathCheck.reason)}`,
    );
  }
  const bytesCheck = checkThemePublicBytes(file.path, file.bytes);
  if (!bytesCheck.ok) {
    throw new Error(
      `THEME_PUBLIC_FILE_REFUSED: ${file.path}: ${bytesCheck.message}`,
    );
  }
  const setCheck = checkThemePublicFiles(
    [
      ...entries
        .filter(
          // Every binary file, wherever kept: public/ and src/ share one
          // quota. Read at the generation this write requires
          // (`expectedSourceGeneration`), so two writes cannot both pass
          // against the same state and together exceed it.
          (entry) =>
            isBinaryThemeFile(entry) &&
            isThemeBinaryPath(entry.path) &&
            entry.path !== file.path,
        )
        .map((entry) => ({
          path: entry.path,
          size: isBinaryThemeFile(entry) ? entry.sizeBytes : 0,
        })),
      { path: file.path, size: file.bytes.byteLength },
    ],
    routePaths,
  );
  if (!setCheck.ok) {
    throw new Error(
      `THEME_PUBLIC_FILE_REFUSED: ${setCheck.problems
        .map(
          (problem) =>
            `${problem.path}: ${describeThemePublicProblem(problem.reason)}`,
        )
        .join(" ")}`,
    );
  }

  const blobDigest = calculateThemeSourceSha256(file.bytes);
  const sizeBytes = file.bytes.byteLength;
  await blobStore.putImmutable({
    digest: blobDigest,
    content: file.bytes,
    mimeType: bytesCheck.mimeType ?? pathCheck.mimeType,
  });

  const now = new Date().toISOString();
  const stored: StorefrontThemeBinaryFileDTO = {
    id: `pending:${file.path}`,
    storefrontId,
    themeId,
    path: file.path,
    encoding: "binary",
    blobDigest,
    sizeBytes,
    mimeType: bytesCheck.mimeType ?? pathCheck.mimeType,
    isEntry: false,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  const createRevision = await shouldRecordRevision({
    storefrontId,
    themeId,
    reason: "save",
  });
  const sourceManifest = createRevision
    ? await persistThemeSourceRevisionBlobs(
        [...entries.filter((entry) => entry.path !== file.path), stored],
        blobStore,
        await latestSourceMetadata(storefrontId, themeId),
      )
    : undefined;

  return storefrontThemeFileDal.saveBinaryFile(
    storefrontId,
    themeId,
    {
      path: file.path,
      blobDigest,
      sizeBytes,
      mimeType: bytesCheck.mimeType ?? pathCheck.mimeType,
      expectedFileId: file.expectedFileId,
      expectedVersion: file.expectedVersion,
      expectMissing: file.expectMissing,
    },
    {
      expectedSourceGeneration: options.expectedSourceGeneration,
      createRevision,
      revisionMessage: `Upload ${file.path}`,
      createdBy: options.createdBy,
      sourceManifest,
      sourceIndex: deriveThemeSourceIndex({
        files: sourceFiles,
        scope: "workspace",
        sourceGeneration: options.expectedSourceGeneration + 1,
      }),
    },
  );
}

/** See `ThemeSourceStore.readBinaryFile`; the blob store is a parameter for tests. */
export async function readThemeBinaryFile(
  blobStore: ThemeSourceBlobStore,
  digest: string,
): Promise<Uint8Array> {
  const bytes = await blobStore.getImmutable(digest);
  if (!bytes) {
    throw new Error(
      `SOURCE_BLOB_NOT_FOUND: Binary Theme file blob "${digest}" is missing.`,
    );
  }
  return bytes;
}

// Deploy a compatible reader before admitting the first new-format import.
// Check the server binding again at commit: uploads and receipts outlive a deploy.
// Reading, restoring and editing existing revisions must not depend on this switch.
function requireTextBlobImportWrites(): void {
  const bindings = env as unknown as { MORPH_THEME_TEXT_BLOB_WRITES?: string };
  if (bindings.MORPH_THEME_TEXT_BLOB_WRITES !== "1") {
    throw new Error(
      "THEME_TEXT_BLOB_REFUSED: Large text imports are paused until a compatible rollback version is available.",
    );
  }
}

export const d1ThemeSourceStore: ThemeSourceStore = {
  initStarterTheme: (...args) =>
    storefrontThemeFileDal.initStarterTheme(...args),
  listFiles: (...args) => storefrontThemeFileDal.listFiles(...args),
  getWorkspaceSnapshot: (...args) =>
    storefrontThemeFileDal.listWorkspaceEntries(...args),
  getFileByPath: (...args) => storefrontThemeFileDal.getFileByPath(...args),
  getBinaryFileByPath: (...args) =>
    storefrontThemeFileDal.getBinaryFileByPath(...args),
  getTextBlobFileByPath: (...args) =>
    storefrontThemeFileDal.getTextBlobFileByPath(...args),
  async saveFile(storefrontId, themeId, path, content, mimeType, options) {
    const manifestStartedAt = Date.now();
    const createRevision = await shouldRecordRevision({
      storefrontId,
      themeId,
      reason: options.createRevision ? "explicit" : "save",
    });
    const [currentFiles, metadata] = await Promise.all([
      options.workspaceSnapshot
        ? Promise.resolve(options.workspaceSnapshot)
        : createRevision
          ? storefrontThemeFileDal.listWorkspaceEntries(storefrontId, themeId)
          : storefrontThemeFileDal.listFiles(storefrontId, themeId),
      createRevision
        ? latestSourceMetadata(storefrontId, themeId)
        : Promise.resolve(undefined),
    ]);
    const sourceManifest = createRevision
      ? await manifestForWorkspaceMutation({
          storefrontId,
          themeId,
          files: [{ path, content, mimeType }],
          deletions: [],
          currentFiles,
          metadata,
        })
      : undefined;
    const sourceIndex = await sourceIndexForWorkspaceMutation({
      storefrontId,
      themeId,
      expectedSourceGeneration: options.expectedSourceGeneration,
      files: [{ path, content, mimeType }],
      deletions: [],
      currentFiles,
    });
    const manifestMs = Date.now() - manifestStartedAt;
    let d1SqlMs = 0;
    const dalWriteStartedAt = Date.now();
    const { workspaceSnapshot: _ignoredSnapshot, onTiming, ...dalOptions } =
      options;
    const saved = await storefrontThemeFileDal.saveFile(
      storefrontId,
      themeId,
      path,
      content,
      mimeType,
      {
        ...dalOptions,
        createRevision,
        sourceManifest,
        sourceIndex,
        onD1BatchMeta: (meta) => {
          d1SqlMs = meta.sqlDurationMs;
        },
      },
    );
    onTiming?.({
      manifestMs,
      dalWriteMs: Date.now() - dalWriteStartedAt,
      d1SqlMs,
    });
    return saved;
  },
  async saveFilesBatch(storefrontId, themeId, files, options) {
    if (options.textBlobs?.length) requireTextBlobImportWrites();
    if (options.sourceImport) {
      const target = await storefrontThemeBuildDal.readThemeFramework(storefrontId, themeId);
      checkImportFramework(target, files);
    }
    const manifestStartedAt = Date.now();
    // Copies are checked against the workspace as it is and the set the
    // whole batch leaves; the DAL then holds the sources to the ids and
    // versions read here, in the same transaction as every other change.
    let currentFiles: readonly StorefrontThemeWorkspaceEntryDTO[] | undefined =
      options.workspaceSnapshot;
    let binaryCopies: ResolvedThemeBinaryCopy[] = [];
    if ((options.binaryCopies?.length ?? 0) > 0) {
      const [entries, framework] = await Promise.all([
        currentFiles
          ? Promise.resolve(currentFiles)
          : storefrontThemeFileDal.listWorkspaceEntries(storefrontId, themeId),
        storefrontThemeBuildDal.readThemeFramework(storefrontId, themeId),
      ]);
      currentFiles = entries;
      const planned = planThemeBinaryCopies({
        entries,
        copies: options.binaryCopies ?? [],
        writes: files,
        deletions: options.deletions ?? [],
        framework,
      });
      if (!planned.ok) throw new Error(planned.message);
      binaryCopies = planned.copies;
    }
    let binaryFiles: ResolvedThemeBinaryFile[] = [];
    if ((options.binaryFiles?.length ?? 0) > 0) {
      if (binaryCopies.length > 0) {
        throw new Error(
          "INVALID_INPUT: A batch places staged binary files or copies binary files, not both.",
        );
      }
      if (!runtimeThemeSourceBlobStore) {
        throw new Error(
          "R2_BUCKET_UNAVAILABLE: Binary Theme files require immutable R2 source blob storage.",
        );
      }
      const [entries, framework] = await Promise.all([
        currentFiles
          ? Promise.resolve(currentFiles)
          : storefrontThemeFileDal.listWorkspaceEntries(storefrontId, themeId),
        storefrontThemeBuildDal.readThemeFramework(storefrontId, themeId),
      ]);
      currentFiles = entries;
      const deleted = new Set((options.deletions ?? []).map((d) => d.path));
      // The commit is judged against the workspace without the deleted files
      // (their quota and case-collision slots are freed), so a path both
      // deleted and written would be judged against nothing while the DAL's
      // delete removes the row the write names. Refused as what it is, not
      // reported as a conflict.
      const both = (options.binaryFiles ?? []).find((file) =>
        deleted.has(file.path),
      );
      if (both) {
        throw new Error(
          `INVALID_INPUT: "${both.path}" is both deleted and written in one batch; write it in place instead.`,
        );
      }
      const nextSource = new Map<string, { path: string; content: string }>();
      for (const entry of entries) {
        if (!isBlobBackedThemeFile(entry) && !deleted.has(entry.path)) {
          nextSource.set(entry.path, entry as StorefrontThemeFileDTO);
        }
      }
      for (const write of files) nextSource.set(write.path, write);
      binaryFiles = await resolveThemeBinaryCommit({
        blobStore: runtimeThemeSourceBlobStore,
        entries: entries.filter((entry) => !deleted.has(entry.path)),
        sourceImport: options.sourceImport,
        requests: options.binaryFiles ?? [],
        sourceFiles: [...nextSource.values()],
        framework,
      });
    }
    let textBlobs: ResolvedThemeTextBlobFile[] = [];
    if ((options.textBlobs?.length ?? 0) > 0) {
      if (!runtimeThemeSourceBlobStore) {
        throw new Error(
          "R2_BUCKET_UNAVAILABLE: Externalized UTF-8 Theme files require immutable R2 source blob storage.",
        );
      }
      const entries = currentFiles
        ? currentFiles
        : await storefrontThemeFileDal.listWorkspaceEntries(storefrontId, themeId);
      currentFiles = entries;
      const deleted = new Set((options.deletions ?? []).map((d) => d.path));
      const both = (options.textBlobs ?? []).find((file) =>
        deleted.has(file.path),
      );
      if (both) {
        throw new Error(
          `INVALID_INPUT: "${both.path}" is both deleted and written in one batch; write it in place instead.`,
        );
      }
      const inlineTextBytes = files.reduce(
        (sum, f) => sum + new TextEncoder().encode(f.content).byteLength,
        0,
      );
      textBlobs = await resolveThemeTextBlobCommit({
        blobStore: runtimeThemeSourceBlobStore,
        entries: entries.filter((entry) => !deleted.has(entry.path)),
        requests: options.textBlobs ?? [],
        inlineTextBytes,
        fullReplace: options.sourceImport === true,
      });
    }
    const changesSomething =
      files.length > 0 ||
      (options.deletions?.length ?? 0) > 0 ||
      binaryCopies.length > 0 ||
      binaryFiles.length > 0 ||
      textBlobs.length > 0;
    const createRevision =
      changesSomething &&
      (await shouldRecordRevision({
        storefrontId,
        themeId,
        // A batch that removes anything is a deletion, whatever else it does.
        reason:
          (options.deletions?.length ?? 0) > 0
            ? "delete"
            : options.createRevision
              ? "explicit"
              : "save",
      }));
    const [loadedFiles, metadata] = await Promise.all([
      currentFiles
        ? Promise.resolve(currentFiles)
        : storefrontThemeFileDal.listWorkspaceEntries(storefrontId, themeId),
      createRevision
        ? latestSourceMetadata(storefrontId, themeId)
        : Promise.resolve(undefined),
    ]);
    currentFiles = loadedFiles;
    const sourceManifest = createRevision
      ? await manifestForWorkspaceMutation({
          storefrontId,
          themeId,
          files,
          deletions: options.deletions ?? [],
          binaryCopies: [
            ...binaryCopies,
            ...binaryFiles.map((file) => ({
              to: file.path,
              blobDigest: file.blobDigest,
              sizeBytes: file.sizeBytes,
              mimeType: file.mimeType,
              encoding: "binary" as const,
            })),
            ...textBlobs.map((file) => ({
              to: file.path,
              blobDigest: file.blobDigest,
              sizeBytes: file.sizeBytes,
              mimeType: file.mimeType,
              encoding: "utf8-blob" as const,
            })),
          ],
          currentFiles,
          // A replacement ZIP cannot inherit the previous site’s asset approvals.
          metadata: options.sourceImport && metadata
            ? { ...metadata, externalAssets: undefined }
            : metadata,
        })
      : undefined;
    const sourceIndex = await sourceIndexForWorkspaceMutation({
      storefrontId,
      themeId,
      expectedSourceGeneration: options.expectedSourceGeneration,
      files,
      deletions: options.deletions ?? [],
      currentFiles,
    });
    const manifestMs = Date.now() - manifestStartedAt;
    let d1SqlMs = 0;
    const dalWriteStartedAt = Date.now();
    const {
      workspaceSnapshot: _ignoredSnapshot,
      onTiming,
      binaryFiles: _requestedBinaryFiles,
      textBlobs: _requestedTextBlobs,
      ...dalOptions
    } = options;
    const saved = await storefrontThemeFileDal.saveFilesBatch(
      storefrontId,
      themeId,
      files,
      {
        ...dalOptions,
        binaryCopies,
        binaryFiles,
        textBlobs,
        createRevision,
        sourceManifest,
        sourceIndex,
        onD1BatchMeta: (meta) => {
          d1SqlMs = meta.sqlDurationMs;
        },
      },
    );
    onTiming?.({
      manifestMs,
      dalWriteMs: Date.now() - dalWriteStartedAt,
      d1SqlMs,
    });
    return saved;
  },
  async deleteFile(
    storefrontId,
    themeId,
    path,
    expectedFileId,
    expectedVersion,
    options,
  ) {
    const manifestStartedAt = Date.now();
    const {
      requireRevision,
      revisionMessage,
      workspaceSnapshot,
      onTiming,
      ...deleteOptions
    } = options;
    // The workspace as it stands, with the file still in it: that is the state
    // worth returning to, and the only one that can bring the file back.
    let currentFiles: readonly StorefrontThemeWorkspaceEntryDTO[] | undefined =
      workspaceSnapshot;
    let sourceManifest: ThemeSourceRevisionManifest | undefined;
    let revisionSourceIndex: ThemeSourceIndex | undefined;
    try {
      const [entries, metadata] = await Promise.all([
        currentFiles
          ? Promise.resolve(currentFiles)
          : storefrontThemeFileDal.listWorkspaceEntries(storefrontId, themeId),
        latestSourceMetadata(storefrontId, themeId),
      ]);
      currentFiles = entries;
      sourceManifest = await manifestForWorkspaceMutation({
        storefrontId,
        themeId,
        files: [],
        deletions: [],
        currentFiles,
        metadata,
      });
      revisionSourceIndex = deriveThemeSourceIndex({
        files: currentFiles.filter(
          (file): file is StorefrontThemeFileDTO => !isBlobBackedThemeFile(file),
        ),
        scope: "revision",
        sourceManifest,
      });
    } catch (error) {
      // A caller whose only way back is this revision (a page delete) gets
      // no delete without it.
      if (requireRevision) throw error;
      // Otherwise a workspace that cannot be snapshotted — no R2 binding, or
      // already empty — must not block the deletion itself. The delete is
      // what the author asked for; the history is what this layer adds on top.
      sourceManifest = undefined;
      revisionSourceIndex = undefined;
    }
    const sourceIndex = await sourceIndexForWorkspaceMutation({
      storefrontId,
      themeId,
      expectedSourceGeneration: options.expectedSourceGeneration,
      files: [],
      deletions: [{ path }],
      currentFiles,
    });
    const manifestMs = Date.now() - manifestStartedAt;
    let d1SqlMs = 0;
    const dalWriteStartedAt = Date.now();
    const deleted = await storefrontThemeFileDal.deleteFile(
      storefrontId,
      themeId,
      path,
      expectedFileId,
      expectedVersion,
      {
        ...deleteOptions,
        createRevision: sourceManifest !== undefined,
        revisionMessage: revisionMessage ?? `Before deleting ${path}`,
        sourceManifest,
        sourceIndex,
        revisionSourceIndex,
        onD1BatchMeta: (meta) => {
          d1SqlMs = meta.sqlDurationMs;
        },
      },
    );
    onTiming?.({
      manifestMs,
      dalWriteMs: Date.now() - dalWriteStartedAt,
      d1SqlMs,
    });
    return deleted;
  },
  async saveBinaryFile(storefrontId, themeId, file, options) {
    if (!runtimeThemeSourceBlobStore) {
      throw new Error(
        "R2_BUCKET_UNAVAILABLE: Binary Theme files require immutable R2 source blob storage.",
      );
    }
    return saveThemeBinaryFile(runtimeThemeSourceBlobStore, {
      storefrontId,
      themeId,
      file,
      options,
      framework: await storefrontThemeBuildDal.readThemeFramework(
        storefrontId,
        themeId,
      ),
    });
  },
  async stageBinaryFile(file) {
    if (!runtimeThemeSourceBlobStore) {
      throw new Error(
        "R2_BUCKET_UNAVAILABLE: Binary Theme files require immutable R2 source blob storage.",
      );
    }
    return stageThemeBinaryFile(runtimeThemeSourceBlobStore, file);
  },
  async stageTextBlobFile(file) {
    requireTextBlobImportWrites();
    if (!runtimeThemeSourceBlobStore) {
      throw new Error(
        "R2_BUCKET_UNAVAILABLE: Externalized UTF-8 Theme files require immutable R2 source blob storage.",
      );
    }
    return stageThemeTextBlobFile(runtimeThemeSourceBlobStore, file);
  },
  async stageImportBatch(args) {
    if (args.items.some((item) => item.kind === "utf8-blob")) {
      requireTextBlobImportWrites();
    }
    if (!runtimeR2Bucket || !runtimeThemeSourceBlobStore) {
      throw new Error(
        "R2_BUCKET_UNAVAILABLE: Staged Theme imports require immutable R2 source blob storage.",
      );
    }
    return stageVerifiedImportBatch(
      {
        bucket: runtimeR2Bucket,
        blobStore: runtimeThemeSourceBlobStore,
        hasOwnedTheme: async (storefrontId, themeId) =>
          (await storefrontThemeFileDal.getSourceGeneration(
            storefrontId,
            themeId,
          )) !== null,
        getLatestManifest: async (storefrontId, themeId) => {
          const row = await env.DATABASE.prepare(
            `SELECT r.source_manifest AS sourceManifest
             FROM storefront_theme_revisions r
             INNER JOIN storefront_themes t
               ON t.id = r.theme_id AND t.storefront_id = r.storefront_id
             WHERE r.storefront_id = ?1 AND r.theme_id = ?2
               AND r.deleted_at IS NULL AND t.deleted_at IS NULL
               AND r.source_manifest IS NOT NULL
             ORDER BY r.revision_number DESC
             LIMIT 1`,
          )
            .bind(storefrontId, themeId)
            .first<{ sourceManifest: string | null }>();
          if (!row?.sourceManifest) return null;
          try {
            return JSON.parse(row.sourceManifest) as ThemeSourceRevisionManifest;
          } catch {
            return null;
          }
        },
        getActiveInlineByDigests: async (storefrontId, themeId, digests) => {
          const wanted = new Set(digests);
          const rows = await storefrontThemeFileDal.listFiles(
            storefrontId,
            themeId,
          );
          const encoder = new TextEncoder();
          const matched = new Map<
            string,
            { content: string; mimeType: string; sizeBytes: number }
          >();
          for (const row of rows) {
            const bytes = encoder.encode(row.content);
            const digest = calculateThemeSourceSha256(bytes);
            if (wanted.has(digest) && !matched.has(digest)) {
              matched.set(digest, {
                content: row.content,
                mimeType: row.mimeType,
                sizeBytes: bytes.byteLength,
              });
            }
          }
          return matched;
        },
      },
      args,
    );
  },
  async commitStagedImportSession(args) {
    if (!runtimeR2Bucket) {
      throw new Error(
        "R2_BUCKET_UNAVAILABLE: Staged Theme imports require immutable R2 source blob storage.",
      );
    }
    const merged = await readVerifiedImportSessionReceipts({
      bucket: runtimeR2Bucket,
      storefrontId: args.storefrontId,
      themeId: args.themeId,
      sessionId: args.sessionId,
      batchIds: args.batchIds,
      batchDigests: args.batchDigests,
      expectedSourceGeneration: args.expectedSourceGeneration,
      actorUserId: args.createdBy,
      nowMs: args.nowMs,
    });
    if (merged.textBlobs.length) requireTextBlobImportWrites();
    const [snapshot, framework] = await Promise.all([
      storefrontThemeFileDal.getWorkspaceSnapshotWithGeneration(
        args.storefrontId,
        args.themeId,
      ),
      storefrontThemeBuildDal.readThemeFramework(
        args.storefrontId,
        args.themeId,
      ),
    ]);
    if (
      !snapshot ||
      snapshot.sourceGeneration !== args.expectedSourceGeneration
    ) {
      throw new Error(
        `CONFLICT_SOURCE_GENERATION: Theme workspace changed (expected ${args.expectedSourceGeneration}, found ${snapshot?.sourceGeneration ?? "missing"}).`,
      );
    }
    refuseLegacyManifestReplace(snapshot.entries.map((entry) => entry.path));
    checkImportFramework(framework, merged.inlineFiles);

    if (merged.binaryFiles.length > 0) {
      const routes = themeBinaryRoutePaths(framework, merged.inlineFiles);
      if (!routes.ok) throw new Error(routes.message);
      const setCheck = checkThemePublicFiles(
        merged.binaryFiles.map((file) => ({
          path: file.path,
          size: file.sizeBytes,
        })),
        routes.paths,
      );
      if (!setCheck.ok) {
        throw new Error(
          `THEME_PUBLIC_FILE_REFUSED: ${setCheck.problems
            .map(
              (problem) =>
                `${problem.path}: ${describeThemePublicProblem(problem.reason)}`,
            )
            .join(" ")}`,
        );
      }
    }

    const remaining = new Map(
      snapshot.entries.map((entry) => [entry.path, entry]),
    );
    const writes: Array<{
      path: string;
      content: string;
      mimeType: string;
      expectMissing?: boolean;
      expectedFileId?: string;
      expectedVersion?: number;
    }> = [];
    const textBlobs: ResolvedThemeTextBlobFile[] = [];
    const binaryFiles: ResolvedThemeBinaryFile[] = [];

    for (const file of merged.inlineFiles) {
      const previous = remaining.get(file.path);
      remaining.delete(file.path);
      if (previous && isBinaryThemeFile(previous)) {
        throw new Error(
          `INVALID_INPUT: The file type differs from the existing file: ${file.path}`,
        );
      }
      writes.push({
        ...file,
        ...(previous
          ? { expectedFileId: previous.id, expectedVersion: previous.version }
          : { expectMissing: true }),
      });
    }
    for (const blob of merged.textBlobs) {
      const previous = remaining.get(blob.path);
      remaining.delete(blob.path);
      if (previous && isBinaryThemeFile(previous)) {
        throw new Error(
          `INVALID_INPUT: The file type differs from the existing file: ${blob.path}`,
        );
      }
      textBlobs.push({
        ...blob,
        ...(previous
          ? {
              expectMissing: false,
              expectedFileId: previous.id,
              expectedVersion: previous.version,
            }
          : { expectMissing: true }),
      });
    }
    for (const bin of merged.binaryFiles) {
      const previous = remaining.get(bin.path);
      remaining.delete(bin.path);
      if (previous && !isBinaryThemeFile(previous)) {
        throw new Error(
          `INVALID_INPUT: The file type differs from the existing file: ${bin.path}`,
        );
      }
      binaryFiles.push({
        ...bin,
        ...(previous
          ? {
              expectMissing: false,
              expectedFileId: previous.id,
              expectedVersion: previous.version,
            }
          : { expectMissing: true }),
      });
    }
    const deletions = [...remaining.values()].map((entry) => ({
      path: entry.path,
      expectedFileId: entry.id,
      expectedVersion: entry.version,
    }));

    const sourceIndex = deriveThemeSourceIndex({
      files: merged.inlineFiles.map((file) => ({
        path: file.path,
        content: file.content,
      })),
      scope: "workspace",
      sourceGeneration: args.expectedSourceGeneration + 1,
    });
    const saved = await storefrontThemeFileDal.saveFilesBatch(
      args.storefrontId,
      args.themeId,
      writes,
      {
        binaryFiles,
        textBlobs,
        deletions,
        expectedSourceGeneration: args.expectedSourceGeneration,
        createdBy: args.createdBy,
        createRevision: true,
        revisionMessage: formatImportSessionRevisionMessage(
          args.sessionId,
          args.revisionMessage,
        ),
        sourceManifest: merged.sourceManifest,
        sourceIndex,
        sourceImport: true,
      },
    );
    return {
      sourceGeneration: saved.sourceGeneration ?? args.expectedSourceGeneration + 1,
      sourceManifestBytes: merged.sourceManifestBytes,
      receiptCount: merged.receiptCount,
      merged,
    };
  },
  async checkImportSessionStatus(args) {
    const sessionId = validateImportSessionId(args.sessionId);
    const currentGen = await storefrontThemeFileDal.getSourceGeneration(
      args.storefrontId,
      args.themeId,
    );
    if (currentGen === null) {
      throw new Error("THEME_NOT_FOUND: Theme does not belong to storefront.");
    }
    const { results } = await env.DATABASE.prepare(
      `SELECT revision_number AS revisionNumber, message, source_generation AS sourceGeneration
       FROM storefront_theme_revisions
       WHERE storefront_id = ?1 AND theme_id = ?2 AND deleted_at IS NULL
       ORDER BY revision_number DESC
       LIMIT 10`,
    )
      .bind(args.storefrontId, args.themeId)
      .all<{
        revisionNumber: number;
        message: string;
        sourceGeneration: number | null;
      }>();
    const marker = `[session:${sessionId}]`;
    const matched = (results ?? []).find(
      (row) => typeof row.message === "string" && row.message.includes(marker),
    );
    if (matched) {
      return {
        status: "committed" as const,
        sourceGeneration: currentGen,
        revisionNumber: matched.revisionNumber,
      };
    }
    if (currentGen === args.expectedSourceGeneration) {
      return { status: "not-committed" as const, sourceGeneration: currentGen };
    }
    return { status: "superseded" as const, sourceGeneration: currentGen };
  },
  async missingBinaryDigests(digests) {
    if (!runtimeThemeSourceBlobStore) {
      throw new Error(
        "R2_BUCKET_UNAVAILABLE: Binary Theme files require immutable R2 source blob storage.",
      );
    }
    const store = runtimeThemeSourceBlobStore;
    const unique = [...new Set(digests)];
    const missing: string[] = [];
    // A few heads at a time: each is a subrequest.
    for (let index = 0; index < unique.length; index += 8) {
      const group = unique.slice(index, index + 8);
      const present = await Promise.all(
        group.map((digest) => store.hasImmutable(digest)),
      );
      group.forEach((digest, at) => {
        if (!present[at]) missing.push(digest);
      });
    }
    return missing;
  },
  async readBinaryFile(digest) {
    if (!runtimeThemeSourceBlobStore) {
      throw new Error(
        "R2_BUCKET_UNAVAILABLE: Binary Theme files require immutable R2 source blob storage.",
      );
    }
    return readThemeBinaryFile(runtimeThemeSourceBlobStore, digest);
  },
  prepareSourceRevisionManifest: async (files) => {
    if (!runtimeThemeSourceBlobStore) {
      throw new Error(
        "R2_BUCKET_UNAVAILABLE: Manifest removal requires immutable R2 source blob storage.",
      );
    }
    return persistThemeSourceRevisionBlobs(files, runtimeThemeSourceBlobStore);
  },
  getSourceGeneration: (...args) =>
    storefrontThemeFileDal.getSourceGeneration(...args),
  getSourceSnapshot: (...args) =>
    storefrontThemeFileDal.getSourceSnapshot(...args),
  getWorkspaceSnapshotWithGeneration: (...args) =>
    storefrontThemeFileDal.getWorkspaceSnapshotWithGeneration(...args),
  getSourceFilesWithGeneration: (...args) =>
    storefrontThemeFileDal.getSourceFilesWithGeneration(...args),
};

/**
 * Pure presentation helper exposed from the storage composition module so
 * server functions do not need to import the concrete D1 DAL directly.
 */
export function buildThemeSourceFileTree(files: StorefrontThemeFileDTO[]) {
  return buildFileTree(files);
}

function validateManifest(manifest: ThemeSourceRevisionManifest): void {
  if (
    !manifest ||
    manifest.version !== 1 ||
    manifest.algorithm !== "sha256" ||
    !Array.isArray(manifest.files) ||
    manifest.files.length === 0
  ) {
    throw new Error(
      "CORRUPT_THEME_SOURCE_MANIFEST: Immutable source manifest is invalid.",
    );
  }

  const paths = new Set<string>();
  for (const file of manifest.files) {
    if (
      !file ||
      typeof file.path !== "string" ||
      !safeThemeFilePathSchema.safeParse(file.path).success ||
      paths.has(file.path) ||
      !/^[a-f0-9]{64}$/.test(file.digest) ||
      !Number.isSafeInteger(file.sizeBytes) ||
      file.sizeBytes < 0 ||
      typeof file.mimeType !== "string" ||
      typeof file.isEntry !== "boolean"
    ) {
      throw new Error(
        "CORRUPT_THEME_SOURCE_MANIFEST: Immutable source manifest contains an invalid or duplicate file entry.",
      );
    }
    paths.add(file.path);
  }
  if (manifest.externalAssets !== undefined) {
    validateExternalAssetManifestEntries(manifest.externalAssets);
  }
}

/**
 * `binaries: "reference"` carries a binary file as the digest and size the
 * revision records, without fetching it. A Theme's media can be hundreds of
 * MB, and no caller of a snapshot gets those bytes from it: whoever writes
 * them loads them by digest (`readThemeBinaryFile`), where they are hashed,
 * and holds them to the recorded size. `"verify"` also reads every one, for
 * a revision about to become the workspace.
 */
export async function materializeR2SourceRevision(
  revision: StorefrontThemeRevisionDTO,
  blobStore: ThemeSourceBlobStore,
  binaries: "verify" | "reference" = "verify",
  needed?: (path: string) => boolean,
): Promise<StorefrontThemeRevisionDTO> {
  const manifest = revision.sourceManifest;
  if (!manifest) return revision;

  validateManifest(manifest);
  const asked = needed
    ? manifest.files.filter((file) => needed(file.path))
    : manifest.files;
  const snapshot: StorefrontThemeRevisionDTO["snapshot"] = [];
  // Each blob is read once, however many files name it: a read is a request
  // to the blob store, and an invocation has a bounded number of them. What
  // is kept of a blob is what every file naming it is checked against: its
  // size, whether it hashes to its digest (asked only for a binary file),
  // and its text (asked only for a text file, whose snapshot entry holds
  // that same string anyway). The bytes themselves are let go.
  type BlobInfo = { sizeBytes: number; hashes?: boolean; text?: string | null };
  const read = new Map<string, PromiseSettledResult<BlobInfo>>();
  type Entry = (typeof manifest.files)[number];
  // Only inline UTF-8 source files enter the single-object pack (16 MiB cap);
  // large `utf8-blob` files are excluded so they never crowd out the pack.
  const isInlineTextEntry = (file: Entry) =>
    file.encoding !== "binary" && file.encoding !== "utf8-blob";
  const shouldKeepUtf8BlobReference = (file: Entry) =>
    file.encoding === "utf8-blob" &&
    (binaries === "verify" || (!needed && !isBuildCriticalTextPath(file.path)));
  const named = new Map<string, { binary: boolean; text: boolean; keepUtf8BlobRef: boolean }>();
  for (const file of asked) {
    const as = named.get(file.digest) ?? { binary: false, text: false, keepUtf8BlobRef: false };
    if (file.encoding === "binary") as.binary = true;
    else if (shouldKeepUtf8BlobReference(file)) as.keepUtf8BlobRef = true;
    else as.text = true;
    named.set(file.digest, as);
  }
  const textDigests = new Set(
    asked.flatMap((file) => (isInlineTextEntry(file) ? [file.digest] : [])),
  );
  const packed =
    textDigests.size >= SOURCE_PACK_MIN_FILES && blobStore.readPack
      ? await blobStore.readPack(revision).catch(() => null)
      : null;
  // The bytes for the next pack, while this load may still have to make one.
  const forPack =
    !needed && blobStore.writePack && textDigests.size >= SOURCE_PACK_MIN_FILES
      ? new Map<string, Uint8Array>()
      : null;
  let missed = 0;
  function takePacked(digest: string): Uint8Array | null {
    const bytes = packed?.get(digest);
    return bytes && calculateThemeSourceSha256(bytes) === digest ? bytes : null;
  }
  async function readBlob(file: Entry) {
    let bytes = takePacked(file.digest);
    if (!bytes) {
      bytes = await blobStore.getImmutable(file.digest);
      if (textDigests.has(file.digest)) missed += 1;
    }
    if (!bytes) {
      throw new Error(
        `SOURCE_BLOB_NOT_FOUND: Immutable source blob "${file.digest}" for "${file.path}" is missing.`,
      );
    }
    if (textDigests.has(file.digest)) forPack?.set(file.digest, bytes);
    const as = named.get(file.digest)!;
    const blob: BlobInfo = { sizeBytes: bytes.byteLength };
    if (as.binary || as.keepUtf8BlobRef) {
      blob.hashes = calculateThemeSourceSha256(bytes) === file.digest;
    }
    if (as.text) {
      try {
        blob.text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        blob.text = null;
      }
    } else if (as.keepUtf8BlobRef) {
      // Validate strict UTF-8 (allowing sparse literal NUL separators without
      // rewriting bytes), then release bytes immediately.
      const validation = validateLosslessUtf8SourceBytes(bytes);
      blob.text = validation.ok ? "" : null;
    }
    return blob;
  }

  // Limit concurrent requests separately from the declared byte budget: six
  // are all one Worker invocation has open at once.
  // Oversized blobs run alone. Only decoded text and validation results survive
  // a read, so a slow first file need not hold up unrelated small reads.
  const byteLimit = 4 * 1024 * 1024;
  const pending = new Map<string, Promise<void>>();
  let pendingBytes = 0;
  let cursor = 0;
  let failed = false;
  const files =
    binaries === "verify"
      ? asked
      : asked.filter(
          (file) =>
            file.encoding !== "binary" && !shouldKeepUtf8BlobReference(file),
        );
  function refill() {
    while (!failed && pending.size < 6 && cursor < files.length) {
      const file = files[cursor]!;
      const { digest, sizeBytes } = file;
      if (pending.has(digest) || read.has(digest)) {
        cursor++;
        continue;
      }
      if (pending.size && pendingBytes + sizeBytes > byteLimit) break;
      cursor++;
      pendingBytes += sizeBytes;
      const task = readBlob(file).then(
        (value) => { read.set(digest, { status: "fulfilled", value }); },
        (reason) => {
          failed = true;
          read.set(digest, { status: "rejected", reason });
        },
      ).finally(() => {
        pendingBytes -= sizeBytes;
        pending.delete(digest);
      });
      pending.set(digest, task);
    }
  }

  // Consume in manifest order, including errors, even when reads finish out of order.
  try {
    for (const file of asked) {
      if (binaries === "reference" && shouldKeepUtf8BlobReference(file)) {
        snapshot.push({
          path: file.path,
          encoding: "utf8-blob",
          blobDigest: file.digest,
          sizeBytes: file.sizeBytes,
          mimeType: file.mimeType,
          isEntry: file.isEntry,
        });
        continue;
      }
      if (binaries === "reference" && file.encoding === "binary") {
        snapshot.push({
          path: file.path,
          encoding: "binary",
          blobDigest: file.digest,
          sizeBytes: file.sizeBytes,
          mimeType: file.mimeType,
          isEntry: file.isEntry,
        });
        continue;
      }
      while (!read.has(file.digest)) {
        refill();
        await Promise.race(pending.values());
      }
      const result = read.get(file.digest)!;
      if (result.status === "rejected") throw result.reason;
      const blob = result.value;
      if (blob.sizeBytes !== file.sizeBytes) {
        throw new Error(
          `SOURCE_BLOB_SIZE_MISMATCH: Immutable source blob "${file.digest}" for "${file.path}" has size ${blob.sizeBytes}, expected ${file.sizeBytes}.`,
        );
      }
      if (file.encoding === "binary") {
        // Carried by reference, as the workspace holds it. The bytes are
        // checked against the digest here, so a revision can only name bytes
        // that are actually the file it recorded.
        if (!blob.hashes) {
          throw new Error(
            `SOURCE_BLOB_DIGEST_MISMATCH: Immutable source blob "${file.digest}" for "${file.path}" does not hash to its digest.`,
          );
        }
        snapshot.push({
          path: file.path,
          encoding: "binary",
          blobDigest: file.digest,
          sizeBytes: file.sizeBytes,
          mimeType: file.mimeType,
          isEntry: file.isEntry,
        });
        continue;
      }
      if (shouldKeepUtf8BlobReference(file)) {
        if (!blob.hashes) {
          throw new Error(
            `SOURCE_BLOB_DIGEST_MISMATCH: Immutable source blob "${file.digest}" for "${file.path}" does not hash to its digest.`,
          );
        }
        if (typeof blob.text !== "string") {
          throw new Error(
            `SOURCE_BLOB_NOT_TEXT: Immutable Theme source blob "${file.digest}" for "${file.path}" is not valid UTF-8 text.`,
          );
        }
        snapshot.push({
          path: file.path,
          encoding: "utf8-blob",
          blobDigest: file.digest,
          sizeBytes: file.sizeBytes,
          mimeType: file.mimeType,
          isEntry: file.isEntry,
        });
        continue;
      }
      if (typeof blob.text !== "string") {
        throw new Error(
          `SOURCE_BLOB_NOT_TEXT: Immutable Theme source blob "${file.digest}" for "${file.path}" is not valid UTF-8 text.`,
        );
      }
      const content = blob.text;
      snapshot.push({
        path: file.path,
        content,
        mimeType: file.mimeType,
        isEntry: file.isEntry,
      });
    }

  } finally {
    await Promise.all(pending.values());
  }

  if (forPack && missed > SOURCE_PACK_MAX_MISSES) {
    // Only the next load is slower without it.
    await blobStore.writePack?.(revision, forPack).catch(() => undefined);
  }
  // On `"verify"` (e.g., rollback), fail closed if any historical external
  // asset blob is missing, resized, or corrupted in R2.
  if (
    binaries === "verify" &&
    manifest.externalAssets &&
    manifest.externalAssets.length > 0
  ) {
    const verifiedDigests = new Set<string>();
    for (const asset of manifest.externalAssets) {
      if (verifiedDigests.has(asset.digest)) continue;
      const bytes = await blobStore.getImmutable(asset.digest);
      if (!bytes) {
        throw new Error(
          `EXTERNAL_ASSET_INTEGRITY_FAILED: Immutable external asset blob "${asset.digest}" is missing.`,
        );
      }
      if (
        bytes.byteLength !== asset.sizeBytes ||
        calculateThemeSourceSha256(bytes) !== asset.digest
      ) {
        throw new Error(
          `EXTERNAL_ASSET_INTEGRITY_FAILED: Immutable external asset blob "${asset.digest}" failed size or SHA-256 verification.`,
        );
      }
      verifiedDigests.add(asset.digest);
    }
  }
  return { ...revision, snapshot };
}

/**
 * Exact UTF-8 byte length without allocating an encoded `Uint8Array`.
 */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < text.length &&
      text.charCodeAt(index + 1) >= 0xdc00 &&
      text.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * For the editor's unpublished-change indicator only. Binary comparisons
 * use the recorded digest. Reuse current text only when it hashes to the
 * published bytes. Fetch the original for changed or deleted text, so undo
 * and unsaved edits still compare against the published document.
 */
async function publishedComparison(
  revision: StorefrontThemeRevisionDTO,
  manifest: ThemeSourceRevisionManifest,
  blobStore: ThemeSourceBlobStore,
  current: ReadonlyMap<string, string>,
  omitMatchingContent: true,
  currentBlobDigests?: ReadonlyMap<string, string>,
): Promise<StorefrontThemeListedPublishedRevisionDTO>;
async function publishedComparison(
  revision: StorefrontThemeRevisionDTO,
  manifest: ThemeSourceRevisionManifest,
  blobStore: ThemeSourceBlobStore,
  current: ReadonlyMap<string, string>,
  omitMatchingContent?: false,
  currentBlobDigests?: ReadonlyMap<string, string>,
): Promise<StorefrontThemeRevisionDTO>;
async function publishedComparison(
  revision: StorefrontThemeRevisionDTO,
  manifest: ThemeSourceRevisionManifest,
  blobStore: ThemeSourceBlobStore,
  current: ReadonlyMap<string, string>,
  omitMatchingContent = false,
  currentBlobDigests?: ReadonlyMap<string, string>,
): Promise<StorefrontThemeRevisionDTO | StorefrontThemeListedPublishedRevisionDTO> {
  validateManifest(manifest);
  const files = new Map<string, ThemeListedPublishedRevisionFile>();
  const missing: typeof manifest.files[number][] = [];
  for (const file of manifest.files) {
    const { path, mimeType, isEntry, digest, sizeBytes } = file;
    if (file.encoding === "binary") {
      files.set(path, { path, mimeType, isEntry, encoding: "binary", blobDigest: digest, sizeBytes });
      continue;
    }
    if (file.encoding === "utf8-blob") {
      const currentDigest = currentBlobDigests?.get(path);
      if (currentDigest !== undefined && currentDigest === digest) {
        files.set(
          path,
          omitMatchingContent
            ? { path, mimeType, isEntry, encoding: "same-as-workspace" }
            : { path, mimeType, isEntry, encoding: "utf8-blob", blobDigest: digest, sizeBytes },
        );
      } else {
        files.set(path, { path, mimeType, isEntry, encoding: "utf8-blob", blobDigest: digest, sizeBytes });
      }
      continue;
    }
    const content = current.get(path);
    if (
      content !== undefined &&
      utf8ByteLength(content) === sizeBytes &&
      calculateThemeSourceSha256(content) === digest
    ) {
      files.set(
        path,
        omitMatchingContent
          ? { path, mimeType, isEntry, encoding: "same-as-workspace" }
          : { path, mimeType, isEntry, content },
      );
    } else {
      missing.push(file);
    }
  }
  if (missing.length) {
    const original = await materializeR2SourceRevision(
      { ...revision, sourceManifest: { ...manifest, files: missing } },
      blobStore,
    );
    for (const file of original.snapshot) files.set(file.path, file);
  }
  return { ...revision, snapshot: manifest.files.map(({ path }) => files.get(path)!) };
}

export type D1ThemeRevisionStoreOptions = {
  blobStore?: ThemeSourceBlobStore;
};

/**
 * Current D1-backed implementation of immutable theme revisions.
 *
 * `materializeRevision` is the storage seam used by the build pipeline. New
 * revisions reconstruct their source from R2 blobs, while revisions without a
 * manifest use the explicit legacy D1 snapshot compatibility path.
 */
export function createD1ThemeRevisionStore(
  options: D1ThemeRevisionStoreOptions = {},
): ThemeRevisionStore {
  const blobStore = options.blobStore;

  async function getLatestPublishedRevision(
    storefrontId: string,
    themeId: string,
    options: {
      compareWith: ReadonlyMap<string, string>;
      compareBlobDigests?: ReadonlyMap<string, string>;
      omitMatchingContent: true;
    },
  ): Promise<StorefrontThemeListedPublishedRevisionDTO | null>;
  async function getLatestPublishedRevision(
    storefrontId: string,
    themeId: string,
    options?: {
      compareWith: ReadonlyMap<string, string>;
      compareBlobDigests?: ReadonlyMap<string, string>;
      omitMatchingContent?: false;
    },
  ): Promise<StorefrontThemeRevisionDTO | null>;
  async function getLatestPublishedRevision(
    storefrontId: string,
    themeId: string,
    options?: {
      compareWith: ReadonlyMap<string, string>;
      compareBlobDigests?: ReadonlyMap<string, string>;
      omitMatchingContent?: boolean;
    },
  ): Promise<
    StorefrontThemeRevisionDTO | StorefrontThemeListedPublishedRevisionDTO | null
  > {
    const revision = await storefrontThemeFileDal.getLatestPublishedRevision(
      storefrontId,
      themeId,
    );
    if (!revision?.sourceManifest) return revision;
    if (!blobStore) {
      throw new Error(
        "R2_BUCKET_UNAVAILABLE: This source revision references immutable R2 blobs, but the source blob storage binding is not configured.",
      );
    }
    if (options) {
      return options.omitMatchingContent
        ? publishedComparison(
            revision,
            revision.sourceManifest,
            blobStore,
            options.compareWith,
            true,
            options.compareBlobDigests,
          )
        : publishedComparison(
            revision,
            revision.sourceManifest,
            blobStore,
            options.compareWith,
            false,
            options.compareBlobDigests,
          );
    }
    return materializeR2SourceRevision(revision, blobStore);
  }

  return {
    async createRevision(storefrontId, themeId, createOptions) {
      if (!blobStore) {
        throw new Error(
          "R2_BUCKET_UNAVAILABLE: New Theme source revisions require immutable R2 source blob storage.",
        );
      }
      const files = await d1ThemeSourceStore.getWorkspaceSnapshot(
        storefrontId,
        themeId,
      );
      if (files.length === 0) {
        throw new Error(
          "EMPTY_THEME_WORKSPACE: Initialize starter theme files before creating a source revision.",
        );
      }
      const latestMeta = await latestSourceMetadata(storefrontId, themeId);
      const setsExternalAssets = Object.prototype.hasOwnProperty.call(
        createOptions,
        "externalAssets",
      );
      const sourceManifest = await persistThemeSourceRevisionBlobs(
        files,
        blobStore,
        {
          knownDigests: latestMeta.knownDigests,
          externalAssets: setsExternalAssets
            ? createOptions.externalAssets
            : latestMeta.externalAssets,
        },
      );
      const sourceIndex = deriveThemeSourceIndex({
        files: files.filter((file) => !isBlobBackedThemeFile(file)),
        scope: "revision",
        sourceManifest,
      });
      return storefrontThemeFileDal.createRevision(storefrontId, themeId, {
        ...createOptions,
        sourceManifest,
        sourceIndex,
        inheritExternalAssets: !setsExternalAssets,
      });
    },
    getRevision: (...args) => storefrontThemeBuildDal.getRevision(...args),
    async materializeRevision(storefrontId, themeId, revisionId, needed) {
      const revision = await storefrontThemeBuildDal.getRevision(
        storefrontId,
        themeId,
        revisionId,
      );
      if (!revision) {
        throw new Error(
          `SOURCE_REVISION_NOT_FOUND: Immutable source revision "${revisionId}" was not found for storefront "${storefrontId}" and theme "${themeId}".`,
        );
      }
      if (!revision.sourceManifest) {
        // Explicit compatibility path for revisions created before R2 source
        // blobs were introduced. Never read mutable workspace files here.
        return needed
          ? {
              ...revision,
              snapshot: revision.snapshot.filter((file) => needed(file.path)),
            }
          : revision;
      }
      if (!blobStore) {
        throw new Error(
          "R2_BUCKET_UNAVAILABLE: This source revision references immutable R2 blobs, but the source blob storage binding is not configured.",
        );
      }
      return materializeR2SourceRevision(
        revision,
        blobStore,
        "reference",
        needed,
      );
    },
    async readRevisionTextFile(storefrontId, themeId, revisionId, path) {
      const revision = await storefrontThemeBuildDal.getRevision(
        storefrontId,
        themeId,
        revisionId,
      );
      if (!revision) {
        throw new Error(
          `SOURCE_REVISION_NOT_FOUND: Immutable source revision "${revisionId}" was not found for storefront "${storefrontId}" and theme "${themeId}".`,
        );
      }
      if (!revision.sourceManifest) {
        // The legacy snapshot holds the files themselves.
        const file = revision.snapshot.find(
          (candidate) => candidate.path === path,
        );
        return file &&
          file.encoding !== "binary" &&
          file.encoding !== "utf8-blob" &&
          typeof file.content === "string"
          ? file.content
          : null;
      }
      // The whole manifest, as materialising the revision checks it: one
      // that names a path twice does not say which blob the file is.
      validateManifest(revision.sourceManifest);
      const named = revision.sourceManifest.files.find(
        (candidate) => candidate.path === path,
      );
      if (!named || named.encoding === "binary") return null;
      if (!blobStore) {
        throw new Error(
          "R2_BUCKET_UNAVAILABLE: This source revision references immutable R2 blobs, but the source blob storage binding is not configured.",
        );
      }
      // Checked as `materializeR2SourceRevision` checks every file.
      const bytes = await blobStore.getImmutable(named.digest);
      if (!bytes) {
        throw new Error(
          `SOURCE_BLOB_NOT_FOUND: Immutable source blob "${named.digest}" for "${named.path}" is missing.`,
        );
      }
      if (bytes.byteLength !== named.sizeBytes) {
        throw new Error(
          `SOURCE_BLOB_SIZE_MISMATCH: Immutable source blob "${named.digest}" for "${named.path}" has size ${bytes.byteLength}, expected ${named.sizeBytes}.`,
        );
      }
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new Error(
          `SOURCE_BLOB_NOT_TEXT: Immutable Theme source blob "${named.digest}" for "${named.path}" is not valid UTF-8 text.`,
        );
      }
    },
    listRevisions: (...args) => storefrontThemeFileDal.listRevisions(...args),
    async materializeRevisionByNumber(storefrontId, themeId, revisionNumber) {
      const target = await storefrontThemeFileDal.findRevisionByNumber(
        storefrontId,
        themeId,
        revisionNumber,
      );
      if (!target) {
        throw new Error(`Revision #${revisionNumber} not found`);
      }
      if (target.sourceManifest && !blobStore) {
        throw new Error(
          "R2_BUCKET_UNAVAILABLE: This source revision references immutable R2 blobs, but the source blob storage binding is not configured.",
        );
      }
      return target.sourceManifest
        ? await materializeR2SourceRevision(target, blobStore!)
        : target;
    },
    async planRouteDocumentRollback(storefrontId, themeId, revision) {
      if (
        !(await storefrontThemeFileDal.verifyOwnership(storefrontId, themeId))
      ) {
        throw new Error("Theme not found or does not belong to storefront");
      }
      return storefrontThemeFileDal.planRouteDocumentRollback(
        storefrontId,
        themeId,
        revision,
      );
    },
    async rollbackToRevision(
      storefrontId,
      themeId,
      revisionNumber,
      rollbackOptions,
    ) {
      // Read through the same call the preview uses, so what an author agreed
      // to and what is applied cannot describe two different revisions.
      const target = await this.materializeRevisionByNumber(
        storefrontId,
        themeId,
        revisionNumber,
      );
      return storefrontThemeFileDal.rollbackToRevision(
        storefrontId,
        themeId,
        revisionNumber,
        {
          ...rollbackOptions,
          sourceManifest: target.sourceManifest ?? undefined,
          sourceSnapshot: target.snapshot,
          sourceIndex: deriveThemeSourceIndex({
            files: target.snapshot.filter((file) => !isBlobBackedThemeFile(file)),
            scope: "workspace",
            sourceGeneration: rollbackOptions.expectedSourceGeneration + 1,
            sourceManifest: target.sourceManifest,
          }),
        },
      );
    },
    /**
     * Reads the published revision with its file contents actually present.
     *
     * A revision written against R2 stores `snapshot` as `[]` and keeps the
     * files behind `source_manifest`, so returning the row as-is hands back a
     * revision that looks like a theme with no files. The editor compares the
     * working tree against that to decide whether anything is unpublished, and
     * against an empty snapshot every file reads as newly added — which left
     * Publish enabled on a store where nothing had changed.
     */
    getLatestPublishedRevision,
  };
}

export const d1ThemeRevisionStore = createD1ThemeRevisionStore({
  blobStore: runtimeThemeSourceBlobStore,
});
