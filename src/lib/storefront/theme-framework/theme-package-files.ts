/** The same manager-to-file mapping drives the installer and parser selection. */
export const MANAGER_LOCKFILES = {
  pnpm: "pnpm-lock.yaml",
  yarn: "yarn.lock",
  bun: "bun.lock",
} as const;

/**
 * The root files that say what a Theme's own packages are, whichever package
 * manager it uses (compiler/theme-package-manager.ts). A change of one is a
 * change of what is installed.
 */
export const THEME_LOCKFILE_PATHS = [
  "package-lock.json",
  ...Object.values(MANAGER_LOCKFILES),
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

/** `pnpm@10.34.5+sha512.…`, as Corepack writes it. */
export function declaredManager(
  manifest: Readonly<Record<string, unknown>>,
): Readonly<{ name: string; version: string }> | null {
  const match =
    typeof manifest.packageManager === "string"
      ? /^([a-z]+)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+[0-9A-Za-z.-]+)?$/.exec(
          manifest.packageManager,
        )
      : null;
  return match ? { name: match[1]!, version: match[2]! } : null;
}
