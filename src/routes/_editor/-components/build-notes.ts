/** What a successful build has to tell the author, from `diagnosticsJson`. */
export type BuildNote = Readonly<{
  key: string;
  message: string;
  /** The build left out part of the site's own build script. */
  incomplete: boolean;
}>;

const INCOMPLETE_BUILD = "NATIVE_BUILD_STEPS_NOT_RUN";

/** Files the build leaves out by design. There is nothing for an author to do. */
const BUILD_LOG_ONLY: ReadonlySet<unknown> = new Set([
  "NATIVE_ENV_EXAMPLE_IGNORED",
  "NATIVE_PACKAGE_MANAGER_CONFIG_IGNORED",
]);

/**
 * The notes of a build the author has not been shown yet. Every build of a
 * project repeats its notes, so a note is shown once per editor session;
 * `shown` is updated with the ones returned. An incomplete build says so each
 * time, or a later one would pass for a whole one.
 */
export function takeNewBuildNotes(
  diagnostics: unknown,
  shown: Set<string>,
): BuildNote[] {
  const notes: BuildNote[] = [];
  for (const { code, message } of readableWarnings(diagnostics)) {
    if (BUILD_LOG_ONLY.has(code)) continue;
    const incomplete = code === INCOMPLETE_BUILD;
    if (shown.has(message) && !incomplete) continue;
    shown.add(message);
    notes.push({ key: message, message, incomplete });
  }
  return notes;
}

/** What a build says it left out; publishing it needs the author's word. */
export function incompleteBuildNotes(diagnostics: unknown): string[] {
  return readableWarnings(diagnostics)
    .filter(({ code }) => code === INCOMPLETE_BUILD)
    .map(({ message }) => message);
}

function readableWarnings(
  diagnostics: unknown,
): { code: unknown; message: string }[] {
  const warnings =
    diagnostics && typeof diagnostics === "object" && "warnings" in diagnostics
      ? diagnostics.warnings
      : null;
  if (!Array.isArray(warnings)) return [];
  return (warnings as unknown[]).flatMap((warning) => {
    if (!warning || typeof warning !== "object") return [];
    const { code, message } = warning as { code?: unknown; message?: unknown };
    return typeof message === "string" && message ? [{ code, message }] : [];
  });
}
