import { z } from "zod";
import { listThemeFilesInputSchema } from "@/lib/validations/storefront-theme-file";
import {
  SourceImportRefusal,
  classify,
  refuseLegacyManifestReplace,
  utf8EncodedByteLength,
  validateImport,
} from "../source-import";
import type {
  ThemeSourceStore,
  SaveThemeSourceFilesBatchItem,
} from "../storage/theme-storage.types";
import type { ThemeBinaryCommitRequest } from "../storage/theme-binary-commit";
import type { ThemeTextBlobCommitRequest } from "../storage/theme-text-blob-commit";
import { isBinaryThemeFile } from "../dto/storefront-theme-file.dto";
import { THEME_SYNC_LIMITS } from "../local-dev/theme-sync/sync-protocol";
import { formatImportSessionRevisionMessage } from "../storage/theme-source-import-staging";

const sessionIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

export const importSchema = listThemeFilesInputSchema.extend({
  expectedSourceGeneration: z.number().int().nonnegative(),
  sessionId: sessionIdSchema.optional(),
  files: z.array(
    z.union([
      z.object({ path: z.string(), content: z.string() }),
      z.object({
        path: z.string(),
        digest: z.string().regex(/^[0-9a-f]{64}$/),
        encoding: z.literal("utf8-blob"),
      }),
      z.object({
        path: z.string(),
        digest: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    ]),
  ),
});

export async function commitImport(
  store: Pick<
    ThemeSourceStore,
    "getWorkspaceSnapshotWithGeneration" | "saveFilesBatch"
  >,
  input: z.infer<typeof importSchema>,
  createdBy: string,
) {
  const { storefrontId, themeId, files, expectedSourceGeneration, sessionId } =
    input;
  const hasTextBlobs = files.some(
    (f) => "encoding" in f && f.encoding === "utf8-blob",
  );
  let inlineJsonBytes = 0;
  validateImport(
    files.map((f) => {
      const isUtf8Blob = "encoding" in f && f.encoding === "utf8-blob";
      const isInlineText = "content" in f;
      const isText = isInlineText || isUtf8Blob;
      if (classify(f.path) !== (isText ? "text" : "binary"))
        throw new SourceImportRefusal("Invalid file path or type: " + f.path);
      if (isInlineText) {
        if (
          f.content.includes("\0") ||
          new TextDecoder("utf-8", { ignoreBOM: true }).decode(
            new TextEncoder().encode(f.content),
          ) !== f.content
        ) {
          throw new SourceImportRefusal(
            "A UTF-8 text file is required: " + f.path,
          );
        }
        inlineJsonBytes +=
          utf8EncodedByteLength(JSON.stringify({ path: f.path, content: f.content })) + 1;
        return {
          path: f.path,
          size: utf8EncodedByteLength(f.content),
        };
      }
      return { path: f.path, size: 0 };
    }),
    hasTextBlobs ? { mode: "large-site" } : undefined,
  );
  if (hasTextBlobs && inlineJsonBytes > THEME_SYNC_LIMITS.maxSaveBodyBytes) {
    throw new SourceImportRefusal(
      `Inline text payload exceeds the ${THEME_SYNC_LIMITS.maxSaveBodyBytes} byte limit (${inlineJsonBytes} bytes); move more data files to utf8-blob.`,
    );
  }
  const snapshot = await store.getWorkspaceSnapshotWithGeneration(
    storefrontId,
    themeId,
  );
  if (!snapshot || snapshot.sourceGeneration !== expectedSourceGeneration)
    throw new SourceImportRefusal(
      "The workspace changed. Check again: " + files[0]!.path,
    );
  refuseLegacyManifestReplace(snapshot.entries.map((e) => e.path));
  const remaining = new Map(snapshot.entries.map((e) => [e.path, e]));
  const writes: SaveThemeSourceFilesBatchItem[] = [];
  const binaryFiles: ThemeBinaryCommitRequest[] = [];
  const textBlobs: ThemeTextBlobCommitRequest[] = [];
  for (const file of files) {
    const previous = remaining.get(file.path);
    remaining.delete(file.path);
    const isUtf8Blob = "encoding" in file && file.encoding === "utf8-blob";
    const isBinary = "digest" in file && !isUtf8Blob;
    if (previous && isBinaryThemeFile(previous) !== isBinary)
      throw new SourceImportRefusal(
        "The file type differs from the existing file: " + file.path,
      );
    const guard = previous
      ? { expectedFileId: previous.id, expectedVersion: previous.version }
      : { expectMissing: true };
    if ("content" in file) writes.push({ ...file, ...guard });
    else if (isUtf8Blob) textBlobs.push({ path: file.path, digest: file.digest, ...guard });
    else binaryFiles.push({ path: file.path, digest: file.digest, ...guard });
  }
  const deletions = [...remaining.values()].map((e) => ({
    path: e.path,
    expectedFileId: e.id,
    expectedVersion: e.version,
  }));
  const result = await store.saveFilesBatch(storefrontId, themeId, writes, {
    binaryFiles,
    ...(textBlobs.length > 0 ? { textBlobs } : {}),
    deletions,
    expectedSourceGeneration,
    createdBy,
    createRevision: true,
    revisionMessage: sessionId
      ? formatImportSessionRevisionMessage(sessionId, "Import site source")
      : "Import site source",
    workspaceSnapshot: snapshot.entries,
    sourceImport: true,
  });
  return result.sourceGeneration;
}

export const stagedImportCommitSchema = listThemeFilesInputSchema.extend({
  expectedSourceGeneration: z.number().int().nonnegative(),
  sessionId: sessionIdSchema,
  batchIds: z.array(z.string().regex(/^[a-z0-9_-]{1,32}$/)).min(1).max(200),
  batchDigests: z
    .record(
      z.string().regex(/^[a-z0-9_-]{1,32}$/),
      z.string().regex(/^[a-f0-9]{64}$/),
    )
    .optional(),
});

export const importSessionStatusSchema = listThemeFilesInputSchema.extend({
  expectedSourceGeneration: z.number().int().nonnegative(),
  sessionId: sessionIdSchema,
});

export async function commitStagedImport(
  store: Required<Pick<ThemeSourceStore, "commitStagedImportSession">>,
  input: z.infer<typeof stagedImportCommitSchema>,
  createdBy: string,
) {
  return store.commitStagedImportSession({
    storefrontId: input.storefrontId,
    themeId: input.themeId,
    sessionId: input.sessionId,
    batchIds: input.batchIds,
    batchDigests: input.batchDigests,
    expectedSourceGeneration: input.expectedSourceGeneration,
    createdBy,
    revisionMessage: "Import site source",
  });
}
