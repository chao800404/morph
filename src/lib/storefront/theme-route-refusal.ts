/**
 * A start or build refused because the Theme's own route files cannot be read:
 * most often one saved half-written. It is about the author's source, so the
 * author is told which file and why, and the Live Preview starts again by
 * itself once a save lands.
 */
export const INVALID_THEME_ROUTES = "INVALID_THEME_ROUTES";

const PREFIX = `${INVALID_THEME_ROUTES}: `;

export class InvalidThemeRoutesError extends Error {}

/** The refusal of a route registry with errors, naming each file. */
export function invalidThemeRoutesError(
  registry: Readonly<{
    diagnostics: ReadonlyArray<
      Readonly<{
        level: "error" | "warning";
        message: string;
        sourcePath?: string;
      }>
    >;
  }>,
): Error {
  return new InvalidThemeRoutesError(
    PREFIX +
      registry.diagnostics
        .filter((diagnostic) => diagnostic.level === "error")
        .map(({ message, sourcePath }) =>
          sourcePath && !message.includes(sourcePath)
            ? `${sourcePath}: ${message}`
            : message,
        )
        .join("; "),
  );
}

/** What the author reads for that refusal; null for any other error. */
export function themeRoutesPreviewMessage(errorMessage: string): string | null {
  if (!errorMessage.startsWith(PREFIX)) return null;
  const reason = errorMessage.slice(PREFIX.length).trim().replace(/\.$/, "");
  return `Live Preview cannot start: ${reason}. It starts again when you save a fix.`;
}

/** Whether a Live Preview start answered with that refusal. */
export function isThemeRoutesRefused(
  answer: Readonly<{ success: boolean; error?: string }> | null | undefined,
): boolean {
  return answer?.success === false && answer.error === INVALID_THEME_ROUTES;
}
