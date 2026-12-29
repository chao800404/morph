import {
  asThemeBuildOutputs,
  heldThemeBuildOutputFile,
  type ThemeBuildOutputFile,
  type ThemeBuildOutputsInput,
} from "../compiler/theme-build-outputs";
import {
  checkKeptWorkerSettings,
  keptWorkerSettings,
  type KeptWorkerSettings,
  type NativeThemeArtifact,
} from "./cloudflare-native-build";
import {
  admitBuildOutputEntry,
  finishSiteBindingDeclaration,
  ignoredRoutingNotice,
  isEmptySiteBindingDeclaration,
  type SiteBindingNotice,
} from "../site-bindings/site-binding-admission";
import type {
  DeclaredSiteBinding,
  DeclaredSiteSecret,
  SiteBindingDeclaration,
} from "../site-bindings/site-binding-types";
import { imagesBindingNameProblem } from "./theme-images-binding";

/**
 * Reading the Cloudflare Build Output (`.cloudflare/output/v1/`).
 *
 * `@cloudflare/vite-plugin` 2 — the plugin `@astrojs/cloudflare` 15 builds
 * with — reads the project's `cloudflare.config.ts` and writes no `dist/` and
 * no `.wrangler/deploy/config.json`. It writes, as measured on Astro 7.5.2
 * with `@astrojs/cloudflare` 15.0.0 and the plugin 2.0.3 (2026-12-16):
 *
 * - `.cloudflare/output/v1/config.json`: who wrote the output and in which
 *   mode, and the `accountId` a config named;
 * - `.cloudflare/output/v1/workers/default/worker.config.json`: the Worker's
 *   name, `compatibilityDate`, `compatibilityFlags`, every binding it reads
 *   (`env`, by name, each with a `type`), and, for a Worker with code,
 *   `manifest.mainModule`;
 * - `.cloudflare/output/v1/workers/default/bundle/`: the Worker's modules;
 * - `.cloudflare/output/v1/workers/default/assets/`: its static assets;
 * - `.cloudflare/output/v1/workers/prerender/worker.config.json`: the config
 *   of the Worker the adapter prerendered through. No code of it is written.
 *
 * Morph deploys a Theme Worker with its own generated Wrangler config
 * (sandbox-wrangler-theme-worker-deployer.ts), which takes from a build only
 * its entry, its compatibility date and flags, and its assets. So this module
 * moves the Worker and its assets into Morph's artifact layout
 * (`runtime/server/`, `runtime/client/`) and writes, beside the Worker, the
 * same `runtime/server/wrangler.json` a build with the earlier adapter
 * leaves: the deployment plan, Build Preview and publish read that one shape
 * whichever adapter built the Theme.
 *
 * A Theme's own resources — D1, R2, KV, send_email and rate-limit bindings —
 * and its secrets are admitted by the shared rule
 * (site-bindings/site-binding-admission.ts): reduced to names, types and the
 * options Morph keeps, every resource id dropped. Its routing settings
 * (`domains`, `routes`, `workersDev`, `previewUrls`) are ignored with a
 * notice: Morph serves the site on the domains connected in Settings >
 * Domains. Everything else a `cloudflare.config.ts` can declare is refused
 * here, on the build's own output, rather than dropped at deploy: another
 * binding type, a variable, a trigger, a log destination, a limit. Keys
 * Morph has not decided on are refused too (fail closed).
 */

export const CLOUDFLARE_BUILD_OUTPUT_ROOT = ".cloudflare/output/v1";
/** The record whose presence says the build wrote a Cloudflare Build Output. */
export const CLOUDFLARE_BUILD_OUTPUT_CONFIG_PATH = `${CLOUDFLARE_BUILD_OUTPUT_ROOT}/config.json`;
const WORKERS_ROOT = `${CLOUDFLARE_BUILD_OUTPUT_ROOT}/workers`;
const WORKER_ROOT = `${WORKERS_ROOT}/default`;
export const CLOUDFLARE_BUILD_OUTPUT_WORKER_CONFIG_PATH = `${WORKER_ROOT}/worker.config.json`;
export const CLOUDFLARE_BUILD_OUTPUT_BUNDLE_DIRECTORY = `${WORKER_ROOT}/bundle`;
export const CLOUDFLARE_BUILD_OUTPUT_ASSETS_DIRECTORY = `${WORKER_ROOT}/assets`;
/** The prerender Worker's config: the only file of any other Worker. */
const PRERENDER_WORKER_CONFIG_PATH = `${WORKERS_ROOT}/prerender/worker.config.json`;

/** The file an author changes to clear a refusal. */
const AUTHOR_CONFIG = "cloudflare.config.ts";
const EMITTED_LABEL = `${CLOUDFLARE_BUILD_OUTPUT_WORKER_CONFIG_PATH} (the Worker config the build wrote from ${AUTHOR_CONFIG})`;

const SERVER_PREFIX = "runtime/server";
const CLIENT_PREFIX = "runtime/client";

/** What Wrangler accepts as a binding name. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const COMPATIBILITY_DATE = /^\d{4}-\d{2}-\d{2}$/;

const OWNERSHIP =
  "A Theme can declare D1, R2, KV, send_email and rate-limit bindings and secrets, which Morph binds to resources and values of its own; other resources are not available to Theme Workers yet.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a setting holds anything: an empty list or object declares nothing. */
function declaresSomething(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

const refusal = (code: string, message: string) =>
  new Error(`${code}: ${message}`);

/** What Morph takes from the Worker config a build wrote. */
export type CloudflareBuildOutputWorker = Readonly<{
  name: string;
  compatibilityDate: string;
  compatibilityFlags: readonly string[];
  /** The name the Worker reads its static assets through. */
  assetsBinding: string | null;
  /** The name of its Images binding (theme-images-binding.ts). */
  imagesBinding: string | null;
  /** `manifest.mainModule`, or null for a Worker with assets only. */
  mainModule: string | null;
  /** Whether the Worker's own cache is on (`cache.enabled`). */
  cachePages: boolean;
  /** Its variables, observability, limits and placement, in Wrangler's names. */
  settings: KeptWorkerSettings;
  /**
   * The Theme's own bindings and secrets, reduced (no resource id), and the
   * routing settings that were ignored.
   */
  siteBindings: SiteBindingDeclaration;
  /** Non-blocking notices for the author (ignored routing settings). */
  notices: readonly SiteBindingNotice[];
}>;

type Refusal = Readonly<{ code: string; why: string; remedy: string }>;

const SCHEDULE: Refusal = {
  code: "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
  why: "Scheduled and queue-driven invocations are not available to Theme Workers yet",
  remedy: `Remove "{key}" from ${AUTHOR_CONFIG}`,
};
const LOG_DESTINATION: Refusal = {
  code: "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
  why: "It would send the storefront's logs and traces to a destination Morph does not control",
  remedy: `Remove "{key}" from ${AUTHOR_CONFIG}`,
};
const PLATFORM_OWNED: Refusal = {
  code: "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
  why: "Morph sets the Theme Worker's exports itself",
  remedy: `Remove "{key}" from ${AUTHOR_CONFIG}`,
};

/** Keys refused once they declare anything. */
const REFUSED_WORKER_KEYS: Readonly<Record<string, Refusal>> = {
  triggers: SCHEDULE,
  tailConsumers: LOG_DESTINATION,
  streamingTailConsumers: LOG_DESTINATION,
  logpush: LOG_DESTINATION,
  exports: PLATFORM_OWNED,
};

/** Binding types that are a variable's value, not a resource. */
const VARIABLE_TYPES = new Set(["text", "json"]);

/**
 * Holds the Worker config a build wrote to what Morph deploys, and returns
 * the part Morph takes. Throws the first refusal, as `CODE: message`.
 */
export function checkCloudflareBuildOutputWorker(
  config: unknown,
): CloudflareBuildOutputWorker {
  if (!isRecord(config)) {
    throw refusal(
      "NATIVE_ARTIFACT_INCOMPLETE",
      `${CLOUDFLARE_BUILD_OUTPUT_WORKER_CONFIG_PATH} is not a JSON object.`,
    );
  }
  let assetsBinding: string | null = null;
  let imagesBinding: string | null = null;
  let mainModule: string | null = null;
  const siteBindings: DeclaredSiteBinding[] = [];
  const siteSecrets: DeclaredSiteSecret[] = [];
  const ignoredRoutingKeys: string[] = [];
  const ignoredDomains: string[] = [];
  const variables: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    switch (key) {
      case "name":
        if (typeof value !== "string") {
          throw refusal(
            "NATIVE_ARTIFACT_INCOMPLETE",
            `${EMITTED_LABEL} names the Worker with something that is not a string.`,
          );
        }
        continue;
      case "compatibilityDate":
      case "compatibilityFlags":
        // Checked below, once.
        continue;
      case "observability": {
        // `enabled` alone, as for a Worker built from wrangler.jsonc.
        if (!isRecord(value)) {
          throw refusal(
            "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
            `${EMITTED_LABEL} sets observability to something that is not an object. Fix "observability" in ${AUTHOR_CONFIG}.`,
          );
        }
        for (const [field, inner] of Object.entries(value)) {
          if (field === "enabled" && typeof inner === "boolean") continue;
          throw refusal(
            LOG_DESTINATION.code,
            `${EMITTED_LABEL} sets observability.${field}. Morph controls log sampling and destinations for Theme Workers, whose logs can hold shopper data. Remove "observability.${field}" from ${AUTHOR_CONFIG}; only observability.enabled is accepted.`,
          );
        }
        continue;
      }
      case "limits":
      case "placement":
        // Kept: checked below, with the variables.
        continue;
      case "cache":
        // Kept: Core keys it by release and content
        // (service/theme-worker-page-cache.ts).
        if (
          value !== undefined &&
          !(
            isRecord(value) &&
            Object.keys(value).every((field) => field === "enabled")
          )
        ) {
          throw refusal(
            "NATIVE_WRANGLER_SETTING_UNKNOWN",
            `${EMITTED_LABEL} sets cache to a value Morph has not checked. Remove "cache" from ${AUTHOR_CONFIG}.`,
          );
        }
        continue;
      case "assets":
        // Routing of static assets against the Worker is Core's.
        if (declaresSomething(value)) {
          const fields = isRecord(value) ? Object.keys(value) : [];
          const setting = fields.length > 0 ? `assets.${fields[0]}` : "assets";
          throw refusal(
            "NATIVE_WRANGLER_ASSET_ROUTING",
            `${EMITTED_LABEL} sets ${setting}. It decides whether a request reaches a static file or the Worker first, and Core decides the storefront's routing. Remove "${setting}" from ${AUTHOR_CONFIG}.`,
          );
        }
        continue;
      case "domains":
      case "routes": {
        // Ignored with a notice: Morph routes the site (plan §3 c).
        if (value !== undefined && !Array.isArray(value)) {
          throw refusal(
            "NATIVE_WRANGLER_SETTING_UNKNOWN",
            `${EMITTED_LABEL} sets ${key} to something that is not a list. Remove "${key}" from ${AUTHOR_CONFIG}.`,
          );
        }
        if (declaresSomething(value)) {
          ignoredRoutingKeys.push(key);
          for (const entry of value as unknown[]) {
            if (typeof entry === "string") ignoredDomains.push(entry);
            else if (isRecord(entry) && typeof entry.pattern === "string")
              ignoredDomains.push(entry.pattern);
          }
        }
        continue;
      }
      case "workersDev":
      case "previewUrls":
        // Morph deploys every Theme Worker with neither; `false` is what it
        // writes anyway, `true` is ignored with a notice.
        if (value !== undefined && typeof value !== "boolean") {
          throw refusal(
            "NATIVE_WRANGLER_SETTING_UNKNOWN",
            `${EMITTED_LABEL} sets ${key} to something that is not true or false. Fix "${key}" in ${AUTHOR_CONFIG}.`,
          );
        }
        if (value === true) ignoredRoutingKeys.push(key);
        continue;
      case "env": {
        if (!isRecord(value)) {
          throw refusal(
            "NATIVE_ARTIFACT_INCOMPLETE",
            `${EMITTED_LABEL} lists its bindings as something that is not an object.`,
          );
        }
        const resources: string[] = [];
        const assets: string[] = [];
        const images: string[] = [];
        let firstRefusal: string | null = null;
        for (const [name, binding] of Object.entries(value)) {
          // `DEV_X: dev && bindings.secret()` is `false` in a production
          // build: a config's way of declaring nothing.
          if (binding === false) continue;
          const type = isRecord(binding) ? binding.type : undefined;
          if (type === "assets") {
            assets.push(name);
            continue;
          }
          if (type === "images") {
            const problem =
              Object.keys(binding as object).some((field) => field !== "type")
                ? "has options Morph has not checked"
                : imagesBindingNameProblem(name);
            if (problem)
              throw refusal(
                "NATIVE_BINDINGS_UNMAPPED",
                `${EMITTED_LABEL} declares the Images binding ${name}, which ${problem}. Change it in ${AUTHOR_CONFIG}.`,
              );
            images.push(name);
            continue;
          }
          if (typeof type === "string" && VARIABLE_TYPES.has(type)) {
            variables[name] = (binding as Record<string, unknown>).value;
            continue;
          }
          const admitted = admitBuildOutputEntry(
            name,
            binding,
            EMITTED_LABEL,
            AUTHOR_CONFIG,
          );
          if ("ok" in admitted) firstRefusal ??= admitted.message;
          else if (admitted.kind === "binding") siteBindings.push(admitted.binding);
          else if (admitted.kind === "secret") siteSecrets.push(admitted.secret);
          else {
            resources.push(
              `${name} (${typeof type === "string" ? type : "unknown type"})`,
            );
          }
        }
        // Names only: a variable's or a secret's value never appears here.
        if (resources.length > 0) {
          throw refusal(
            "NATIVE_BINDINGS_UNMAPPED",
            `${EMITTED_LABEL} declares ${listed(resources)}, which Morph cannot map to its own resources yet. Remove ${resources.length === 1 ? "it" : "them"} from "env" in ${AUTHOR_CONFIG}, or read data through the Morph SDK. ${OWNERSHIP}`,
          );
        }
        if (firstRefusal) throw new Error(firstRefusal);
        if (images.length > 1) {
          throw refusal(
            "NATIVE_BINDINGS_UNMAPPED",
            `${EMITTED_LABEL} declares ${images.length} Images bindings (${listed(images)}); a Theme Worker has one. Keep one in ${AUTHOR_CONFIG}.`,
          );
        }
        imagesBinding = images[0] ?? null;
        if (assets.length > 1) {
          throw refusal(
            "NATIVE_BINDINGS_UNMAPPED",
            `${EMITTED_LABEL} declares ${assets.length} static assets bindings (${listed(assets)}); a Theme Worker has one. Keep one in ${AUTHOR_CONFIG}.`,
          );
        }
        if (assets.length === 1) {
          if (!ENV_NAME.test(assets[0]!)) {
            throw refusal(
              "NATIVE_ARTIFACT_INCOMPLETE",
              `${EMITTED_LABEL} names an assets binding that is not a binding name.`,
            );
          }
          if (/^MORPH_/i.test(assets[0]!)) {
            throw refusal(
              "NATIVE_BINDING_NAME_CLASH",
              `${EMITTED_LABEL} names its assets binding ${assets[0]}. Names starting with MORPH_ are reserved for what Morph puts in the Theme Worker's env. Rename it in ${AUTHOR_CONFIG}.`,
            );
          }
          assetsBinding = assets[0]!;
        }
        continue;
      }
      case "manifest": {
        if (
          !isRecord(value) ||
          value.type !== "partial" ||
          typeof value.mainModule !== "string" ||
          (value.modules !== undefined && declaresSomething(value.modules)) ||
          Object.keys(value).some(
            (field) => !["type", "mainModule", "modules"].includes(field),
          )
        ) {
          throw refusal(
            "NATIVE_BUILD_OUTPUT_UNSUPPORTED",
            `${EMITTED_LABEL} describes the Worker's modules in a form Morph has not checked (manifest). Morph deploys the modules of the bundle directory with one entry module.`,
          );
        }
        mainModule = value.mainModule;
        continue;
      }
      default: {
        const refused = REFUSED_WORKER_KEYS[key];
        if (!refused) {
          throw refusal(
            "NATIVE_WRANGLER_SETTING_UNKNOWN",
            `${EMITTED_LABEL} sets ${key}. Morph deploys only the Worker settings it has checked, so a new or misspelled setting is refused rather than dropped. Remove "${key}" from ${AUTHOR_CONFIG}.`,
          );
        }
        if (declaresSomething(value)) {
          throw refusal(
            refused.code,
            `${EMITTED_LABEL} sets ${key}. ${refused.why}. ${refused.remedy.replaceAll("{key}", key)}.`,
          );
        }
      }
    }
  }
  const compatibilityDate = config.compatibilityDate;
  if (
    typeof compatibilityDate !== "string" ||
    !COMPATIBILITY_DATE.test(compatibilityDate)
  ) {
    throw refusal(
      "NATIVE_ARTIFACT_INCOMPLETE",
      `${EMITTED_LABEL} sets no compatibilityDate. The Worker's runtime behaviour is pinned by it.`,
    );
  }
  const flags = config.compatibilityFlags ?? [];
  if (!Array.isArray(flags) || !flags.every((flag) => typeof flag === "string")) {
    throw refusal(
      "NATIVE_ARTIFACT_INCOMPLETE",
      `${EMITTED_LABEL} sets compatibilityFlags to something that is not a list of strings.`,
    );
  }
  const { cpuMs, ...limits } = isRecord(config.limits) ? config.limits : {};
  const settings = {
    vars: variables,
    observability: config.observability,
    ...(assetsBinding ? { assets: { binding: assetsBinding } } : {}),
    ...(config.limits === undefined
      ? {}
      : {
          limits: isRecord(config.limits)
            ? { ...limits, ...(cpuMs === undefined ? {} : { cpu_ms: cpuMs }) }
            : config.limits,
        }),
    ...(config.placement === undefined ? {} : { placement: config.placement }),
  };
  const refused = checkKeptWorkerSettings(settings, EMITTED_LABEL);
  if (refused) throw new Error(refused.message);
  const declaration = finishSiteBindingDeclaration({
    bindings: siteBindings,
    secrets: siteSecrets,
    ignoredRoutingKeys,
    otherNames: [assetsBinding, imagesBinding, ...Object.keys(variables)].filter(
      (name) => name !== null,
    ),
    file: EMITTED_LABEL,
  });
  if ("ok" in declaration) throw new Error(declaration.message);
  return {
    name: typeof config.name === "string" ? config.name : "theme",
    compatibilityDate,
    compatibilityFlags: flags as string[],
    assetsBinding,
    imagesBinding,
    mainModule,
    settings: keptWorkerSettings(settings),
    cachePages: isRecord(config.cache) && config.cache.enabled === true,
    siteBindings: declaration,
    notices:
      declaration.ignoredRoutingKeys.length > 0
        ? [
            ignoredRoutingNotice(
              AUTHOR_CONFIG,
              declaration.ignoredRoutingKeys,
              ignoredDomains,
            ),
          ]
        : [],
  };
}

function listed(names: readonly string[]): string {
  return `${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}`;
}

/**
 * The output's own record: written by the Cloudflare Vite plugin, for
 * production, naming no account. Morph deploys every Theme Worker to its own
 * account, so an `accountId` a config names is refused, not ignored.
 */
function checkBuildOutputRecord(text: string): void {
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch {
    record = null;
  }
  if (!isRecord(record)) {
    throw refusal(
      "NATIVE_ARTIFACT_INCOMPLETE",
      `${CLOUDFLARE_BUILD_OUTPUT_CONFIG_PATH} is not a JSON object.`,
    );
  }
  for (const [key, value] of Object.entries(record)) {
    if (key === "producer") continue;
    if (key === "buildContext") {
      if (isRecord(value) && value.isPreview === true) {
        throw refusal(
          "NATIVE_BUILD_OUTPUT_UNSUPPORTED",
          `${CLOUDFLARE_BUILD_OUTPUT_CONFIG_PATH} records a Cloudflare preview build; Morph builds a Theme for production and runs its own previews.`,
        );
      }
      continue;
    }
    if (key === "settings") {
      const settings = isRecord(value) ? value : {};
      for (const [setting, inner] of Object.entries(settings)) {
        if (!declaresSomething(inner)) continue;
        if (setting === "accountId") {
          throw refusal(
            "NATIVE_DEPLOY_TARGET",
            `${AUTHOR_CONFIG} sets accountId. Morph deploys every Theme Worker to Morph's own Cloudflare account. Remove "accountId".`,
          );
        }
        throw refusal(
          "NATIVE_WRANGLER_SETTING_UNKNOWN",
          `${CLOUDFLARE_BUILD_OUTPUT_CONFIG_PATH} records the setting ${setting}, which Morph has not checked. Remove it from ${AUTHOR_CONFIG}.`,
        );
      }
      continue;
    }
    throw refusal(
      "NATIVE_BUILD_OUTPUT_UNSUPPORTED",
      `${CLOUDFLARE_BUILD_OUTPUT_CONFIG_PATH} has the key ${key}, which Morph has not checked.`,
    );
  }
}

/** The checked Worker config of a Cloudflare Build Output. */
export async function readCloudflareBuildOutputWorker(
  input: ThemeBuildOutputsInput,
): Promise<CloudflareBuildOutputWorker> {
  const outputs = asThemeBuildOutputs(input);
  const record = await outputs.readText(CLOUDFLARE_BUILD_OUTPUT_CONFIG_PATH);
  if (record === undefined) {
    throw refusal(
      "NATIVE_ARTIFACT_INCOMPLETE",
      `the build wrote no ${CLOUDFLARE_BUILD_OUTPUT_CONFIG_PATH}.`,
    );
  }
  checkBuildOutputRecord(record);
  const text = await outputs.readText(
    CLOUDFLARE_BUILD_OUTPUT_WORKER_CONFIG_PATH,
  );
  if (text === undefined) {
    throw refusal(
      "NATIVE_ARTIFACT_INCOMPLETE",
      `the build wrote no ${CLOUDFLARE_BUILD_OUTPUT_WORKER_CONFIG_PATH}.`,
    );
  }
  let worker: unknown;
  try {
    worker = JSON.parse(text);
  } catch {
    worker = null;
  }
  // No Worker but the Theme's own: an auxiliary Worker would be deployed by
  // nothing, and the prerender Worker leaves its config only.
  for (const file of outputs.values()) {
    const path = file.path;
    if (!path.startsWith(`${WORKERS_ROOT}/`)) continue;
    if (path.startsWith(`${WORKER_ROOT}/`)) continue;
    if (path === PRERENDER_WORKER_CONFIG_PATH) continue;
    throw refusal(
      "NATIVE_BUILD_OUTPUT_UNSUPPORTED",
      `the build wrote ${path}: a second Worker, which Morph does not deploy. A Theme is one Worker; remove auxiliary Workers from ${AUTHOR_CONFIG} and the adapter's options.`,
    );
  }
  return checkCloudflareBuildOutputWorker(worker);
}

/**
 * The Worker and its assets of a Cloudflare Build Output, in Morph's artifact
 * layout, with the Worker config Morph's deployment plan reads beside the
 * Worker. The Worker's source maps are left out, as for every Theme Worker.
 */
export async function collectCloudflareBuildOutputArtifact(
  input: ThemeBuildOutputsInput,
): Promise<NativeThemeArtifact> {
  const outputs = asThemeBuildOutputs(input);
  const worker = await readCloudflareBuildOutputWorker(outputs);
  const main = worker.mainModule;
  if (
    main === null ||
    main.startsWith("/") ||
    main.split("/").some((part) => part === ".." || part === "." || part === "") ||
    !outputs.has(`${CLOUDFLARE_BUILD_OUTPUT_BUNDLE_DIRECTORY}/${main}`)
  ) {
    throw refusal(
      "NATIVE_ARTIFACT_INCOMPLETE",
      "the Worker config names an entry the build did not write.",
    );
  }
  if (worker.assetsBinding === null) {
    throw refusal(
      "NATIVE_ARTIFACT_INCOMPLETE",
      "the Worker config names no static assets binding.",
    );
  }
  const files = new Map<string, ThemeBuildOutputFile>();
  for (const file of outputs.values()) {
    const path = file.path;
    if (path.startsWith(`${CLOUDFLARE_BUILD_OUTPUT_BUNDLE_DIRECTORY}/`)) {
      if (/\.map$/i.test(path)) continue;
      files.set(
        `${SERVER_PREFIX}/${path.slice(CLOUDFLARE_BUILD_OUTPUT_BUNDLE_DIRECTORY.length + 1)}`,
        file,
      );
    } else if (path.startsWith(`${CLOUDFLARE_BUILD_OUTPUT_ASSETS_DIRECTORY}/`)) {
      files.set(
        `${CLIENT_PREFIX}/${path.slice(CLOUDFLARE_BUILD_OUTPUT_ASSETS_DIRECTORY.length + 1)}`,
        file,
      );
    }
  }
  if (![...files.keys()].some((path) => path.startsWith(`${CLIENT_PREFIX}/`))) {
    throw refusal(
      "NATIVE_ARTIFACT_INCOMPLETE",
      "the build wrote no static assets.",
    );
  }
  if (files.has(`${SERVER_PREFIX}/wrangler.json`)) {
    throw refusal(
      "NATIVE_BUILD_OUTPUT_UNSUPPORTED",
      "the Worker's bundle holds a wrangler.json, where Morph writes the Worker config it deploys from.",
    );
  }
  files.set(
    `${SERVER_PREFIX}/wrangler.json`,
    heldThemeBuildOutputFile(
      `${SERVER_PREFIX}/wrangler.json`,
      `${JSON.stringify(cloudflareBuildOutputWranglerConfig(worker), null, 2)}\n`,
    ),
  );
  return {
    files,
    workerEntry: `${SERVER_PREFIX}/${main}`,
    clientAssetsDirectory: CLIENT_PREFIX,
    sourceDirectories: {
      server: CLOUDFLARE_BUILD_OUTPUT_BUNDLE_DIRECTORY,
      client: CLOUDFLARE_BUILD_OUTPUT_ASSETS_DIRECTORY,
    },
    // The declaration joins the manifest (`siteBindings`); a build that
    // declares nothing adds nothing, so its manifest is as it was.
    ...(isEmptySiteBindingDeclaration(worker.siteBindings)
      ? {}
      : { metadata: { siteBindings: worker.siteBindings } }),
    ...(worker.notices.length > 0 ? { warnings: worker.notices } : {}),
  };
}

/**
 * The checked Worker config in the shape `runtime/server/wrangler.json` has
 * for every other build: what the deployment plan reads, and nothing else.
 * No binding, secret or route: the Theme's declaration is the manifest's
 * `siteBindings`, and what is bound comes from the deployment plan.
 */
export function cloudflareBuildOutputWranglerConfig(
  worker: Pick<
    CloudflareBuildOutputWorker,
    | "name"
    | "mainModule"
    | "compatibilityDate"
    | "compatibilityFlags"
    | "assetsBinding"
    | "imagesBinding"
    | "cachePages"
    | "settings"
  >,
): Record<string, unknown> {
  const { vars, observabilityEnabled, limits, placement } = worker.settings;
  return {
    name: worker.name,
    ...(worker.mainModule ? { main: worker.mainModule } : {}),
    compatibility_date: worker.compatibilityDate,
    compatibility_flags: [...worker.compatibilityFlags],
    assets: {
      directory: "../client",
      ...(worker.assetsBinding ? { binding: worker.assetsBinding } : {}),
    },
    ...(worker.imagesBinding
      ? { images: { binding: worker.imagesBinding } }
      : {}),
    ...(worker.cachePages ? { cache: { enabled: true } } : {}),
    ...(Object.keys(vars).length > 0 ? { vars } : {}),
    ...(observabilityEnabled ? { observability: { enabled: true } } : {}),
    ...(limits ? { limits } : {}),
    ...(placement ? { placement } : {}),
  };
}
