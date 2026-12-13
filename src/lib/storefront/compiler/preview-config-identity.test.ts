import { describe, expect, it } from "vitest";

import {
  PREVIEW_CONFIG_PATHS,
  PREVIEW_CONFIG_RETIRED,
  previewConfigAdmits,
  previewConfigIdentity,
  previewConfigStaleMessage,
} from "./preview-config-identity";
import { isThemePreviewRestartPath } from "./theme-start-toolchain";

const PAGE = { path: "src/routes/index.tsx", content: "export {}" };
const VITE = { path: "vite.config.ts", content: "export default {}" };
const WRANGLER = { path: "wrangler.toml", content: "name = \"x\"" };

describe("a Live Preview's config identity (Codex A-1 review P1)", () => {
  it("is the same for a Theme with no config whatever the native switch says", async () => {
    expect(await previewConfigIdentity([PAGE], false)).toBe("managed:none");
    expect(await previewConfigIdentity([PAGE], true)).toBe("managed:none");
  });

  it("reads only the restart files, by path and bytes", async () => {
    const base = await previewConfigIdentity([PAGE, VITE], true);
    expect(base).toMatch(/^native:[0-9a-f]{64}$/);
    // Theme source is not configuration.
    expect(
      await previewConfigIdentity([{ ...PAGE, content: "changed" }, VITE], true),
    ).toBe(base);
    // Order does not matter; a changed byte does.
    expect(await previewConfigIdentity([VITE, PAGE], true)).toBe(base);
    expect(
      await previewConfigIdentity([PAGE, { ...VITE, content: "export default { }" }], true),
    ).not.toBe(base);
    // A binary reference carries no content and is not configuration.
    expect(
      await previewConfigIdentity([PAGE, VITE, { path: "wrangler.toml" }], true),
    ).toBe(base);
  });

  it("changes with the native switch only for a Theme with its own config", async () => {
    const on = await previewConfigIdentity([VITE], true);
    const off = await previewConfigIdentity([VITE], false);
    expect(off).toMatch(/^refused:/);
    expect(off).not.toBe(on);
    const managed = await previewConfigIdentity([WRANGLER], true);
    expect(managed).toMatch(/^managed:/);
    expect(await previewConfigIdentity([WRANGLER], false)).toBe(managed);
  });

  it("judges every sync that names one, and the retired identity admits none", () => {
    expect(previewConfigAdmits("native:a", "native:a")).toBe(true);
    expect(previewConfigAdmits("native:a", "native:b")).toBe(false);
    expect(previewConfigAdmits(PREVIEW_CONFIG_RETIRED, "managed:none")).toBe(false);
    // An instance recorded with none (a start that forgot its identity) is
    // stale, so the omission fails loudly instead of disabling the check.
    expect(previewConfigAdmits(null, "native:a")).toBe(false);
    expect(previewConfigAdmits(undefined, "managed:none")).toBe(false);
    // A sync naming none is still not judged.
    expect(previewConfigAdmits("native:a", undefined)).toBe(true);
    expect(previewConfigAdmits(null, null)).toBe(true);
    expect(previewConfigStaleMessage()).toMatch(/^PREVIEW_CONFIG_STALE: /);
  });

  it("lists every restart file a content sync must read", () => {
    for (const path of PREVIEW_CONFIG_PATHS) {
      expect(isThemePreviewRestartPath(path), path).toBe(true);
    }
    for (const path of ["vite.config.cts", "src/vite.config.ts", "wrangler.yaml"]) {
      if (isThemePreviewRestartPath(path)) {
        expect(PREVIEW_CONFIG_PATHS, path).toContain(path);
      }
    }
  });
});
