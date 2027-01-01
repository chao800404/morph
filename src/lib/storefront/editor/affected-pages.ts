import { importGraph, startRootRoutes } from "../ast/astro-element-source";
import {
  isThemePageRoute,
  type ThemeRouteRecord,
} from "../compiler/theme-route-registry";

export type AffectedPages = Readonly<{
  /** The pages' addresses, as the site has them. */
  pages: readonly string[];
  /** Some file is loaded by a pattern, which may reach more of them. */
  partial: boolean;
}>;

type SourceFile = Readonly<{ path: string; content: string }>;

/**
 * Which pages show what a file says, by what each page's own file, and the
 * layouts it is drawn in, import.
 */
export function affectedPagesReader(
  files: readonly SourceFile[],
  routes: readonly ThemeRouteRecord[],
): (paths: readonly string[]) => AffectedPages {
  const graph = importGraph(files);
  const roots = startRootRoutes(graph.byPath);
  const bySource = new Map(routes.map((route) => [route.sourcePath, route]));
  const pages = routes.filter((route) => isThemePageRoute(route, routes));
  const reached = new Map<string, ReadonlySet<string>>();
  const closureOf = (path: string) => {
    let closure = reached.get(path);
    if (!closure) reached.set(path, (closure = graph.closure(path)));
    return closure;
  };
  const sourcesOf = (page: ThemeRouteRecord): string[] => {
    const sources = new Set<string>(
      /\.[jt]sx?$/.test(page.sourcePath) ? roots : [],
    );
    for (
      let at: ThemeRouteRecord | undefined = page;
      at && !sources.has(at.sourcePath);
      at = at.parentSourcePath ? bySource.get(at.parentSourcePath) : undefined
    ) {
      sources.add(at.sourcePath);
      for (const piece of Object.values(at.routePieces ?? {})) {
        sources.add(piece);
      }
    }
    return [...sources];
  };
  let partial: boolean | null = null;
  return (paths) => ({
    pages: [
      ...new Set(
        pages
          .filter((page) =>
            sourcesOf(page).some((source) => {
              const closure = closureOf(source);
              return paths.some((path) => closure.has(path));
            }),
          )
          .map(({ path }) => path.replace(/(.)\/+$/, "$1")),
      ),
    ],
    partial: (partial ??= files.some(({ content }) =>
      /\bimport\.meta\.glob\b/.test(content),
    )),
  });
}
