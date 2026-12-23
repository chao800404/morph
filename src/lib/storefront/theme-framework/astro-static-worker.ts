import { astroRendersOnDemand, staticAstroConfig } from "./astro-static-output";

/**
 * A static Astro project that names the Cloudflare adapter, built as a Worker.
 *
 * `@astrojs/cloudflare` writes a Worker when at least one route is rendered on
 * demand. With `output: "static"` and every page prerendered it writes files
 * alone, and Morph publishes files alone only for a config it can read as a
 * literal (`staticAstroConfig`): a config that also sets `site` or an
 * integration proves nothing before it runs.
 *
 * Such a build is given one route of Morph's that is rendered on demand. That
 * is Astro's own mixed mode ("static" with some routes on demand), so the
 * adapter writes the Worker every other Theme is deployed as, and nothing of
 * the project changes: its `output`, its pages' `prerender`, and what its
 * integrations read are as written. The Worker answers what is not a file.
 */
export type AstroStaticWorkerPlan = Readonly<{
  /**
   * Whether the Worker may run code of the project's that uses a session or
   * an image, though every page is a file: a component rendered on demand
   * inside a page (`server:defer`), or a middleware that names a session,
   * which also runs for a redirect.
   */
  keepsBindings: boolean;
}>;

/** Under Morph's own prefix, which Core never forwards to a Theme. */
export const ASTRO_STATIC_WORKER_ROUTE = "/_morph/theme-worker";
export const ASTRO_STATIC_WORKER_ROUTE_PATH =
  ".morph/astro-theme-worker-route.mjs";

/** The project's own Astro 404 page is what a 404 without a body shows. */
export const astroStaticWorkerRouteSource = (): string =>
  `// Written by Morph for this build (astro-static-worker.ts).
export const prerender = false;
export const ALL = () => new Response(null, { status: 404 });
`;

/**
 * Set by Morph's integration once Astro has resolved the routes, and read by
 * the build's Cloudflare plugin shim when the adapter customises the Worker
 * config, which is later (tanstack-start-native-wrapper.ts).
 */
export const ASTRO_ALL_PRERENDERED_KEY = "morph.astro.everyPagePrerendered";

/**
 * The plan for a project whose sources show no route rendered on demand, or
 * null: the sealed static release has no Worker, and a project with such a
 * route gets its Worker from Astro. Whether the project names an adapter and
 * keeps `output: "static"` is read from the config when it runs
 * (`astroWrapperConfigSource`).
 */
export function planAstroStaticWorker(
  files: readonly Readonly<{ path: string; content: string }>[],
): AstroStaticWorkerPlan | null {
  if (
    staticAstroConfig(files) ||
    files.some(astroRendersOnDemand) ||
    // Actions need a Worker of the project's own; without one Astro refuses
    // them with its own message, which an added route would hide.
    files.some((file) =>
      /^src\/actions(?:\/index)?\.(?:m?[jt]s)$/.test(file.path),
    )
  ) {
    return null;
  }
  return {
    keepsBindings: files.some(({ path, content }) =>
      /\.(?:astro|mdx)$/.test(path)
        ? content.includes("server:defer")
        : /^src\/middleware(?:\/index)?\.(?:m?[jt]s)$/.test(path) &&
          content.includes("session"),
    ),
  };
}
