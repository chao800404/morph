/**
 * Morph's own Cloudflare resources: the set a site binding may never point at
 * (theme-owned-bindings plan §3b, the deny lock).
 *
 * Two sources, both required:
 *
 * - `MORPH_SELF_RESOURCES`, a Core Worker var generated at build time from the
 *   very Wrangler config Core is built with (`deriveMorphSelfResources`, wired
 *   in `vite.config.ts`), so it lists what this Core binds in this deployment:
 *   D1 ids and names, KV ids, R2 names, queue names, ratelimit namespaces and
 *   the Worker's own name.
 * - `STATIC_PRODUCTION_SELF_RESOURCES`, the production resources named in the
 *   plan, which no generated list can be trusted to carry (another Worker's,
 *   or the production Core's when this is staging).
 *
 * A self list that is missing, unparseable or implausibly empty refuses every
 * deploy that binds anything: "could not read" never passes for "nothing of
 * Morph's here".
 */

export const MORPH_SELF_RESOURCES_VAR = "MORPH_SELF_RESOURCES";
const FORMAT_VERSION = 1;

export type MorphSelfResources = Readonly<{
  d1Ids: readonly string[];
  d1Names: readonly string[];
  kvIds: readonly string[];
  r2Names: readonly string[];
  analyticsEngineDatasets?: readonly string[];
  queueNames: readonly string[];
  ratelimitNamespaceIds: readonly string[];
  workerNames: readonly string[];
}>;

/** Production resources, from the plan (§3b). Never shrinks without the owner. */
export const STATIC_PRODUCTION_SELF_RESOURCES: MorphSelfResources = Object.freeze({
  d1Ids: [],
  d1Names: ["morph-d1-global", "cms", "cloudflare-cms-auth-db", "better-auth-cloudflare-d1"],
  kvIds: [],
  r2Names: ["morph-r2-global", "cloudflare-cms-auth-files", "cloudflare-cms-upload"],
  analyticsEngineDatasets: [],
  queueNames: [],
  ratelimitNamespaceIds: [],
  workerNames: ["morph", "cloudflare-cms-auth", "morph-stg-m1"],
});

type ConfigSection = {
  name?: unknown;
  d1_databases?: unknown;
  kv_namespaces?: unknown;
  r2_buckets?: unknown;
  analytics_engine_datasets?: unknown;
  queues?: unknown;
  ratelimits?: unknown;
  unsafe?: unknown;
};

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function field(entry: unknown, key: string): string | null {
  if (!entry || typeof entry !== "object") return null;
  const value = (entry as Record<string, unknown>)[key];
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function collect(section: ConfigSection, into: Record<keyof MorphSelfResources, Set<string>>) {
  const name = field(section, "name");
  if (name) into.workerNames.add(name);
  for (const d1 of asArray(section.d1_databases)) {
    for (const key of ["database_id", "preview_database_id"]) {
      const id = field(d1, key);
      if (id) into.d1Ids.add(id);
    }
    const dbName = field(d1, "database_name");
    if (dbName) into.d1Names.add(dbName);
  }
  for (const kv of asArray(section.kv_namespaces)) {
    for (const key of ["id", "preview_id"]) {
      const id = field(kv, key);
      if (id) into.kvIds.add(id);
    }
  }
  for (const r2 of asArray(section.r2_buckets)) {
    for (const key of ["bucket_name", "preview_bucket_name"]) {
      const bucket = field(r2, key);
      if (bucket) into.r2Names.add(bucket);
    }
  }
  for (const ae of asArray(section.analytics_engine_datasets)) {
    const dataset = field(ae, "dataset");
    if (dataset) into.analyticsEngineDatasets.add(dataset);
  }
  const queues = (section.queues ?? {}) as { producers?: unknown; consumers?: unknown };
  for (const entry of [...asArray(queues.producers), ...asArray(queues.consumers)]) {
    const queue = field(entry, "queue");
    if (queue) into.queueNames.add(queue);
  }
  for (const limit of asArray(section.ratelimits)) {
    const namespace = field(limit, "namespace_id");
    if (namespace) into.ratelimitNamespaceIds.add(namespace);
  }
  for (const binding of asArray((section.unsafe as { bindings?: unknown } | undefined)?.bindings)) {
    if (field(binding, "type") === "ratelimit") {
      const namespace = field(binding, "namespace_id");
      if (namespace) into.ratelimitNamespaceIds.add(namespace);
    }
  }
}

/**
 * Morph's resources as a Wrangler config declares them: the top level and
 * every `env` block, so a config's other environments are denied too.
 */
export function deriveMorphSelfResources(config: unknown): MorphSelfResources {
  const into = {
    d1Ids: new Set<string>(),
    d1Names: new Set<string>(),
    kvIds: new Set<string>(),
    r2Names: new Set<string>(),
    analyticsEngineDatasets: new Set<string>(),
    queueNames: new Set<string>(),
    ratelimitNamespaceIds: new Set<string>(),
    workerNames: new Set<string>(),
  };
  if (config && typeof config === "object") {
    collect(config as ConfigSection, into);
    const envs = (config as { env?: unknown }).env;
    if (envs && typeof envs === "object") {
      for (const section of Object.values(envs as Record<string, unknown>)) {
        if (section && typeof section === "object") collect(section as ConfigSection, into);
      }
    }
  }
  return {
    d1Ids: [...into.d1Ids].sort(),
    d1Names: [...into.d1Names].sort(),
    kvIds: [...into.kvIds].sort(),
    r2Names: [...into.r2Names].sort(),
    ...(into.analyticsEngineDatasets.size > 0
      ? { analyticsEngineDatasets: [...into.analyticsEngineDatasets].sort() }
      : {}),
    queueNames: [...into.queueNames].sort(),
    ratelimitNamespaceIds: [...into.ratelimitNamespaceIds].sort(),
    workerNames: [...into.workerNames].sort(),
  };
}

export function serializeMorphSelfResources(resources: MorphSelfResources): string {
  return JSON.stringify({ v: FORMAT_VERSION, ...resources });
}

export type ParsedSelfResources =
  | { ok: true; resources: MorphSelfResources }
  | { ok: false; problem: string };

const KEYS: readonly (keyof MorphSelfResources)[] = [
  "d1Ids",
  "d1Names",
  "kvIds",
  "r2Names",
  "queueNames",
  "ratelimitNamespaceIds",
  "workerNames",
];

/**
 * The generated var, read strictly, merged with the static production list.
 * Fails on a missing var, bad JSON, an unknown version, a non-string entry,
 * or a list with no D1 database or no Worker name (every Core binds its
 * `DATABASE` and has a name, so an empty list means the generation broke).
 */
export function readMorphSelfResources(raw: unknown): ParsedSelfResources {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { ok: false, problem: `${MORPH_SELF_RESOURCES_VAR} is not set on this Morph deployment` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, problem: `${MORPH_SELF_RESOURCES_VAR} is not valid JSON` };
  }
  if (!parsed || typeof parsed !== "object" || (parsed as { v?: unknown }).v !== FORMAT_VERSION) {
    return { ok: false, problem: `${MORPH_SELF_RESOURCES_VAR} has an unknown format` };
  }
  const record = parsed as Record<string, unknown>;
  const out = {} as Record<keyof MorphSelfResources, string[]>;
  for (const key of KEYS) {
    const list = record[key];
    if (!Array.isArray(list) || !list.every((item) => typeof item === "string" && item !== "")) {
      return { ok: false, problem: `${MORPH_SELF_RESOURCES_VAR}.${key} is not a list of names` };
    }
    out[key] = [...new Set([...(list as string[]), ...(STATIC_PRODUCTION_SELF_RESOURCES[key] ?? [])])];
  }
  const rawAe = record.analyticsEngineDatasets;
  if (rawAe !== undefined) {
    if (!Array.isArray(rawAe) || !rawAe.every((item) => typeof item === "string" && item !== "")) {
      return { ok: false, problem: `${MORPH_SELF_RESOURCES_VAR}.analyticsEngineDatasets is not a list of names` };
    }
    out.analyticsEngineDatasets = [
      ...new Set([...(rawAe as string[]), ...(STATIC_PRODUCTION_SELF_RESOURCES.analyticsEngineDatasets ?? [])]),
    ];
  } else {
    out.analyticsEngineDatasets = [...(STATIC_PRODUCTION_SELF_RESOURCES.analyticsEngineDatasets ?? [])];
  }
  if (!(record.d1Ids as string[]).length || !(record.workerNames as string[]).length) {
    return { ok: false, problem: `${MORPH_SELF_RESOURCES_VAR} lists no D1 database or no Worker; it cannot be Core's own list` };
  }
  return { ok: true, resources: out };
}

export type SelfResourceCandidate = Readonly<{ id?: string | null; name?: string | null }>;

/**
 * Why a candidate is one of Morph's own resources, or null. Ids and names are
 * compared across every kind (a KV id equal to a D1 id is still Morph's), names
 * case-insensitively.
 */
export function selfResourceMatch(
  self: MorphSelfResources,
  candidate: SelfResourceCandidate,
): string | null {
  const id = candidate.id?.trim().toLowerCase() || null;
  const name = candidate.name?.trim().toLowerCase() || null;
  const ids = [...self.d1Ids, ...self.kvIds, ...self.ratelimitNamespaceIds].map((value) => value.toLowerCase());
  const names = [
    ...self.d1Names,
    ...self.r2Names,
    ...(self.analyticsEngineDatasets ?? []),
    ...self.queueNames,
    ...self.workerNames,
  ].map((value) => value.toLowerCase());
  if (id && (ids.includes(id) || names.includes(id))) return `id ${candidate.id} is one of Morph's own resources`;
  if (name && (names.includes(name) || ids.includes(name))) return `name ${candidate.name} is one of Morph's own resources`;
  return null;
}
