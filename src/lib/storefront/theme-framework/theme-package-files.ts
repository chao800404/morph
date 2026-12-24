/**
 * The root files that say what a Theme's own packages are, whichever package
 * manager it uses (compiler/theme-package-manager.ts). A change of one is a
 * change of what is installed.
 */
export const THEME_LOCKFILE_PATHS = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
] as const;

/** Files a package manager lays a lockfile's packages out by. */
export const THEME_PACKAGE_SETTINGS_PATHS = [
  ".npmrc",
  "pnpm-workspace.yaml",
  ".yarnrc.yml",
] as const;

export const THEME_PACKAGE_FILE_PATHS: readonly string[] = [
  "package.json",
  ...THEME_LOCKFILE_PATHS,
  ...THEME_PACKAGE_SETTINGS_PATHS,
];

/** Whether a project keeps a lockfile, so that its packages are its own. */
export function hasThemeLockfile(paths: Iterable<string>): boolean {
  const lockfiles: ReadonlySet<string> = new Set(THEME_LOCKFILE_PATHS);
  for (const path of paths) if (lockfiles.has(path)) return true;
  return false;
}
