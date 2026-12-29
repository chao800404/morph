import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import { readRegisteredStaticPages } from "../compiler/theme-static-page-reader";
import {
  NATIVE_EMITTED_WORKER_CONFIG_LABEL,
  checkKeptWorkerSettings,
  checkNativeWranglerConfig,
  keptWorkerSettings,
  type KeptWorkerSettings,
} from "../theme-framework/cloudflare-native-build";
import { NATIVE_START_COMPILER_ID } from "../theme-framework/tanstack-start-native-build";
import { NATIVE_ASTRO_COMPILER_ID } from "../theme-framework/astro-native-build";
import { nativeProductionAdmission } from "../theme-framework/native-start-proof";
import { themeWorkerScriptNameForStorefront } from "./theme-runtime.types";
import {
  checkResolvedSiteBindings,
  readManifestSiteBindings,
} from "../site-bindings/site-binding-admission";
import type { ResolvedSiteBinding } from "../site-bindings/site-binding-types";
import {
  isPagesRunWorkerFirstList,
  isWorkerFirstList,
} from "../theme-framework/worker-first";
import {
  parseStaticHeadersFile,
  parseStaticRedirectsFile,
} from "../theme-framework/pages-routing-config";
import {
  isValidPagesProtectedRoutes,
  type PagesProtectedRoute,
} from "../pages-access-guard";
import { wranglerImagesBinding } from "../theme-framework/theme-images-binding";
import { workerConfigCachesPages } from "./theme-worker-page-cache";
import { checkResolvedSiteBindingsAllowed } from "../site-bindings/site-binding-resolver";

/**
 * Bindings a Theme Worker may never request.
 *
 * The build writes this config from a platform-owned template, so a populated
 * binding list means the artifact does not match what the platform generates.
 * Refusing to deploy is the only safe response: uploading it would grant
 * customer code a resource the platform never intended to expose.
 */
const FORBIDDEN_BINDING_KEYS = [
  "d1_databases",
  "r2_buckets",
  "kv_namespaces",
  "durable_objects",
  "services",
  "dispatch_namespaces",
  "queues",
  "hyperdrive",
  "vectorize",
  "mtls_certificates",
  "secrets_store_secrets",
  "analytics_engine_datasets",
  "workflows",
  "pipelines",
  "browser",
  "ai",
  // A Theme's own resources are bound from the plan only (`site`), never
  // from a list in the build's config.
  "send_email",
  "ratelimits",
] as const;

export type ThemeWorkerModule = Readonly<{
  /** Original immutable build owning these bytes. Retain while referenced. */
  storedBuildId?: string;
  /** Path inside the Worker module graph, e.g. `assets/worker-entry-x.js`. */
  modulePath: string;
  /** Path inside the immutable build artifact. */
  artifactPath: string;
  contentType: string;
}>;

export type ThemeWorkerAsset = Readonly<{
  storedBuildId?: string;
  /** Public path the asset is served at, e.g. `/assets/index-x.js`. */
  servedPath: string;
  artifactPath: string;
  contentType: string;
}>;

export type ThemeWorkerDeploymentPlan = Readonly<{
  scriptName: string;
  mainModule: string;
  modules: readonly ThemeWorkerModule[];
  /**
   * May be empty: a server-only build (an all-SSR Astro site with no
   * `public/` files) has nothing to serve statically. The deployment still
   * configures the assets directory, so the Worker's assets binding exists
   * and answers 404.
   */
  assets: readonly ThemeWorkerAsset[];
  compatibilityDate: string;
  /** The build's own `compatibility_flags`, exactly as its config reports them. */
  compatibilityFlags: readonly string[];
  /**
   * Flags the platform adds to a production deployment, never to a Build
   * Preview (`THEME_WORKER_PLATFORM_COMPATIBILITY_FLAGS`). Kept apart from
   * the build's own flags so the plan still says what the build reported;
   * the deploy config writes the union, each flag once.
   */
  platformCompatibilityFlags?: readonly string[];
  /**
   * The name the Worker reads its own static assets through
   * (`assets.binding` in the build's Worker config), when it names one.
   * Astro's entry falls back to `env.ASSETS` for every path it does not
   * route, so without it an unknown path is a 500 rather than a 404. It
   * reaches the Worker's own assets only, nothing of the platform's.
   */
  assetsBinding?: string;
  runWorkerFirst?: string[];
  /** Validated authored static `_headers` text, composed with platform isolation last. */
  staticHeaders?: string;
  /** Validated authored static `_redirects` text (Workers-supported statuses). */
  staticRedirects?: string;
  /** Native Workers Static Assets 404 handling (translated from `/* /404.html 404`). */
  notFoundHandling?: "404-page";
  /** Fail-closed Pages Functions routes requiring Access or staff auth. */
  protectedRoutes?: readonly PagesProtectedRoute[];
  /**
   * Production only, and only when `protectedRoutes` is non-empty: tells the
   * Pages Functions Access wrapper that Core gates protected routes before
   * forwarding requests to the Worker (`MORPH_ACCESS_GATED_BY_CORE="1"`).
   */
  accessGatedByCore?: true;
  /**
   * What the Wrangler key contract keeps from a native Start build's Worker
   * config (cloudflare-native-build.ts): its `vars` (non-secret), log
   * switch, limits and placement. Present for an artifact whose immutable
   * `manifest.compilerId` is the native Start build's, and for a native
   * Astro build whose config sets one of them. Every other
   * artifact's plan has none, so its deploy config is the one it had before
   * the contract, byte for byte.
   */
  native?: KeptWorkerSettings;
  /**
   * The Theme's own resources and secrets (theme-owned-bindings plan §3),
   * production only, and only for a build whose manifest declares them
   * (`siteBindings`). `bindings` are what Morph resolved for this storefront
   * and environment, held to the declaration; the build's own ids never
   * reach them. `secretNames` are the names whose values the deployer reads
   * from the secret source at deploy; no value is in the plan.
   */
  site?: Readonly<{
    bindings: readonly ResolvedSiteBinding[];
    secretNames: readonly string[];
  }>;
  /**
   * The build turned the Worker's own cache on (`theme-worker-page-cache.ts`).
   * Production only: a Build Preview shows what the build answers now.
   */
  cachePages?: true;
  /**
   * The name the build's code resizes pictures through
   * (theme-images-binding.ts). A Build Preview has it too: it reaches no
   * resource, and without it the pictures of the page would be broken there.
   */
  imagesBinding?: string;
}>;

/**
 * Whether an artifact is held to the Wrangler key contract: decided by the
 * compiler identity its immutable manifest records, never by what the
 * artifact or the current Morph would otherwise build.
 */
export function isNativeWranglerContractArtifact(
  manifest: Pick<CanonicalThemeBuildManifest, "compilerId"> | null | undefined,
): boolean {
  return manifest?.compilerId === NATIVE_START_COMPILER_ID;
}

export type ThemeWorkerDeploymentPlanFailureReason =
  | "MISSING_WORKER_ENTRY"
  | "MISSING_CLIENT_ASSETS"
  | "INVALID_WORKER_CONFIG"
  | "FORBIDDEN_BINDING"
  | "INVALID_SCRIPT_NAME"
  | "INVALID_STATIC_PAGES"
  | "NATIVE_PROOF_MISSING"
  | "NATIVE_HTML_ASSET_UNAVAILABLE"
  | "CONFLICTING_COMPATIBILITY_FLAG"
  | "SITE_BINDING_UNMAPPED"
  | "SITE_BINDING_INVALID"
  | "SITE_BINDING_DENIED"
  | "SITE_EMAIL_DOMAIN_NOT_ONBOARDED";

/**
 * Compatibility flags every production Theme Worker is deployed with.
 *
 * `global_fetch_strictly_public`: a Theme reads its content and catalog from
 * Morph Core on its own storefront hostname (`/_morph/content`,
 * `/api/store/*`) with a global `fetch`. That hostname is on the same zone
 * as the Worker, and without this flag Cloudflare sends a same-zone `fetch`
 * to the zone's origin, skipping the Workers in front of it, so Core never
 * receives the read. With it, the fetch goes through the front door, as any
 * visitor's request does. No compatibility date turns it on.
 *
 * Platform deploy-layer config, required by Morph's topology, in the same
 * class as the forced `name`, `workers_dev: false` and `preview_urls: false`:
 * the author's `wrangler.jsonc` is never edited, and every build (managed
 * Starter, native Start, Astro) gets it. Every same-zone global `fetch` from
 * Theme code now goes through the front door: a fetch to a same-zone host
 * that has no Worker or origin no longer fails the way it did, and an
 * integration that relied on reaching the zone's origin directly changes too.
 */
export const THEME_WORKER_PLATFORM_COMPATIBILITY_FLAGS = [
  "global_fetch_strictly_public",
] as const;

/**
 * The flag that turns `global_fetch_strictly_public` off. workerd refuses the
 * two together, so a build that sets it cannot be deployed to production; it
 * is refused here, with a sentence, rather than by Cloudflare at upload.
 */
export const THEME_WORKER_CONFLICTING_COMPATIBILITY_FLAG =
  "global_fetch_private_origin";

/**
 * The refusal sentence for a build whose Worker config sets the flag that
 * production cannot run with, or `null`. One rule, read by the production
 * planner (every deployment and rollback) and by publish before it activates
 * anything (`verifyProductionBuild` in storefront-theme.dal.ts).
 */
export function productionCompatibilityFlagConflict(
  workerConfig: unknown,
): string | null {
  const flags =
    isRecord(workerConfig) && Array.isArray(workerConfig.compatibility_flags)
      ? workerConfig.compatibility_flags
      : [];
  return flags.includes(THEME_WORKER_CONFLICTING_COMPATIBILITY_FLAG)
    ? `CONFLICTING_COMPATIBILITY_FLAG: The build's Worker config sets the compatibility flag "${THEME_WORKER_CONFLICTING_COMPATIBILITY_FLAG}". A production Theme Worker is deployed with "global_fetch_strictly_public" so its content reads reach Morph; the two cannot be combined. Remove "${THEME_WORKER_CONFLICTING_COMPATIBILITY_FLAG}" from compatibility_flags in wrangler.jsonc and rebuild.`
    : null;
}


/**
 * Who the Worker is deployed for.
 *
 * `production`: the storefront's Theme Worker. Core answers the build's
 * registered static pages itself, from the active release's artifact, so
 * their HTML is left out of the Worker's assets; a copy there could answer
 * the page after the release no longer registers it.
 *
 * `build-preview`: the immutable Build Preview, which serves every file the
 * build wrote, exactly as before static pages existed.
 */
export type ThemeWorkerDeploymentTarget = "production" | "build-preview";

export type ThemeWorkerDeploymentPlanResult =
  | { success: true; plan: ThemeWorkerDeploymentPlan }
  | {
      success: false;
      reason: ThemeWorkerDeploymentPlanFailureReason;
      message: string;
    };

/**
 * Files the assets upload must never take from a build, mirroring
 * `.assetsignore`. `_headers` and `_redirects` change how the host answers
 * every path; only the platform writes them (the deployer's own `_headers`
 * isolates SVG), so a build's copies are never deployed.
 */
const ASSET_EXCLUSIONS = new Set([
  "wrangler.json",
  "wrangler.jsonc",
  ".dev.vars",
  ".assetsignore",
  "_headers",
  "_redirects",
]);

/** What Wrangler accepts as a binding name. */
const ASSETS_BINDING_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(
  reason: ThemeWorkerDeploymentPlanFailureReason,
  message: string,
): ThemeWorkerDeploymentPlanResult {
  return { success: false, reason, message };
}

/**
 * Whether a native Astro build's config sets anything the project decides. A
 * release sealed before its build checked them deploys as it did if they
 * would be refused now: a rollback to it is never stopped by them.
 */
function setsKeptSettings(workerConfig: Record<string, unknown>): boolean {
  const kept = keptWorkerSettings(workerConfig);
  return (
    (Object.keys(kept.vars).length > 0 ||
      kept.observabilityEnabled ||
      kept.limits !== undefined ||
      kept.placement !== undefined) &&
    checkKeptWorkerSettings(workerConfig, NATIVE_EMITTED_WORKER_CONFIG_LABEL) === null
  );
}

function normalizeDirectory(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

/**
 * Derives everything needed to upload one immutable build as a Theme Worker.
 *
 * The plan is computed from the manifest and the build's generated Worker
 * config, never from the mutable theme workspace, so a deployment can only ever
 * describe bytes that a build actually produced.
 *
 * The script name is derived from the storefront rather than the build: the
 * service binding points at a stable name, and which build sits behind it is
 * reconciled from `storefronts.active_release_id`. The name embedded in the
 * artifact's own config is deliberately ignored — an immutable artifact must
 * not carry a deployment target.
 */
export function planThemeWorkerDeployment(args: {
  target: ThemeWorkerDeploymentTarget;
  storefrontId: string;
  manifest: CanonicalThemeBuildManifest;
  workerConfig: unknown;
  /**
   * What Morph resolved for the build's declared bindings in the publish
   * environment (site-bindings provisioning), production only. Absent, a
   * build that declares a binding is refused (`SITE_BINDING_UNMAPPED`).
   */
  siteBindings?: readonly ResolvedSiteBinding[];
  /**
   * Core's generated `MORPH_SELF_RESOURCES` var, raw. Every resolved binding
   * is held against it once more here (the deny lock at the plan layer), so a
   * mapping row edited to name Morph's own database is refused at deploy.
   * Missing or unreadable, a plan that binds a resource is refused.
   */
  selfResources?: unknown;
}): ThemeWorkerDeploymentPlanResult {
  let scriptName: string;
  try {
    scriptName = themeWorkerScriptNameForStorefront(args.storefrontId);
  } catch (error) {
    return fail(
      "INVALID_SCRIPT_NAME",
      error instanceof Error ? error.message : "Invalid storefront id.",
    );
  }

  // Canonical manifest shape: the artifact store maps the runner's `metadata`
  // onto `runtime` before persisting, and D1 stores the canonical form.
  const runtime = args.manifest?.runtime;
  const workerEntry =
    runtime && typeof runtime.workerEntry === "string"
      ? runtime.workerEntry.replace(/\\/g, "/")
      : null;
  if (!workerEntry) {
    return fail(
      "MISSING_WORKER_ENTRY",
      "Build manifest declares no Worker entry; this artifact is not a deployable Theme runtime.",
    );
  }

  const files = Array.isArray(args.manifest?.files) ? args.manifest.files : [];
  if (!files.some((file) => file.path === workerEntry)) {
    return fail(
      "MISSING_WORKER_ENTRY",
      `Worker entry "${workerEntry}" is not present in the build manifest.`,
    );
  }

  const serverDirectory = workerEntry.includes("/")
    ? workerEntry.slice(0, workerEntry.lastIndexOf("/"))
    : "";
  const clientDirectory = normalizeDirectory(
    runtime && typeof runtime.clientAssetsDirectory === "string"
      ? runtime.clientAssetsDirectory
      : "runtime/client",
  );

  if (!isRecord(args.workerConfig)) {
    return fail(
      "INVALID_WORKER_CONFIG",
      "Generated Worker config is missing or is not a JSON object.",
    );
  }

  // The contract's admission boundary. A native Start artifact is checked in
  // the emitted shape, a second line behind the check its build ran; every
  // other artifact goes on exactly as before.
  const contract = isNativeWranglerContractArtifact(args.manifest);
  if (contract) {
    const refused = checkNativeWranglerConfig(args.workerConfig, {
      shape: "emitted",
      allowWorkerFirst: true,
      file: NATIVE_EMITTED_WORKER_CONFIG_LABEL,
    });
    if (refused) return fail("INVALID_WORKER_CONFIG", refused.message);
    // Step 1's production admission: the same check a publish runs before
    // writing anything (storefront-theme.dal.ts); here it also covers
    // rollback and reconciliation. Build Preview is not production.
    //
    // By `sealed` evidence: the artifact may be a release sealed before the
    // toolchain moved, and it is held to the proof schema and certified
    // Vite of its own time. A new publication was already held to today's
    // by the publish itself, before anything was written.
    if (args.target === "production") {
      const admission = nativeProductionAdmission(
        {
          compilerId: args.manifest.compilerId,
          runtime: {
            ...args.manifest.runtime,
            clientAssetsDirectory: clientDirectory,
          },
          files: args.manifest.files,
        },
        "sealed",
      );
      if (admission) return fail(admission.code, admission.message);
    }
  }

  for (const key of FORBIDDEN_BINDING_KEYS) {
    const value = args.workerConfig[key];
    const declared = Array.isArray(value)
      ? value.length > 0
      : isRecord(value) &&
          Array.isArray((value as Record<string, unknown>).bindings)
        ? ((value as Record<string, unknown>).bindings as unknown[]).length > 0
        : false;
    if (declared) {
      return fail(
        "FORBIDDEN_BINDING",
        `Theme Worker config requests the forbidden binding "${key}".`,
      );
    }
  }

  const compatibilityDate = args.workerConfig.compatibility_date;
  if (
    typeof compatibilityDate !== "string" ||
    compatibilityDate.trim() === ""
  ) {
    return fail(
      "INVALID_WORKER_CONFIG",
      "Generated Worker config declares no compatibility_date.",
    );
  }

  const compatibilityFlags = Array.isArray(
    args.workerConfig.compatibility_flags,
  )
    ? args.workerConfig.compatibility_flags.filter(
        (flag): flag is string => typeof flag === "string",
      )
    : [];

  // Production only, so it also covers a rollback: the reconciler plans
  // before it claims the release. Build Preview keeps what the build said.
  if (args.target === "production") {
    const conflict = productionCompatibilityFlagConflict(args.workerConfig);
    if (conflict) return fail("CONFLICTING_COMPATIBILITY_FLAG", conflict);
  }

  // The Theme's own resources and secrets: the declaration the manifest
  // stored, read back fail closed, and the resources Morph resolved for it.
  // A Build Preview binds no real resource and no secret (local emulation
  // only), so it is never given any.
  const declared = readManifestSiteBindings(args.manifest);
  if (declared && "ok" in declared) {
    return fail("SITE_BINDING_INVALID", declared.message);
  }
  let site: ThemeWorkerDeploymentPlan["site"];
  if (args.target === "build-preview") {
    if (args.siteBindings !== undefined) {
      return fail(
        "SITE_BINDING_INVALID",
        "SITE_BINDING_INVALID: A Build Preview is never bound to a site's real resources.",
      );
    }
  } else if (declared) {
    const resolved = checkResolvedSiteBindings(declared, args.siteBindings);
    if ("ok" in resolved) {
      return fail(
        resolved.code === "SITE_BINDING_UNMAPPED"
          ? "SITE_BINDING_UNMAPPED"
          : "SITE_BINDING_INVALID",
        resolved.message,
      );
    }
    const denied = checkResolvedSiteBindingsAllowed(resolved, args.selfResources);
    if (denied) return fail("SITE_BINDING_DENIED", `SITE_BINDING_DENIED: ${denied.message}`);
    site = {
      bindings: resolved,
      secretNames: declared.secrets.map((secret) => secret.name),
    };
  } else if (args.siteBindings !== undefined && args.siteBindings.length > 0) {
    return fail(
      "SITE_BINDING_INVALID",
      "SITE_BINDING_UNDECLARED: Morph was given resources for a build that declares none; nothing is bound.",
    );
  } else if (
    args.manifest?.compilerId === NATIVE_START_COMPILER_ID ||
    args.manifest?.compilerId === NATIVE_ASTRO_COMPILER_ID
  ) {
    // A native build that declares nothing may follow one that declared
    // secrets: `wrangler deploy` keeps every secret it is not given, so the
    // deployer still lists the Worker's secrets and removes the site's
    // (theme-owned-bindings plan §3 d). Binds nothing, injects nothing.
    site = { bindings: [], secretNames: [] };
  }

  const assetsConfig = args.workerConfig.assets;
  const runWorkerFirst = runtime?.runWorkerFirst;
  const isAstroNative = args.manifest?.compilerId === NATIVE_ASTRO_COMPILER_ID;
  if (contract && JSON.stringify(runWorkerFirst) !== JSON.stringify(
    isRecord(assetsConfig) ? assetsConfig.run_worker_first : undefined
  )) return fail("INVALID_WORKER_CONFIG", "Worker-first routes differ from the sealed manifest.");
  if (isAstroNative && runWorkerFirst !== undefined) {
    if (!isPagesRunWorkerFirstList(runWorkerFirst)) {
      return fail("INVALID_WORKER_CONFIG", "Invalid Astro Pages Worker-first routes.");
    }
    if (
      JSON.stringify(runWorkerFirst) !==
      JSON.stringify(isRecord(assetsConfig) ? assetsConfig.run_worker_first : undefined)
    ) {
      return fail("INVALID_WORKER_CONFIG", "Worker-first routes differ from the sealed manifest.");
    }
  }
  if (!contract && !isAstroNative && runWorkerFirst !== undefined) {
    return fail("INVALID_WORKER_CONFIG", "Unexpected Worker-first routes.");
  }
  if (contract && runWorkerFirst !== undefined && !isWorkerFirstList(runWorkerFirst)) {
    return fail("INVALID_WORKER_CONFIG", "Invalid Start Worker-first routes.");
  }
  const staticHeaders = runtime?.staticHeaders;
  if (staticHeaders !== undefined) {
    if (typeof staticHeaders !== "string" || !parseStaticHeadersFile(staticHeaders).ok) {
      return fail("INVALID_WORKER_CONFIG", "Invalid static _headers configuration in manifest.");
    }
  }
  const staticRedirects = runtime?.staticRedirects;
  if (staticRedirects !== undefined) {
    if (typeof staticRedirects !== "string" || !parseStaticRedirectsFile(staticRedirects).ok) {
      return fail("INVALID_WORKER_CONFIG", "Invalid static _redirects configuration in manifest.");
    }
  }
  const notFoundHandling = runtime?.notFoundHandling;
  if (notFoundHandling !== undefined) {
    if (notFoundHandling !== "404-page") {
      return fail("INVALID_WORKER_CONFIG", "Invalid notFoundHandling setting in manifest.");
    }
    const emittedNotFound = isRecord(assetsConfig) ? assetsConfig.not_found_handling : undefined;
    if (emittedNotFound !== "404-page") {
      return fail("INVALID_WORKER_CONFIG", "assets.not_found_handling differs from the sealed manifest.");
    }
  }
  const protectedRoutes = runtime?.protectedRoutes;
  if (protectedRoutes !== undefined && !isValidPagesProtectedRoutes(protectedRoutes)) {
    return fail("INVALID_WORKER_CONFIG", "Invalid protectedRoutes metadata in manifest.");
  }
  const assetsBinding = isRecord(assetsConfig)
    ? assetsConfig.binding
    : undefined;
  if (
    assetsBinding !== undefined &&
    (typeof assetsBinding !== "string" ||
      !ASSETS_BINDING_NAME.test(assetsBinding))
  ) {
    return fail(
      "INVALID_WORKER_CONFIG",
      "Generated Worker config names an assets binding that is not a binding name.",
    );
  }

  let imagesBinding: string | null;
  try {
    imagesBinding = wranglerImagesBinding(
      args.workerConfig,
      "The build's Worker config",
    );
  } catch (error) {
    return fail(
      "INVALID_WORKER_CONFIG",
      error instanceof Error ? error.message : String(error),
    );
  }
  const taken = [
    ...(typeof assetsBinding === "string" ? [assetsBinding] : []),
    ...(site?.bindings.map((binding) => binding.name) ?? []),
    ...(site?.secretNames ?? []),
  ];
  if (imagesBinding && taken.includes(imagesBinding)) {
    return fail(
      "INVALID_WORKER_CONFIG",
      `Generated Worker config uses the name ${imagesBinding} for its Images binding and for something else.`,
    );
  }

  // Production only: the registered static pages' HTML, read through the one
  // fail-closed reader. A registration that cannot be read refuses the
  // deployment rather than shipping HTML Core is meant to answer.
  let staticHtml = new Set<string>();
  if (args.target === "production") {
    const registered = readRegisteredStaticPages(args.manifest);
    if (!registered.ok) return fail("INVALID_STATIC_PAGES", registered.message);
    staticHtml = new Set(registered.pages.map((page) => page.artifactPath));
  }

  const modules: ThemeWorkerModule[] = [];
  const assets: ThemeWorkerAsset[] = [];
  let clientOutputWritten = false;

  // Older build runners lacked `.ico` in `getMimeType` and recorded it as
  // `application/octet-stream`; re-deploying those manifests should still
  // upload icons as `image/x-icon` without altering any other file type.
  const resolveClientAssetContentType = (
    servedPath: string,
    recorded?: string,
  ): string => {
    if (recorded && recorded !== "application/octet-stream") return recorded;
    if (servedPath.toLowerCase().endsWith(".ico")) return "image/x-icon";
    return recorded || "application/octet-stream";
  };

  for (const file of files) {
    const path = file.path.replace(/\\/g, "/");

    if (serverDirectory && path.startsWith(`${serverDirectory}/`)) {
      const modulePath = path.slice(serverDirectory.length + 1);
      if (ASSET_EXCLUSIONS.has(modulePath)) continue;
      // Vite metadata is build bookkeeping, not part of the module graph.
      if (modulePath.startsWith(".vite/")) continue;
      modules.push({
        ...(file.storedBuildId ? { storedBuildId: file.storedBuildId } : {}),
        modulePath,
        artifactPath: path,
        contentType: file.contentType || "application/javascript",
      });
      continue;
    }

    if (clientDirectory && path.startsWith(`${clientDirectory}/`)) {
      clientOutputWritten = true;
      const servedPath = path.slice(clientDirectory.length + 1);
      if (ASSET_EXCLUSIONS.has(servedPath)) continue;
      if (staticHtml.has(path)) continue;
      assets.push({
        ...(file.storedBuildId ? { storedBuildId: file.storedBuildId } : {}),
        servedPath: `/${servedPath}`,
        artifactPath: path,
        contentType: resolveClientAssetContentType(servedPath, file.contentType),
      });
    }
  }

  const mainModule = workerEntry.slice(serverDirectory.length + 1);
  if (!modules.some((module) => module.modulePath === mainModule)) {
    return fail(
      "MISSING_WORKER_ENTRY",
      `Worker entry "${mainModule}" was excluded from the module graph.`,
    );
  }

  // An empty asset set is legitimate only when the build did write its client
  // output and every file in it is one the platform never deploys (the
  // adapter's `.assetsignore`, `_headers`, ...). An all-server-rendered Astro
  // site with no `public/` files builds exactly that. A build that wrote no
  // client output at all did not finish its client step, and is refused.
  if (assets.length === 0 && !clientOutputWritten) {
    return fail(
      "MISSING_CLIENT_ASSETS",
      `Build wrote no client output under "${clientDirectory}".`,
    );
  }

  return {
    success: true,
    plan: {
      scriptName,
      mainModule,
      modules,
      assets,
      compatibilityDate,
      compatibilityFlags,
      ...(args.target === "production"
        ? {
            platformCompatibilityFlags: [
              ...THEME_WORKER_PLATFORM_COMPATIBILITY_FLAGS,
            ],
          }
        : {}),
      ...(runWorkerFirst ? { runWorkerFirst } : {}),
      ...(staticHeaders !== undefined ? { staticHeaders } : {}),
      ...(staticRedirects !== undefined ? { staticRedirects } : {}),
      ...(notFoundHandling !== undefined ? { notFoundHandling } : {}),
      ...(protectedRoutes !== undefined ? { protectedRoutes } : {}),
      ...(args.target === "production" && protectedRoutes && protectedRoutes.length > 0
        ? { accessGatedByCore: true as const }
        : {}),
      ...(assetsBinding ? { assetsBinding } : {}),
      ...(contract || (isAstroNative && setsKeptSettings(args.workerConfig))
        ? { native: keptWorkerSettings(args.workerConfig) }
        : {}),
      ...(site ? { site } : {}),
      ...(args.target === "production" &&
      workerConfigCachesPages(args.workerConfig)
        ? { cachePages: true as const }
        : {}),
      ...(imagesBinding ? { imagesBinding } : {}),
    },
  };
}
