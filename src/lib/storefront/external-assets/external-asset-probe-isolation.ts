import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Runs an external-asset demand probe inside a fully isolated disposable
 * workspace whose `node_modules/.astro`, `HOME`, and `XDG_CACHE_HOME` are
 * private temporary directories — NEVER mutating the read-only source
 * `node_modules/.astro` and NEVER allowing a caught probe failure (such as
 * `unifont` persisting `{"data":[]}`) to poison formal builds or Live Preview.
 *
 * Always deletes the temporary workspace in `finally`, regardless of success
 * or failure.
 */
export async function withIsolatedExternalAssetProbeWorkspace<T>(args: Readonly<{
  sourceNodeModulesDir: string;
  baseTempDir?: string;
  run: (ctx: Readonly<{
    workspaceDir: string;
    nodeModulesDir: string;
    astroCacheDir: string;
    homeDir: string;
    xdgCacheHome: string;
    clearFontCache: () => Promise<void>;
    env: Readonly<{
      HOME: string;
      XDG_CACHE_HOME: string;
      ASTRO_TELEMETRY_DISABLED: "1";
    }>;
  }>) => Promise<T>;
}>): Promise<T> {
  const root = await fs.mkdtemp(
    path.join(args.baseTempDir ?? os.tmpdir(), "morph-ext-probe-iso-"),
  );
  const workspaceDir = path.join(root, "site");
  const nodeModulesDir = path.join(workspaceDir, "node_modules");
  const astroCacheDir = path.join(nodeModulesDir, ".astro");
  const homeDir = path.join(root, "home");
  const xdgCacheHome = path.join(homeDir, ".cache");

  try {
    await fs.mkdir(nodeModulesDir, { recursive: true });
    await fs.mkdir(astroCacheDir, { recursive: true });
    await fs.mkdir(xdgCacheHome, { recursive: true });

    const entries = await fs.readdir(args.sourceNodeModulesDir);
    for (const name of entries) {
      if (name === ".astro") continue;
      await fs.symlink(
        path.join(args.sourceNodeModulesDir, name),
        path.join(nodeModulesDir, name),
      );
    }

    const clearFontCache = async () => {
      await fs.rm(path.join(astroCacheDir, "fonts"), {
        recursive: true,
        force: true,
      });
    };

    return await args.run({
      workspaceDir,
      nodeModulesDir,
      astroCacheDir,
      homeDir,
      xdgCacheHome,
      clearFontCache,
      env: {
        HOME: homeDir,
        XDG_CACHE_HOME: xdgCacheHome,
        ASTRO_TELEMETRY_DISABLED: "1",
      },
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}
