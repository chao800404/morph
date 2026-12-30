import {
  SITE_BINDING_MAX_PER_TYPE,
  SITE_BINDING_TYPES,
  type DeclaredSiteBinding,
  type SiteBindingDeclaration,
  type SiteBindingType,
} from "./site-binding-types";

/**
 * A site's own bindings in Build Preview (theme-owned-bindings-plan.md 3 f).
 *
 * A preview never binds a Cloudflare resource. Every declared D1, KV, R2,
 * `send_email` and rate limit is emulated locally by the runtime the preview
 * already runs (Wrangler's Miniflare, `wrangler dev`): empty D1 with the
 * site's migrations applied at start, empty KV and R2, `send_email` recorded
 * by the local runtime and never delivered, a local rate limiter. No secret
 * reaches a preview, not even a declared one: the Worker sees `undefined`.
 *
 * Nothing here comes from what publish binds (`ResolvedSiteBinding`): no
 * database id, bucket name, namespace or account id. The ids below are local
 * names Miniflare keys its in-memory or temporary state by, the same for every
 * preview, so even a request that somehow reached Cloudflare would name
 * nothing that exists.
 */

/** Prefix of every local stand-in name a preview Worker config carries. */
export const PREVIEW_LOCAL_RESOURCE_PREFIX = "morph-preview-local";

/**
 * Where a build keeps its D1 migration files in the immutable artifact,
 * relative to the artifact prefix, and where Build Preview lays them out
 * beside its Worker config (`server/site-migrations/`).
 */
export const SITE_D1_MIGRATIONS_ARTIFACT_DIR = "site-migrations";

/** The Wrangler config keys a site binding is written under. */
export const SITE_BINDING_WRANGLER_KEYS = [
  "d1_databases",
  "kv_namespaces",
  "r2_buckets",
  "analytics_engine_datasets",
  "send_email",
  "ratelimits",
] as const;

const BINDING_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SAFE_RELATIVE_DIR = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;
const EMAIL = /^[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+$/;

export type SiteBindingDeclarationResult =
  | Readonly<{ ok: true; declaration: SiteBindingDeclaration }>
  | Readonly<{ ok: false; message: string }>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A build manifest's `siteBindings`, read as untrusted JSON. `undefined` (a
 * build from before bindings, or one that declares none) is an empty
 * declaration; anything malformed is refused, never guessed at.
 */
export function parseSiteBindingDeclaration(
  value: unknown,
): SiteBindingDeclarationResult {
  const refuse = (message: string): SiteBindingDeclarationResult => ({
    ok: false,
    message: `SITE_BINDINGS_INVALID: ${message}`,
  });
  if (value === undefined || value === null) {
    return {
      ok: true,
      declaration: { bindings: [], secrets: [], ignoredRoutingKeys: [] },
    };
  }
  if (!isRecord(value)) return refuse("the declaration is not an object.");
  const { bindings, secrets, ignoredRoutingKeys } = value;
  if (!Array.isArray(bindings) || !Array.isArray(secrets)) {
    return refuse("bindings and secrets must be lists.");
  }
  if (
    ignoredRoutingKeys !== undefined &&
    (!Array.isArray(ignoredRoutingKeys) ||
      !ignoredRoutingKeys.every((key) => typeof key === "string"))
  ) {
    return refuse("ignoredRoutingKeys must be a list of names.");
  }
  const names = new Set<string>();
  const perType = new Map<SiteBindingType, number>();
  const parsed: DeclaredSiteBinding[] = [];
  for (const entry of bindings) {
    if (!isRecord(entry)) return refuse("a binding is not an object.");
    const { name, type } = entry;
    if (typeof name !== "string" || !BINDING_NAME.test(name)) {
      return refuse(`binding name ${JSON.stringify(name)} is not a binding name.`);
    }
    if (name.startsWith("MORPH_")) {
      return refuse(`"${name}": MORPH_* names are Morph's.`);
    }
    if (names.has(name)) return refuse(`"${name}" is declared twice.`);
    names.add(name);
    if (!SITE_BINDING_TYPES.includes(type as SiteBindingType)) {
      return refuse(`"${name}" has type ${JSON.stringify(type)}, which a site cannot bind.`);
    }
    const kind = type as SiteBindingType;
    const count = (perType.get(kind) ?? 0) + 1;
    if (count > SITE_BINDING_MAX_PER_TYPE) {
      return refuse(`more than ${SITE_BINDING_MAX_PER_TYPE} ${kind} bindings.`);
    }
    perType.set(kind, count);
    switch (kind) {
      case "d1": {
        const dir = entry.migrationsDir ?? null;
        if (
          dir !== null &&
          (typeof dir !== "string" ||
            !SAFE_RELATIVE_DIR.test(dir) ||
            dir.split("/").includes(".."))
        ) {
          return refuse(`"${name}" has migrationsDir ${JSON.stringify(dir)}, which is not a path inside the Theme.`);
        }
        parsed.push({ name, type: "d1", migrationsDir: dir });
        break;
      }
      case "r2":
      case "kv":
      case "analytics_engine":
        parsed.push({ name, type: kind });
        break;
      case "send_email": {
        const senders = entry.allowedSenderAddresses;
        const destination = entry.destinationAddress ?? null;
        if (
          !Array.isArray(senders) ||
          senders.length === 0 ||
          !senders.every((address) => typeof address === "string" && EMAIL.test(address))
        ) {
          return refuse(`"${name}" must list the addresses it may send from.`);
        }
        if (
          destination !== null &&
          (typeof destination !== "string" || !EMAIL.test(destination))
        ) {
          return refuse(`"${name}" has destinationAddress ${JSON.stringify(destination)}, which is not an address.`);
        }
        parsed.push({
          name,
          type: "send_email",
          allowedSenderAddresses: [...(senders as string[])],
          destinationAddress: destination,
        });
        break;
      }
      case "ratelimit": {
        const { limit, period } = entry;
        if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0) {
          return refuse(`"${name}" has limit ${JSON.stringify(limit)}; it must be a positive whole number.`);
        }
        if (period !== 10 && period !== 60) {
          return refuse(`"${name}" has period ${JSON.stringify(period)}; it must be 10 or 60.`);
        }
        parsed.push({ name, type: "ratelimit", limit, period });
        break;
      }
    }
  }
  const secretNames: { name: string }[] = [];
  for (const entry of secrets) {
    if (!isRecord(entry) || typeof entry.name !== "string" || !BINDING_NAME.test(entry.name)) {
      return refuse("a secret has no valid name.");
    }
    if (names.has(entry.name)) {
      return refuse(`"${entry.name}" is declared twice.`);
    }
    names.add(entry.name);
    secretNames.push({ name: entry.name });
  }
  return {
    ok: true,
    declaration: {
      bindings: parsed,
      secrets: secretNames,
      ignoredRoutingKeys: [...((ignoredRoutingKeys as string[] | undefined) ?? [])],
    },
  };
}

/**
 * The one D1 binding a preview applies migrations to, and the directory they
 * come from (`migrationsDir`, else `migrations/`, as Wrangler and `cf`
 * default). With more than one D1 binding and no directory each, nothing is
 * applied: publish refuses that case, and a preview never guesses which
 * database a file is for.
 */
export function previewD1MigrationsTarget(
  declaration: SiteBindingDeclaration,
): Readonly<{ binding: string; sourceDir: string }> | null {
  const databases = declaration.bindings.filter(
    (binding): binding is Extract<DeclaredSiteBinding, { type: "d1" }> =>
      binding.type === "d1",
  );
  if (databases.length === 1) {
    return {
      binding: databases[0]!.name,
      sourceDir: databases[0]!.migrationsDir ?? "migrations",
    };
  }
  return null;
}

const localName = (binding: string) =>
  `${PREVIEW_LOCAL_RESOURCE_PREFIX}-${binding.toLowerCase().replace(/_/g, "-")}`.slice(0, 63);

/**
 * The Wrangler config entries that give a preview Worker local stand-ins for
 * the declared bindings. `migrationsDir` is where the preview laid the D1
 * target's migration files out, relative to the Worker config; without it the
 * database starts empty with no tables.
 *
 * No entry carries `remote`, `account_id`, a preview id or anything from the
 * build's own config: a binding without `remote` is local in `wrangler dev`
 * and in `unstable_startWorker`.
 */
export function previewLocalBindingsWranglerConfig(
  declaration: SiteBindingDeclaration,
  options: { migrationsDir?: string | null } = {},
): Record<(typeof SITE_BINDING_WRANGLER_KEYS)[number], unknown[]> {
  const target = previewD1MigrationsTarget(declaration);
  const config: Record<(typeof SITE_BINDING_WRANGLER_KEYS)[number], unknown[]> = {
    d1_databases: [],
    kv_namespaces: [],
    r2_buckets: [],
    analytics_engine_datasets: [],
    send_email: [],
    ratelimits: [],
  };
  declaration.bindings.forEach((binding, index) => {
    switch (binding.type) {
      case "d1":
        config.d1_databases.push({
          binding: binding.name,
          database_name: localName(binding.name),
          database_id: localName(binding.name),
          ...(options.migrationsDir && target?.binding === binding.name
            ? { migrations_dir: options.migrationsDir }
            : {}),
        });
        break;
      case "kv":
        config.kv_namespaces.push({ binding: binding.name, id: localName(binding.name) });
        break;
      case "r2":
        config.r2_buckets.push({ binding: binding.name, bucket_name: localName(binding.name) });
        break;
      case "analytics_engine":
        config.analytics_engine_datasets.push({ binding: binding.name, dataset: localName(binding.name) });
        break;
      case "send_email":
        config.send_email.push({
          name: binding.name,
          allowed_sender_addresses: [...binding.allowedSenderAddresses],
          ...(binding.destinationAddress
            ? { destination_address: binding.destinationAddress }
            : {}),
        });
        break;
      case "ratelimit":
        config.ratelimits.push({
          name: binding.name,
          // Local only: Miniflare keys its counter by it, nothing else does.
          namespace_id: String(index + 1),
          simple: { limit: binding.limit, period: binding.period },
        });
        break;
    }
  });
  return config;
}

/**
 * The Worker config a Build Preview runs: the deployment's own config with
 * every binding key a deployment of the site would carry replaced by local
 * stand-ins, and nothing that names an account. Whatever the plan resolved
 * for publish never reaches a preview.
 */
export function buildPreviewWorkerConfig(
  deployConfig: Record<string, unknown>,
  declaration: SiteBindingDeclaration,
  options: { migrationsDir?: string | null } = {},
): Record<string, unknown> {
  const config: Record<string, unknown> = { ...deployConfig };
  for (const key of SITE_BINDING_WRANGLER_KEYS) delete config[key];
  delete config.account_id;
  delete config.secrets;
  const local = previewLocalBindingsWranglerConfig(declaration, options);
  for (const key of SITE_BINDING_WRANGLER_KEYS) {
    if (local[key].length > 0) config[key] = local[key];
  }
  return { ...config, ...previewDeclaredSecrets(declaration) };
}

/**
 * The names the site declares as secrets, never a value: Wrangler reads each
 * from the environment the preview's process was started with
 * (`siteSecretEnvironment`), and warns about one that is not there.
 */
export const previewDeclaredSecrets = (declaration: SiteBindingDeclaration) =>
  declaration.secrets.length > 0
    ? { secrets: { required: declaration.secrets.map(({ name }) => name) } }
    : {};

/**
 * Wrangler's own local migration command for the preview's D1 target, as the
 * container transport runs it: against the local state `wrangler dev` then
 * opens with the same config (`<config dir>/.wrangler/state`). Non-interactive
 * (`CI`), so it applies without asking, and never `--remote`.
 */
export function buildPreviewD1MigrationsArgs(
  configPath: string,
  binding: string,
): readonly string[] {
  if (!BINDING_NAME.test(binding)) {
    throw new Error(`SITE_BINDINGS_INVALID: "${binding}" is not a binding name.`);
  }
  return ["d1", "migrations", "apply", binding, "--local", "--config", configPath];
}

/** The environment the migration command runs with: nothing of Morph's. */
export const BUILD_PREVIEW_D1_MIGRATIONS_ENV: Readonly<Record<string, string>> = {
  CI: "true",
  WRANGLER_SEND_METRICS: "false",
  NODE_ENV: "production",
};

/**
 * A module or asset path a preview must not carry: a local variables file
 * that `wrangler dev` would read beside the Worker config and hand to the
 * Worker as variables or secrets.
 */
export function isPreviewLocalSettingsPath(path: string): boolean {
  const name = path.split("/").pop() ?? "";
  return /^\.dev\.vars(\..*)?$/.test(name) || /^\.env(\..*)?$/.test(name);
}
