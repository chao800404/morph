import {
  refuseNativeBuild,
  type NativeBuildRefusal,
  type NativeBuildWarning,
} from "./cloudflare-native-build";

/**
 * Which `env.*` block of a project's Wrangler config is its production one,
 * read from what the project itself says, and the config Wrangler would
 * deploy with it. Morph never guesses from a block's name:
 *
 * - a Pages project deploys `env.production` when it has one: that is
 *   Cloudflare Pages' own rule for production deployments;
 * - a Workers project names it in its own `build` or `deploy` script, the
 *   same two ways Wrangler and the Cloudflare Vite plugin take it
 *   (`CLOUDFLARE_ENV=<name>`, `wrangler deploy --env <name>`). A `deploy`
 *   script that names none deploys the top level.
 *
 * A project that says neither is left as it is written, for the caller's own
 * rule (cloudflare-native-build.ts).
 */

/**
 * The fields an environment does not take from the top level: every
 * `notInheritable` field of Wrangler's config reader (4.173).
 */
const NOT_INHERITED = new Set([
  "agent_memory",
  "ai",
  "ai_search",
  "ai_search_namespaces",
  "analytics",
  "analytics_engine_datasets",
  "artifacts",
  "browser",
  "cloudchamber",
  "connect",
  "containers",
  "d1_databases",
  "define",
  "dispatch_namespaces",
  "durable_objects",
  "federated_credentials",
  "flagship",
  "hyperdrive",
  "images",
  "k2",
  "kv_namespaces",
  "media",
  "mtls_certificates",
  "oidc_tokens",
  "otlp",
  "pipelines",
  "queues",
  "r2_buckets",
  "ratelimits",
  "realtimekit",
  "secrets",
  "secrets_store_secrets",
  "send_email",
  "services",
  "stream",
  "streaming_tail_consumers",
  "tail_consumers",
  "unsafe",
  "unsafe_hello_world",
  "vars",
  "vectorize",
  "version_metadata",
  "vpc_networks",
  "vpc_services",
  "worker_loaders",
  "workflows",
]);

/** Where an environment is deployed: Morph's own to decide, never applied. */
export const DEPLOY_ENV_IDENTITY_KEYS: ReadonlySet<string> = new Set([
  "name",
  "workers_dev",
  "routes",
  "route",
]);

const ASSIGNED = /(?:^|\s)CLOUDFLARE_ENV=["']?([\w-]+)["']?(?=\s|$)/;
const DEPLOY_COMMAND = /(?:^|\s)wrangler\s+(?:deploy|publish)(?=\s|$)/;
const DEPLOY_OPTION = /\s(?:--env|-e)(?:=|\s+)["']?([\w-]+)["']?(?=\s|$)/;

/** The scripts that say how the project is deployed, the first one that does. */
const DEPLOY_SCRIPTS = ["deploy", "deploy:production", "deploy:prod"] as const;

/**
 * The environment the project's own scripts build or deploy: its name, `""`
 * when they deploy the top level, or null when they do not say.
 */
export function wranglerEnvironmentOfScripts(
  packageJson: string | undefined,
): string | null {
  let scripts: Record<string, unknown> | undefined;
  try {
    scripts = JSON.parse(packageJson ?? "{}")?.scripts;
  } catch {
    return null;
  }
  if (!scripts || typeof scripts !== "object") return null;
  const build = typeof scripts.build === "string" ? scripts.build : "";
  const built = ASSIGNED.exec(build)?.[1];
  if (built) return built;
  for (const name of DEPLOY_SCRIPTS) {
    const text = scripts[name];
    if (typeof text !== "string") continue;
    const steps = text.split(/&&|;/);
    const deploy = steps.find((step) => DEPLOY_COMMAND.test(step));
    const named =
      (deploy && DEPLOY_OPTION.exec(deploy)?.[1]) ?? ASSIGNED.exec(text)?.[1];
    if (named) return named;
    if (deploy) return "";
  }
  return null;
}

/**
 * The config `wrangler deploy` reads for the environment the project names:
 * the block's own fields, the top level's where Wrangler inherits them, and
 * nothing of the other environments. Unchanged when the project names none.
 */
export function selectWranglerEnvironment(
  config: Readonly<Record<string, unknown>>,
  options: Readonly<{ file: string; packageJson?: string; pages?: boolean }>,
):
  | Readonly<{
      ok: true;
      config: Record<string, unknown>;
      notice?: NativeBuildWarning;
    }>
  | NativeBuildRefusal {
  const { file } = options;
  const environments = config.env;
  if (!isObject(environments)) return { ok: true, config: { ...config } };
  const name = options.pages
    ? environments.production !== undefined
      ? "production"
      : null
    : wranglerEnvironmentOfScripts(options.packageJson);
  if (name === null) return { ok: true, config: { ...config } };

  const top: Record<string, unknown> = { ...config };
  delete top.env;
  if (name === "") {
    return {
      ok: true,
      config: top,
      notice: {
        code: "NATIVE_WRANGLER_ENVIRONMENT",
        path: file,
        message: `This site is built from the top level of ${file}, as its deploy script deploys it. Its env blocks (${Object.keys(environments).join(", ")}) are not applied.`,
      },
    };
  }
  if (!Object.hasOwn(environments, name) || !isObject(environments[name])) {
    return refuseNativeBuild(
      "NATIVE_WRANGLER_ENVIRONMENTS",
      `package.json builds or deploys the environment "${name}", which ${file} does not declare. Add env.${name} to ${file}, or correct the script.`,
    );
  }
  const selected: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(top)) {
    if (!NOT_INHERITED.has(key)) selected[key] = value;
  }
  for (const [key, value] of Object.entries(environments[name])) {
    if (!DEPLOY_ENV_IDENTITY_KEYS.has(key)) selected[key] = value;
  }
  return {
    ok: true,
    config: selected,
    notice: {
      code: "NATIVE_WRANGLER_ENVIRONMENT",
      path: file,
      message: `This site is built with env.${name} of ${file}. Morph uses its own Worker name, domains and resources in place of the ones it names.`,
    },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
