import { artifactStorageKey } from "../compiler/artifact-storage-key.mjs";
import { svgIsolationHeadersFile } from "../theme-svg-isolation";
import { composeStaticHeadersFile } from "../theme-framework/pages-routing-config";
import { SANDBOX_PLATFORM_WRANGLER_BIN } from "../theme-framework/theme-toolchains";
import type { R2BucketLike } from "../compiler/cloudflare-r2-theme-build-artifact-store";
import { sandboxPackedWriter } from "@/lib/storefront/compiler/sandbox-file-writer";
import {
  storedObjectSha256,
  type StoredArtifactBody,
} from "@/lib/storefront/compiler/stored-artifact-object";
import type {
  CloudflareSandboxProvider,
  CloudflareSandboxSession,
} from "../compiler/cloudflare-sandbox-vite-theme-build-runner";
import type {
  ThemeWorkerDeployer,
  ThemeWorkerDeploymentRequest,
  ThemeWorkerDeploymentResult,
} from "./theme-worker-deployer.types";
import {
  THEME_BUILD_ID_VAR,
  THEME_BUILD_MATCH_MODULE,
  themeBuildMatchModuleSource,
} from "./theme-worker-build-match";
import {
  THEME_PAGE_CACHE_MODULE,
  themePageCacheModuleSource,
  themeWorkerEntryModule,
} from "./theme-worker-page-cache";
import type { ResolvedSiteBinding } from "../site-bindings/site-binding-types";
import type {
  SiteSecretSourceFactory,
  SiteSecretValue,
} from "../site-bindings/site-secret-source";
import { SITE_BINDING_NAME } from "../site-bindings/site-binding-admission";
import {
  derivePagesAccessHandoffKey,
  MORPH_ACCESS_HANDOFF_KEY_VAR,
} from "../pages-access-guard";

const DEPLOY_ROOT = "/workspace/deploy";
const SERVER_DIR = `${DEPLOY_ROOT}/server`;
const CLIENT_DIR = `${DEPLOY_ROOT}/client`;
/** Where a large file's parts wait to be joined: outside what is deployed. */
const PARTS_DIR = `${DEPLOY_ROOT}/parts`;
/**
 * Where wrangler runs. The platform creates it, empty, in a container made for
 * this one deployment; artifacts are written only under `SERVER_DIR` and
 * `CLIENT_DIR`, by paths that are relative and never contain `..`, so nothing
 * a build produced can be placed here.
 */
const WORKING_DIR = `${DEPLOY_ROOT}/run`;
// The platform's Wrangler (sandbox/platform), never a Theme toolchain's: a
// deployment's tool does not change with the Theme's framework.
const WRANGLER_BIN = SANDBOX_PLATFORM_WRANGLER_BIN;
const DEFAULT_MAX_DURATION_MS = 180_000;
/**
 * Where a deployment's site secrets file is written: a fresh 0700 directory,
 * memory-backed under `/dev/shm` when the container has it (else the
 * system's temporary directory), outside everything that is uploaded
 * (`SERVER_DIR`, `CLIENT_DIR`) and outside wrangler's working directory;
 * the file is 0600, removed with its directory after the deploy whatever its
 * outcome, and gone with the container in any case.
 */
export const SITE_SECRETS_DIR_COMMAND =
  "mktemp -d /dev/shm/morph-site-secrets.XXXXXXXXXX 2>/dev/null || mktemp -d -t morph-site-secrets.XXXXXXXXXX";
const SITE_SECRETS_DIR_PATTERN = /^\/[A-Za-z0-9._/-]*morph-site-secrets\.[A-Za-z0-9]+$/;
/** Names Morph reserves for what it puts in a Theme Worker's env. */
const MORPH_RESERVED_NAME = /^MORPH_/i;

/** The Cloudflare API every Theme Worker is deployed through. */
export const CLOUDFLARE_API_BASE_URL = "https://api.cloudflare.com/client/v4";

/**
 * What a deployment's wrangler is given as the local Workers runtime: a
 * program that exits at once, so no Worker code runs beside the credential.
 *
 * `wrangler deploy` only uploads, with one exception: when Cloudflare refuses
 * a script for exceeding a startup limit (API error 10021), wrangler starts
 * the Workers runtime locally and imports the Worker's main module to profile
 * it. That import happens while a request is being answered, so the Theme's
 * code could use the network from the deploy container, whose wrangler
 * process holds the token. Miniflare starts whatever `MINIFLARE_WORKERD_PATH`
 * names; with this, the start fails, wrangler drops the profile and reports
 * the upload's own error as before.
 *
 * A program that exists and exits, not a missing path: a runtime that cannot
 * be spawned at all ends wrangler with the spawn error instead of the
 * upload's. Were this path ever missing, that is the failure, and still no
 * Worker code runs.
 */
export const NO_LOCAL_WORKERS_RUNTIME = "/usr/bin/false";

/**
 * How wrangler is run for a deployment: command, working directory and
 * environment. Shared with the test that runs the real wrangler against it.
 *
 * The credential is sent only where the platform says. wrangler reads its own
 * settings — among them the API address, the API environment, a proxy, and a
 * global API key that it prefers to the token — from the environment, and adds
 * to the environment whatever `.env` and `.env.local` in its working directory
 * hold. Three things keep those files from deciding where the token goes:
 *
 * - wrangler runs in `WORKING_DIR`, which no artifact can write into;
 * - `--env-file` names an empty file, so no `.env` is loaded from anywhere;
 * - the destination settings wrangler reads are set here to the official
 *   values. A variable already set is not replaced by a `.env` value, but only
 *   when it is non-empty, which is why this is the last layer rather than the
 *   first: a proxy or a global key cannot be pinned to an empty value.
 *
 * `apiBaseUrl` exists for that test and is never passed by the deployer; no
 * binding or variable can move a deployment to another API.
 */
export function wranglerDeployInvocation(args: {
  apiToken: string;
  accountId: string;
  wranglerBin?: string;
  configPath?: string;
  workingDir?: string;
  apiBaseUrl?: string;
  /**
   * A JSON file of the site's secret values (`--secrets-file`), uploaded
   * with the Worker version itself. JSON, never dotenv: wrangler expands
   * `$VAR` in a dotenv file and lets the process environment, which holds
   * the API token, override its values; a JSON file is read as written.
   */
  secretsFile?: string;
}): Readonly<{
  argv: readonly string[];
  command: string;
  cwd: string;
  env: Readonly<Record<string, string>>;
}> {
  const argv = [
    args.wranglerBin ?? WRANGLER_BIN,
    "deploy",
    "--config",
    args.configPath ?? `${SERVER_DIR}/wrangler.json`,
    "--env-file",
    "/dev/null",
    ...(args.secretsFile ? ["--secrets-file", args.secretsFile] : []),
  ];
  return {
    argv,
    command: argv.join(" "),
    cwd: args.workingDir ?? WORKING_DIR,
    env: wranglerCredentialEnv(args),
  };
}

/**
 * The environment every wrangler command of a deployment runs with: the
 * credential, pinned to the official API (see `wranglerDeployInvocation`).
 */
function wranglerCredentialEnv(args: {
  apiToken: string;
  accountId: string;
  apiBaseUrl?: string;
}): Readonly<Record<string, string>> {
  return {
    CLOUDFLARE_API_TOKEN: args.apiToken,
    CLOUDFLARE_ACCOUNT_ID: args.accountId,
    CLOUDFLARE_API_BASE_URL: args.apiBaseUrl ?? CLOUDFLARE_API_BASE_URL,
    WRANGLER_API_ENVIRONMENT: "production",
    CLOUDFLARE_COMPLIANCE_REGION: "public",
    WRANGLER_SEND_METRICS: "false",
    CI: "true",
    // No Worker code is run where the token is (NO_LOCAL_WORKERS_RUNTIME).
    MINIFLARE_WORKERD_PATH: NO_LOCAL_WORKERS_RUNTIME,
  };
}

/**
 * The wrangler commands that remove the Worker's secrets a build no longer
 * declares (`wrangler deploy` keeps every secret it is not given). Names are
 * checked as binding names before they reach a command line, so a name the
 * API returns can never be read by the shell as anything else.
 */
export function wranglerSecretListCommand(scriptName: string): string {
  return [WRANGLER_BIN, "secret", "list", "--name", scriptName, "--format", "json", "--env-file", "/dev/null"].join(" ");
}

export function wranglerSecretDeleteCommand(
  scriptName: string,
  name: string,
): string {
  if (!SITE_BINDING_NAME.test(name)) {
    throw new Error("SITE_SECRET_CLEANUP_FAILED: a listed secret name is not a binding name.");
  }
  return [WRANGLER_BIN, "secret", "delete", name, "--name", scriptName, "--env-file", "/dev/null"].join(" ");
}

/** The secret names `wrangler secret list --format json` printed. */
function listedSecretNames(stdout: string): string[] {
  const start = stdout.indexOf("[");
  const end = stdout.lastIndexOf("]");
  if (start === -1 || end < start) {
    throw new Error("SITE_SECRET_CLEANUP_FAILED: the Worker's secrets could not be listed.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.slice(start, end + 1));
  } catch {
    throw new Error("SITE_SECRET_CLEANUP_FAILED: the Worker's secrets could not be listed.");
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as { name?: unknown }).name === "string" &&
        SITE_BINDING_NAME.test((entry as { name: string }).name),
    )
  ) {
    throw new Error("SITE_SECRET_CLEANUP_FAILED: the Worker's secrets could not be listed.");
  }
  return parsed.map((entry) => (entry as { name: string }).name);
}

/** A Theme's own resources as Wrangler binds them, from the plan only. */
function siteBindingsConfig(
  bindings: readonly ResolvedSiteBinding[],
): Record<string, unknown> {
  const config: Record<string, unknown[]> = {};
  const add = (key: string, entry: unknown) => {
    (config[key] ??= []).push(entry);
  };
  for (const binding of bindings) {
    switch (binding.type) {
      case "d1":
        add("d1_databases", {
          binding: binding.name,
          database_id: binding.databaseId,
          database_name: binding.databaseName,
        });
        break;
      case "r2":
        add("r2_buckets", { binding: binding.name, bucket_name: binding.bucketName });
        break;
      case "kv":
        add("kv_namespaces", { binding: binding.name, id: binding.namespaceId });
        break;
      case "analytics_engine":
        add("analytics_engine_datasets", { binding: binding.name, dataset: binding.dataset });
        break;
      case "send_email":
        add("send_email", {
          name: binding.name,
          allowed_sender_addresses: [...binding.allowedSenderAddresses],
          ...(binding.destinationAddress
            ? { destination_address: binding.destinationAddress }
            : {}),
        });
        break;
      case "ratelimit":
        add("ratelimits", {
          name: binding.name,
          namespace_id: binding.namespaceId,
          simple: { limit: binding.limit, period: binding.period },
        });
        break;
    }
  }
  return config;
}

/**
 * What the release/Worker build match adds to one deployment
 * (`theme-worker-build-match.ts`): the build id the Worker is deployed with.
 */
export type WranglerDeployBuildMatch = Readonly<{ themeBuildId: string }>;

/**
 * The wrangler configuration for a deployment plan; paths are relative to it.
 *
 * Without `buildMatch` (the switch off, and every Build Preview) the config
 * is the one it was before the check, byte for byte. With it, `main` is
 * Morph's match module, which imports the build's own entry, the build id
 * is written as a var beside any the plan keeps, and every request reaches
 * the module before the Worker's static assets (`run_worker_first`).
 *
 * Without that last setting the asset layer answers a path that is one of
 * the deployed build's assets before any Worker code runs, so an old build's
 * asset could answer another release's request. Core serves every client
 * asset of the active release itself (`tryServeClientAsset`), so what reaches
 * the Worker is never one of that release's assets; routing it through the
 * Worker first loses nothing the release serves. A Theme that reads its own
 * assets through its assets binding still can.
 */
export function wranglerDeployConfig(
  plan: ThemeWorkerDeploymentRequest["plan"],
  buildMatch?: WranglerDeployBuildMatch,
): Record<string, unknown> {
  // `no_bundle` keeps the built chunks intact, but then the entry only
  // imports them by path — without module `rules` workerd cannot resolve
  // them and the deployment fails with "No such module".
  return {
    name: plan.scriptName,
    main: buildMatch ? THEME_BUILD_MATCH_MODULE : themeWorkerEntryModule(plan),
    compatibility_date: plan.compatibilityDate,
    // A production plan (theme-worker-deployment-plan.ts): the build's own
    // flags in their order, then the platform's, every flag once, even one
    // the build listed twice. A Build Preview plan adds none, so its flags
    // are the build's exactly as reported, byte for byte.
    compatibility_flags: plan.platformCompatibilityFlags
      ? [
          ...new Set([
            ...plan.compatibilityFlags,
            ...plan.platformCompatibilityFlags,
          ]),
        ]
      : [...plan.compatibilityFlags],
    assets: {
      directory: "../client",
      ...(plan.assetsBinding ? { binding: plan.assetsBinding } : {}),
      ...(plan.notFoundHandling ? { not_found_handling: plan.notFoundHandling } : {}),
      ...(buildMatch ? { run_worker_first: true } : plan.runWorkerFirst ? { run_worker_first: plan.runWorkerFirst } : {}),
    },
    // Written only for a build that caches its pages, so every other config is
    // the one it was before, byte for byte. `wrangler deploy` turns the cache
    // off for a config without it.
    ...(plan.cachePages ? { cache: { enabled: true } } : {}),
    ...(plan.imagesBinding ? { images: { binding: plan.imagesBinding } } : {}),
    no_bundle: true,
    rules: [{ type: "ESModule", globs: ["**/*.js", "**/*.mjs"] }],
    // No public address of its own. Morph Core reaches the Theme Worker
    // through a service binding only, after resolving the storefront's
    // host, release and content; a `*.workers.dev` URL or a version's
    // preview URL would serve the same Worker around all of that.
    // Written out because Wrangler defaults `workers_dev` to true, and
    // turning it off does not by itself turn preview URLs off.
    workers_dev: false,
    preview_urls: false,
    // No source map is uploaded with a Theme Worker, as none was before.
    // Written out because the default changed: since Wrangler 4.150.0 a
    // deploy that leaves this unset uploads every source map it can resolve,
    // and a plan's modules are all the files of the build's server
    // directory, a `.map` a build wrote among them. A Wrangler upgrade does
    // not change what is uploaded for a Theme.
    upload_source_maps: false,
    // A native Start build's settings the Wrangler key contract keeps
    // (cloudflare-native-build.ts), taken from the plan, never copied from
    // the build's config. Every other plan has none, so its config is the
    // one it had before the contract, byte for byte.
    //
    // Written out in full every time: `wrangler deploy` replaces the
    // Worker's variables with the config's unless `keep_vars` is set, so a
    // variable a later build removed is removed from the Worker too, and an
    // observability setting a later build dropped does not stay on.
    //
    // The build id var joins the build's own; the contract refuses any
    // author var named MORPH_*, so it cannot clash.
    ...(plan.native
      ? {
          vars: {
            ...plan.native.vars,
            ...(buildMatch
              ? { [THEME_BUILD_ID_VAR]: buildMatch.themeBuildId }
              : {}),
          },
          keep_vars: false,
          observability: { enabled: plan.native.observabilityEnabled },
          ...(plan.native.limits ? { limits: plan.native.limits } : {}),
          ...(plan.native.placement ? { placement: plan.native.placement } : {}),
        }
      : buildMatch
        ? {
            vars: { [THEME_BUILD_ID_VAR]: buildMatch.themeBuildId },
            keep_vars: false,
          }
        : {}),
    // The Theme's own resources (theme-owned-bindings plan §3 a), as Morph
    // resolved them for this storefront: from the plan, never from the
    // build's config, whose ids are dropped at admission. Absent for every
    // plan without them, so its config is the one it had before, byte for
    // byte. Secrets are never here: they travel in the secrets file.
    ...(plan.site && plan.site.bindings.length > 0
      ? siteBindingsConfig(plan.site.bindings)
      : {}),
  };
}

/**
 * The string forms of a plan's variable values, to keep out of anything a
 * failed deployment surfaces: Wrangler prints the Worker's bindings, values
 * included. Values shorter than 4 characters are left, since replacing them
 * would garble the rest of the output.
 */
function deploymentVarValues(
  plan: ThemeWorkerDeploymentRequest["plan"],
): string[] {
  return Object.values(plan.native?.vars ?? {})
    .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
    .filter(
      (value): value is string =>
        typeof value === "string" && value.length >= 4,
    );
}

export type ThemeDeploymentCredentials = Readonly<{
  apiToken?: string;
  accountId?: string;
}>;

export type SandboxWranglerDeployerOptions = Readonly<{
  sandboxProvider?: CloudflareSandboxProvider;
  r2Bucket?: R2BucketLike;
  credentials?: ThemeDeploymentCredentials;
  maxDurationMs?: number;
  /**
   * Install Morph's release/Worker build match module
   * (`theme-worker-build-match.ts`). Off unless the server sets
   * `MORPH_RELEASE_WORKER_MATCH=1`; off, every deployment is what it was.
   */
  releaseWorkerMatch?: boolean;
  /**
   * Where a storefront's declared site secrets are read at deploy (the
   * secrets vault). Absent, a plan that declares a secret is refused
   * (`SITE_SECRET_MISSING`); a plan that declares none never reads it.
   */
  siteSecrets?: SiteSecretSourceFactory;
  /** Master secret used to derive per-build `MORPH_ACCESS_HANDOFF_KEY` Worker secrets. */
  accessHandoffSecret?: string;
}>;

/**
 * Removes credential material from anything that may be surfaced or logged.
 *
 * wrangler echoes its own argv and environment in some failure modes, so output
 * is scrubbed before it can reach diagnostics, logs or a UI.
 */
export function scrubDeploymentSecrets(
  text: string,
  secrets: ReadonlyArray<string | undefined>,
): string {
  let scrubbed = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 8) continue;
    scrubbed = scrubbed.split(secret).join("[redacted]");
  }
  return scrubbed;
}

/**
 * Session id for a deployment container.
 *
 * Deployments must never share a session with a build. A build session executes
 * customer theme code, and the client's Cloudflare API token is present during
 * deployment — putting both in one container would expose the credential to
 * code the platform does not control.
 */
export async function deploymentSandboxSessionId(
  storefrontId: string,
  releaseId: string,
): Promise<string> {
  // The SDK refuses ids over 63 characters, and two UUIDs alone are 73. Hash
  // the pair (length-prefixed so no two pairs flatten into one input): the id
  // stays deterministic per (storefront, release) and is always 7 + 32 chars.
  const material = `morph-deploy:v1:${storefrontId.length}:${storefrontId}${releaseId.length}:${releaseId}`;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(material),
  );
  const hex = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `deploy-${hex.slice(0, 32)}`;
}

/**
 * One stored file, to be written into the container: its stream as storage
 * gives it, its size, and the SHA-256 storage recorded for it when there is
 * one. The file is not read here. A bucket that gives no stream and no size
 * (a stand-in) gives its bytes instead.
 */
async function openArtifactForDeployment(
  r2Bucket: R2BucketLike,
  key: string,
): Promise<{
  body: StoredArtifactBody;
  sizeBytes: number;
  sha256?: string;
} | null> {
  const object = await r2Bucket.get(key);
  if (!object) return null;
  const sha256 = storedObjectSha256(object) ?? undefined;
  const stream = (object.body ?? null) as ReadableStream<Uint8Array> | null;
  if (stream && typeof object.size === "number") {
    return { body: stream, sizeBytes: object.size, sha256 };
  }
  const candidate = object as { arrayBuffer?: () => Promise<ArrayBuffer> };
  if (typeof candidate.arrayBuffer === "function") {
    const bytes = new Uint8Array(await candidate.arrayBuffer());
    return { body: bytes, sizeBytes: bytes.byteLength, sha256 };
  }
  return null;
}

/**
 * Deploys a Theme Worker by running the pinned wrangler inside an isolated
 * Cloudflare Sandbox container.
 *
 * wrangler owns the upload protocol — asset hashing, upload sessions, bucketed
 * uploads and the modules multipart request — so the platform does not
 * reimplement a surface that Cloudflare versions independently.
 *
 * Only bytes named by an approved deployment plan are materialized, so a
 * deployment can never carry a file the plan rejected.
 */
export class SandboxWranglerThemeWorkerDeployer implements ThemeWorkerDeployer {
  readonly kind = "sandbox-wrangler" as const;

  constructor(private readonly options: SandboxWranglerDeployerOptions) {}

  async deploy(
    request: ThemeWorkerDeploymentRequest,
  ): Promise<ThemeWorkerDeploymentResult> {
    const startedAt = Date.now();
    const apiToken = this.options.credentials?.apiToken;
    const accountId = this.options.credentials?.accountId;

    if (!apiToken || !accountId) {
      return {
        success: false,
        reason: "CREDENTIALS_MISSING",
        message:
          "Cloudflare deployment credentials are not configured. Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID as Worker secrets.",
      };
    }

    const r2Bucket = this.options.r2Bucket;
    if (!r2Bucket) {
      return {
        success: false,
        reason: "ARTIFACT_UNREADABLE",
        message: "R2 storage bucket binding is not configured.",
      };
    }

    // The release/Worker build match, when on. Refused before any container
    // starts if the build id is unusable or the build's own output holds the
    // module's path: Morph's module never replaces a file a build wrote.
    let buildMatch: WranglerDeployBuildMatch | undefined;
    if (this.options.releaseWorkerMatch) {
      if (
        typeof request.themeBuildId !== "string" ||
        request.themeBuildId.trim() === ""
      ) {
        return {
          success: false,
          reason: "DEPLOY_ERROR",
          message:
            "Theme Worker deployment names no build id for the release/Worker build match.",
        };
      }
      if (
        request.plan.modules.some(
          (module) => module.modulePath === THEME_BUILD_MATCH_MODULE,
        )
      ) {
        return {
          success: false,
          reason: "DEPLOY_ERROR",
          message: `The build wrote "${THEME_BUILD_MATCH_MODULE}", a path Morph reserves for its own Worker entry.`,
        };
      }
      buildMatch = { themeBuildId: request.themeBuildId };
    }

    if (
      request.plan.cachePages &&
      request.plan.modules.some(
        (module) => module.modulePath === THEME_PAGE_CACHE_MODULE,
      )
    ) {
      return {
        success: false,
        reason: "DEPLOY_ERROR",
        message: `The build wrote "${THEME_PAGE_CACHE_MODULE}", a path Morph reserves for its own Worker entry.`,
      };
    }

    // The site's secret values, read before any container starts: a
    // declared secret without a value refuses the deployment, names only.
    const secretNames = request.plan.site?.secretNames ?? [];
    let secretValues: Map<string, string> | null = null;
    // Names and versions only: what the release records it deployed with.
    let secretVersions: Record<string, number> = {};
    if (secretNames.length > 0) {
      const source = this.options.siteSecrets?.(request.storefrontId);
      if (!source) {
        return {
          success: false,
          reason: "SITE_SECRET_MISSING",
          message: `SITE_SECRET_MISSING: The build declares the secrets ${secretNames.join(", ")}, and no secret store is configured for this deployment. Nothing was deployed.`,
        };
      }
      let read: Map<string, SiteSecretValue>;
      try {
        read = await source.read([...secretNames]);
      } catch {
        return {
          success: false,
          reason: "SITE_SECRET_MISSING",
          message: "SITE_SECRET_MISSING: The site's secrets could not be read. Nothing was deployed.",
        };
      }
      const missing = secretNames.filter((name) => {
        const entry = read.get(name);
        return (
          typeof entry?.value !== "string" ||
          entry.value.length === 0 ||
          !Number.isInteger(entry.valueVersion)
        );
      });
      if (missing.length > 0) {
        return {
          success: false,
          reason: "SITE_SECRET_MISSING",
          message: `SITE_SECRET_MISSING: The build declares ${missing.join(", ")}, which ${missing.length === 1 ? "has" : "have"} no value. Set ${missing.length === 1 ? "it" : "them"} in Settings and publish again. Nothing was deployed.`,
        };
      }
      secretValues = new Map(
        secretNames.map((name) => [name, read.get(name)!.value]),
      );
      secretVersions = Object.fromEntries(
        secretNames.map((name) => [name, read.get(name)!.valueVersion]),
      );
    }
    if (request.plan.accessGatedByCore) {
      const master = this.options.accessHandoffSecret?.trim();
      if (!master) {
        return {
          success: false,
          reason: "MISSING_ACCESS_HANDOFF_SECRET",
          message:
            "MISSING_ACCESS_HANDOFF_SECRET: Protected Pages Functions routes require THEME_PREVIEW_SECRET (or BETTER_AUTH_SECRET) for cryptographic handoff. Nothing was deployed.",
        };
      }
      const subkey = await derivePagesAccessHandoffKey(
        master,
        request.storefrontId,
        request.themeBuildId,
      );
      secretValues = secretValues ? new Map(secretValues) : new Map();
      secretValues.set(MORPH_ACCESS_HANDOFF_KEY_VAR, subkey);
    }

    let sandbox: CloudflareSandboxSession | null = null;
    const varValues = deploymentVarValues(request.plan);
    const siteSecretValues = secretValues ? [...secretValues.values()] : [];
    const scrub = (text: string) =>
      siteSecretValues.reduce(
        (scrubbed, value) => scrubbed.split(value).join("[secret]"),
        varValues.reduce(
          (scrubbed, value) => scrubbed.split(value).join("[var]"),
          scrubDeploymentSecrets(text, [apiToken, accountId]),
        ),
      );
    let secretsFile: string | null = null;
    let secretsDir: string | null = null;

    try {
      const sessionId = await deploymentSandboxSessionId(
        request.storefrontId,
        request.releaseId,
      );

      if (this.options.sandboxProvider) {
        sandbox = await this.options.sandboxProvider.getSandbox(sessionId);
      } else {
        return {
          success: false,
          reason: "DEPLOYER_NOT_CONFIGURED",
          message:
            "Cloudflare Sandbox binding or provider is not configured for deployment.",
        };
      }

      await sandbox.mkdir(SERVER_DIR, { recursive: true });
      await sandbox.mkdir(CLIENT_DIR, { recursive: true });
      await sandbox.mkdir(PARTS_DIR, { recursive: true });

      // One file at a time: a large one as a stream cut into parts, small
      // ones several to a call. The isolate holds about one part's bytes,
      // whatever the build's size, and a deployment of 5000 files makes a
      // few hundred calls to the container rather than 5000, beside the
      // 5000 to storage (`sandboxPackedWriter`).
      const writer = sandboxPackedWriter(sandbox, {
        partsDirectory: PARTS_DIR,
      });
      const writeArtifact = (
        path: string,
        stored: NonNullable<
          Awaited<ReturnType<typeof openArtifactForDeployment>>
        >,
      ) =>
        writer.write({
          path,
          body: stored.body,
          sizeBytes: stored.sizeBytes,
          sha256: stored.sha256,
        });

      for (const module of request.plan.modules) {
        const bytes = await openArtifactForDeployment(
          r2Bucket,
          artifactStorageKey(
            request.artifactPrefix,
            module.artifactPath,
            module.storedBuildId,
          ),
        );
        if (!bytes) {
          return {
            success: false,
            reason: "ARTIFACT_UNREADABLE",
            message: `Worker module "${module.modulePath}" is missing from the immutable artifact.`,
          };
        }
        // Bytes, so base64: the SDK takes strings, and a Uint8Array handed to
        // it is serialised as an object of numbered keys, not as the file.
        await writeArtifact(`${SERVER_DIR}/${module.modulePath}`, bytes);
      }

      for (const asset of request.plan.assets) {
        const bytes = await openArtifactForDeployment(
          r2Bucket,
          artifactStorageKey(request.artifactPrefix, asset.artifactPath, asset.storedBuildId),
        );
        if (!bytes) {
          return {
            success: false,
            reason: "ARTIFACT_UNREADABLE",
            message: `Client asset "${asset.servedPath}" is missing from the immutable artifact.`,
          };
        }
        await writeArtifact(`${CLIENT_DIR}${asset.servedPath}`, bytes);
      }
      await writer.flush();

      // Static assets can be answered before the Worker runs, so headers the
      // Worker sets never reach them; the composed `_headers` keeps platform
      // SVG/MD/PDF isolation rules last so they always win.
      await sandbox.writeFile(
        `${CLIENT_DIR}/_headers`,
        request.plan.staticHeaders
          ? composeStaticHeadersFile(request.plan.staticHeaders)
          : svgIsolationHeadersFile(),
      );
      if (request.plan.staticRedirects) {
        await sandbox.writeFile(
          `${CLIENT_DIR}/_redirects`,
          request.plan.staticRedirects,
        );
      }

      if (buildMatch) {
        await sandbox.writeFile(
          `${SERVER_DIR}/${THEME_BUILD_MATCH_MODULE}`,
          themeBuildMatchModuleSource(themeWorkerEntryModule(request.plan)),
        );
      }
      if (request.plan.cachePages) {
        await sandbox.writeFile(
          `${SERVER_DIR}/${THEME_PAGE_CACHE_MODULE}`,
          themePageCacheModuleSource(request.plan.mainModule),
        );
      }

      await sandbox.writeFile(
        `${SERVER_DIR}/wrangler.json`,
        JSON.stringify(wranglerDeployConfig(request.plan, buildMatch), null, 2),
      );
      await sandbox.mkdir(WORKING_DIR, { recursive: true });

      if (secretValues) {
        // A fresh directory per deployment; the values exist in this file
        // only until the deploy returns.
        const made = await sandbox.exec(SITE_SECRETS_DIR_COMMAND, {
          cwd: WORKING_DIR,
        });
        const directory = (made.stdout ?? "").trim();
        if (
          !(made.success ?? made.exitCode === 0) ||
          !SITE_SECRETS_DIR_PATTERN.test(directory) ||
          directory.includes("..")
        ) {
          throw new Error(
            "SITE_SECRETS_FILE_UNAVAILABLE: no private directory for the site's secrets could be made.",
          );
        }
        secretsDir = directory;
        secretsFile = `${directory}/secrets.json`;
        await sandbox.writeFile(
          secretsFile,
          JSON.stringify(Object.fromEntries(secretValues)),
        );
        const restricted = await sandbox.exec(`chmod 600 '${secretsFile}'`, {
          cwd: WORKING_DIR,
        });
        if (!(restricted.success ?? restricted.exitCode === 0)) {
          throw new Error(
            "SITE_SECRETS_FILE_UNAVAILABLE: the site's secrets file could not be made private.",
          );
        }
      }

      const maxDurationMs =
        this.options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
      const invocation = wranglerDeployInvocation({
        apiToken,
        accountId,
        ...(secretsFile ? { secretsFile } : {}),
      });
      const execResult = await sandbox.exec(invocation.command, {
        timeout: maxDurationMs,
        timeoutMs: maxDurationMs,
        cwd: invocation.cwd,
        // The credential exists only in this exec environment. It is never
        // written into the workspace, where build output could capture it.
        env: { ...invocation.env },
      });

      const stdout = scrub(execResult.stdout ?? "");
      const stderr = scrub(execResult.stderr ?? "");
      const succeeded = execResult.success ?? execResult.exitCode === 0;
      if (secretsDir) {
        const removed = secretsDir;
        secretsDir = null;
        secretsFile = null;
        await sandbox.exec(`rm -rf '${removed}'`, { cwd: WORKING_DIR });
      }

      if (!succeeded) {
        const detail = stderr || stdout || "wrangler deploy exited non-zero";
        return {
          success: false,
          reason: /timed? ?out/i.test(detail)
            ? "DEPLOY_TIMEOUT"
            : "UPLOAD_REJECTED",
          message: `Theme Worker deployment failed: ${detail.slice(0, 500)}`,
          diagnostics: [detail.slice(0, 2000)],
        };
      }

      const versionMatch = stdout.match(
        /Current Version ID:\s*([0-9a-f-]{8,})/i,
      );

      // `wrangler deploy` keeps every secret it is not given, so a secret a
      // later build stopped declaring — or `MORPH_ACCESS_HANDOFF_KEY` once the
      // last protected route is removed, even when `plan.site` is absent —
      // stays readable by the Worker. Removed here, after the new version is
      // live. Without `plan.site`, only `MORPH_ACCESS_HANDOFF_KEY` is removed
      // so out-of-band customer secrets and other `MORPH_*` secrets remain
      // untouched. A listing that cannot be read fails the deployment: the
      // release is not reported as deployed while a stale secret may remain.
      if (request.plan.site || !request.plan.accessGatedByCore) {
        const declared = new Set(request.plan.site?.secretNames ?? []);
        const env = { ...invocation.env };
        const listed = await sandbox.exec(
          wranglerSecretListCommand(request.plan.scriptName),
          { timeout: maxDurationMs, timeoutMs: maxDurationMs, cwd: invocation.cwd, env },
        );
        if (!(listed.success ?? listed.exitCode === 0)) {
          throw new Error("SITE_SECRET_CLEANUP_FAILED: the Worker's secrets could not be listed.");
        }
        const stale = listedSecretNames(listed.stdout ?? "").filter((name) => {
          if (!request.plan.site) {
            return name === MORPH_ACCESS_HANDOFF_KEY_VAR;
          }
          return (
            !declared.has(name) &&
            (name === MORPH_ACCESS_HANDOFF_KEY_VAR
              ? !request.plan.accessGatedByCore
              : !MORPH_RESERVED_NAME.test(name))
          );
        });
        for (const name of stale) {
          const deleted = await sandbox.exec(
            wranglerSecretDeleteCommand(request.plan.scriptName, name),
            { timeout: maxDurationMs, timeoutMs: maxDurationMs, cwd: invocation.cwd, env },
          );
          if (!(deleted.success ?? deleted.exitCode === 0)) {
            throw new Error(`SITE_SECRET_CLEANUP_FAILED: the secret ${name} the build no longer declares could not be removed.`);
          }
        }
      }

      return {
        success: true,
        scriptName: request.plan.scriptName,
        deploymentId: versionMatch?.[1] ?? null,
        durationMs: Date.now() - startedAt,
        // A plan with a site section had its secrets set (and the undeclared
        // ones removed) by this deploy, so the Worker now holds exactly
        // these versions; a plan without one says nothing about secrets.
        ...(request.plan.site ? { siteSecretVersions: secretVersions } : {}),
      };
    } catch (error) {
      const message = scrub(
        error instanceof Error ? error.message : String(error),
      );
      return {
        success: false,
        reason: /timed? ?out/i.test(message)
          ? "DEPLOY_TIMEOUT"
          : "DEPLOY_ERROR",
        message: `Theme Worker deployment error: ${message.slice(0, 500)}`,
      };
    } finally {
      // The secrets file goes first, whatever happened, then the container.
      if (secretsDir && sandbox) {
        try {
          await sandbox.exec(`rm -rf '${secretsDir}'`, { cwd: WORKING_DIR });
        } catch {}
      }
      // The container held a credential in its process environment; never leave
      // it running after the deployment completes.
      try {
        await sandbox?.destroy();
      } catch {}
    }
  }
}
