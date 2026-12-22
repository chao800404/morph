/**
 * What a container end-to-end run changes in its Worker config, so that its
 * containers can be told from everyone else's — by name and by image.
 *
 * By name: the run names its Worker `morph-e2e-<id>`. workerd names a
 * container after its Durable Object namespace, `<worker>-<class>`, so every
 * container the run starts is `workerd-morph-e2e-<id>-…`, and the runner
 * removes exactly those (`scripts/run-editor-e2e.mjs`, `containerPrefix`).
 *
 * By image: when a dev server stops, `@cloudflare/vite-plugin` removes
 * containers with `docker ps --filter ancestor=<its image tag>`. Docker
 * resolves the tag to an image id, and identical builds share one, so a random
 * tag per session does not keep sessions apart: stopping one dev server removed
 * every session's Sandbox containers. The run therefore builds each Sandbox
 * image with its id as `MORPH_DEV_IMAGE_RUN`, which `Dockerfile.sandbox` writes
 * into a label. That makes an image of its own, with the same layers. It is
 * built from the Dockerfile, not on top of anyone's image, so neither side's
 * `ancestor` reaches the other.
 *
 * This keeps a run apart from everything else. Plain `pnpm dev` sessions
 * still share one image, and so still remove each other's containers.
 *
 * Any doubt stops the run instead of falling back to the shared image: a
 * malformed id, no containers, or a container whose image is not built from a
 * local Dockerfile (a pulled image takes no build argument).
 */
import { astroParserBindingName, astroParserWorkerName } from "../../packages/astro-parser-worker/src/contract";
import { registeredAstroCompilerVersions } from "../lib/storefront/source-language/astro-compiler-version";

export const E2E_WORKER_NAME = /^morph-e2e-[0-9a-f]{12}$/;

/** The build argument `Dockerfile.sandbox` turns into its run label. */
export const DEV_IMAGE_RUN_ARG = "MORPH_DEV_IMAGE_RUN";

interface ContainerConfig {
  class_name?: string;
  image?: string;
  image_vars?: Record<string, string>;
  /** A Durable Object-managed container's images, by name. */
  images?: Record<
    string,
    { dockerfile?: string; image?: string; build_vars?: Record<string, string> }
  >;
}

/** A local Dockerfile path, as Wrangler resolves `image` against the config. */
function isLocalDockerfile(image: string | undefined): boolean {
  return (
    typeof image === "string" &&
    (image.startsWith("./") || image.startsWith("../") || image.startsWith("/"))
  );
}

/**
 * The `.astro` parser Workers (packages/astro-parser-worker), one per
 * compiler-rs version a registered Astro toolchain compiles with, each as
 * Core binds it: what `env.local_preview_e2e` in wrangler.jsonc declares
 * (astro-compiler-version.test.ts holds both to the registry). Relative
 * imports only: this module is loaded with vite.config.ts.
 */
export function astroParserServices(): ServiceBinding[] {
  return registeredAstroCompilerVersions().map((version) => ({
    binding: astroParserBindingName(version),
    service: astroParserWorkerName(version),
  }));
}

export interface ServiceBinding {
  binding: string;
  service: string;
}

export interface E2eWorkerConfigOptions {
  /**
   * Bind every `.astro` parser (`astroParserServices`) for this run
   * (`MORPH_E2E_ASTRO_PARSER=1`). The container transport runs Wrangler's
   * default environment, which is what `wrangler deploy` ships and so
   * declares no `services`; the bindings are added here, to this run's
   * resolved config only. The runner starts the parser Workers in a dev
   * registry of its own, which is where the bindings resolve. Without a run
   * (no worker name) this does nothing.
   */
  astroParser?: boolean;
}

/**
 * The Cloudflare plugin's `config` for a run, or undefined outside one. The
 * function edits the containers (and `services`) in place: the plugin merges a
 * returned object with `defu`, which would append a returned array to the
 * configured one rather than replace it.
 */
export function e2eWorkerConfig(
  workerName: string | undefined,
  options: E2eWorkerConfigOptions = {},
) {
  if (workerName === undefined || workerName === "") return undefined;
  if (!E2E_WORKER_NAME.test(workerName)) {
    throw new Error(
      `E2E_WORKER_NAME_INVALID: MORPH_E2E_WORKER_NAME must be morph-e2e-<12 hex>, not "${workerName}".`,
    );
  }
  return <
    Config extends { containers?: ContainerConfig[]; services?: ServiceBinding[] },
  >(
    config: Config,
  ) => {
    const containers = config.containers ?? [];
    if (containers.length === 0) {
      throw new Error(
        "E2E_CONTAINERS_MISSING: a container end-to-end run found no containers to give an image of their own.",
      );
    }
    for (const container of containers) {
      const named = Object.values(container.images ?? {});
      const sources = container.images
        ? named.map((image) => image.dockerfile ?? image.image)
        : [container.image];
      for (const source of sources) {
        if (!isLocalDockerfile(source)) {
          throw new Error(
            `E2E_CONTAINER_IMAGE_NOT_BUILT: ${container.class_name ?? "a container"} uses "${source}", which is not built here and cannot be given an image of its own.`,
          );
        }
      }
      // Wrangler's own names for the same thing: `image_vars` beside one
      // `image`, `build_vars` on each of `images`.
      if (!container.images) {
        container.image_vars = { ...container.image_vars, [DEV_IMAGE_RUN_ARG]: workerName };
      }
      for (const image of named) {
        image.build_vars = { ...image.build_vars, [DEV_IMAGE_RUN_ARG]: workerName };
      }
    }
    if (options.astroParser === true) {
      const services = (config.services ??= []);
      for (const parser of astroParserServices()) {
        if (!services.some((service) => service.binding === parser.binding)) {
          services.push(parser);
        }
      }
    }
    return { name: workerName };
  };
}
