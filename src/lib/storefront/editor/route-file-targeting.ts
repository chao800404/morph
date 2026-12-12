import { isThemeStartConfigPath } from "../compiler/theme-start-toolchain";

/**
 * Whether Design may write to the route file Morph's source registry names
 * for a page (Codex A-1 review P1, "route fallback").
 *
 * Section add, move, remove, detach and bind each resolve the page's route
 * file from the source registry (`themeRoutesFor`, which reads Start's
 * default `src/routes/`) and rewrite it. A Theme that carries its own Start
 * build configuration may route from elsewhere (its own `routesDirectory`,
 * virtual routes), and nothing yet proves the registry against the route
 * map of the instance serving the page at the current source generation:
 * the route manifest that instance records is evidence the container
 * produces, which Core does not take as authority for a write. Such a write
 * could land in a file the page does not render, so it is refused before
 * anything is written, naming why. The preview stays available, as do
 * edits that write a Document rather than a route file (text, media,
 * style), and the Theme is never refused as a whole.
 *
 * A Theme without its own configuration (every Starter) is planned with
 * Morph's routes directory, which is the one the registry reads.
 */
export const ROUTE_FILE_TARGETING_UNPROVEN = "ROUTE_FILE_TARGETING_UNPROVEN";

export function routeFileTargetingRefusal(
  input: Readonly<{
    /** As the Theme records it; null is TanStack Start. */
    framework: string | null | undefined;
    files: Iterable<Readonly<{ path: string }>>;
  }>,
): string | null {
  const framework = input.framework ?? "tanstack-start";
  if (framework !== "tanstack-start") return null;
  for (const file of input.files) {
    if (isThemeStartConfigPath(file.path)) {
      return `${ROUTE_FILE_TARGETING_UNPROVEN}: This Theme builds with its own ${file.path}, which can route this page from files Morph cannot match to it yet. Adding, moving, removing, detaching and binding sections is off on this page; change its route in Code. Text, media and style edits still apply.`;
    }
  }
  return null;
}
