import type { ThemeWorkspaceFileState } from "@/lib/storefront/store/theme-workspace-store";
import { isThemePublicPath } from "@/lib/storefront/theme-public-files";

export type CodeSaveWriteKeyInput = {
  storefrontId: string;
  themeId: string;
  path: string;
  serverExists: boolean;
  serverFileId: string | null;
  serverVersion: number | null;
  sourceGeneration: number | null | undefined;
  content: string;
};

/**
 * Uniquely identifies a candidate Theme file write by workspace, file,
 * server basis (existence, id, version, accepted source generation), and
 * exact content bytes. Never keys by path or content alone.
 */
export function buildCodeSaveWriteKey(input: CodeSaveWriteKeyInput): string {
  return JSON.stringify([
    input.storefrontId,
    input.themeId,
    input.path,
    input.serverExists ? 1 : 0,
    input.serverFileId ?? null,
    input.serverVersion ?? null,
    input.sourceGeneration ?? null,
    input.content,
  ]);
}

export type AlreadyConfirmedCodeWriteInput = {
  content: string;
  draftDirty: boolean;
  hasExternalConflict: boolean;
  hasUnconfirmedSave: boolean;
  fileState: ThemeWorkspaceFileState | undefined;
};

/**
 * True only when the workspace has positive proof that the server already
 * holds this exact content cleanly with no pending draft, conflict, pause,
 * refusal, or unanswered save.
 *
 * Returns false on `B -> A` reverts (where `serverContent` is still `B`),
 * missing workspace entries, new unsaved files, errors, conflicts, and holds.
 */
export function isAlreadyConfirmedCodeWrite(
  input: AlreadyConfirmedCodeWriteInput,
): boolean {
  const { fileState } = input;
  if (!fileState) return false;
  if (!fileState.serverExists) return false;
  if (input.draftDirty) return false;
  if (input.hasExternalConflict) return false;
  if (input.hasUnconfirmedSave) return false;
  if (fileState.saveState !== "clean") return false;
  if (fileState.conflict) return false;
  if (fileState.sourceConflict) return false;
  if (fileState.refusedEarlier) return false;
  if (fileState.authPaused) return false;
  if (fileState.unconfirmedContent !== undefined) return false;
  return fileState.serverContent === input.content;
}

export type CoalesceInFlightCodeWriteInput = {
  inFlightKey: string;
  requestedKey: string;
  inFlightConfirmed: boolean;
  requestedConfirmed: boolean;
};

/**
 * Direct coalescing is allowed when an identical write is already in flight
 * and the new caller does not require upgrading confirmation from background
 * (`confirmed: false`) to explicit user confirmation (`confirmed: true`).
 *
 * Callers that DO require explicit confirmation await the in-flight write
 * first and only resend if it failed or remained unconfirmed.
 */
export function canCoalesceInFlightCodeWrite(
  input: CoalesceInFlightCodeWriteInput,
): boolean {
  if (input.inFlightKey !== input.requestedKey) return false;
  return input.inFlightConfirmed || !input.requestedConfirmed;
}

export type SaveAllSummaryInput = {
  savedPaths: readonly string[];
  skippedPaths: readonly string[];
  failedPaths: readonly string[];
  heldPaths: readonly string[];
  remainingDirtyCount: number;
};

export type SaveAllSummary = {
  allSucceeded: boolean;
  severity: "success" | "warning" | "error";
  message: string;
};

export function summarizeSaveAllResults(
  input: SaveAllSummaryInput,
): SaveAllSummary {
  const saved = input.savedPaths.length;
  const failed = input.failedPaths.length;
  const skipped = input.skippedPaths.length;
  const held = input.heldPaths.length;
  const hasIssue =
    failed > 0 || skipped > 0 || held > 0 || input.remainingDirtyCount > 0;

  if (!hasIssue) {
    return {
      allSucceeded: true,
      severity: "success",
      message: `Saved ${saved} file${saved === 1 ? "" : "s"}.`,
    };
  }

  const parts: string[] = [];
  if (saved > 0) parts.push(`${saved} saved`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (skipped > 0) parts.push(`${skipped} skipped`);
  if (held > 0) parts.push(`${held} held`);
  if (parts.length === 0 && input.remainingDirtyCount > 0) {
    parts.push(`${input.remainingDirtyCount} unsaved`);
  }

  return {
    allSucceeded: false,
    severity: failed > 0 ? "error" : "warning",
    message: `Save All incomplete: ${parts.join(", ")}.`,
  };
}

export function getFormatFileDisabledReason(input: {
  activeFilePath: string;
  activeFileIsGenerated: boolean;
  isFormattable: boolean;
  isSaving: boolean;
  monacoStatus: string;
}): string | null {
  if (!input.activeFilePath) return "No file is open.";
  if (input.activeFileIsGenerated) return "Generated files cannot be formatted.";
  if (isThemePublicPath(input.activeFilePath)) {
    return "Files under public/ are not formatted.";
  }
  if (!input.isFormattable) {
    return "This file type cannot be formatted.";
  }
  if (input.isSaving) return "Wait for the current save to finish.";
  if (input.monacoStatus !== "ready") return "Editor is still loading.";
  return null;
}
