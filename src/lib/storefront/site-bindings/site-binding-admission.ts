import {
  SITE_BINDING_MAX_PER_TYPE,
  SITE_BINDING_TYPES,
  type DeclaredSiteBinding,
  type DeclaredSiteSecret,
  type ResolvedSiteBinding,
  type SiteBindingDeclaration,
  type SiteBindingType,
} from "./site-binding-types";

/**
 * The one admission rule for the resources and secrets a Theme Worker
 * declares (theme-owned-bindings-plan §3 a, c, d).
 *
 * A Theme may declare exactly five binding types — D1, R2, KV, send_email and
 * rate limit — plus secrets. What it declares is reduced to a name, a type
 * and the options Morph keeps; every resource identifier the Theme's config
 * holds (a database id, a bucket name, a KV id, a rate-limit namespace) is
 * dropped here and never used: Morph resolves each binding to a resource of
 * its own choosing at publish. Everything else — another binding type, an
 * option Morph has not checked, `remote` — is refused (fail closed).
 *
 * Read by all three layers: the Astro build output
 * (theme-framework/cloudflare-build-output.ts), the Wrangler key contract of
 * a native Start build (theme-framework/cloudflare-native-build.ts), and the
 * deployment plan (service/theme-worker-deployment-plan.ts), which re-reads
 * the declaration stored in the manifest with `readSiteBindingDeclaration`
 * and holds the resolved bindings to it with `checkResolvedSiteBindings`.
 */

/** What Wrangler accepts as a binding or secret name. */
export const SITE_BINDING_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Names Morph reserves for what it puts in a Theme Worker's env. */
const MORPH_RESERVED_NAME = /^MORPH_/i;
/** The most secrets one Theme declares (bounded work at deploy). */
export const SITE_SECRET_MAX = 32;
/** The most addresses one send_email binding lists. */
const MAX_EMAIL_ADDRESSES = 20;
/** A migrations directory: a relative project path, at most 200 characters. */
const MAX_DIR_LENGTH = 200;

export type SiteBindingNotice = Readonly<{ code: string; message: string }>;

export type SiteBindingRefusal = Readonly<{
  ok: false;
  code: string;
  /** `CODE: sentence`. Names only: never an id, a value or an address list. */
  message: string;
}>;

export type SiteBindingAdmission =
  | Readonly<{
      ok: true;
      declaration: SiteBindingDeclaration;
      /** Non-blocking notices for the author (ignored routing settings). */
      notices: readonly SiteBindingNotice[];
    }>
  | SiteBindingRefusal;

const refused = (code: string, message: string): SiteBindingRefusal => ({
  ok: false,
  code,
  message: `${code}: ${message}`,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a setting holds anything: an empty list or object declares nothing. */
function declaresSomething(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

const EMAIL =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

export function isSiteEmailAddress(value: unknown): value is string {
  return typeof value === "string" && value.length <= 254 && EMAIL.test(value);
}

function isRateLimitPeriod(value: unknown): value is 10 | 60 {
  return value === 10 || value === 60;
}

function isRateLimitLimit(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= 1_000_000
  );
}

/** `migrations`, `db/migrations`: relative, inside the project, no `..`. */
function normalizeMigrationsDir(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (value.length > MAX_DIR_LENGTH) return null;
  if (value.startsWith("/") || value.includes("\\") || /^[A-Za-z]:/.test(value))
    return null;
  const parts = value.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0) return null;
  if (parts.some((part) => part === ".." || !/^[A-Za-z0-9._-]+$/.test(part)))
    return null;
  return parts.join("/");
}

// ---------------------------------------------------------------------------
// One binding entry, in the two shapes a build declares it.
// ---------------------------------------------------------------------------

/** What one entry is: a binding Morph keeps, a secret, or why it is refused. */
export type SiteEntryAdmission =
  | Readonly<{ kind: "binding"; binding: DeclaredSiteBinding }>
  | Readonly<{ kind: "secret"; secret: DeclaredSiteSecret }>
  | Readonly<{ kind: "unknown-type" }>
  | SiteBindingRefusal;

/** The Cloudflare Build Output's names for the five types. */
const BUILD_OUTPUT_TYPES: Readonly<Record<string, SiteBindingType | "secret">> = {
  d1: "d1",
  r2: "r2",
  kv: "kv",
  "analytics-engine": "analytics_engine",
  "send-email": "send_email",
  "rate-limit": "ratelimit",
  secret: "secret",
};

function unknownOption(
  where: string,
  name: string,
  field: string,
  configFile: string,
): SiteBindingRefusal {
  return refused(
    "SITE_BINDING_OPTION_UNSUPPORTED",
    `${where} sets ${field} on the binding ${name}. Morph keeps only the options it has checked for a Theme's own resources, so an unknown option is refused rather than dropped. Remove "${field}" from ${name} in ${configFile}.`,
  );
}

function remoteRefusal(
  where: string,
  name: string,
  configFile: string,
): SiteBindingRefusal {
  return refused(
    "NATIVE_REMOTE_BINDING",
    `${where} sets remote on the binding ${name}. Builds and previews never connect to a Cloudflare account; the published site is bound to its own resources by Morph. Remove "remote" from ${name} in ${configFile}.`,
  );
}

/** `dev: { remote }` of the Build Output: only `remote: false` or absent. */
function checkBuildOutputDev(
  dev: unknown,
  where: string,
  name: string,
  configFile: string,
): SiteBindingRefusal | null {
  if (dev === undefined) return null;
  if (!isRecord(dev)) return unknownOption(where, name, "dev", configFile);
  for (const [field, value] of Object.entries(dev)) {
    if (field === "remote") {
      if (value === true) return remoteRefusal(where, name, configFile);
      if (value === false || value === undefined) continue;
    }
    return unknownOption(where, name, `dev.${field}`, configFile);
  }
  return null;
}

function emailOptions(
  senders: unknown,
  destination: unknown,
  where: string,
  name: string,
  configFile: string,
):
  | Readonly<{
      allowedSenderAddresses: readonly string[];
      destinationAddress: string | null;
    }>
  | SiteBindingRefusal {
  if (senders === undefined || (Array.isArray(senders) && senders.length === 0)) {
    return refused(
      "SITE_EMAIL_SENDER_UNRESTRICTED",
      `${where} declares the send_email binding ${name} without allowed sender addresses. A Theme's mail binding must name the addresses it sends from. Add allowedSenderAddresses to ${name} in ${configFile}.`,
    );
  }
  if (
    !Array.isArray(senders) ||
    senders.length > MAX_EMAIL_ADDRESSES ||
    !senders.every(isSiteEmailAddress) ||
    new Set(senders.map((s: string) => s.toLowerCase())).size !== senders.length
  ) {
    return refused(
      "SITE_BINDING_INVALID",
      `${where} lists allowed sender addresses for ${name} that are not distinct e-mail addresses (at most ${MAX_EMAIL_ADDRESSES}). Fix them in ${configFile}.`,
    );
  }
  if (destination !== undefined && !isSiteEmailAddress(destination)) {
    return refused(
      "SITE_BINDING_INVALID",
      `${where} sets a destination address for ${name} that is not an e-mail address. Fix it in ${configFile}.`,
    );
  }
  return {
    allowedSenderAddresses: [...(senders as string[])],
    destinationAddress: (destination as string | undefined) ?? null,
  };
}

function rateLimitOptions(
  simple: unknown,
  where: string,
  name: string,
  configFile: string,
): Readonly<{ limit: number; period: 10 | 60 }> | SiteBindingRefusal {
  if (
    !isRecord(simple) ||
    Object.keys(simple).some((field) => field !== "limit" && field !== "period") ||
    !isRateLimitLimit(simple.limit) ||
    !isRateLimitPeriod(simple.period)
  ) {
    return refused(
      "SITE_BINDING_INVALID",
      `${where} sets the rate limit ${name} to something other than a whole positive limit per 10 or 60 seconds. Set simple: { limit, period: 10 | 60 } on ${name} in ${configFile}.`,
    );
  }
  return { limit: simple.limit, period: simple.period };
}

/**
 * One `env` entry of the Cloudflare Build Output
 * (`.cloudflare/output/v1/workers/default/worker.config.json`), whose shapes
 * are `@cloudflare/vite-plugin` 2's strict schemas. `assets`, `text` and
 * `json` are the caller's; any type not listed here is `unknown-type`.
 */
export function admitBuildOutputEntry(
  name: string,
  entry: unknown,
  where: string,
  configFile: string,
): SiteEntryAdmission {
  const rawType = isRecord(entry) ? entry.type : undefined;
  const type =
    typeof rawType === "string" && Object.hasOwn(BUILD_OUTPUT_TYPES, rawType)
      ? BUILD_OUTPUT_TYPES[rawType]
      : undefined;
  if (!type || !isRecord(entry)) return { kind: "unknown-type" };
  const allowed: Record<typeof type, readonly string[]> = {
    // Resource identifiers are accepted here only to be dropped.
    d1: ["type", "name", "id", "dev"],
    r2: ["type", "name", "dev"],
    kv: ["type", "id", "dev"],
    analytics_engine: ["type", "dataset", "dev"],
    send_email: ["type", "allowedSenderAddresses", "destinationAddress", "dev"],
    ratelimit: ["type", "namespace", "simple"],
    secret: ["type"],
  };
  for (const field of Object.keys(entry)) {
    if (!allowed[type].includes(field)) {
      return unknownOption(where, name, field, configFile);
    }
  }
  const dev = checkBuildOutputDev(entry.dev, where, name, configFile);
  if (dev) return dev;
  switch (type) {
    case "secret":
      return { kind: "secret", secret: { name } };
    case "d1":
      return { kind: "binding", binding: { name, type, migrationsDir: null } };
    case "r2":
    case "kv":
    case "analytics_engine":
      return { kind: "binding", binding: { name, type } };
    case "send_email": {
      const options = emailOptions(
        entry.allowedSenderAddresses,
        entry.destinationAddress,
        where,
        name,
        configFile,
      );
      if ("ok" in options) return options;
      return { kind: "binding", binding: { name, type, ...options } };
    }
    case "ratelimit": {
      if (typeof entry.namespace !== "string") {
        return refused(
          "SITE_BINDING_INVALID",
          `${where} declares the rate limit ${name} without a namespace. Fix it in ${configFile}.`,
        );
      }
      const options = rateLimitOptions(entry.simple, where, name, configFile);
      if ("ok" in options) return options;
      return { kind: "binding", binding: { name, type, ...options } };
    }
  }
}

/** The Wrangler config keys of the five types, and secrets. */
export const WRANGLER_SITE_BINDING_KEYS = {
  d1_databases: "d1",
  r2_buckets: "r2",
  kv_namespaces: "kv",
  analytics_engine_datasets: "analytics_engine",
  send_email: "send_email",
  ratelimits: "ratelimit",
} as const satisfies Record<string, SiteBindingType>;
export type WranglerSiteBindingKey = keyof typeof WRANGLER_SITE_BINDING_KEYS;

export function isWranglerSiteBindingKey(
  key: string,
): key is WranglerSiteBindingKey {
  return Object.hasOwn(WRANGLER_SITE_BINDING_KEYS, key);
}

/** Wrangler's routing keys: ignored with a notice, never deployed. */
export const WRANGLER_ROUTING_KEYS = ["routes", "route"] as const;

/**
 * One entry of a Wrangler binding list (`d1_databases[0]`, ...), in the
 * shape a project's `wrangler.jsonc` writes it.
 */
export function admitWranglerEntry(
  key: WranglerSiteBindingKey,
  index: number,
  entry: unknown,
  file: string,
): SiteEntryAdmission {
  const type = WRANGLER_SITE_BINDING_KEYS[key];
  const at = `${key}[${index}]`;
  const nameField = type === "send_email" || type === "ratelimit" ? "name" : "binding";
  if (!isRecord(entry) || typeof entry[nameField] !== "string") {
    return refused(
      "SITE_BINDING_INVALID",
      `${file} declares ${at} without a "${nameField}" naming it. Fix ${at} in ${file}.`,
    );
  }
  const name = entry[nameField] as string;
  const allowed: Record<SiteBindingType, readonly string[]> = {
    d1: ["binding", "database_id", "database_name", "preview_database_id", "migrations_dir", "remote"],
    r2: ["binding", "bucket_name", "preview_bucket_name", "remote"],
    kv: ["binding", "id", "preview_id", "remote"],
    analytics_engine: ["binding", "dataset"],
    send_email: ["name", "allowed_sender_addresses", "destination_address", "remote"],
    ratelimit: ["name", "namespace_id", "simple"],
  };
  for (const field of Object.keys(entry)) {
    if (!allowed[type].includes(field)) {
      return unknownOption(file, name, `${at}.${field}`, file);
    }
  }
  if (entry.remote === true) return remoteRefusal(file, name, file);
  if (entry.remote !== undefined && entry.remote !== false) {
    return unknownOption(file, name, `${at}.remote`, file);
  }
  switch (type) {
    case "d1": {
      let migrationsDir: string | null = null;
      if (entry.migrations_dir !== undefined) {
        migrationsDir = normalizeMigrationsDir(entry.migrations_dir);
        if (migrationsDir === null) {
          return refused(
            "SITE_BINDING_INVALID",
            `${file} sets ${at}.migrations_dir to a path that is not a folder inside the project. Use a relative path such as "migrations".`,
          );
        }
      }
      return { kind: "binding", binding: { name, type, migrationsDir } };
    }
    case "r2":
    case "kv":
    case "analytics_engine":
      return { kind: "binding", binding: { name, type } };
    case "send_email": {
      const options = emailOptions(
        entry.allowed_sender_addresses,
        entry.destination_address,
        file,
        name,
        file,
      );
      if ("ok" in options) return options;
      return { kind: "binding", binding: { name, type, ...options } };
    }
    case "ratelimit": {
      const options = rateLimitOptions(entry.simple, file, name, file);
      if ("ok" in options) return options;
      return { kind: "binding", binding: { name, type, ...options } };
    }
  }
}

/**
 * `secrets: { required: ["NAME", ...] }` of a Wrangler config: the names a
 * Worker reads as secrets. Nothing else in it is accepted.
 */
export function admitWranglerSecrets(
  value: unknown,
  file: string,
): readonly DeclaredSiteSecret[] | SiteBindingRefusal {
  if (value === undefined) return [];
  if (
    !isRecord(value) ||
    Object.keys(value).some((field) => field !== "required") ||
    !Array.isArray(value.required) ||
    !value.required.every((name) => typeof name === "string")
  ) {
    return refused(
      "SITE_SECRET_INVALID",
      `${file} sets secrets to something other than { "required": ["NAME", ...] }. Fix "secrets" in ${file}.`,
    );
  }
  return (value.required as string[]).map((name) => ({ name }));
}

// ---------------------------------------------------------------------------
// The whole declaration.
// ---------------------------------------------------------------------------

/**
 * The declaration from the entries a build admitted: each name valid,
 * unique among every name of the Worker's env (`otherNames`: its assets
 * binding and variables), none reserved, at most five of a type and
 * `SITE_SECRET_MAX` secrets.
 */
export function finishSiteBindingDeclaration(input: {
  bindings: readonly DeclaredSiteBinding[];
  secrets: readonly DeclaredSiteSecret[];
  ignoredRoutingKeys: readonly string[];
  otherNames?: readonly string[];
  file: string;
}): SiteBindingDeclaration | SiteBindingRefusal {
  const seen = new Set(input.otherNames ?? []);
  for (const { name } of [...input.bindings, ...input.secrets]) {
    if (!SITE_BINDING_NAME.test(name)) {
      return refused(
        "SITE_BINDING_INVALID",
        `${input.file} declares ${JSON.stringify(name).slice(0, 80)}, which is not a binding name: letters, digits and underscores, not starting with a digit. Rename it.`,
      );
    }
    if (MORPH_RESERVED_NAME.test(name)) {
      return refused(
        "NATIVE_BINDING_NAME_CLASH",
        `${input.file} declares ${name}. Names starting with MORPH_ are reserved for what Morph puts in the Theme Worker's env. Rename it.`,
      );
    }
    if (seen.has(name)) {
      return refused(
        "NATIVE_BINDING_NAME_CLASH",
        `${input.file} declares ${name} twice; each name in the Worker's env must be unique. Rename one of them.`,
      );
    }
    seen.add(name);
  }
  for (const type of SITE_BINDING_TYPES) {
    const count = input.bindings.filter((binding) => binding.type === type).length;
    if (count > SITE_BINDING_MAX_PER_TYPE) {
      return refused(
        "SITE_BINDING_LIMIT",
        `${input.file} declares ${count} ${type} bindings; a Theme can have at most ${SITE_BINDING_MAX_PER_TYPE} of each type. Remove some.`,
      );
    }
  }
  if (input.secrets.length > SITE_SECRET_MAX) {
    return refused(
      "SITE_BINDING_LIMIT",
      `${input.file} declares ${input.secrets.length} secrets; a Theme can have at most ${SITE_SECRET_MAX}. Remove some.`,
    );
  }
  return {
    bindings: [...input.bindings],
    secrets: [...input.secrets],
    ignoredRoutingKeys: [...new Set(input.ignoredRoutingKeys)],
  };
}

/** Whether a declaration declares anything a manifest records. */
export function isEmptySiteBindingDeclaration(
  declaration: SiteBindingDeclaration,
): boolean {
  return (
    declaration.bindings.length === 0 &&
    declaration.secrets.length === 0 &&
    declaration.ignoredRoutingKeys.length === 0
  );
}

/**
 * The notice for routing settings a Theme's config sets and Morph ignores:
 * Morph serves the storefront on the domains connected in Settings > Domains
 * and deploys every Theme Worker with no route, no workers.dev address and
 * no preview URLs. `detail` lists what each key held (domains), when known.
 */
export function ignoredRoutingNotice(
  file: string,
  keys: readonly string[],
  domains: readonly string[] = [],
): SiteBindingNotice {
  const listed = domains.filter((domain) => typeof domain === "string").slice(0, 10);
  return {
    code: "SITE_ROUTING_IGNORED",
    message: `${file} sets ${keys.join(", ")}${listed.length > 0 ? ` (${listed.join(", ")})` : ""}. Morph serves the site on the domains connected in Settings > Domains, with no workers.dev or preview address, so ${keys.length === 1 ? "this setting was" : "these settings were"} ignored. Connect a domain in Settings > Domains.`,
  };
}

// ---------------------------------------------------------------------------
// The stored declaration, read back.
// ---------------------------------------------------------------------------

const DECLARED_FIELDS: Record<SiteBindingType, readonly string[]> = {
  d1: ["name", "type", "migrationsDir"],
  r2: ["name", "type"],
  kv: ["name", "type"],
  analytics_engine: ["name", "type"],
  send_email: ["name", "type", "allowedSenderAddresses", "destinationAddress"],
  ratelimit: ["name", "type", "limit", "period"],
};

function readDeclaredBinding(value: unknown): DeclaredSiteBinding | null {
  if (!isRecord(value) || typeof value.name !== "string") return null;
  const type = value.type;
  if (typeof type !== "string" || !(SITE_BINDING_TYPES as readonly string[]).includes(type))
    return null;
  const fields = DECLARED_FIELDS[type as SiteBindingType];
  if (
    Object.keys(value).length !== fields.length ||
    !fields.every((field) => Object.hasOwn(value, field))
  )
    return null;
  const name = value.name;
  switch (type as SiteBindingType) {
    case "d1": {
      const dir = value.migrationsDir;
      if (dir !== null && normalizeMigrationsDir(dir) !== dir) return null;
      return { name, type: "d1", migrationsDir: dir as string | null };
    }
    case "r2":
      return { name, type: "r2" };
    case "kv":
      return { name, type: "kv" };
    case "analytics_engine":
      return { name, type: "analytics_engine" };
    case "send_email": {
      const senders = value.allowedSenderAddresses;
      const destination = value.destinationAddress;
      if (
        !Array.isArray(senders) ||
        senders.length === 0 ||
        senders.length > MAX_EMAIL_ADDRESSES ||
        !senders.every(isSiteEmailAddress) ||
        (destination !== null && !isSiteEmailAddress(destination))
      )
        return null;
      return {
        name,
        type: "send_email",
        allowedSenderAddresses: [...senders],
        destinationAddress: destination as string | null,
      };
    }
    case "ratelimit":
      if (!isRateLimitLimit(value.limit) || !isRateLimitPeriod(value.period))
        return null;
      return { name, type: "ratelimit", limit: value.limit, period: value.period };
  }
}

/**
 * A declaration read from a stored manifest: exactly the shape this module
 * writes, held to the same name and count rules, or a refusal. Fail closed:
 * an unknown type, field or value refuses the whole declaration.
 */
export function readSiteBindingDeclaration(
  value: unknown,
): SiteBindingDeclaration | SiteBindingRefusal {
  const invalid = refused(
    "SITE_BINDING_DECLARATION_INVALID",
    "The build's stored site binding declaration is not one this Morph writes; it is not deployed.",
  );
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 3 ||
    !Array.isArray(value.bindings) ||
    !Array.isArray(value.secrets) ||
    !Array.isArray(value.ignoredRoutingKeys)
  )
    return invalid;
  const bindings: DeclaredSiteBinding[] = [];
  for (const entry of value.bindings) {
    const binding = readDeclaredBinding(entry);
    if (!binding) return invalid;
    bindings.push(binding);
  }
  const secrets: DeclaredSiteSecret[] = [];
  for (const entry of value.secrets) {
    if (!isRecord(entry) || Object.keys(entry).length !== 1 || typeof entry.name !== "string")
      return invalid;
    secrets.push({ name: entry.name });
  }
  if (!value.ignoredRoutingKeys.every((key) => typeof key === "string" && SITE_BINDING_NAME.test(key)))
    return invalid;
  return finishSiteBindingDeclaration({
    bindings,
    secrets,
    ignoredRoutingKeys: value.ignoredRoutingKeys as string[],
    file: "The stored declaration",
  });
}

/** The stored declaration of a manifest, `null` when it records none. */
export function readManifestSiteBindings(
  manifest: Readonly<{ siteBindings?: unknown }> | null | undefined,
): SiteBindingDeclaration | null | SiteBindingRefusal {
  const value = manifest?.siteBindings;
  if (value === undefined) return null;
  return readSiteBindingDeclaration(value);
}

// ---------------------------------------------------------------------------
// The resolved bindings, held to the declaration (deployment plan layer).
// ---------------------------------------------------------------------------

const D1_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KV_ID = /^[0-9a-f]{32}$/i;
/** D1 database and R2 bucket names as Cloudflare accepts them. */
const RESOURCE_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const ANALYTICS_DATASET_NAME = /^[A-Za-z0-9_-]{1,63}$/;
const RATELIMIT_NAMESPACE = /^[1-9][0-9]{0,9}$/;

const RESOLVED_FIELDS: Record<SiteBindingType, readonly string[]> = {
  d1: ["name", "type", "databaseId", "databaseName"],
  r2: ["name", "type", "bucketName"],
  kv: ["name", "type", "namespaceId"],
  analytics_engine: ["name", "type", "dataset"],
  send_email: ["name", "type", "allowedSenderAddresses", "destinationAddress"],
  ratelimit: ["name", "type", "namespaceId", "limit", "period"],
};

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/**
 * Whether `resolved` binds exactly what `declaration` declares: one entry
 * per declared binding, by name and type, with the declared options and a
 * well-formed resource identifier, and nothing else. The refusal names the
 * binding, never an identifier.
 *
 * This is the shape check only. Which resources a storefront may bind (its
 * own rows, never Morph's own resources) is the resolver's and the deny
 * list's (site-bindings provisioning), which run before the plan.
 */
export function checkResolvedSiteBindings(
  declaration: SiteBindingDeclaration,
  resolved: readonly ResolvedSiteBinding[] | undefined,
): readonly ResolvedSiteBinding[] | SiteBindingRefusal {
  if (declaration.bindings.length === 0) {
    if (resolved && resolved.length > 0) {
      return refused(
        "SITE_BINDING_UNDECLARED",
        "Morph was given resources for a build that declares none; nothing is bound.",
      );
    }
    return [];
  }
  if (!resolved) {
    return refused(
      "SITE_BINDING_UNMAPPED",
      `The build declares ${declaration.bindings.map((binding) => binding.name).join(", ")}, and no resources were resolved for them. Nothing was deployed; the previous release stays live.`,
    );
  }
  const byName = new Map<string, ResolvedSiteBinding>();
  for (const entry of resolved) {
    const fields = isRecord(entry) ? RESOLVED_FIELDS[entry.type as SiteBindingType] : undefined;
    if (
      !fields ||
      Object.keys(entry).length !== fields.length ||
      !fields.every((field) => Object.hasOwn(entry, field)) ||
      byName.has(entry.name)
    ) {
      return refused(
        "SITE_BINDING_INVALID",
        `A resolved binding${isRecord(entry) && typeof entry.name === "string" ? ` (${entry.name})` : ""} is not in the shape Morph deploys, or is listed twice.`,
      );
    }
    byName.set(entry.name, entry);
  }
  const out: ResolvedSiteBinding[] = [];
  for (const declared of declaration.bindings) {
    const entry = byName.get(declared.name);
    if (!entry) {
      return refused(
        "SITE_BINDING_UNMAPPED",
        `The build declares ${declared.name} (${declared.type}), and no resource was resolved for it. Nothing was deployed; the previous release stays live.`,
      );
    }
    byName.delete(declared.name);
    const mismatch = refused(
      "SITE_BINDING_INVALID",
      `The resource resolved for ${declared.name} does not match what the build declares (${declared.type}).`,
    );
    if (entry.type !== declared.type) return mismatch;
    switch (entry.type) {
      case "d1":
        if (!D1_ID.test(entry.databaseId) || !RESOURCE_NAME.test(entry.databaseName))
          return mismatch;
        break;
      case "r2":
        if (!RESOURCE_NAME.test(entry.bucketName)) return mismatch;
        break;
      case "kv":
        if (!KV_ID.test(entry.namespaceId)) return mismatch;
        break;
      case "analytics_engine":
        if (!ANALYTICS_DATASET_NAME.test(entry.dataset)) return mismatch;
        break;
      case "send_email": {
        const want = declared as Extract<DeclaredSiteBinding, { type: "send_email" }>;
        if (
          !Array.isArray(entry.allowedSenderAddresses) ||
          !sameList(entry.allowedSenderAddresses, want.allowedSenderAddresses) ||
          entry.destinationAddress !== want.destinationAddress
        )
          return mismatch;
        break;
      }
      case "ratelimit": {
        const want = declared as Extract<DeclaredSiteBinding, { type: "ratelimit" }>;
        if (
          !RATELIMIT_NAMESPACE.test(entry.namespaceId) ||
          entry.limit !== want.limit ||
          entry.period !== want.period
        )
          return mismatch;
        break;
      }
    }
    out.push(entry);
  }
  if (byName.size > 0) {
    return refused(
      "SITE_BINDING_UNDECLARED",
      `Resources were resolved for ${[...byName.keys()].join(", ")}, which the build does not declare; nothing is bound.`,
    );
  }
  return out;
}

/** Whether a value is a refusal of this module. */
export function isSiteBindingRefusal(value: unknown): value is SiteBindingRefusal {
  return isRecord(value) && value.ok === false && typeof value.message === "string";
}

export { declaresSomething as siteSettingDeclaresSomething };
