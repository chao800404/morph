/** What a successful build has to tell the author, from `diagnosticsJson`. */
export type BuildNote = Readonly<{ key: string; message: string }>;

/** Files the build leaves out by design. There is nothing for an author to do. */
const BUILD_LOG_ONLY: ReadonlySet<unknown> = new Set([
  "NATIVE_ENV_EXAMPLE_IGNORED",
  "NATIVE_PACKAGE_MANAGER_CONFIG_IGNORED",
]);

/**
 * The notes of a build the author has not been shown yet. Every build of a
 * project repeats its notes, so a note is shown once per editor session;
 * `shown` is updated with the ones returned.
 */
export function takeNewBuildNotes(
  diagnostics: unknown,
  shown: Set<string>,
): BuildNote[] {
  const warnings =
    diagnostics && typeof diagnostics === "object" && "warnings" in diagnostics
      ? diagnostics.warnings
      : null;
  if (!Array.isArray(warnings)) return [];
  const notes: BuildNote[] = [];
  for (const warning of warnings as unknown[]) {
    if (!warning || typeof warning !== "object") continue;
    const { code, message } = warning as { code?: unknown; message?: unknown };
    if (BUILD_LOG_ONLY.has(code)) continue;
    if (typeof message !== "string" || !message || shown.has(message)) continue;
    shown.add(message);
    notes.push({ key: message, message });
  }
  return notes;
}
