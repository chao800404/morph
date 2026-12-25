import { describe, expect, it } from "vitest";
import {
  buildCodeSaveWriteKey,
  canCoalesceInFlightCodeWrite,
  isAlreadyConfirmedCodeWrite,
  summarizeSaveAllResults,
} from "./code-save-coordinator";

describe("code-save-coordinator", () => {
  const baseKeyArgs = {
    storefrontId: "store-1",
    themeId: "theme-1",
    path: "src/components/Hero.tsx",
    serverExists: true,
    serverFileId: "file-hero",
    serverVersion: 3,
    sourceGeneration: 10,
    content: "export const Hero = () => null;",
  } as const;

  describe("buildCodeSaveWriteKey", () => {
    it("changes whenever any identity, version, generation, or content field changes", () => {
      const base = buildCodeSaveWriteKey(baseKeyArgs);
      expect(
        buildCodeSaveWriteKey({ ...baseKeyArgs, storefrontId: "store-2" }),
      ).not.toBe(base);
      expect(
        buildCodeSaveWriteKey({ ...baseKeyArgs, themeId: "theme-2" }),
      ).not.toBe(base);
      expect(
        buildCodeSaveWriteKey({ ...baseKeyArgs, path: "src/Other.tsx" }),
      ).not.toBe(base);
      expect(
        buildCodeSaveWriteKey({
          ...baseKeyArgs,
          serverExists: false,
          serverFileId: null,
          serverVersion: null,
        }),
      ).not.toBe(base);
      expect(
        buildCodeSaveWriteKey({ ...baseKeyArgs, serverFileId: "file-hero-2" }),
      ).not.toBe(base);
      expect(
        buildCodeSaveWriteKey({ ...baseKeyArgs, serverVersion: 4 }),
      ).not.toBe(base);
      expect(
        buildCodeSaveWriteKey({ ...baseKeyArgs, sourceGeneration: 11 }),
      ).not.toBe(base);
      expect(
        buildCodeSaveWriteKey({
          ...baseKeyArgs,
          content: "export const Hero = () => <div />;",
        }),
      ).not.toBe(base);
    });

    it("produces the exact same key for identical scope, version, generation, and content", () => {
      expect(buildCodeSaveWriteKey(baseKeyArgs)).toBe(
        buildCodeSaveWriteKey({ ...baseKeyArgs }),
      );
    });

    it("distinguishes nullish boundaries so field values cannot collide", () => {
      const first = buildCodeSaveWriteKey({
        ...baseKeyArgs,
        path: "a:b",
        content: "c",
      });
      const second = buildCodeSaveWriteKey({
        ...baseKeyArgs,
        path: "a",
        content: "b:c",
      });
      expect(first).not.toBe(second);
    });
  });

  describe("isAlreadyConfirmedCodeWrite", () => {
    const confirmedInput = {
      content: "export const x = 1;",
      draftDirty: false,
      hasExternalConflict: false,
      hasUnconfirmedSave: false,
      fileState: {
        path: "src/a.tsx",
        serverExists: true as const,
        serverFileId: "file-a",
        serverVersion: 2,
        serverContent: "export const x = 1;",
        localContent: "export const x = 1;",
        dirty: false,
        saveState: "clean" as const,
      },
    };

    it("returns true only when server positively holds the exact content cleanly", () => {
      expect(isAlreadyConfirmedCodeWrite(confirmedInput)).toBe(true);
    });

    it("returns false for B->A revert where server holds different content", () => {
      expect(
        isAlreadyConfirmedCodeWrite({
          ...confirmedInput,
          content: "export const x = 0;",
          draftDirty: true,
        }),
      ).toBe(false);
      expect(
        isAlreadyConfirmedCodeWrite({
          ...confirmedInput,
          fileState: {
            ...confirmedInput.fileState,
            serverContent: "export const x = 2;",
          },
        }),
      ).toBe(false);
    });

    it("returns false when fileState is missing, unsaved, new, errored, conflicted, held, or unconfirmed", () => {
      expect(
        isAlreadyConfirmedCodeWrite({ ...confirmedInput, fileState: undefined }),
      ).toBe(false);
      expect(
        isAlreadyConfirmedCodeWrite({ ...confirmedInput, draftDirty: true }),
      ).toBe(false);
      expect(
        isAlreadyConfirmedCodeWrite({
          ...confirmedInput,
          hasExternalConflict: true,
        }),
      ).toBe(false);
      expect(
        isAlreadyConfirmedCodeWrite({
          ...confirmedInput,
          hasUnconfirmedSave: true,
        }),
      ).toBe(false);
      expect(
        isAlreadyConfirmedCodeWrite({
          ...confirmedInput,
          fileState: {
            ...confirmedInput.fileState,
            serverExists: false,
            serverFileId: null,
            serverVersion: null,
          },
        }),
      ).toBe(false);
      expect(
        isAlreadyConfirmedCodeWrite({
          ...confirmedInput,
          fileState: { ...confirmedInput.fileState, saveState: "error" },
        }),
      ).toBe(false);
      expect(
        isAlreadyConfirmedCodeWrite({
          ...confirmedInput,
          fileState: {
            ...confirmedInput.fileState,
            unconfirmedContent: "export const x = 1;",
          },
        }),
      ).toBe(false);
      expect(
        isAlreadyConfirmedCodeWrite({
          ...confirmedInput,
          fileState: { ...confirmedInput.fileState, sourceConflict: true },
        }),
      ).toBe(false);
      expect(
        isAlreadyConfirmedCodeWrite({
          ...confirmedInput,
          fileState: { ...confirmedInput.fileState, refusedEarlier: true },
        }),
      ).toBe(false);
      expect(
        isAlreadyConfirmedCodeWrite({
          ...confirmedInput,
          fileState: { ...confirmedInput.fileState, authPaused: true },
        }),
      ).toBe(false);
    });
  });

  describe("canCoalesceInFlightCodeWrite", () => {
    it("coalesces identical keys when confirmation does not need upgrading", () => {
      expect(
        canCoalesceInFlightCodeWrite({
          inFlightKey: "k1",
          requestedKey: "k1",
          inFlightConfirmed: true,
          requestedConfirmed: false,
        }),
      ).toBe(true);
      expect(
        canCoalesceInFlightCodeWrite({
          inFlightKey: "k1",
          requestedKey: "k1",
          inFlightConfirmed: true,
          requestedConfirmed: true,
        }),
      ).toBe(true);
      expect(
        canCoalesceInFlightCodeWrite({
          inFlightKey: "k1",
          requestedKey: "k1",
          inFlightConfirmed: false,
          requestedConfirmed: false,
        }),
      ).toBe(true);
    });

    it("refuses direct coalescing when key differs or explicit confirmation must wait", () => {
      expect(
        canCoalesceInFlightCodeWrite({
          inFlightKey: "k1",
          requestedKey: "k2",
          inFlightConfirmed: true,
          requestedConfirmed: true,
        }),
      ).toBe(false);
      expect(
        canCoalesceInFlightCodeWrite({
          inFlightKey: "k1",
          requestedKey: "k1",
          inFlightConfirmed: false,
          requestedConfirmed: true,
        }),
      ).toBe(false);
    });
  });

  describe("summarizeSaveAllResults", () => {
    it("reports full success only when every target saved cleanly with no skips or failures", () => {
      expect(
        summarizeSaveAllResults({
          savedPaths: ["src/a.tsx", "src/b.tsx"],
          skippedPaths: [],
          failedPaths: [],
          heldPaths: [],
          remainingDirtyCount: 0,
        }),
      ).toEqual({
        allSucceeded: true,
        severity: "success",
        message: "Saved 2 files.",
      });
    });

    it("reports partial outcomes honestly when any file failed, was skipped, or was held", () => {
      const partial = summarizeSaveAllResults({
        savedPaths: ["src/a.tsx"],
        skippedPaths: ["src/conflict.tsx"],
        failedPaths: ["src/fail.tsx"],
        heldPaths: ["src/paused.tsx"],
        remainingDirtyCount: 3,
      });
      expect(partial.allSucceeded).toBe(false);
      expect(partial.severity).toBe("error");
      expect(partial.message).toContain("1 saved");
      expect(partial.message).toContain("1 failed");
      expect(partial.message).toContain("1 skipped");
      expect(partial.message).toContain("1 held");
    });

    it("does not report success when remainingDirtyCount is still non-zero", () => {
      const result = summarizeSaveAllResults({
        savedPaths: ["src/a.tsx"],
        skippedPaths: [],
        failedPaths: [],
        heldPaths: [],
        remainingDirtyCount: 1,
      });
      expect(result.allSucceeded).toBe(false);
      expect(result.severity).toBe("warning");
    });
  });
});
