import type { AuthorSteps, NativePrebuildStep } from "./native-prebuild-step";
import { isWorkerFirstList } from "./worker-first";
import { startWorkersPreset } from "./start-workers-preset";
import { resolveThemeStartServerEntry } from "../compiler/theme-start-toolchain";
import { callsCloudflarePlugin } from "./config-source";
import {
  isIgnoredThemeProjectFile,
  isPackageManagerConfigPath,
  isReservedWorkspaceSourcePath,
} from "../compiler/theme-workspace-path";
import type { ThemeNpmrcUse } from "../compiler/theme-dependency-install";
import { parseJsonc } from "./jsonc";
import {
  WRANGLER_ROUTING_KEYS,
  WRANGLER_SITE_BINDING_KEYS,
  admitWranglerEntry,
  admitWranglerSecrets,
  finishSiteBindingDeclaration,
  ignoredRoutingNotice,
  isWranglerSiteBindingKey,
  type SiteBindingAdmission,
} from "../site-bindings/site-binding-admission";
import type { DeclaredSiteBinding } from "../site-bindings/site-binding-types";
import {
  asThemeBuildOutputs,
  heldThemeBuildOutputFile,
  type ThemeBuildOutputFile,
  type ThemeBuildOutputsInput,
} from "../compiler/theme-build-outputs";
import {
  DEPLOY_ENV_IDENTITY_KEYS,
  selectWranglerEnvironment,
} from "./wrangler-environment";

/**
 * The parts of a native build that belong to the Cloudflare deployment
 * target, not to a framework.
 *
 * docs/astro-theme-plan.md 2.3. Any framework Morph builds natively deploys
 * through the Cloudflare Vite plugin: the project's own Wrangler config is
 * copied for Morph to supply through `CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH`,
 * bindings Morph cannot map yet are refused, and the plugin's record of what
 * it built (`.wrangler/deploy/config.json`) says where the Worker and its
 * static assets are. None of that depends on how the framework lays out its
 * project, so each framework adapter uses this module instead of carrying a
 * copy. What a framework adds — its config file, its wrapper, its command —
 * stays in that framework's module.
 */

/** Where Morph's copy of the project's Wrangler config goes in the workspace. */
export const NATIVE_WRANGLER_CONFIG_PATH = ".morph/wrangler.json";
/** Where the Cloudflare Vite plugin records the config it built for deploying. */
export const NATIVE_DEPLOY_CONFIG_PATH = ".wrangler/deploy/config.json";

const WRANGLER_CONFIG_FILES = ["wrangler.jsonc", "wrangler.json"] as const;

/**
 * Bindings Morph cannot provide yet. They are mapped to Morph's own resources
 * in a later step (docs/start-native-import-plan.md, 基礎設施對應); until then a
 * project that declares one is refused rather than built against nothing.
 */
const BINDING_KEYS = [
  "d1_databases",
  "kv_namespaces",
  "r2_buckets",
  "durable_objects",
  "queues",
  "services",
  "vectorize",
  "hyperdrive",
  "ai",
  "browser",
  "workflows",
  "dispatch_namespaces",
  "mtls_certificates",
  "send_email",
  "secrets_store_secrets",
] as const;

type SourceFile = Readonly<{ path: string; content: string }>;

/** How a native build runs, or why it cannot. */
export type NativeThemeBuildPlan =
  | Readonly<{
      ok: true;
      /** The project's files, prepared for the build, plus Morph's own files. */
      workspaceFiles: readonly SourceFile[];
      /** Environment the build runs with. */
      env: Readonly<Record<string, string>>;
      command: readonly string[];
      /** A validated project-relative entry, never a shell command. */
      assetScript?: string;
      /** Optional validated literal Node prebuild scripts executed offline before `command`. */
      authorSteps?: AuthorSteps;
      prebuildSteps?: readonly NativePrebuildStep[];
      /** Optional post-build official Wrangler Pages Functions compile step. */
      pagesFunctionsCompile?: Readonly<{ args: readonly string[] }>;
      /** Non-blocking notices for the author, reported with the build. */
      warnings?: readonly NativeBuildWarning[];
    }>
  | NativeBuildRefusal;

export type NativeBuildRefusal = Readonly<{
  ok: false;
  code: string;
  message: string;
}>;

/** A notice that does not stop the build (for example, an ignored file). */
export type NativeBuildWarning = Readonly<{
  code: string;
  message: string;
  /** Workspace-relative path the notice is about, when there is one. */
  path?: string;
}>;

export const refuseNativeBuild = (
  code: string,
  message: string,
): NativeBuildRefusal => ({
  ok: false,
  code,
  message: `${code}: ${message}`,
});

/**
 * The bindings a Wrangler config — the project's, or the one a build wrote —
 * declares that Morph cannot map yet. Top level and `previews` alike: both
 * come from the same author setting.
 */
export function unmappedBindings(
  config: Readonly<Record<string, unknown>>,
): readonly string[] {
  const sections = [
    config,
    ...(config.previews && typeof config.previews === "object"
      ? [config.previews as Record<string, unknown>]
      : []),
  ];
  return BINDING_KEYS.filter((key) =>
    sections.some((section) => declaresSomething(section[key])),
  );
}

/**
 * Whether a binding field holds anything. Wrangler writes its normalised
 * config with every field present and empty (`durable_objects: { bindings:
 * [] }`, `queues: { producers: [], consumers: [] }`), so presence is not
 * declaration: an array declares something when it has an entry, an object
 * when any of its values does or is a plain value (`ai: { binding: "AI" }`).
 */
function declaresSomething(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") {
    return Object.values(value).some(
      (inner) =>
        inner !== undefined &&
        inner !== null &&
        (typeof inner !== "object" || declaresSomething(inner)),
    );
  }
  return true;
}

/**
 * Directories a native build's tools and Morph write in the workspace. A
 * project's source never supplies them: `.wrangler/` holds the Cloudflare
 * plugin's record of what it built (which the artifact is collected from) and
 * Miniflare's local state (which a prerender would read as its KV, D1 and
 * R2), and `.morph/` holds Morph's wrapper and the build's records. The same
 * rule a preview sync and both transports' sync writes apply
 * (`isReservedWorkspaceSourcePath`, theme-workspace-path.ts).
 */
export function refuseNativeReservedPaths(
  files: readonly Readonly<{ path: string }>[],
): NativeBuildRefusal | null {
  const reserved = files
    .map((file) => file.path)
    .filter(isReservedWorkspaceSourcePath);
  return reserved.length > 0
    ? refuseNativeBuild(
        "NATIVE_RESERVED_PATH",
        `The project carries ${reserved.slice(0, 5).join(", ")}${reserved.length > 5 ? ", …" : ""}; reserved workspace paths are written by the build itself and cannot come from the Theme's source.`,
      )
    : null;
}

// Only a Start project already targeting the Cloudflare Vite plugin can
// use a binding-free default. Never replace a different deployment config.
function startWorkerDefaults(
  files: ReadonlyMap<string, string>,
): string | null {
  if (files.has("cloudflare.config.ts")) return null;
  const config = [...files.keys()].find((path) =>
    /^vite\.config\.(ts|js|mjs)$/.test(path),
  );
  if (!config || !callsCloudflarePlugin(files.get(config)!)) return null;
  let manifest;
  try {
    manifest = JSON.parse(files.get("package.json") ?? "null");
  } catch {
    return null;
  }
  if (
    ![manifest?.dependencies, manifest?.devDependencies].some(
      (group) => typeof group?.["@cloudflare/vite-plugin"] === "string",
    )
  )
    return null;
  return JSON.stringify({
    name: "morph-start",
    main: resolveThemeStartServerEntry(
      [...files.keys()].map((path) => ({ path })),
    ),
    compatibility_date: "2025-09-02",
    compatibility_flags: ["nodejs_compat"],
  });
}

function canonicalReducedBindings(
  config: Readonly<Record<string, unknown>>,
  file: string,
): { ok: true; hasAny: boolean; bindings: DeclaredSiteBinding[]; signature: string } | NativeBuildRefusal {
  const bindings: DeclaredSiteBinding[] = [];
  let hasAny = false;
  for (const [key, value] of Object.entries(config)) {
    if (!isWranglerSiteBindingKey(key) || value === undefined) continue;
    hasAny = true;
    if (!Array.isArray(value)) {
      return refuseNativeBuild(
        "SITE_BINDING_INVALID",
        `${file} sets ${key} to something that is not a list. Fix "${key}" in ${file}.`,
      );
    }
    for (const [index, entry] of value.entries()) {
      const admitted = admitWranglerEntry(key, index, entry, file);
      if ("ok" in admitted) return refuseNativeBuild(admitted.code, admitted.message.slice(admitted.code.length + 2));
      if (admitted.kind !== "binding") {
        return refuseNativeBuild(
          "SITE_BINDING_INVALID",
          `${file} declares ${key}[${index}] in a shape Morph has not checked.`,
        );
      }
      bindings.push(admitted.binding);
    }
  }
  const sorted = [...bindings].sort((a, b) =>
    `${a.type}:${a.name}`.localeCompare(`${b.type}:${b.name}`),
  );
  return { ok: true, hasAny, bindings: sorted, signature: JSON.stringify(sorted) };
}

/**
 * Strips named `env.*` blocks when they differ ONLY in deployment identity
 * (`name`, `workers_dev`, `routes`, `route`) and/or resource IDs/names/datasets
 * for identical reduced site bindings (e.g. Atlas's `env.preview` and
 * `env.production` carrying different D1 UUIDs for the same `PLAYBACK_DB`).
 * Fails closed with `NATIVE_WRANGLER_ENVIRONMENTS` on any divergence.
 */
export function normalizeWranglerEnvironments(
  wrangler: Readonly<Record<string, unknown>>,
  file: string,
):
  | Readonly<{ ok: true; config: Record<string, unknown>; notices: readonly NativeBuildWarning[] }>
  | NativeBuildRefusal {
  if (wrangler.env === undefined) {
    return { ok: true, config: { ...wrangler }, notices: [] };
  }
  if (!isPlainObject(wrangler.env)) {
    return refuseNativeBuild(
      "NATIVE_WRANGLER_ENVIRONMENTS",
      `${file} sets env to something other than an object.`,
    );
  }
  const topBindings = canonicalReducedBindings(wrangler, file);
  if (!topBindings.ok) return topBindings;

  let expectedSignature = topBindings.hasAny ? topBindings.signature : null;
  let promotedBindings: DeclaredSiteBinding[] | null = null;
  for (const [envName, entry] of Object.entries(wrangler.env)) {
    if (!isPlainObject(entry)) {
      return refuseNativeBuild(
        "NATIVE_WRANGLER_ENVIRONMENTS",
        `${file} env.${envName} must be an object.`,
      );
    }
    for (const key of Object.keys(entry)) {
      if (!DEPLOY_ENV_IDENTITY_KEYS.has(key) && !isWranglerSiteBindingKey(key)) {
        return refuseNativeBuild(
          "NATIVE_WRANGLER_ENVIRONMENTS",
          `${file} env.${envName}.${key} differs outside deployment identity and site bindings. Move the settings to the top level and remove "env".`,
        );
      }
    }
    const envBindings = canonicalReducedBindings(entry, `${file} (env.${envName})`);
    if (!envBindings.ok) return envBindings;
    if (!envBindings.hasAny) continue;
    if (expectedSignature === null) {
      expectedSignature = envBindings.signature;
      promotedBindings = envBindings.bindings;
    } else if (envBindings.signature !== expectedSignature) {
      return refuseNativeBuild(
        "NATIVE_WRANGLER_ENVIRONMENTS",
        `${file} env.${envName} declares different binding names, types, or options than the other environments. Keep bindings identical across environments so Morph can map them cleanly.`,
      );
    }
  }

  const next: Record<string, unknown> = { ...wrangler };
  delete next.env;
  if (!topBindings.hasAny && promotedBindings) {
    for (const binding of promotedBindings) {
      const key = (Object.entries(WRANGLER_SITE_BINDING_KEYS).find(([, type]) => type === binding.type)?.[0]) as
        | keyof typeof WRANGLER_SITE_BINDING_KEYS
        | undefined;
      if (!key) continue;
      const list = (Array.isArray(next[key]) ? [...(next[key] as unknown[])] : []);
      if (binding.type === "d1") {
        list.push({ binding: binding.name, ...(binding.migrationsDir ? { migrations_dir: binding.migrationsDir } : {}) });
      } else if (binding.type === "r2" || binding.type === "kv" || binding.type === "analytics_engine") {
        list.push({ binding: binding.name });
      } else if (binding.type === "send_email") {
        list.push({
          name: binding.name,
          allowed_sender_addresses: [...binding.allowedSenderAddresses],
          ...(binding.destinationAddress ? { destination_address: binding.destinationAddress } : {}),
        });
      } else if (binding.type === "ratelimit") {
        list.push({ name: binding.name, simple: { limit: binding.limit, period: binding.period } });
      }
      next[key] = list;
    }
  }
  return {
    ok: true,
    config: next,
    notices: [
      {
        code: "NATIVE_IGNORED_DEPLOY_ENV",
        message:
          "Morph uses its own Worker name, domains, and isolated site resources. Named environment targets and resource identifiers are not applied.",
        path: file,
      },
    ],
  };
}

/**
 * Morph's copy of the project's Wrangler config, the file the Cloudflare
 * plugin is pointed at, or why the project's config cannot be supplied.
 *
 * Where present, a single `wrangler.jsonc` or `wrangler.json` is read
 * as written and declares no binding Morph cannot map.
 *
 * `contract: "start-ssr"` holds the config to the Wrangler key contract
 * (`checkNativeWranglerConfig`, author shape) and writes a copy carrying only
 * what the build may read (`nativeWranglerBuildCopy`). Without it — Astro's
 * planner — site resources go into the manifest, with no resource ids
 * supplied to the adapter. Other Astro configs retain their original shape.
 */
export function planNativeWranglerConfig(
  byPath: ReadonlyMap<string, string>,
  options: Readonly<{ contract?: "start-ssr" }> = {},
):
  | Readonly<{
      ok: true;
      file: SourceFile;
      /** Non-blocking notices (ignored routing settings), contract only. */
      notices?: readonly NativeBuildWarning[];
    }>
  | NativeBuildRefusal {
  if (options.contract === "start-ssr") {
    const refused = refuseNativeProjectFiles([...byPath.keys()]);
    if (refused) return refused;
  }
  const wranglerConfigs = WRANGLER_CONFIG_FILES.filter((path) =>
    byPath.has(path),
  );
  const preset =
    options.contract === "start-ssr" && !wranglerConfigs.length
      ? startWorkersPreset(byPath)
      : null;
  const defaults = preset
    ? JSON.stringify({
        ...preset.worker,
        main: resolveThemeStartServerEntry([...byPath.keys()].map((path) => ({ path }))),
      })
    : options.contract === "start-ssr" && !wranglerConfigs.length
      ? startWorkerDefaults(byPath)
      : null;
  if (!defaults && wranglerConfigs.length !== 1) {
    return refuseNativeBuild(
      "NATIVE_WRANGLER_CONFIG",
      wranglerConfigs.length === 0
        ? options.contract === "start-ssr"
          ? "Morph could not verify the Cloudflare Vite plugin or find a root wrangler.jsonc or wrangler.json. Configurations generated during a Nitro build or by wrangler deploy are not available at this step. Morph currently requires @cloudflare/vite-plugin for native Start builds."
          : "The project has no wrangler.jsonc."
        : "The project has both wrangler.jsonc and wrangler.json.",
    );
  }
  const file = wranglerConfigs[0] ?? NATIVE_WRANGLER_CONFIG_PATH;
  let wrangler: Record<string, unknown>;
  try {
    const parsed = parseJsonc(defaults ?? byPath.get(file)!);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    wrangler = parsed as Record<string, unknown>;
  } catch (error) {
    return refuseNativeBuild(
      "NATIVE_WRANGLER_CONFIG",
      `${wranglerConfigs[0]} could not be read (${error instanceof Error ? error.message : "invalid"}).`,
    );
  }
  const environment = selectWranglerEnvironment(wrangler, {
    file,
    packageJson: byPath.get("package.json"),
  });
  if (!environment.ok) return environment;
  wrangler = environment.config;
  const environmentNotices = environment.notice ? [environment.notice] : [];
  if (options.contract === "start-ssr") {
    // Only deployment identities can vary. Never pick an environment or
    // silently discard bindings, code, variables or runtime options.
    const deploymentOnly = isPlainObject(wrangler.env) &&
      Object.values(wrangler.env).every((entry) => isPlainObject(entry) &&
        Object.keys(entry).every((key) =>
          ["name", "workers_dev", "routes", "route"].includes(key)));
    if (deploymentOnly) delete wrangler.env;
    const retired = retiredClasses(wrangler);
    const refused = checkNativeWranglerConfig(wrangler, {
      shape: "author",
      allowWorkerFirst: true,
      file,
    });
    if (refused) return refused;
    const copy = nativeWranglerBuildCopy(wrangler, byPath, file);
    if (!copy.ok) return copy;
    const site = declareNativeWranglerSiteBindings(wrangler, file);
    const notices: NativeBuildWarning[] = site.ok
      ? site.notices.map((notice) => ({ ...notice, path: file }))
      : [];
    notices.push(...environmentNotices);
    if (deploymentOnly)
      notices.push({
        code: "NATIVE_IGNORED_DEPLOY_ENV",
        message: "Morph uses its own Worker name and domains. Named environment deployment targets are not applied.",
        path: file,
      });
    if (retired)
      notices.push({
        code: "NATIVE_RETIRED_MIGRATIONS",
        message:
          "The original Worker deleted all SQLite classes in this migration history. Morph creates a separate Worker without replaying those migrations.",
      });
    if (preset)
      notices.push({
        code: "NATIVE_NITRO_WORKERS",
        message:
          "Morph uses the Cloudflare Vite plugin for this Nitro cloudflare-module target in the isolated workspace.",
      });
    else if (defaults)
      notices.push({
        code: "NATIVE_WRANGLER_DEFAULTS",
        message:
          "No Wrangler file was provided. Morph uses a binding-free Start Worker with nodejs_compat and compatibility date 2025-09-02.",
      });
    return {
      ok: true,
      file: {
        path: NATIVE_WRANGLER_CONFIG_PATH,
        content: `${JSON.stringify(copy.config, null, 2)}\n`,
      },
      ...(notices.length ? { notices } : {}),
    };
  }
  const resources = checkedWranglerResources(wrangler, file);
  if (resources && !resources.ok) return resources;
  if (resources) {
    // Astro 14 must keep its adapter entry point. Strip deployment inputs
    // without applying Start's entry-point rewriting.
    for (const key of Object.keys(WRANGLER_SITE_BINDING_KEYS)) delete wrangler[key];
    delete wrangler.secrets;
    delete wrangler.account_id;
    for (const key of WRANGLER_ROUTING_KEYS) delete wrangler[key];
  }
  const declaredBindings = unmappedBindings(wrangler);
  if (declaredBindings.length > 0) {
    return refuseNativeBuild(
      "NATIVE_BINDINGS_UNMAPPED",
      `${wranglerConfigs[0]} declares ${declaredBindings.join(", ")}, which Morph cannot map to its own resources yet.`,
    );
  }
  return {
    ok: true,
    file: {
      path: NATIVE_WRANGLER_CONFIG_PATH,
      content: `${JSON.stringify(wrangler, null, 2)}\n`,
    },
    ...(resources || environmentNotices.length
      ? { notices: [...environmentNotices, ...(resources?.notices ?? [])] }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// The Wrangler key contract (render plan v2 step 1, design section 2).
//
// One table, read in two shapes:
//
// - `author`: the project's own `wrangler.jsonc`, checked when the build is
//   planned, so a refusal names the file and the setting the author wrote;
// - `emitted`: the Worker config the Cloudflare Vite plugin wrote
//   (`runtime/server/wrangler.json` in the artifact), checked again when the
//   artifact is collected and when it is deployed. It carries the adapter's
//   normalised defaults, which are accepted only as the exact values the
//   pinned adapter writes.
//
// Every key Morph has not decided on is refused (fail closed), nested keys
// included. The deploy config is never copied from either shape: it is built
// from the plan (sandbox-wrangler-theme-worker-deployer.ts), which takes
// only what this contract keeps.
//
// Scope: only builds whose immutable compiler identity is the native Start
// build's (`isNativeWranglerContractArtifact`, theme-worker-deployment-plan.ts).
// Astro and every platform build keep the checks they had before the
// contract, so the deploy config of every artifact built before it is
// unchanged.
// ---------------------------------------------------------------------------

/** The shapes the contract reads. */
export type NativeWranglerConfigShape = "author" | "emitted";

/** The emitted Worker config, as a refusal names it. */
export const NATIVE_EMITTED_WORKER_CONFIG_LABEL =
  "runtime/server/wrangler.json (the Worker config the build wrote)";

type Refuse = Readonly<{
  kind: "refuse";
  code: string;
  why: string;
  remedy: string;
  /** Refused even when empty: the key is not one an author file has at all. */
  always?: true;
}>;

/**
 * What the contract does with a key:
 * - `keep`: validated, then carried into the deploy config;
 * - `override`: validated; Morph writes its own value at deploy;
 * - `ignore`: never read, never deployed, and stripped from the copy the
 *   build reads;
 * - `binding`: refused once it declares anything (no binding is mapped in
 *   step 1); in the emitted shape, an empty value is accepted only as the
 *   pinned adapter's exact default;
 * - `default`: emitted shape only, accepted only as the adapter's exact
 *   default value;
 * - `refuse`: refused once it declares anything (`always`: when present).
 */
type KeyRule =
  | Readonly<{ kind: "keep" }>
  | Readonly<{ kind: "override" }>
  | Readonly<{ kind: "ignore" }>
  | Readonly<{ kind: "binding" }>
  | Readonly<{ kind: "default" }>
  /**
   * Author shape only: a Theme's own resource or secret, admitted by the
   * shared rule (`declareNativeWranglerSiteBindings`), never copied into the
   * build's config; the manifest records the reduced declaration.
   */
  | Readonly<{ kind: "site" }>
  /** Author shape only: a routing setting, ignored with a notice. */
  | Readonly<{ kind: "routing" }>
  | Refuse;

const refuse = (code: string, why: string, remedy: string): Refuse => ({
  kind: "refuse",
  code,
  why,
  remedy,
});

const KEEP = { kind: "keep" } as const;
const OVERRIDE = { kind: "override" } as const;
const IGNORE = { kind: "ignore" } as const;
const BINDING = { kind: "binding" } as const;
const DEFAULT = { kind: "default" } as const;
const SITE = { kind: "site" } as const;
const ROUTING = { kind: "routing" } as const;

const UNSUPPORTED_BUNDLING = refuse(
  "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
  "The Cloudflare Vite plugin builds the Worker; Wrangler's own bundling and source settings do not apply, and source maps are not deployed",
  'Remove "{key}" and configure the build in the Vite config',
);
const UNSUPPORTED_MODULE_RULES = refuse(
  "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
  "Morph deploys the prebuilt output with its own module rules",
  'Remove "{key}"',
);
const UNSUPPORTED_SCHEDULE = refuse(
  "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
  "Scheduled and queue-driven invocations are not available to Theme Workers yet",
  'Remove "{key}"',
);
const UNSUPPORTED_LOG_DESTINATION = refuse(
  "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
  "It would send the storefront's logs and traces to a destination Morph does not control",
  'Remove "{key}"; only observability.enabled is kept',
);
const UNSUPPORTED_PREVIEWS = refuse(
  "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
  "Morph runs its own previews; a Theme cannot configure Cloudflare preview environments",
  'Remove "{key}"',
);
const ROUTE_CLAIM = refuse(
  "NATIVE_ROUTE_CLAIM",
  "Morph serves the storefront on its connected domains through Core; a Theme Worker cannot claim routes or domains",
  'Remove "{key}" and connect the domain in Settings > Domains',
);
const DEPLOY_TARGET = refuse(
  "NATIVE_DEPLOY_TARGET",
  "Morph deploys every Theme Worker to Morph's own Cloudflare account",
  'Remove "{key}"',
);
const ENVIRONMENTS = refuse(
  "NATIVE_WRANGLER_ENVIRONMENTS",
  "Morph deploys one Theme Worker, and neither the build nor the deploy script says which Wrangler environment is production",
  'Name it in package.json, as in "deploy": "wrangler deploy --env production", or move the settings to the top level and remove "{key}"',
);
const SECRETS = refuse(
  "NATIVE_SECRET_UNMAPPED",
  "Secrets reach a Theme Worker only from Morph",
  'Remove "{key}"; put non-secret values in "vars"',
);

/**
 * Every binding kind Wrangler knows, the union of the two lists that checked
 * bindings before the contract (the build's `BINDING_KEYS`, the deployment
 * plan's forbidden list) and the kinds the pinned adapter writes. None is
 * mapped in step 1.
 */
const CONTRACT_BINDING_KEYS = [
  "d1_databases",
  "kv_namespaces",
  "r2_buckets",
  "durable_objects",
  "migrations",
  "queues",
  "services",
  "vectorize",
  "hyperdrive",
  "analytics_engine_datasets",
  "ai",
  "browser",
  "workflows",
  "pipelines",
  "dispatch_namespaces",
  "mtls_certificates",
  "send_email",
  "secrets_store_secrets",
  "images",
  "media",
  "containers",
  "cloudchamber",
  "version_metadata",
  "wasm_modules",
  "text_blobs",
  "data_blobs",
  "unsafe",
  "unsafe_hello_world",
  "exports",
  "connect",
  "ai_search_namespaces",
  "ai_search",
  "agent_memory",
  "k2",
  "artifacts",
  "flagship",
  "worker_loaders",
  "ratelimits",
  "vpc_services",
  "vpc_networks",
  "logfwdr",
] as const;

/** Adapter bookkeeping the plugin adds to the config it writes. */
const ADAPTER_METADATA_KEYS = [
  "configPath",
  "userConfigPath",
  "topLevelName",
  "definedEnvironments",
] as const;

/**
 * The key table. One row per top-level key, with its rule in each shape.
 * A key in neither column is refused as unknown.
 */
const WRANGLER_KEY_TABLE: Readonly<
  Record<string, Readonly<{ author: KeyRule; emitted: KeyRule }>>
> = {
  name: { author: OVERRIDE, emitted: OVERRIDE },
  main: { author: KEEP, emitted: KEEP },
  compatibility_date: { author: KEEP, emitted: KEEP },
  // KEEP: the build's flags are deployed as written. A production deployment
  // also adds `global_fetch_strictly_public`, written once beside them, and
  // refuses `global_fetch_private_origin`, which cannot be combined with it
  // (THEME_WORKER_PLATFORM_COMPATIBILITY_FLAGS in
  // theme-worker-deployment-plan.ts). That is platform deploy config, as
  // `name` and `workers_dev` are: the author's wrangler.jsonc is never edited,
  // and managed Starter and Astro builds get it the same way. Build Preview
  // deploys the build's flags only.
  compatibility_flags: { author: KEEP, emitted: KEEP },
  assets: { author: KEEP, emitted: KEEP },
  vars: { author: KEEP, emitted: KEEP },
  observability: { author: KEEP, emitted: KEEP },
  // The Worker's own cache, which Morph keys by release and content
  // (service/theme-worker-page-cache.ts).
  cache: { author: KEEP, emitted: KEEP },
  workers_dev: { author: OVERRIDE, emitted: OVERRIDE },
  preview_urls: { author: OVERRIDE, emitted: OVERRIDE },
  no_bundle: { author: UNSUPPORTED_MODULE_RULES, emitted: DEFAULT },
  rules: { author: UNSUPPORTED_MODULE_RULES, emitted: DEFAULT },
  jsx_factory: { author: UNSUPPORTED_BUNDLING, emitted: DEFAULT },
  jsx_fragment: { author: UNSUPPORTED_BUNDLING, emitted: DEFAULT },
  python_modules: { author: UNSUPPORTED_BUNDLING, emitted: DEFAULT },
  triggers: { author: UNSUPPORTED_SCHEDULE, emitted: DEFAULT },
  previews: { author: UNSUPPORTED_PREVIEWS, emitted: DEFAULT },
  account_id: { author: DEPLOY_TARGET, emitted: DEPLOY_TARGET },
  env: { author: ENVIRONMENTS, emitted: ENVIRONMENTS },
  legacy_env: { author: ENVIRONMENTS, emitted: ENVIRONMENTS },
  tail_consumers: {
    author: UNSUPPORTED_LOG_DESTINATION,
    emitted: UNSUPPORTED_LOG_DESTINATION,
  },
  streaming_tail_consumers: {
    author: UNSUPPORTED_LOG_DESTINATION,
    emitted: UNSUPPORTED_LOG_DESTINATION,
  },
  logpush: {
    author: UNSUPPORTED_LOG_DESTINATION,
    emitted: UNSUPPORTED_LOG_DESTINATION,
  },
  limits: { author: KEEP, emitted: KEEP },
  placement: { author: KEEP, emitted: KEEP },
  ...Object.fromEntries(
    [
      "build",
      "site",
      "alias",
      "define",
      "minify",
      "keep_names",
      "tsconfig",
      "upload_source_maps",
      "find_additional_modules",
      "base_dir",
      "preserve_file_names",
      "node_compat",
    ].map((key) => [
      key,
      { author: UNSUPPORTED_BUNDLING, emitted: UNSUPPORTED_BUNDLING },
    ]),
  ),
  ...Object.fromEntries(
    CONTRACT_BINDING_KEYS.map((key) => [
      key,
      { author: BINDING, emitted: BINDING },
    ]),
  ),
  // A Theme's own resources and secrets (theme-owned-bindings plan §3 a, d):
  // admitted in the author's file, stripped from the build's copy, so the
  // emitted config still declares none (an emitted list is refused).
  ...Object.fromEntries(
    Object.keys(WRANGLER_SITE_BINDING_KEYS).map((key) => [
      key,
      { author: SITE, emitted: BINDING },
    ]),
  ),
  secrets: { author: SITE, emitted: SECRETS },
  // Routing (§3 c): Morph serves the site on its connected domains, so the
  // author's routes are ignored with a notice and never deployed.
  ...Object.fromEntries(
    WRANGLER_ROUTING_KEYS.map((key) => [
      key,
      { author: ROUTING, emitted: ROUTE_CLAIM },
    ]),
  ),
  $schema: { author: IGNORE, emitted: IGNORE },
  dev: { author: IGNORE, emitted: IGNORE },
  keep_vars: { author: IGNORE, emitted: IGNORE },
  send_metrics: { author: IGNORE, emitted: IGNORE },
  ...Object.fromEntries(
    ADAPTER_METADATA_KEYS.map((key) => [
      key,
      // An author file carrying the adapter's bookkeeping is not a config
      // Morph knows how to read.
      {
        author: {
          ...refuse(
            "NATIVE_WRANGLER_SETTING_UNKNOWN",
            "It is bookkeeping the Cloudflare plugin writes into its own output, not an author setting",
            'Remove "{key}"',
          ),
          always: true,
        },
        emitted: IGNORE,
      },
    ]),
  ),
};

/**
 * The exact values the pinned `@cloudflare/vite-plugin` writes for the keys
 * it fills in whatever the author wrote (measured on the Starter v32 and
 * native Start builds of 2026-11-27, service/__fixtures__/
 * theme-worker-emitted-configs.json). A different value means the author set
 * something, or the adapter changed: either way it is refused until the
 * table says what to do with it.
 */
const PINNED_ADAPTER_DEFAULTS: Readonly<Record<string, readonly unknown[]>> = {
  no_bundle: [true],
  // The Cloudflare plugin and Nitro emit the same positive globs in opposite orders.
  rules: [
    [{ type: "ESModule", globs: ["**/*.js", "**/*.mjs"] }],
    [{ type: "ESModule", globs: ["**/*.mjs", "**/*.js"] }],
  ],
  jsx_factory: ["React.createElement"],
  jsx_fragment: ["React.Fragment"],
  python_modules: [{ exclude: ["**/*.pyc"] }],
  triggers: [{}, { crons: [] }],
  previews: [{}],
  durable_objects: [{ bindings: [] }],
  queues: [{ producers: [], consumers: [] }],
  logfwdr: [{ bindings: [] }],
  exports: [{}],
  cloudchamber: [{}],
};

/** What an emitted binding kind may hold when nothing is declared. */
function isPinnedDefault(key: string, value: unknown): boolean {
  const defaults = PINNED_ADAPTER_DEFAULTS[key];
  if (defaults)
    return defaults.some((candidate) => deepEqual(candidate, value));
  // Every other binding kind the adapter writes is an empty list.
  return Array.isArray(value) && value.length === 0;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => deepEqual(item, b[index]))
    );
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every(
        (key) =>
          Object.prototype.hasOwnProperty.call(b, key) &&
          deepEqual(a[key], b[key]),
      )
    );
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What Wrangler accepts as a binding or variable name. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Names Morph reserves for what it puts in a Theme Worker's env. */
const MORPH_RESERVED_NAME = /^MORPH_/i;
/** Cloudflare's per-Worker variable limits (Workers platform limits). */
const MAX_VARS = 64;
const MAX_VAR_BYTES = 5 * 1024;

const ASSET_ROUTING_KEYS = [
  "run_worker_first",
  "html_handling",
  "not_found_handling",
] as const;
const OBSERVABILITY_DESTINATION_KEYS = [
  "head_sampling_rate",
  "logs",
  "traces",
] as const;

const contractRefusal = (
  code: string,
  file: string,
  setting: string,
  why: string,
  remedy: string,
  verb = "sets",
): NativeBuildRefusal =>
  refuseNativeBuild(code, `${file} ${verb} ${setting}. ${why}. ${remedy}.`);

/** `kv_namespaces (binding "CACHE")`: the names a binding entry declares. */
function describeBinding(key: string, value: unknown): string {
  const names = new Set<string>();
  const visit = (node: unknown) => {
    if (Array.isArray(node)) node.forEach(visit);
    else if (isPlainObject(node)) {
      for (const field of ["binding", "name", "class_name"]) {
        if (typeof node[field] === "string") {
          names.add(node[field] as string);
          return;
        }
      }
      Object.values(node).forEach(visit);
    }
  };
  visit(value);
  const listed = [...names].slice(0, 3).map((name) => `"${name}"`);
  return listed.length > 0
    ? `${key} (binding ${listed.join(", ")}${names.size > 3 ? ", …" : ""})`
    : key;
}

/** `d1_databases[0]`: where a `remote` setting sits in a binding entry. */
function findRemote(value: unknown, at: string): string | null {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findRemote(item, `${at}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (isPlainObject(value)) {
    if (value.remote === true) return at;
    for (const [field, inner] of Object.entries(value)) {
      const found = findRemote(inner, `${at}.${field}`);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Whether a Wrangler config — the project's or the one a build wrote — holds
 * everything the Wrangler key contract allows and nothing else, read in the
 * given shape. The first refusal, or `null`.
 *
 * `file` names the config in the refusal: `wrangler.jsonc` for the author's,
 * `NATIVE_EMITTED_WORKER_CONFIG_LABEL` for the build's.
 */
export function checkNativeWranglerConfig(
  config: unknown,
  options: Readonly<{ shape: NativeWranglerConfigShape; file: string; allowWorkerFirst?: boolean }>,
): NativeBuildRefusal | null {
  const { shape, file } = options;
  if (!isPlainObject(config)) {
    return refuseNativeBuild(
      "NATIVE_WRANGLER_CONFIG",
      `${file} is not a JSON object.`,
    );
  }
  for (const [key, value] of Object.entries(config)) {
    const row = WRANGLER_KEY_TABLE[key];
    if (!row) {
      return contractRefusal(
        "NATIVE_WRANGLER_SETTING_UNKNOWN",
        file,
        key,
        "Morph deploys only the Wrangler settings it has checked, so a new or misspelled setting is refused rather than dropped",
        `Remove "${key}"`,
      );
    }
    if (shape === "author" && key === "migrations" && retiredClasses(config))
      continue;
    const rule = row[shape];
    const refused = checkKey(key, value, rule, options);
    if (refused) return refused;
  }
  if (
    typeof config.compatibility_date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(config.compatibility_date)
  ) {
    // Without one Wrangler takes the day of the build, so the same source
    // would run differently by when it was built. `main` is optional, as it
    // is for the plugin (an assets-only Worker); when set it is checked above.
    return refuseNativeBuild(
      "NATIVE_WRANGLER_CONFIG",
      `${file} sets no compatibility_date. The Worker's runtime behaviour is pinned by it. Add "compatibility_date": "YYYY-MM-DD".`,
    );
  }
  const registry = checkNameRegistry(config, file);
  if (registry) return registry;
  if (shape === "author") {
    const site = declareNativeWranglerSiteBindings(config, file);
    if (!site.ok) return refuseNativeBuild(site.code, site.message.slice(site.code.length + 2));
  }
  return null;
}

/**
 * A Theme's own resources and secrets from the author's Wrangler config,
 * by the shared admission rule (site-bindings/site-binding-admission.ts):
 * reduced to names, types and kept options, every resource id dropped, and
 * every name unique among the Worker's env (its assets binding and `vars`
 * included). Routing settings it sets are listed, for a notice.
 */
export function declareNativeWranglerSiteBindings(
  config: Readonly<Record<string, unknown>>,
  file: string,
): SiteBindingAdmission {
  const bindings: DeclaredSiteBinding[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (!isWranglerSiteBindingKey(key) || value === undefined) continue;
    if (!Array.isArray(value)) {
      return {
        ok: false,
        code: "SITE_BINDING_INVALID",
        message: `SITE_BINDING_INVALID: ${file} sets ${key} to something that is not a list. Fix "${key}" in ${file}.`,
      };
    }
    for (const [index, entry] of value.entries()) {
      const admitted = admitWranglerEntry(key, index, entry, file);
      if ("ok" in admitted) return admitted;
      if (admitted.kind !== "binding") {
        return {
          ok: false,
          code: "SITE_BINDING_INVALID",
          message: `SITE_BINDING_INVALID: ${file} declares ${key}[${index}] in a shape Morph has not checked.`,
        };
      }
      bindings.push(admitted.binding);
    }
  }
  const secrets = admitWranglerSecrets(config.secrets, file);
  if ("ok" in secrets) return secrets;
  const ignoredRoutingKeys: string[] = [];
  const domains: string[] = [];
  for (const key of WRANGLER_ROUTING_KEYS) {
    const value = config[key];
    if (!declaresSomething(value)) continue;
    ignoredRoutingKeys.push(key);
    for (const entry of Array.isArray(value) ? value : [value]) {
      if (typeof entry === "string") domains.push(entry);
      else if (isPlainObject(entry) && typeof entry.pattern === "string")
        domains.push(entry.pattern);
    }
  }
  const otherNames: string[] = [];
  if (isPlainObject(config.assets) && typeof config.assets.binding === "string")
    otherNames.push(config.assets.binding);
  if (isPlainObject(config.vars)) otherNames.push(...Object.keys(config.vars));
  const declaration = finishSiteBindingDeclaration({
    bindings,
    secrets,
    ignoredRoutingKeys,
    otherNames,
    file,
  });
  if ("ok" in declaration) return declaration;
  return {
    ok: true,
    declaration,
    notices:
      ignoredRoutingKeys.length > 0
        ? [ignoredRoutingNotice(file, ignoredRoutingKeys, domains)]
        : [],
  };
}

function invalidType(file: string, key: string, expected: string) {
  return refuseNativeBuild(
    "NATIVE_WRANGLER_CONFIG",
    `${file} sets ${key} to a value Wrangler does not accept here. It must be ${expected}. Fix "${key}".`,
  );
}

function checkKey(
  key: string,
  value: unknown,
  rule: KeyRule,
  { shape, file, allowWorkerFirst }: Readonly<{ shape: NativeWranglerConfigShape; file: string; allowWorkerFirst?: boolean }>,
): NativeBuildRefusal | null {
  switch (rule.kind) {
    case "ignore":
    case "routing":
      // `routing` is never deployed (ignored with a notice).
      return null;
    case "site": {
      // Admitted as a whole after every key is checked
      // (`declareNativeWranglerSiteBindings`); `remote` is named here, in
      // the same form as for every other binding.
      const remote = findRemote(value, key);
      return remote
        ? contractRefusal(
            "NATIVE_REMOTE_BINDING",
            file,
            `remote: true on ${remote}`,
            "Builds never connect to a Cloudflare account",
            'Remove "remote"',
          )
        : null;
    }
    case "default":
      return isPinnedDefault(key, value)
        ? null
        : contractRefusal(
            "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
            file,
            key,
            "It differs from the value the pinned Cloudflare plugin writes, so the project or the plugin set something Morph does not deploy",
            `Remove "${key}" from wrangler.jsonc`,
          );
    case "refuse":
      return rule.always || declaresSomething(value)
        ? contractRefusal(
            rule.code,
            file,
            key,
            rule.why,
            rule.remedy.replaceAll("{key}", key),
          )
        : null;
    case "binding": {
      const remote = findRemote(value, key);
      if (remote) {
        return contractRefusal(
          "NATIVE_REMOTE_BINDING",
          file,
          `remote: true on ${remote}`,
          "Builds never connect to a Cloudflare account",
          'Remove "remote"',
        );
      }
      if (declaresSomething(value)) {
        return contractRefusal(
          "NATIVE_BINDINGS_UNMAPPED",
          file,
          describeBinding(key, value),
          "Morph does not provide this resource to Themes yet",
          "Remove it, or read data through the Morph SDK",
          "declares",
        );
      }
      return shape === "emitted" && !isPinnedDefault(key, value)
        ? contractRefusal(
            "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
            file,
            key,
            "It differs from the value the pinned Cloudflare plugin writes, so the project or the plugin set something Morph does not deploy",
            `Remove "${key}" from wrangler.jsonc`,
          )
        : null;
    }
    case "override":
      if (key === "name" && typeof value !== "string") {
        return invalidType(file, key, "a string");
      }
      if (
        (key === "workers_dev" || key === "preview_urls") &&
        typeof value !== "boolean"
      ) {
        return invalidType(file, key, "true or false");
      }
      return null;
    case "keep":
      return checkKeptKey(key, value, file, allowWorkerFirst);
  }
}

/**
 * What Cloudflare allows an invocation unless a Worker asks for more. A Theme
 * may ask for less; more CPU is more cost, which is the store's to decide.
 */
const WORKER_LIMIT_DEFAULTS = { cpu_ms: 30_000, subrequests: 10_000 } as const;

/** The settings of a Worker config that are deployed as the project wrote them. */
export type KeptWorkerSettings = Readonly<{
  vars: Readonly<Record<string, unknown>>;
  /** `observability.enabled` as the build set it; `false` when unset. */
  observabilityEnabled: boolean;
  limits?: Readonly<Record<string, unknown>>;
  placement?: Readonly<Record<string, unknown>>;
}>;

export function keptWorkerSettings(
  config: Readonly<Record<string, unknown>>,
): KeptWorkerSettings {
  const { vars, observability, limits, placement } = config;
  const some = (value: unknown): value is Record<string, unknown> =>
    isPlainObject(value) && Object.keys(value).length > 0;
  return {
    vars: isPlainObject(vars) ? { ...vars } : {},
    observabilityEnabled:
      isPlainObject(observability) && observability.enabled === true,
    ...(some(limits) ? { limits: { ...limits } } : {}),
    ...(some(placement) ? { placement: { ...placement } } : {}),
  };
}

/** The first refusal of those settings, for a config not held to the whole contract. */
export function checkKeptWorkerSettings(
  config: Readonly<Record<string, unknown>>,
  file: string,
): NativeBuildRefusal | null {
  for (const key of ["vars", "limits", "placement"]) {
    if (config[key] === undefined) continue;
    const refused = checkKeptKey(key, config[key], file);
    if (refused) return refused;
  }
  return checkNameRegistry(config as Record<string, unknown>, file);
}

function checkKeptKey(
  key: string,
  value: unknown,
  file: string,
  allowWorkerFirst = false,
): NativeBuildRefusal | null {
  switch (key) {
    case "main":
      return typeof value === "string"
        ? null
        : invalidType(file, key, "a string");
    case "compatibility_date":
      return typeof value === "string"
        ? null
        : invalidType(file, key, 'a date, "YYYY-MM-DD"');
    case "compatibility_flags":
      return Array.isArray(value) &&
        value.every((flag) => typeof flag === "string")
        ? null
        : invalidType(file, key, "a list of strings");
    case "assets": {
      if (!isPlainObject(value)) return invalidType(file, key, "an object");
      for (const [field, inner] of Object.entries(value)) {
        if (allowWorkerFirst && field === "run_worker_first" && isWorkerFirstList(inner)) continue;
        if ((ASSET_ROUTING_KEYS as readonly string[]).includes(field)) {
          return contractRefusal(
            "NATIVE_WRANGLER_ASSET_ROUTING",
            file,
            `assets.${field}`,
            "It decides whether a request reaches a static file or the Worker first, and Core decides the storefront's routing",
            `Remove "assets.${field}"`,
          );
        }
        if (field === "directory") {
          if (typeof inner !== "string") {
            return invalidType(file, "assets.directory", "a path");
          }
          continue;
        }
        if (field === "binding") {
          if (typeof inner !== "string" || !ENV_NAME.test(inner)) {
            return invalidType(file, "assets.binding", "a binding name");
          }
          continue;
        }
        return contractRefusal(
          "NATIVE_WRANGLER_SETTING_UNKNOWN",
          file,
          `assets.${field}`,
          "Morph deploys only the Wrangler settings it has checked, so a new or misspelled setting is refused rather than dropped",
          `Remove "assets.${field}"`,
        );
      }
      return null;
    }
    case "observability": {
      if (!isPlainObject(value)) return invalidType(file, key, "an object");
      for (const [field, inner] of Object.entries(value)) {
        if (
          field === "logs" &&
          Object.keys(value).length === 1 &&
          isPlainObject(inner) &&
          Object.keys(inner).length === 1 &&
          typeof inner.enabled === "boolean"
        )
          continue;
        if (field === "enabled") {
          if (typeof inner !== "boolean") {
            return invalidType(file, "observability.enabled", "true or false");
          }
          continue;
        }
        if (
          (OBSERVABILITY_DESTINATION_KEYS as readonly string[]).includes(field)
        ) {
          return contractRefusal(
            UNSUPPORTED_LOG_DESTINATION.code,
            file,
            `observability.${field}`,
            "Morph controls log sampling and destinations for Theme Workers, whose logs can hold shopper data",
            `Remove "observability.${field}"; only observability.enabled is kept`,
          );
        }
        return contractRefusal(
          "NATIVE_WRANGLER_SETTING_UNKNOWN",
          file,
          `observability.${field}`,
          "Morph deploys only the Wrangler settings it has checked, so a new or misspelled setting is refused rather than dropped",
          `Remove "observability.${field}"`,
        );
      }
      return null;
    }
    case "cache": {
      if (!isPlainObject(value)) return invalidType(file, key, "an object");
      for (const [field, inner] of Object.entries(value)) {
        if (field === "enabled") {
          if (typeof inner !== "boolean") {
            return invalidType(file, "cache.enabled", "true or false");
          }
          continue;
        }
        return contractRefusal(
          "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
          file,
          `cache.${field}`,
          "Morph keeps a release's cached pages apart from every other release's, so only turning the cache on or off is the project's",
          `Remove "cache.${field}"; only cache.enabled is kept`,
        );
      }
      return null;
    }
    case "limits": {
      if (!isPlainObject(value)) return invalidType(file, key, "an object");
      for (const [field, inner] of Object.entries(value)) {
        const most = Object.hasOwn(WORKER_LIMIT_DEFAULTS, field)
          ? WORKER_LIMIT_DEFAULTS[field as keyof typeof WORKER_LIMIT_DEFAULTS]
          : undefined;
        if (most === undefined) {
          return contractRefusal(
            "NATIVE_WRANGLER_SETTING_UNKNOWN",
            file,
            `limits.${field}`,
            "Morph deploys only the Wrangler settings it has checked, so a new or misspelled setting is refused rather than dropped",
            `Remove "limits.${field}"`,
          );
        }
        if (typeof inner !== "number" || !Number.isInteger(inner) || inner < 1) {
          return invalidType(file, `limits.${field}`, "a whole number above zero");
        }
        if (inner > most) {
          return contractRefusal(
            "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
            file,
            `limits.${field} to ${inner}`,
            `A Theme Worker's limit can be lowered, not raised above Cloudflare's default of ${most}`,
            `Set "limits.${field}" to ${most} or less, or remove it`,
          );
        }
      }
      return null;
    }
    case "placement": {
      if (!isPlainObject(value)) return invalidType(file, key, "an object");
      const fields = Object.keys(value);
      const places = ["region", "host", "hostname"].filter((field) => fields.includes(field));
      const valid =
        Object.entries(value).every(([, inner]) => typeof inner === "string" && inner !== "") &&
        (places.length === 1
          ? fields.every((field) => field === "mode" || field === places[0]) &&
            (value.mode === undefined || value.mode === "targeted")
          : places.length === 0 &&
            fields.every((field) => field === "mode" || field === "hint") &&
            (value.mode === "smart" || value.mode === "off"));
      return valid
        ? null
        : invalidType(file, key, 'one of Wrangler\'s forms: { "mode": "smart" }, { "mode": "off" }, or one "region", "host" or "hostname"');
    }
    case "vars": {
      if (!isPlainObject(value)) return invalidType(file, key, "an object");
      const entries = Object.entries(value);
      if (entries.length > MAX_VARS) {
        return contractRefusal(
          "NATIVE_VARS_INVALID",
          file,
          `${entries.length} vars`,
          `A Worker can have at most ${MAX_VARS} variables`,
          "Remove some",
        );
      }
      for (const [name, inner] of entries) {
        // Names only: a variable's value never appears in a message.
        if (!ENV_NAME.test(name)) {
          return contractRefusal(
            "NATIVE_VARS_INVALID",
            file,
            `vars.${JSON.stringify(name)}`,
            "A variable's name is read as env.<name>, so it must be letters, digits and underscores, not starting with a digit",
            "Rename it",
          );
        }
        if (
          inner === null ||
          inner === undefined ||
          !["string", "number", "boolean", "object"].includes(typeof inner)
        ) {
          return contractRefusal(
            "NATIVE_VARS_INVALID",
            file,
            `vars.${name}`,
            "A variable is a string or a JSON value, not null",
            "Give it a value or remove it",
          );
        }
        const size = new TextEncoder().encode(
          typeof inner === "string" ? inner : JSON.stringify(inner),
        ).byteLength;
        if (size > MAX_VAR_BYTES) {
          return contractRefusal(
            "NATIVE_VARS_INVALID",
            file,
            `vars.${name}`,
            `A variable can be at most ${MAX_VAR_BYTES} bytes; this one is ${size}`,
            "Shorten it, or read the data through the Morph SDK",
          );
        }
      }
      return null;
    }
  }
  return null;
}

/**
 * The Theme Worker's env name registry: every name the Worker reads from
 * `env` — its variables, its assets binding, and (none yet) the bindings and
 * secrets Morph provides — is unique, and none is one Morph reserves.
 */
function checkNameRegistry(
  config: Record<string, unknown>,
  file: string,
): NativeBuildRefusal | null {
  const registry = new Map<string, string>();
  const names: Array<[string, string]> = [];
  if (
    isPlainObject(config.assets) &&
    typeof config.assets.binding === "string"
  ) {
    names.push([config.assets.binding, "assets.binding"]);
  }
  if (isPlainObject(config.vars)) {
    for (const name of Object.keys(config.vars))
      names.push([name, `vars.${name}`]);
  }
  for (const [name, setting] of names) {
    if (MORPH_RESERVED_NAME.test(name)) {
      return contractRefusal(
        "NATIVE_BINDING_NAME_CLASH",
        file,
        setting,
        "Names starting with MORPH_ are reserved for what Morph puts in the Theme Worker's env",
        "Rename it",
      );
    }
    const earlier = registry.get(name);
    if (earlier) {
      return contractRefusal(
        "NATIVE_BINDING_NAME_CLASH",
        file,
        setting,
        `${earlier} already names env.${name}, and each name in the Worker's env must be unique`,
        "Rename one of them",
      );
    }
    registry.set(name, setting);
  }
  return null;
}

/**
 * Example environment files and `.npmrc` stay in the Theme's source but are
 * not part of a build:
 *
 * - `.env.example`, `.env.sample`, `.env.template` (and mode variants such as
 *   `.env.production.example`) are examples and are never loaded. They were
 *   previously refused as if they held secrets.
 * - `.npmrc` is a package manager's configuration and never reaches a
 *   workspace or an artifact. A Theme that installs from its lockfile has
 *   the install-behaviour keys of its root `.npmrc` honoured
 *   (theme-dependency-install.ts); everything else about an install is
 *   Morph's own. Its contents can hold registry credentials, so a warning
 *   names the file and setting names, never a value.
 */
function baseName(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
}

/** The native build's name for the platform-wide ignored-project-file rule. */
export const isIgnoredNativeProjectFile = isIgnoredThemeProjectFile;

/**
 * What the notice says of the root `.npmrc` of a Theme that installs from
 * its lockfile: the file is left out, and which of its settings the install
 * honoured and which it did not.
 */
function rootNpmrcMessage(path: string, use: ThemeNpmrcUse): string {
  const honoured =
    use.honoured.length > 0
      ? `honours ${use.honoured.join(", ")} from it`
      : "honours no setting from it";
  const ignored =
    use.ignored.length > 0 ? ` and does not use ${use.ignored.join(", ")}` : "";
  return `${path} is a package manager configuration. Morph does not include it in the build or deployment. The install of the Theme's packages ${honoured}${ignored}. Morph honours only ${use.supported.join(", ")}; every other install setting is its own.`;
}

/**
 * Non-blocking notices for the project files a native build leaves out.
 * `rootNpmrc` is what the install makes of the root `.npmrc`
 * (`themeNpmrcUse`); absent or `null`, nothing of any `.npmrc` is used.
 */
export function nativeProjectFileWarnings(
  paths: readonly string[],
  rootNpmrc: ThemeNpmrcUse | null = null,
): readonly NativeBuildWarning[] {
  const warnings: NativeBuildWarning[] = [];
  for (const path of paths) {
    if (!isIgnoredNativeProjectFile(path)) continue;
    const base = baseName(path);
    const settings = isPackageManagerConfigPath(path) && base !== ".npmrc";
    warnings.push(
      settings
        ? {
            code: "NATIVE_PACKAGE_MANAGER_CONFIG_IGNORED",
            path,
            message: `${path} is a package manager configuration. Morph does not include it in the build or deployment. ${path === "pnpm-workspace.yaml" || path === ".yarnrc.yml" ? "The install of the Theme's packages reads it, and the build log names any setting it does not use." : "Theme packages are installed with Morph's own settings."}`,
          }
        : base === ".npmrc"
        ? {
            code: "NATIVE_PACKAGE_MANAGER_CONFIG_IGNORED",
            path,
            message:
              rootNpmrc && path === ".npmrc"
                ? rootNpmrcMessage(path, rootNpmrc)
                : `${path} is a package manager configuration. Morph ignores this file and does not include it in the build or deployment; Theme packages are installed with Morph's own settings.`,
          }
        : {
            code: "NATIVE_ENV_EXAMPLE_IGNORED",
            path,
            message: `${path} is an example variables file. Morph ignores this file and does not include it in the build or deployment.`,
          },
    );
  }
  return warnings;
}

/** A Vite proxy setting is development-only; a build cannot honour it. */
export function proxyInactiveWarning(
  configPath: string,
  settings: readonly string[],
): NativeBuildWarning {
  return {
    code: "PREVIEW_PROXY_INACTIVE",
    path: configPath,
    message: `The Theme declares ${settings.join(" and ")}. Build Preview and the published site do not run Vite's development server, so these proxy settings are inactive.`,
  };
}

/**
 * Which kind of local-settings file a path names, examples included: a
 * `.dev.vars*` or `.env*` file ("variables") or a package manager
 * configuration ("package-manager").
 */
function localSettingsFileKind(
  path: string,
): "variables" | "package-manager" | null {
  if (isPackageManagerConfigPath(path)) return "package-manager";
  const base = baseName(path);
  if (
    base === ".dev.vars" ||
    base.startsWith(".dev.vars.") ||
    base === ".env" ||
    base.startsWith(".env.")
  ) {
    return "variables";
  }
  return null;
}

/**
 * Which kind of real local-settings file a path is. Example variables and
 * `.npmrc` are neither (`isIgnoredNativeProjectFile`). The predicate an Astro
 * Live Preview leaves files out on, and the same set
 * `refuseNativeProjectFiles` refuses, from one classifier.
 */
export function nativeLocalSettingsFileKind(
  path: string,
): "variables" | "package-manager" | null {
  if (isIgnoredNativeProjectFile(path)) return null;
  return localSettingsFileKind(path);
}

/**
 * Files a native build refuses in the project, wherever they are:
 *
 * - `wrangler.toml`: Morph reads no TOML, and the Cloudflare plugin or
 *   Wrangler would read it as readily as the `.jsonc`;
 * - `.dev.vars*` and real `.env*` files: Wrangler reads them as local
 *   variables and secrets, Vite inlines `VITE_*` values from them into the
 *   client bundle, and the Cloudflare plugin copies them beside the built
 *   Worker for `vite preview`;
 * - pnpm's hook file (`.pnpmfile.*`): code the install would run. Morph
 *   installs a Theme's packages itself.
 *
 * Example variables and `.npmrc` are left to
 * `isIgnoredNativeProjectFile`/`nativeProjectFileWarnings`: they are not
 * part of the build and are not refused.
 */
function refuseNativeProjectFilesWith(
  paths: readonly string[],
  allowIgnored: boolean,
): NativeBuildRefusal | null {
  for (const path of paths) {
    if (allowIgnored && isIgnoredNativeProjectFile(path)) continue;
    const base = baseName(path);
    if (base === "wrangler.toml") {
      return refuseNativeBuild(
        "NATIVE_WRANGLER_CONFIG",
        `The project has ${path}. Morph reads no TOML, so its settings would reach the build unchecked. Write it as wrangler.jsonc at the project root and remove ${path}.`,
      );
    }
    const kind = localSettingsFileKind(path);
    if (kind === "package-manager") {
      return refuseNativeBuild(
        "NATIVE_PACKAGE_MANAGER_CONFIG",
        `The project has ${path}, a package manager's configuration. Morph installs a Theme's packages itself and does not take this file into the install, so the packages would not be the ones it describes. Remove ${path}.`,
      );
    }
    if (kind === "variables") {
      return refuseNativeBuild(
        "NATIVE_SECRET_UNMAPPED",
        `The project has ${path}, a local variables file. Secrets reach a Theme Worker only from Morph, and the build would read it and could ship it with the Worker. Remove ${path}; put non-secret values in "vars" in wrangler.jsonc.`,
      );
    }
  }
  return null;
}

/** Input project files; example variables and `.npmrc` are ignored. */
export function refuseNativeProjectFiles(
  paths: readonly string[],
): NativeBuildRefusal | null {
  return refuseNativeProjectFilesWith(paths, true);
}

/**
 * Output artifact files: example variables and `.npmrc` must not be shipped
 * either, even though the input planner leaves them out.
 */
export function refuseNativeProjectFileLeaks(
  paths: readonly string[],
): NativeBuildRefusal | null {
  return refuseNativeProjectFilesWith(paths, false);
}

/**
 * The copy of the author's config the Cloudflare plugin reads during the
 * build (`.morph/wrangler.json`, through `CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH`),
 * from a config `checkNativeWranglerConfig` accepted:
 *
 * - only the keys the contract keeps, plus `name` (the plugin names its
 *   output after it); `dev`, `$schema` and every other ignored key are
 *   stripped, so they reach neither Vite nor the deploy, and so are the
 *   empty binding lists and the deploy-time overrides;
 * - paths rebased: the copy sits in `.morph/`, and Wrangler reads `main` and
 *   `assets.directory` relative to the config file, so a project path is
 *   rewritten to the same file from there. A `main` that is not a project
 *   path is a package specifier (the guide's
 *   `@tanstack/react-start/server-entry`) and is kept as written.
 */
export function nativeWranglerBuildCopy(
  config: Readonly<Record<string, unknown>>,
  byPath: ReadonlyMap<string, string>,
  file: string,
):
  Readonly<{ ok: true; config: Record<string, unknown> }> | NativeBuildRefusal {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    const rule = WRANGLER_KEY_TABLE[key]?.author;
    if (rule?.kind !== "keep" && key !== "name") continue;
    if (key === "main") {
      const main = rebaseProjectPath(
        value as string,
        byPath,
        file,
        "main",
        true,
      );
      if (typeof main !== "string") return main;
      copy.main = main;
      continue;
    }
    if (key === "assets") {
      const assets = { ...(value as Record<string, unknown>) };
      if (typeof assets.directory === "string") {
        const directory = rebaseProjectPath(
          assets.directory,
          byPath,
          file,
          "assets.directory",
          false,
        );
        if (typeof directory !== "string") return directory;
        assets.directory = directory;
      }
      copy.assets = assets;
      continue;
    }
    if (key === "observability") {
      const settings = value as Record<string, unknown>;
      const enabled = isPlainObject(settings.logs)
        ? settings.logs.enabled
        : settings.enabled;
      copy.observability = enabled === undefined ? {} : { enabled };
      continue;
    }
    copy[key] = value;
  }
  return { ok: true, config: copy };
}

/** A project path, as the file at `.morph/` reaches it; see `nativeWranglerBuildCopy`. */
function rebaseProjectPath(
  value: string,
  byPath: ReadonlyMap<string, string>,
  file: string,
  setting: string,
  mayBeSpecifier: boolean,
): string | NativeBuildRefusal {
  const relativeLike = value.startsWith("./") || value.startsWith("../");
  if (
    value.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.includes("\\")
  ) {
    return refuseNativeBuild(
      "NATIVE_WRANGLER_CONFIG",
      `${file} sets ${setting} to an absolute path. The build runs in Morph's workspace, not on the author's machine. Use a path relative to ${file}.`,
    );
  }
  const normalized = normalizeRelative(value);
  if (normalized === null) {
    return refuseNativeBuild(
      "NATIVE_WRANGLER_CONFIG",
      `${file} sets ${setting} to a path outside the project. Only the project's own files are built. Use a path inside the project.`,
    );
  }
  if (mayBeSpecifier && !relativeLike && !byPath.has(normalized)) {
    return value;
  }
  if (mayBeSpecifier && !byPath.has(normalized)) {
    return refuseNativeBuild(
      "NATIVE_WRANGLER_CONFIG",
      `${file} sets ${setting} to ${value}, which the project does not have. The Cloudflare plugin builds the Worker from it. Point "${setting}" at the server entry.`,
    );
  }
  return normalized === "" ? ".." : `../${normalized}`;
}

export type NativeThemeArtifact = Readonly<{
  /**
   * Files in Morph's artifact layout: `runtime/server/…`, `runtime/client/…`.
   * Each is the workspace's listed file, unread, or a file Core wrote itself.
   */
  files: ReadonlyMap<string, ThemeBuildOutputFile>;
  workerEntry: string;
  clientAssetsDirectory: string;
  /**
   * Where the build wrote the Worker and its assets, workspace-relative,
   * before they were moved into the artifact layout.
   */
  sourceDirectories: Readonly<{ server: string; client: string }>;
  /**
   * What the framework's collector adds to the manifest's metadata (a native
   * Start build's `nativeProof`); absent for every other build, so their
   * manifests are unchanged.
   */
  metadata?: Readonly<Record<string, unknown>>;
  /**
   * Non-blocking notices the collector found in what the build wrote (an
   * ignored routing setting), reported with the build's other warnings.
   */
  warnings?: readonly NativeBuildWarning[];
}>;

const SERVER_PREFIX = "runtime/server";
const CLIENT_PREFIX = "runtime/client";

/** `a/b/../c` → `a/c`; `null` if it climbs out of the workspace. */
function normalizeRelative(path: string): string | null {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
}

/**
 * Reads where the Cloudflare plugin put the Worker and its assets, and moves
 * them into Morph's artifact layout. Anything the build wrote outside those
 * two directories is left out, and so are the Worker's source maps.
 *
 * `outputs` are the workspace's files after the build, by workspace-relative
 * path.
 */
export async function collectNativeCloudflareArtifact(
  input: ThemeBuildOutputsInput,
): Promise<NativeThemeArtifact> {
  const outputs = asThemeBuildOutputs(input);
  const deploy = await outputs.readText(NATIVE_DEPLOY_CONFIG_PATH);
  if (deploy === undefined) {
    throw new Error(
      `NATIVE_ARTIFACT_INCOMPLETE: the build wrote no ${NATIVE_DEPLOY_CONFIG_PATH}.`,
    );
  }
  const configPathValue = (JSON.parse(deploy) as { configPath?: unknown })
    .configPath;
  const serverConfigPath =
    typeof configPathValue === "string"
      ? normalizeRelative(`.wrangler/deploy/${configPathValue}`)
      : null;
  const serverConfig = serverConfigPath
    ? await outputs.readText(serverConfigPath)
    : undefined;
  if (!serverConfigPath || serverConfig === undefined) {
    throw new Error(
      `NATIVE_ARTIFACT_INCOMPLETE: ${NATIVE_DEPLOY_CONFIG_PATH} names a Worker config the build did not write.`,
    );
  }
  const serverDir = serverConfigPath.slice(
    0,
    serverConfigPath.lastIndexOf("/"),
  );
  const worker = JSON.parse(serverConfig) as {
    upload_source_maps?: unknown;
    main?: unknown;
    assets?: { directory?: unknown };
  };
  // Current Workers plugins emit this flag for Vite source maps. The
  // deployer disables uploads and server maps are excluded below.
  if (typeof worker.upload_source_maps === "boolean")
    delete worker.upload_source_maps;
  const main =
    typeof worker.main === "string"
      ? normalizeRelative(`${serverDir}/${worker.main}`)
      : null;
  if (!main || !main.startsWith(`${serverDir}/`) || !outputs.has(main)) {
    throw new Error(
      "NATIVE_ARTIFACT_INCOMPLETE: the Worker config names an entry the build did not write.",
    );
  }
  const clientDir =
    typeof worker.assets?.directory === "string"
      ? normalizeRelative(`${serverDir}/${worker.assets.directory}`)
      : null;
  if (
    !clientDir ||
    clientDir === serverDir ||
    clientDir.startsWith(`${serverDir}/`)
  ) {
    throw new Error(
      "NATIVE_ARTIFACT_INCOMPLETE: the Worker config names no separate static assets directory.",
    );
  }

  const files = new Map<string, ThemeBuildOutputFile>();
  for (const file of outputs.values()) {
    const path = file.path;
    if (path === serverConfigPath) continue;
    if (path.startsWith(`${serverDir}/`)) {
      // No source map is deployed with a Theme Worker
      // (`upload_source_maps: false`, sandbox-wrangler-theme-worker-deployer.ts),
      // so a map the build wrote beside the Worker's modules is not stored
      // either. A static asset's map, in the client directory, is the
      // author's file and is kept.
      if (/\.map$/i.test(path)) continue;
      files.set(`${SERVER_PREFIX}/${path.slice(serverDir.length + 1)}`, file);
    } else if (path.startsWith(`${clientDir}/`)) {
      files.set(`${CLIENT_PREFIX}/${path.slice(clientDir.length + 1)}`, file);
    }
  }
  if (![...files.keys()].some((path) => path.startsWith(`${CLIENT_PREFIX}/`))) {
    throw new Error(
      "NATIVE_ARTIFACT_INCOMPLETE: the build wrote no static assets.",
    );
  }
  // The Worker config moves with the Worker; its assets now sit beside it at
  // the same relative place as in Morph's own builds.
  files.set(
    `${SERVER_PREFIX}/wrangler.json`,
    heldThemeBuildOutputFile(
      `${SERVER_PREFIX}/wrangler.json`,
      `${JSON.stringify({ ...worker, assets: { ...worker.assets, directory: "../client" } }, null, 2)}\n`,
    ),
  );
  return {
    files,
    workerEntry: `${SERVER_PREFIX}/${main.slice(serverDir.length + 1)}`,
    clientAssetsDirectory: CLIENT_PREFIX,
    sourceDirectories: { server: serverDir, client: clientDir },
  };
}

// Only one create/delete pair with no surviving class, binding, rename or
// transfer can be omitted on a fresh Worker. Emitted migrations stay refused.
function retiredClasses(config: Readonly<Record<string, unknown>>) {
  const list = config.migrations;
  if (
    config.durable_objects !== undefined ||
    !Array.isArray(list) ||
    list.length !== 2
  )
    return false;
  const [a, b] = list;
  if (
    !isPlainObject(a) ||
    !isPlainObject(b) ||
    Object.keys(a).length !== 2 ||
    Object.keys(b).length !== 2
  )
    return false;
  const created = a.new_sqlite_classes,
    deleted = b.deleted_classes;
  return (
    typeof a.tag === "string" &&
    typeof b.tag === "string" &&
    a.tag.trim() !== "" &&
    b.tag.trim() !== "" &&
    a.tag !== b.tag &&
    Array.isArray(created) &&
    created.length === 1 &&
    typeof created[0] === "string" &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(created[0]) &&
    Array.isArray(deleted) &&
    deleted.length === 1 &&
    created[0] === deleted[0]
  );
}

/** Only explicit, top-level Wrangler resources enter the site's declaration.
 * A config with no resources keeps the original Astro adapter contract. */
export function checkedWranglerResources(
  config: Record<string, unknown>,
  file: string,
): SiteBindingAdmission | null {
  if (!Object.keys(config).some(key => isWranglerSiteBindingKey(key) || key === "secrets")) {
    return null;
  }
  if (!config.compatibility_date) {
    return refuseNativeBuild("NATIVE_BINDINGS_UNMAPPED",
      `${file} requires a compatibility_date to map site bindings.`);
  }
  const error = checkNativeWranglerConfig(config, { shape: "author", file });
  if (error) return error;
  return declareNativeWranglerSiteBindings(config, file);
}
