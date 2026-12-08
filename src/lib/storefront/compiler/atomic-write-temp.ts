/**
 * The name of the file a Theme file is written to before it is renamed over
 * its target (`writeFileAtomically`, and the container's fenced write), and
 * the one pattern everything that must not take such a file for a Theme file
 * matches it by: the dev server's watcher, the route manifest's capture, and
 * the dirty-workspace check. One place, so the writers and the readers that
 * skip their files cannot drift apart.
 *
 * No imports: the capture runtimes bundle this module into a workspace, and
 * `atomicWriteTempName` is also serialized into the container's script.
 */

/**
 * Any path whose last segment is a temporary file's name: dot-first, so
 * TanStack's route generator (which skips dotfiles) never takes it, and
 * ending in `.morph-write~`, which no Theme path can (`~` is outside the
 * Theme path schema) and no module graph takes. Either separator, so it
 * matches what chokidar hands Vite's `server.watch.ignored` on any platform.
 */
export const ATOMIC_WRITE_TEMP_PATTERN = /(?:^|[\\/])\.[^\\/]*\.morph-write~$/;

export function isAtomicWriteTempPath(filePath: string): boolean {
  return ATOMIC_WRITE_TEMP_PATTERN.test(filePath);
}

/**
 * The temporary name for a file named `basename`, made unique by `random`.
 *
 * The basename is kept only to say whose file it is, cut to 64 UTF-16 units
 * (at most 192 bytes): a name near the 255-byte limit one name may have
 * (ext4, APFS, overlayfs) still leaves room for the rest. Self-contained,
 * since it is serialized into the container's fence script.
 */
export function atomicWriteTempName(basename: string, random: string): string {
  return "." + basename.slice(0, 64) + "." + random + ".morph-write~";
}
