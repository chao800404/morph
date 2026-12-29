import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withIsolatedExternalAssetProbeWorkspace } from "./external-asset-probe-isolation";

const tmpDirs: string[] = [];
afterEach(async () => {
  while (tmpDirs.length > 0) {
    await fs.rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("withIsolatedExternalAssetProbeWorkspace", () => {
  it("isolates node_modules/.astro and cleans up even when a probe fails", async () => {
    const srcNm = await fs.mkdtemp(path.join(os.tmpdir(), "morph-src-nm-"));
    tmpDirs.push(srcNm);
    await fs.mkdir(path.join(srcNm, "pkg-a"), { recursive: true });
    await fs.writeFile(path.join(srcNm, "pkg-a/index.js"), "export {};", "utf8");
    await fs.mkdir(path.join(srcNm, ".astro"), { recursive: true });
    await fs.writeFile(
      path.join(srcNm, ".astro/existing.json"),
      '{"clean":true}',
      "utf8",
    );

    let capturedWorkspace = "";
    await expect(
      withIsolatedExternalAssetProbeWorkspace({
        sourceNodeModulesDir: srcNm,
        run: async (ctx) => {
          capturedWorkspace = ctx.workspaceDir;
          // Symlinked package is readable
          await fs.access(path.join(ctx.nodeModulesDir, "pkg-a/index.js"));
          // Writing poisoned font cache stays strictly isolated
          const poisoned = path.join(
            ctx.astroCacheDir,
            "fonts/fontsource/Inter-data.json",
          );
          await fs.mkdir(path.dirname(poisoned), { recursive: true });
          await fs.writeFile(poisoned, '{"data":[]}', "utf8");
          await ctx.clearFontCache();
          await expect(fs.access(poisoned)).rejects.toThrow();
          await fs.mkdir(path.dirname(poisoned), { recursive: true });
          await fs.writeFile(poisoned, '{"data":[]}', "utf8");
          throw new Error("PROBE_ABORTED");
        },
      }),
    ).rejects.toThrow("PROBE_ABORTED");

    // Source .astro is untouched and temp workspace is deleted
    expect(
      await fs.readFile(path.join(srcNm, ".astro/existing.json"), "utf8"),
    ).toBe('{"clean":true}');
    await expect(fs.access(path.join(srcNm, ".astro/fonts"))).rejects.toThrow();
    await expect(fs.access(capturedWorkspace)).rejects.toThrow();
  });
});
