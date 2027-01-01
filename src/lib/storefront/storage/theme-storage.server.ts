import { d1ThemeRevisionStore, d1ThemeSourceStore } from "./d1-theme-storage";
import { THEME_PACKAGE_FILE_PATHS } from "../theme-framework/theme-package-files";
import type {
  ThemeRevisionStore,
  ThemeSourceStore,
} from "./theme-storage.types";

/**
 * Server-side composition root for theme source storage.
 *
 * Callers depend on backend-agnostic contracts. Only this module selects the
 * current D1-backed implementations, so a future workspace/object backend can
 * be swapped here without leaking D1 knowledge into ServerFns or services.
 */
export const themeSourceStore: ThemeSourceStore = {
  ...d1ThemeSourceStore,
  async saveFile(storefrontId, themeId, path, ...rest) {
    const saved = await d1ThemeSourceStore.saveFile(
      storefrontId,
      themeId,
      path,
      ...rest,
    );
    await packagesMayHaveChanged(storefrontId, themeId, [path]);
    return saved;
  },
  async saveFilesBatch(storefrontId, themeId, files, options) {
    const saved = await d1ThemeSourceStore.saveFilesBatch(
      storefrontId,
      themeId,
      files,
      options,
    );
    await packagesMayHaveChanged(storefrontId, themeId, [
      ...files.map(({ path }) => path),
      ...(options.deletions ?? []).map(({ path }) => path),
    ]);
    return saved;
  },
  async deleteFile(storefrontId, themeId, path, ...rest) {
    const deleted = await d1ThemeSourceStore.deleteFile(
      storefrontId,
      themeId,
      path,
      ...rest,
    );
    await packagesMayHaveChanged(storefrontId, themeId, [path]);
    return deleted;
  },
  async commitStagedImportSession(args) {
    const committed = await d1ThemeSourceStore.commitStagedImportSession!(args);
    // It replaces the whole workspace, its package files included.
    await packagesMayHaveChanged(
      args.storefrontId,
      args.themeId,
      THEME_PACKAGE_FILE_PATHS,
    );
    return committed;
  },
};
export const themeRevisionStore: ThemeRevisionStore = {
  ...d1ThemeRevisionStore,
  async rollbackToRevision(storefrontId, themeId, ...rest) {
    const files = await d1ThemeRevisionStore.rollbackToRevision(
      storefrontId,
      themeId,
      ...rest,
    );
    await packagesMayHaveChanged(
      storefrontId,
      themeId,
      files.map(({ path }) => path),
    );
    return files;
  },
};

/**
 * Every way a Theme's source is written passes here, so a change of its
 * packages is seen here (service/theme-packages-ahead.ts). What follows from
 * it is a convenience: a save that landed is never answered as a failure.
 */
async function packagesMayHaveChanged(
  storefrontId: string,
  themeId: string,
  paths: readonly string[],
): Promise<void> {
  if (!paths.some((path) => THEME_PACKAGE_FILE_PATHS.includes(path))) return;
  try {
    const { requestThemePackagesAhead } =
      await import("../service/theme-packages-ahead");
    requestThemePackagesAhead(storefrontId, themeId);
  } catch (error) {
    console.warn("A Theme's packages were not queued ahead:", error);
  }
}
