import { z } from "zod";
import { listThemeFilesInputSchema } from "@/lib/validations/storefront-theme-file";
import {
  SourceImportRefusal,
  classify,
  refuseLegacyManifestReplace,
  validateImport,
} from "../source-import";
import type {
  ThemeSourceStore,
  SaveThemeSourceFilesBatchItem,
} from "../storage/theme-storage.types";
import type { ThemeBinaryCommitRequest } from "../storage/theme-binary-commit";
import { isBinaryThemeFile } from "../dto/storefront-theme-file.dto";

export const importSchema = listThemeFilesInputSchema.extend({
  expectedSourceGeneration: z.number().int().nonnegative(),
  files: z.array(
    z.union([
      z.object({ path: z.string(), content: z.string() }),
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
  const { storefrontId, themeId, files, expectedSourceGeneration } = input;
  validateImport(
    files.map((f) => {
      const text = "content" in f;
      if (classify(f.path) !== (text ? "text" : "binary"))
        throw new SourceImportRefusal("Invalid file path or type: " + f.path);
      if (
        text &&
        (f.content.includes("\0") ||
          new TextDecoder("utf-8", { ignoreBOM: true }).decode(
            new TextEncoder().encode(f.content),
          ) !== f.content)
      )
        throw new SourceImportRefusal(
          "A UTF-8 text file is required: " + f.path,
        );
      return {
        path: f.path,
        size: text ? new TextEncoder().encode(f.content).length : 0,
      };
    }),
  );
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
  for (const file of files) {
    const previous = remaining.get(file.path);
    remaining.delete(file.path);
    const binary = "digest" in file;
    if (previous && isBinaryThemeFile(previous) !== binary)
      throw new SourceImportRefusal(
        "The file type differs from the existing file: " + file.path,
      );
    const guard = previous
      ? { expectedFileId: previous.id, expectedVersion: previous.version }
      : { expectMissing: true };
    if ("content" in file) writes.push({ ...file, ...guard });
    else binaryFiles.push({ ...file, ...guard });
  }
  const deletions = [...remaining.values()].map((e) => ({
    path: e.path,
    expectedFileId: e.id,
    expectedVersion: e.version,
  }));
  const result = await store.saveFilesBatch(storefrontId, themeId, writes, {
    binaryFiles,
    deletions,
    expectedSourceGeneration,
    createdBy,
    createRevision: true,
    revisionMessage: "Import site source",
    workspaceSnapshot: snapshot.entries,
    sourceImport: true,
  });
  return result.sourceGeneration;
}
