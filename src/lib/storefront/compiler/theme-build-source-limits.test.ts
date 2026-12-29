import { expect, it } from "vitest";

import {
  IMPORT_INLINE_TOTAL_TEXT_JSON_BYTES,
  MAX_IMPORT_INLINE_TEXT_FILES,
} from "../source-import";
import { LocalViteThemeBuildRunner } from "./local-vite-theme-build-runner";
import { THEME_BUILD_MAX_INLINE_SOURCE_BYTES } from "./sandbox-vite-theme-build-runner.types";

it("builds take all the inline text an import keeps", () => {
  // JSON text is never shorter than the text itself.
  expect(THEME_BUILD_MAX_INLINE_SOURCE_BYTES).toBeGreaterThan(
    IMPORT_INLINE_TOTAL_TEXT_JSON_BYTES,
  );
  const { maxSourceFiles, maxSourceSizeBytes } =
    new LocalViteThemeBuildRunner() as unknown as {
      maxSourceFiles: number;
      maxSourceSizeBytes: number;
    };
  expect(maxSourceSizeBytes).toBe(THEME_BUILD_MAX_INLINE_SOURCE_BYTES);
  expect(maxSourceFiles).toBeGreaterThan(MAX_IMPORT_INLINE_TEXT_FILES);
});
