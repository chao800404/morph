import type {
  ThemeBinaryCommitBody,
  ThemeBinaryCommitResponse,
  ThemeBinaryMissingResponse,
  ThemeBinaryStagedResponse,
} from "@/lib/storefront/theme-binary-bulk-protocol";
import type { ThemeSourceStore } from "@/lib/storefront/storage/theme-storage.types";

/**
 * The two steps of a bulk upload of `public/` binary files, without any
 * authorization: whoever calls has authorized the request already (the admin
 * session in `theme-binary-upload.ts`, the sync capability in
 * `theme-sync-api.ts`). Kept apart from both so neither drags the other's
 * dependencies along.
 */

/** A bulk step's answer, before it is a response. */
export type ThemeBinaryBulkResult<T> =
  | Readonly<{ ok: true; data: T }>
  | Readonly<{ ok: false; status: number; error: string; message: string }>;

const bulkRefusal = (
  status: number,
  error: string,
  message: string,
): ThemeBinaryBulkResult<never> => ({ ok: false, status, error, message });

/** Stages one file's bytes (`ThemeSourceStore.stageBinaryFile`). */
export async function stageThemeBinary(
  deps: Pick<ThemeSourceStore, "stageBinaryFile">,
  file: {
    path: string;
    bytes: Uint8Array;
    sourceImport?: boolean;
    skipExistenceCheck?: boolean;
  },
): Promise<ThemeBinaryBulkResult<ThemeBinaryStagedResponse>> {
  try {
    return { ok: true, data: await deps.stageBinaryFile(file) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("THEME_PUBLIC_FILE_REFUSED")) {
      return bulkRefusal(422, "THEME_PUBLIC_FILE_REFUSED", message);
    }
    console.error("Theme binary staging failed:", error);
    return bulkRefusal(500, "SAVE_FAILED", "Failed to stage the file.");
  }
}

/** Stages one large UTF-8 text file's bytes (`ThemeSourceStore.stageTextBlobFile`). */
export async function stageThemeTextBlob(
  deps: Required<Pick<ThemeSourceStore, "stageTextBlobFile">>,
  file: { path: string; bytes: Uint8Array; skipExistenceCheck?: boolean },
): Promise<ThemeBinaryBulkResult<ThemeBinaryStagedResponse>> {
  try {
    return { ok: true, data: await deps.stageTextBlobFile(file) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("THEME_TEXT_BLOB_REFUSED")) {
      return bulkRefusal(422, "THEME_TEXT_BLOB_REFUSED", message);
    }
    console.error("Theme text blob staging failed:", error);
    return bulkRefusal(500, "SAVE_FAILED", "Failed to stage the text file.");
  }
}

/** Which digests still need their bytes uploaded. */
export async function findMissingThemeBinaries(
  deps: Pick<ThemeSourceStore, "missingBinaryDigests">,
  digests: readonly string[],
): Promise<ThemeBinaryBulkResult<ThemeBinaryMissingResponse>> {
  try {
    return { ok: true, data: { missing: await deps.missingBinaryDigests(digests) } };
  } catch (error) {
    console.error("Theme binary lookup failed:", error);
    return bulkRefusal(500, "SAVE_FAILED", "Failed to look the files up.");
  }
}

/**
 * Commits staged files as one write (`saveFilesBatch` with `binaryFiles`):
 * the generation and every file's precondition are checked together, and a
 * refusal of any of them changes nothing.
 */
export async function commitThemeBinaries(
  deps: Pick<ThemeSourceStore, "saveFilesBatch">,
  scope: Readonly<{
    storefrontId: string;
    themeId: string;
    createdBy?: string;
  }>,
  body: ThemeBinaryCommitBody,
): Promise<ThemeBinaryBulkResult<ThemeBinaryCommitResponse>> {
  try {
    const saved = await deps.saveFilesBatch(
      scope.storefrontId,
      scope.themeId,
      [],
      {
        expectedSourceGeneration: body.expectedSourceGeneration,
        binaryFiles: body.files.map((file) => ({
          path: file.path,
          digest: file.digest,
          ...(file.expectMissing
            ? { expectMissing: true }
            : {
                expectedFileId: file.expectedFileId,
                expectedVersion: file.expectedVersion,
              }),
        })),
        revisionMessage: `Upload ${body.files.length} public files`,
        createdBy: scope.createdBy,
      },
    );
    return {
      ok: true,
      data: {
        sourceGeneration:
          saved.sourceGeneration ?? body.expectedSourceGeneration,
        files: (saved.binaryFiles ?? []).map((file) => ({
          path: file.path,
          id: file.id,
          version: file.version,
        })),
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("CONFLICT_")) {
      return bulkRefusal(409, message.slice(0, message.indexOf(":")), message);
    }
    if (
      message.startsWith("THEME_PUBLIC_FILE_REFUSED") ||
      message.startsWith("BINARY_NOT_STAGED")
    ) {
      return bulkRefusal(
        422,
        message.slice(0, message.indexOf(":")),
        message,
      );
    }
    console.error("Theme binary commit failed:", error);
    return bulkRefusal(500, "SAVE_FAILED", "Failed to save the files.");
  }
}

