const nameOf = (path: string) => path.split("/").at(-1) ?? path;

const named = (paths: readonly string[]) =>
  paths.length > 2
    ? `${nameOf(paths[0]!)} and ${paths.length - 1} more files`
    : paths.map(nameOf).join(" and ");

/** What a saved change is called in the history, by the files it wrote. */
export function themeRevisionMessage(
  saved: readonly string[],
  deleted: readonly string[],
): string {
  return (
    [
      saved.length > 0 ? `Edited ${named(saved)}` : null,
      deleted.length > 0 ? `Deleted ${named(deleted)}` : null,
    ]
      .filter(Boolean)
      .join(". ") || "Saved changes"
  );
}
