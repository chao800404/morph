import { expect, it, vi } from "vitest";
import {
  checkImportFramework,
  classify,
  planImport,
  validateImport,
} from "./source-import";
import { commitImport } from "./service/source-import";
import { THEME_PUBLIC_LIMITS } from "./theme-public-files";
const file = (path: string, bytes = new Uint8Array([65])) => ({
  path,
  read: async () => bytes,
});
it("strips one wrapper without unwrapping a forbidden directory", async () => {
  const skipped = [
    "node_modules/a",
    ".git/b",
    "dist/c",
    ".cloudflare/output/x",
    "src/a.svg",
    ".astro/d",
    ".wrangler/e",
    ".env.local",
    "src/.dev.vars.test",
    ".DS_Store",
    "__MACOSX/x",
    "../escape",
    "__entry.tsx",
  ];
  const plan = await planImport(
    [".npmrc", "src/a.ts", ...skipped].map((p) => file("網站 原始碼/" + p)),
  );
  expect(plan.files.map((f) => f.path)).toEqual([".npmrc", "src/a.ts"]);
  expect(plan.skipped).toHaveLength(skipped.length);
  expect(classify("src/.ENV.production")).toBeNull();
  await expect(planImport([file("dist/foo")])).rejects.toThrow();
});
it("refuses bad encoding and quotas with paths", async () => {
  await expect(
    planImport([file("bad.ts", new Uint8Array([255]))]),
  ).rejects.toThrow("bad.ts");
  expect(() =>
    validateImport([
      { path: "public/x.png", size: THEME_PUBLIC_LIMITS.maxFileBytes + 1 },
    ]),
  ).toThrow("public/x.png");
  expect(() =>
    validateImport(
      Array.from({ length: 5001 }, (_, i) => ({ path: i + ".ts", size: 1 })),
    ),
  ).toThrow("5000.ts");
});
it("rejects forged paths and stale bases before any write", async () => {
  const saveFilesBatch = vi.fn();
  const store = {
    saveFilesBatch,
    getWorkspaceSnapshotWithGeneration: async () => ({
      sourceGeneration: 2,
      entries: [],
    }),
  };
  for (const path of [
    ".env",
    "nested/.dev.vars.production",
    "../x",
    "safe.ts",
  ]) {
    await expect(
      commitImport(
        store,
        {
          storefrontId: "s",
          themeId: "t",
          expectedSourceGeneration: path === "safe.ts" ? 1 : 2,
          files: [{ path, content: "x" }],
        },
        "actor",
      ),
    ).rejects.toThrow(path);
  }
  expect(saveFilesBatch).not.toHaveBeenCalled();
});
it("preserves the recorded framework", () => {
  expect(() =>
    checkImportFramework(null, [{ path: "astro.config.mjs" }]),
  ).toThrow("Astro");
  expect(() =>
    checkImportFramework("astro", [{ path: "astro.config.ts" }]),
  ).not.toThrow();
});
