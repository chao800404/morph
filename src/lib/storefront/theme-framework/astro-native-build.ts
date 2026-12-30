import { selectWranglerEnvironment } from "./wrangler-environment";
import { parseWranglerConfigFile } from "./wrangler-toml";
import { astroCollectionLoaders } from "../collections/astro-collection-loaders";
import { COLLECTIONS_DECLARATION_PATH } from "../collections/collection-declaration";
import type { StorefrontCollectionsContent } from "../collections/collection-read";
import type { NativeStaticArtifact } from "./theme-framework.types";
import {
  asThemeBuildOutputs,
  heldThemeBuildOutputFile,
  readThemeBuildOutputText,
  type ThemeBuildOutputFile,
  type ThemeBuildOutputsInput,
} from "../compiler/theme-build-outputs";
import {
  isAdapterlessAllStaticAstroCandidate,
  staticAstroConfig,
  usesStaticNodeRenderer,
} from "./astro-static-output";
import {
  ASTRO_STATIC_WORKER_ROUTE_PATH,
  planAstroStaticWorker,
} from "./astro-static-worker";
import {
  astroNonCollectionDynamicTemplates,
  astroStaticPagePaths,
} from "../compiler/astro-static-page-paths";
import { AUTHOR_SITE_OUTPUT_PATH } from "../compiler/site-author-output";
import { themeNpmrcUse } from "../compiler/theme-dependency-install";
import { prerenderedHtmlArtifactPath } from "../compiler/theme-prerender";
import { withThemeMorphSdkIdentity } from "../compiler/theme-morph-sdk";
import { withThemeWorkerGuardIdentity } from "../compiler/theme-worker-guard-version";
import { ASTRO_HIDE_GUARD_VERSION } from "./astro-hide-guard";
import {
  NATIVE_PRERENDER_REFUSED_READS_PATH,
  THEME_PRERENDER_CONTENT_FILE,
  type NativePrerenderContent,
} from "../compiler/theme-prerender-content";
import {
  NATIVE_DEPLOY_CONFIG_PATH,
  NATIVE_WRANGLER_CONFIG_PATH,
  checkKeptWorkerSettings,
  collectNativeCloudflareArtifact,
  declareNativeWranglerSiteBindings,
  checkedWranglerResources,
  isIgnoredNativeProjectFile,
  nativeProjectFileWarnings,
  planNativeWranglerConfig,
  proxyInactiveWarning,
  refuseNativeBuild,
  refuseNativeProjectFiles,
  refuseNativeReservedPaths,
  unmappedBindings,
  type NativeThemeArtifact,
  type NativeThemeBuildPlan,
} from "./cloudflare-native-build";
import {
  configDeclaresViteProxy,
  defaultImportCallDeclaresOption,
} from "./config-source";
import {
  ASTRO_BUILD_INTEGRATION_PATH,
  ASTRO_PRERENDER_SHIM_MARKER,
  ASTRO_WRAPPER_CONFIG_PATH,
  NATIVE_PRERENDER_FONTS_PATH,
  NATIVE_PRERENDER_PAGES_PATH,
  NATIVE_PRERENDER_STAMPS_PATH,
  NATIVE_STATIC_ADAPTERLESS_PATH,
  astroPrerenderedPagePaths,
  astroPrerenderWorkspaceFiles,
} from "./astro-native-prerender";
import {
  NATIVE_BUILD_HOOKS_PATH,
  NATIVE_BUILD_LOADER_PATH,
  NATIVE_BUILD_NODE_OPTIONS,
  nativeBuildHooksSource,
  nativeBuildLoaderSource,
} from "./tanstack-start-native-wrapper";
import {
  coreServedRouteWarnings,
  serviceWorkerWarnings,
} from "./core-served-routes";
import {
  collectPagesFunctionsArtifact,
  detectPagesFunctionsProject,
  PAGES_META_PATH,
  PAGES_WORKER_BUNDLE_PATH,
  type PagesFunctionsMetadata,
} from "./pages-functions";
import {
  parsePagesRoutesJson,
  parseStaticHeadersFile,
  splitWorkerStaticRedirects,
} from "./pages-routing-config";
import { parseJsonc } from "./jsonc";
import { wranglerImagesBinding } from "./theme-images-binding";
import { finishSiteBindingDeclaration, isEmptySiteBindingDeclaration } from "../site-bindings/site-binding-admission";
import type { SiteBindingDeclaration } from "../site-bindings/site-binding-types";
import {
  astroCloudflareSetup,
  themeToolchainForFramework,
  type ThemeToolchain,
} from "./theme-toolchains";
import {
  CLOUDFLARE_BUILD_OUTPUT_ASSETS_DIRECTORY,
  CLOUDFLARE_BUILD_OUTPUT_BUNDLE_DIRECTORY,
  CLOUDFLARE_BUILD_OUTPUT_CONFIG_PATH,
  CLOUDFLARE_BUILD_OUTPUT_ROOT,
  collectCloudflareBuildOutputArtifact,
  readCloudflareBuildOutputWorker,
} from "./cloudflare-build-output";
import {
  EXTERNAL_ASSET_MANIFEST_PATH,
  EXTERNAL_ASSET_PRELOAD_MARKER,
  EXTERNAL_ASSET_PRELOAD_PATH,
} from "../external-assets/external-asset-types";
import {
  ASTRO_PREBUILD_OFFLINE_PRELOAD_PATH,
  planAuthorSteps,
  planAstroPrebuildScripts,
} from "./astro-prebuild-scripts";
import {
  ASTRO_CLOUDFLARE_CONFIG_PATH,
} from "./theme-toolchain-selection";

/**
 * Building an Astro project with its own configuration.
 *
 * docs/astro-theme-plan.md 5 (A4). The project's `astro.config.*` and
 * `wrangler.jsonc` are used as written. Morph supplies, beside them in
 * `.morph/`:
 *
 * - the Wrangler config copy the Cloudflare plugin reads
 *   (`CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH`), shared with Start
 *   (cloudflare-native-build.ts);
 * - a wrapper config that imports the project's unchanged and adds Morph's
 *   integration last: the import guard, and the sealed content for
 *   prerendering (astro-native-prerender.ts);
 * - the module hook Start's build loads first, which gives every
 *   `cloudflare(...)` from `@cloudflare/vite-plugin` `inspectorPort: false`
 *   for this build. The adapter calls that plugin for the server it
 *   prerenders through, so the debugger port docs/astro-theme-plan.md 7.2
 *   names is not opened, and the author's `inspectorPort` is not rewritten;
 *   whether the artifact is the same either way is a build test.
 *
 * The artifact is the Cloudflare plugin's, collected by the shared rule, after
 * the Astro-specific refusals of 5.2: Morph refuses at build time what it
 * would otherwise drop or reject only at deploy time.
 *
 * Two Cloudflare setups, by the toolchain the build records
 * (`astroCloudflareSetup`, theme-toolchains.ts):
 *
 * - `wrangler` (`@astrojs/cloudflare` 14, Astro 7.4): everything above;
 * - `cloudflare-config` (`@astrojs/cloudflare` 15, Astro 7.5): the project's
 *   `cloudflare.config.ts` is the adapter's only config and is read by the
 *   adapter itself, as written, from the project root. Morph supplies no
 *   config copy and no config path, and the artifact is read from the
 *   Cloudflare Build Output the plugin writes (cloudflare-build-output.ts).
 *   A project that still has a Wrangler file and no `cloudflare.config.ts` is
 *   refused with the adapter's own remedy, before a container starts.
 */

export const NATIVE_ASTRO_COMPILER_ID = "astro-native";

const ASTRO_CONFIG_FILES = [
  "astro.config.mjs",
  "astro.config.js",
  "astro.config.ts",
  "astro.config.mts",
] as const;

type SourceFile = Readonly<{ path: string; content: string }>;

/**
 * An Astro toolchain's compiler identity: Astro's own version. `toolchain` is
 * the one the build records; absent, the registry's baseline.
 */
export function nativeAstroCompilerIdentity(
  toolchain: Pick<ThemeToolchain, "directDependencies"> = themeToolchainForFramework(
    "astro",
  ),
): Readonly<{
  id: string;
  version: string;
}> {
  const version = toolchain.directDependencies.astro;
  if (!version) {
    throw new Error("ASTRO_TOOLCHAIN_INCOMPLETE: the Astro toolchain has no astro.");
  }
  // The SDK copy the build carries is platform-injected, so it names itself
  // in the build's identity, as a Start build's does (theme-morph-sdk.ts).
  return {
    id: NATIVE_ASTRO_COMPILER_ID,
    // ...and the Web Worker guard its integration installs
    // (theme-worker-guard-version.ts), and the Hide guard its page files
    // carry (D3: the build service guards them, `astro-hide-plan.ts`), read
    // back by publish with `buildAstroHideGuardVersion`.
    version: `${withThemeWorkerGuardIdentity(withThemeMorphSdkIdentity(version))}.${ASTRO_HIDE_GUARD_VERSION}`,
  };
}

/**
 * Packages an Astro build may import: the Astro toolchain's own direct
 * dependencies — the only ones its container can resolve — plus `extra`.
 */
export function nativeAstroAllowedPackages(
  extra: Iterable<string> = [],
  toolchain: Pick<ThemeToolchain, "directDependencies"> = themeToolchainForFramework(
    "astro",
  ),
): readonly string[] {
  return [
    ...new Set([...Object.keys(toolchain.directDependencies), ...extra]),
  ].sort();
}

const ROOT_WRANGLER_FILES = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"];

/** Morph's own paths in an Astro build's workspace. */
const MORPH_OWNED = new Set<string>([
  NATIVE_WRANGLER_CONFIG_PATH,
  ASTRO_WRAPPER_CONFIG_PATH,
  ASTRO_BUILD_INTEGRATION_PATH,
  NATIVE_BUILD_HOOKS_PATH,
  NATIVE_BUILD_LOADER_PATH,
  THEME_PRERENDER_CONTENT_FILE,
  NATIVE_PRERENDER_REFUSED_READS_PATH,
  NATIVE_PRERENDER_STAMPS_PATH,
  NATIVE_PRERENDER_PAGES_PATH,
  NATIVE_PRERENDER_FONTS_PATH,
  AUTHOR_SITE_OUTPUT_PATH,
  NATIVE_STATIC_ADAPTERLESS_PATH,
  ASTRO_STATIC_WORKER_ROUTE_PATH,
  EXTERNAL_ASSET_MANIFEST_PATH,
  EXTERNAL_ASSET_PRELOAD_PATH,
  ASTRO_PREBUILD_OFFLINE_PRELOAD_PATH,
]);

export function planNativeAstroBuild(
  files: readonly SourceFile[],
  options: Readonly<{
    allowedPackages?: readonly string[];
    prerenderContent?: NativePrerenderContent;
    /**
     * This build's nonce (astro-native-prerender.ts). A runner passes the one
     * it checks the records with; absent — a plan made only to see whether
     * the project can be built — a fresh one nobody holds, so records made
     * from it can never be accepted.
     */
    nonce?: string;
    /**
     * The toolchain the build records; absent, the registry's baseline. It
     * decides which Cloudflare config the adapter reads.
     */
    toolchain?: Pick<ThemeToolchain, "directDependencies">;
    /** Cached build-time external assets materialized into the workspace. */
    externalGateway?: string;
    externalAssets?: Readonly<{
      manifestFile: string;
      blobsDir: string;
    }>;
    /** Probe-only noop image service; NEVER set for real builds. */
    probeImageNoop?: boolean;
    /** Probe-only demand log path; NEVER set for real builds. */
    probeDemandsFile?: string;
  }> = {},
): NativeThemeBuildPlan {
  const toolchain = options.toolchain ?? themeToolchainForFramework("astro");
  const setup = astroCloudflareSetup(toolchain);
  const astroVersion = toolchain.directDependencies.astro ?? "";
  const adapterVersion = toolchain.directDependencies["@astrojs/cloudflare"] ?? "";
  const warnings = [
    ...nativeProjectFileWarnings(
      files.map((file) => file.path),
      themeNpmrcUse(files),
    ),
    ...coreServedRouteWarnings(files.map((file) => file.path)),
    ...serviceWorkerWarnings(files),
  ];
  const authoredFiles = files.filter(
    (file) => !isIgnoredNativeProjectFile(file.path),
  );
  const byPath = new Map(
    authoredFiles.map((file) => [file.path, file.content]),
  );

  // Detect Cloudflare Pages Functions (`pages_build_output_dir` + `functions/`).
  // Built through Astro + official `wrangler pages functions build` (never
  // silently downgraded to static HTML).
  const pagesDetection = detectPagesFunctionsProject(authoredFiles);
  if (pagesDetection.kind === "refused") {
    return pagesDetection.refusal;
  }
  const pagesFunctions =
    pagesDetection.kind === "pages-functions" ? pagesDetection : null;
  if (pagesFunctions) {
    warnings.push(...pagesFunctions.warnings);
  }

  const configs = ASTRO_CONFIG_FILES.filter((path) => byPath.has(path));
  if (configs.length !== 1) {
    return refuseNativeBuild(
      "NATIVE_ASTRO_CONFIG",
      configs.length === 0
        ? "The project has no astro.config.mjs."
        : `The project has more than one Astro config (${configs.join(", ")}).`,
    );
  }
  const config = byPath.get(configs[0]!)!;
  // A config path passed to the adapter wins over the environment variable
  // Morph supplies its own copy through; the build would ignore Morph's.
  // Read only from the options of the `cloudflare()` call from
  // `@astrojs/cloudflare`: another plugin's `configPath` is not the adapter's.
  const adapterConfigPath = defaultImportCallDeclaresOption(
    config,
    "@astrojs/cloudflare",
    "configPath",
  );
  if (adapterConfigPath === "declared") {
    return refuseNativeBuild(
      "NATIVE_CUSTOM_CONFIG_PATH",
      `${configs[0]} passes configPath to the Cloudflare adapter; Morph cannot supply its deployment config to that build yet.`,
    );
  }
  if (adapterConfigPath === "unverifiable") {
    return refuseNativeBuild(
      "NATIVE_CUSTOM_CONFIG_PATH",
      `${configs[0]} passes the Cloudflare adapter's options in a form Morph cannot read. Write them as a literal object (no variable, spread or computed key) in the cloudflare() call, so Morph can check that configPath is not among them.`,
    );
  }
  const hasCloudflareConfig = byPath.has(ASTRO_CLOUDFLARE_CONFIG_PATH);
  const rootWranglerFiles = ROOT_WRANGLER_FILES.filter((path) =>
    byPath.has(path),
  );
  if (setup === "wrangler" && hasCloudflareConfig) {
    // The adapter this toolchain installs reads no cloudflare.config.ts: the
    // build would succeed with everything in it silently ignored.
    return refuseNativeBuild(
      "NATIVE_CLOUDFLARE_CONFIG",
      `The project has ${ASTRO_CLOUDFLARE_CONFIG_PATH}, and it is built with Astro ${astroVersion} and @astrojs/cloudflare ${adapterVersion}, which reads wrangler.jsonc and would ignore that file. Move the project to Astro 7.5 with @astrojs/cloudflare 15 (package.json and package-lock.json together), or write its settings in wrangler.jsonc and remove ${ASTRO_CLOUDFLARE_CONFIG_PATH}.`,
    );
  }
  const allowStaticAdapterless =
    !pagesFunctions && isAdapterlessAllStaticAstroCandidate(authoredFiles);
  // Built without an adapter, as outside Morph: what an adapter reads or
  // refuses is no concern of this project's.
  const nativeStatic =
    !!pagesFunctions ||
    (allowStaticAdapterless && usesStaticNodeRenderer(authoredFiles));
  if (
    setup === "cloudflare-config" &&
    !nativeStatic &&
    !hasCloudflareConfig &&
    rootWranglerFiles.length > 0
  ) {
    // The adapter's own refusal (`assertWranglerConfigMigrated`), made before
    // a container starts, with its remedy.
    return refuseNativeBuild(
      "NATIVE_CLOUDFLARE_CONFIG",
      `The project has ${rootWranglerFiles[0]} but no ${ASTRO_CLOUDFLARE_CONFIG_PATH}, and it is built with Astro ${astroVersion} and @astrojs/cloudflare ${adapterVersion}, which no longer reads Wrangler configuration files. Run \`cf migrate --bundler vite\` to write ${ASTRO_CLOUDFLARE_CONFIG_PATH}, then remove ${rootWranglerFiles[0]}; or remove ${rootWranglerFiles[0]} to use the adapter's defaults.`,
    );
  }
  const projectFiles = pagesFunctions
    ? refuseNativeProjectFiles(
        authoredFiles
          .map((file) => file.path)
          .filter((path) => path !== "wrangler.toml"),
      )
    : refuseNativeProjectFiles(authoredFiles.map((file) => file.path));
  if (projectFiles) return projectFiles;

  const reserved = refuseNativeReservedPaths(authoredFiles);
  if (reserved) return reserved;

  const prebuild = planAstroPrebuildScripts(authoredFiles);
  if (prebuild.kind === "refused") {
    return prebuild.refusal;
  }
  const author = planAuthorSteps(authoredFiles, "astro");
  if (!author.ok) return author;
  if (author.warning) warnings.push(author.warning);
  if (prebuild.hasPredev) {
    warnings.push({
      code: "NATIVE_PREDEV_NOT_AUTO_RUN",
      path: "package.json",
      message: `package.json declares scripts.predev ("${prebuild.predevScript}"). Morph runs validated scripts.prebuild once during builds, and does not auto-run scripts.predev on every Live Preview save or restart.`,
    });
  }

  // The collections the content config loads with morphLoader, in the one
  // form Morph can prove (astro-collection-loaders.ts).
  const collectionLoaders = astroCollectionLoaders(authoredFiles);
  if (!collectionLoaders.ok) {
    return refuseNativeBuild(collectionLoaders.code, collectionLoaders.message);
  }

  // The adapter reads a wrangler.toml as readily as a .jsonc, and Morph reads
  // no TOML outside Pages Functions projects: its bindings would reach the
  // build unchecked.
  if (!pagesFunctions && byPath.has("wrangler.toml")) {
    return refuseNativeBuild(
      "NATIVE_WRANGLER_CONFIG",
      "The project has a wrangler.toml, which Morph cannot read; write it as wrangler.jsonc, or remove it to use the adapter's defaults.",
    );
  }
  // A Wrangler config is optional for Astro: without one the adapter writes
  // its own defaults, as it does outside Morph. Either way the Worker config
  // the build writes is held to the same rules (collectNativeAstroArtifact).
  //
  // Only the `wrangler` setup reads one. With `cloudflare.config.ts` the
  // adapter reads that file itself, from the project root, and a Wrangler
  // file beside it is read by nothing: said in a notice, not copied.
  const hasOwnWranglerConfig =
    byPath.has("wrangler.jsonc") || byPath.has("wrangler.json");
  const wrangler =
    !pagesFunctions && setup === "wrangler" && hasOwnWranglerConfig
      ? planNativeWranglerConfig(byPath)
      : null;
  if (wrangler && !wrangler.ok) return wrangler;
  if (wrangler?.notices) warnings.push(...wrangler.notices);
  if (setup === "cloudflare-config" && !nativeStatic && hasOwnWranglerConfig) {
    const ignored = byPath.has("wrangler.jsonc") ? "wrangler.jsonc" : "wrangler.json";
    warnings.push({
      code: "NATIVE_WRANGLER_CONFIG_IGNORED",
      path: ignored,
      message: `${ignored} is not read: this Theme is built with @astrojs/cloudflare ${adapterVersion}, whose only Cloudflare config is ${ASTRO_CLOUDFLARE_CONFIG_PATH}. Remove ${ignored}.`,
    });
  }

  const workspaceFiles: SourceFile[] = authoredFiles.filter(
    (file) => !MORPH_OWNED.has(file.path) && file.path !== PAGES_META_PATH,
  );
  if (wrangler) workspaceFiles.push(wrangler.file);
  if (pagesFunctions) {
    workspaceFiles.push({
      path: PAGES_META_PATH,
      content: `${JSON.stringify(pagesFunctions.metadata, null, 2)}\n`,
    });
  }
  const staticWorker = planAstroStaticWorker(authoredFiles);
  workspaceFiles.push(
    ...astroPrerenderWorkspaceFiles({
      staticWorker,
      allowStaticAdapterless,
      nativeStatic,
      themeConfigPath: configs[0]!,
      prerenderContent: options.prerenderContent,
      nonce: options.nonce ?? freshNonce(),
      allowedPackages:
        options.allowedPackages ?? nativeAstroAllowedPackages([], toolchain),
      collections: {
        loaders: collectionLoaders.collections,
        loaderCalls: collectionLoaders.loaderCalls,
        declarationSource: byPath.get(COLLECTIONS_DECLARATION_PATH) ?? null,
      },
      externalAssets: options.externalAssets,
      externalGateway: options.externalGateway,
      probeImageNoop: options.probeImageNoop,
      probeDemandsFile: options.probeDemandsFile,
    }),
  );
  workspaceFiles.push({
    path: NATIVE_BUILD_HOOKS_PATH,
    content: nativeBuildHooksSource(),
  });
  workspaceFiles.push({
    path: NATIVE_BUILD_LOADER_PATH,
    content: nativeBuildLoaderSource({ astroStaticWorker: staticWorker !== null }),
  });

  const proxy = configDeclaresViteProxy(config);
  if (proxy.length > 0) {
    warnings.push(proxyInactiveWarning(configs[0]!, proxy));
  }

  return {
    ok: true,
    workspaceFiles,
    env: {
      ...(wrangler
        ? { CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH: NATIVE_WRANGLER_CONFIG_PATH }
        : {}),
      NODE_OPTIONS: NATIVE_BUILD_NODE_OPTIONS,
      ASTRO_TELEMETRY_DISABLED: "1",
    },
    ...(author.authorSteps ? {authorSteps: author.authorSteps} : {}),
    command: ["astro", "build", "--config", ASTRO_WRAPPER_CONFIG_PATH],
    ...(prebuild.kind === "steps" ? { prebuildSteps: prebuild.steps } : {}),
    ...(pagesFunctions
      ? { pagesFunctionsCompile: { args: pagesFunctions.compileArgs } }
      : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function freshNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

type WorkerConfig = Record<string, unknown> & {
  kv_namespaces?: unknown;
  images?: unknown;
  cache?: unknown;
  previews?: Record<string, unknown>;
};

/**
 * The 5.2 refusals, read from the Worker config the build wrote. Each names
 * the author's setting and how to change it. Top level and `previews` are
 * both read: both come from the same author setting, and reading one would
 * rely on the adapter always writing both.
 */
function refuseAstroWorkerConfig(worker: WorkerConfig): void {
  const sections: WorkerConfig[] = [
    worker,
    ...(worker.previews && typeof worker.previews === "object"
      ? [worker.previews as WorkerConfig]
      : []),
  ];
  for (const section of sections) {
    // Kept as the build names it (theme-images-binding.ts).
    wranglerImagesBinding(section, "The Worker config the build wrote");
    const extra =
      section.cache && typeof section.cache === "object"
        ? Object.keys(section.cache).find((field) => field !== "enabled")
        : undefined;
    if (extra) {
      throw new Error(
        `NATIVE_WRANGLER_SETTING_UNSUPPORTED: The Worker config sets cache.${extra}. Morph keeps a release's cached pages apart from every other release's, so only turning the cache on or off is the project's. Remove "cache.${extra}" from the Wrangler config.`,
      );
    }
  }
}

/**
 * The KV store Astro's sessions use, which `@astrojs/cloudflare` 14 adds to
 * the Worker config it writes for a site with pages rendered on demand, by
 * the name the project gave it (`sessionKVBindingName`). It is the site's own
 * store, made and kept by Morph like one the project declared itself, so it
 * moves from the config to the build's declaration. The project's own resources
 * are admitted separately from the original source at collection time.
 */
function astroSessionStore(worker: WorkerConfig): {
  worker: WorkerConfig;
  siteBindings: SiteBindingDeclaration | null;
} {
  const { kv_namespaces: _own, previews, ...rest } = worker;
  const { kv_namespaces: _previews, ...previewRest } = previews ?? {};
  const site = declareNativeWranglerSiteBindings(
    {
      kv_namespaces: worker.kv_namespaces,
      assets: worker.assets,
      vars: worker.vars,
    },
    "The Worker config the build wrote",
  );
  if (!site.ok) throw new Error(site.message);
  return {
    worker: { ...rest, ...(previews ? { previews: previewRest } : {}) },
    siteBindings: isEmptySiteBindingDeclaration(site.declaration)
      ? null
      : site.declaration,
  };
}

/**
 * An Astro build's artifact: the 5.2 refusals, nothing of the prerender
 * machinery, then the Cloudflare plugin's Worker and assets by the shared
 * rule.
 *
 * The workspace is a listing. The configs are read when they are checked,
 * and every file of the deployable Worker is read, one at a time, for the
 * prerender wrapper's marker; nothing else is read here.
 */
export async function collectNativeAstroArtifact(
  input: ThemeBuildOutputsInput,
  nonce?: string,
  sources: readonly SourceFile[] = [],
  collections?: StorefrontCollectionsContent,
): Promise<NativeThemeArtifact | NativeStaticArtifact> {
  const outputs = asThemeBuildOutputs(input);
  const pagesMetaRaw = await outputs.readText(PAGES_META_PATH);
  if (
    pagesMetaRaw !== undefined ||
    outputs.has(PAGES_WORKER_BUNDLE_PATH)
  ) {
    const pagesMeta = pagesMetaRaw
      ? (JSON.parse(pagesMetaRaw) as PagesFunctionsMetadata)
      : (() => {
          const detected = detectPagesFunctionsProject(sources);
          if (detected.kind !== "pages-functions") {
            throw new Error(
              "NATIVE_ARTIFACT_INCOMPLETE: Pages Functions metadata is missing.",
            );
          }
          return detected.metadata;
        })();
    const artifact = await collectPagesFunctionsArtifact(
      outputs,
      pagesMeta,
      sources,
    );
    await refuseBuildMachineryInArtifact(artifact);
    return artifact;
  }
  const isStatic = staticAstroConfig(sources);
  const deploy = await outputs.readText(NATIVE_DEPLOY_CONFIG_PATH);
  // Which adapter built it is read from what it wrote: the Cloudflare Build
  // Output (`@astrojs/cloudflare` 15) or the Wrangler deploy record (14).
  // Both are tool state no Theme source can supply (theme-workspace-path.ts).
  if (
    (await outputs.readText(CLOUDFLARE_BUILD_OUTPUT_CONFIG_PATH)) !== undefined
  ) {
    if (deploy !== undefined) {
      throw new Error(
        `NATIVE_ARTIFACT_AMBIGUOUS: the build wrote both ${CLOUDFLARE_BUILD_OUTPUT_CONFIG_PATH} and ${NATIVE_DEPLOY_CONFIG_PATH}; Morph cannot tell which Worker it is to deploy.`,
      );
    }
    if (!isStatic && (await isVerifiedAdapterlessStaticBuild(outputs, nonce, sources))) {
      return collectAdapterlessStaticArtifact75(outputs);
    }
    return collectAstroBuildOutputArtifact(
      outputs,
      isStatic,
      sources,
      collections,
      nonce,
    );
  }
  if (!isStatic && (await isVerifiedAdapterlessStaticBuild(outputs, nonce, sources))) {
    // The locked Node renderer emits a flat dist without a Wrangler record.
    // A missing adapter build alone is never evidence of static output.
    if (deploy === undefined && nonce && usesStaticNodeRenderer(sources)) {
      const config = sources.find((file) => /^wrangler\.jsonc?$/.test(file.path));
      const worker = config ? parseWranglerConfigFile(config.path, config.content) : {};
      const date = worker.compatibility_date ?? "2025-09-02";
      if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        throw new Error("NATIVE_ARTIFACT_INCOMPLETE: invalid static compatibility date.");
      }
      return finalizeAdapterlessStaticArtifact({
        outputs,
        assetsPrefix: "dist/",
        serverSourceDirectory: "dist/server",
        unexpectedPrefixes: ["dist/server/", "dist/client/", "dist/_worker.js", "dist/.wrangler/"],
        name: typeof worker.name === "string" ? worker.name : "theme",
        compatibilityDate: date,
        compatibilityFlags: [],
      });
    }
    return collectAdapterlessStaticArtifact74(outputs, deploy);
  }
  const authored = astroWranglerSiteBindings(sources);
  if (isStatic && authored && (authored.bindings.length || authored.secrets.length)) {
    throw new Error("SITE_BINDING_STATIC: A fully static artifact cannot consume Worker bindings.");
  }
  let siteBindings: SiteBindingDeclaration | null = authored;
  if (deploy !== undefined) {
    const configPath = (JSON.parse(deploy) as { configPath?: unknown })
      .configPath;
    const serverConfig =
      typeof configPath === "string"
        ? await outputs.readText(
            `.wrangler/deploy/${configPath}`
              .split("/")
              .reduce<string[]>((parts, part) => {
                if (part === "..") parts.pop();
                else if (part && part !== ".") parts.push(part);
                return parts;
              }, [])
              .join("/"),
          )
        : undefined;
    if (serverConfig !== undefined) {
      const worker = parseJsonc(serverConfig);
      if (worker && typeof worker === "object" && !Array.isArray(worker)) {
        refuseAstroWorkerConfig(worker as WorkerConfig);
        const refused = checkKeptWorkerSettings(
          worker as WorkerConfig,
          "The Worker config the build wrote",
        );
        if (refused) throw new Error(refused.message);
        // Whatever wrote it — the project's config, or the adapter's defaults
        // when there is none — the Worker config the build produced declares
        // no binding Morph cannot map. Checked here, on the build's output,
        // because the adapter can add bindings the project never wrote.
        const store = isStatic
          ? { worker: worker as WorkerConfig, siteBindings: null }
          : astroSessionStore(worker as WorkerConfig);
        if (authored) {
          const combined = finishSiteBindingDeclaration({
            ...authored,
            bindings: [...authored.bindings, ...(store.siteBindings?.bindings ?? [])],
            file: "The Astro Worker and its Wrangler config",
          });
          if ("ok" in combined) throw new Error(combined.message);
          siteBindings = combined;
        } else {
          siteBindings = store.siteBindings;
        }
        const { images: _images, ...others } = store.worker;
        const bindings = unmappedBindings(others);
        if (bindings.length > 0) {
          throw new Error(
            `NATIVE_BINDINGS_UNMAPPED: The Worker config the build wrote declares ${bindings.join(", ")}, which Morph cannot map to its own resources yet.`,
          );
        }
      }
    }
  }
  if (isStatic) {
    const config = await outputs.readText("dist/client/wrangler.json");
    const worker = config && parseJsonc(config);
    if (
      !deploy ||
      JSON.parse(deploy).configPath !==
        "../../dist/client/wrangler.json" ||
      !worker ||
      typeof worker !== "object" ||
      "main" in worker ||
      !("assets" in worker) ||
      JSON.stringify(worker.assets) !== '{"directory":"."}' ||
      ((await outputs.readText("dist/client/.assetsignore")) ?? "") !==
        "wrangler.json\n.dev.vars\n" ||
      ((await outputs.readText("dist/client/_headers")) ?? "") !==
        "/_astro/*\n  Cache-Control: public, max-age=31536000, immutable\n"
    ) {
      throw new Error(
        "ASTRO_STATIC_CONFIG_INVALID: Expected a client-only deployment.",
      );
    }
    const pages = await staticAstroPageArtifacts(
      outputs,
      nonce,
      sources,
      collections,
    );
    const files = new Map<string, ThemeBuildOutputFile>();
    for (const value of outputs.values()) {
      const key = value.path;
      if (!key.startsWith("dist/")) continue;
      if (!key.startsWith("dist/client/"))
        throw new Error("ASTRO_STATIC_UNEXPECTED_OUTPUT: " + key);
      const name = key.slice("dist/client/".length);
      if (["wrangler.json", ".assetsignore", "_headers"].includes(name))
        continue;
      const path = "runtime/client/" + name;
      if (/\.html?$/i.test(name) && !pages.includes(path)) {
        throw new Error("ASTRO_STATIC_UNREGISTERED_HTML: " + name);
      }
      files.set(path, value);
    }
    if (pages.some((page) => !files.has(page)))
      throw new Error("ASTRO_STATIC_HTML_MISSING");
    return {
      files,
      staticEntry: pages[0]!,
      clientAssetsDirectory: "runtime/client",
    };
  }
  const artifact = await collectNativeCloudflareArtifact(outputs);
  await refuseBuildMachineryInArtifact(artifact);
  if (!siteBindings) return artifact;
  const path = "runtime/server/wrangler.json";
  const config = JSON.parse(
    await readThemeBuildOutputText(artifact.files.get(path)!),
  ) as WorkerConfig;
  return {
    ...artifact,
    files: new Map(artifact.files).set(
      path,
      heldThemeBuildOutputFile(
        path,
        `${JSON.stringify(astroSessionStore(config).worker, null, 2)}\n`,
      ),
    ),
    metadata: { ...artifact.metadata, siteBindings },
  };
}

/**
 * The HTML a static build must hold, and all it may: the artifact path of
 * every static page, every sealed collection entry's page, and every page the
 * build emitted for a named-param template that is not a collection route.
 *
 * The last are not known before the build, and the build container has
 * network access, so they are not expected to be the same next time. They are
 * taken from this build's nonce-bound record of what Astro prerendered, and
 * then the record and the pages must agree exactly: every recorded page is a
 * static page, a sealed collection page, or a page of such a template
 * (`astroStaticPagePaths`), and every static and collection page was
 * recorded. The caller then holds the HTML files to this list both ways.
 *
 * The record is a consistency check, not authorization. The build writes it,
 * so code that runs in the build could write it too. What it catches is a
 * record another build left behind and HTML that Astro did not render as a
 * page (a file with no recorded page, a recorded page with no file). Which
 * paths may be pages at all is decided by template matching, and the
 * boundary for that is the store's own pass over the files it is given
 * (`registerAstroPages`), which reads no record and no runner manifest.
 *
 * A Theme without such a template is held to its sources and sealed
 * collections alone, as before.
 */
async function staticAstroPageArtifacts(
  outputs: ReturnType<typeof asThemeBuildOutputs>,
  nonce: string | undefined,
  sources: readonly SourceFile[],
  collections: StorefrontCollectionsContent | undefined,
): Promise<string[]> {
  const known = astroStaticPagePaths(sources, collections ?? {});
  let pages = known;
  if (astroNonCollectionDynamicTemplates(sources).length > 0) {
    const recorded = new Set(await astroPrerenderedPagePaths(outputs, nonce));
    const unrecorded = known.find((page) => !recorded.has(page));
    if (unrecorded !== undefined) {
      throw new Error("ASTRO_STATIC_HTML_MISSING: " + unrecorded);
    }
    const sealed = new Set(known);
    pages = astroStaticPagePaths(
      sources,
      collections ?? {},
      [...recorded].filter((page) => !sealed.has(page)),
    );
  }
  return pages.sort().map(prerenderedHtmlArtifactPath);
}

const ASTRO_STATIC_HEADERS =
  "/_astro/*\n  Cache-Control: public, max-age=31536000, immutable\n";

/**
 * The artifact of a build `@astrojs/cloudflare` 15 made, from the Cloudflare
 * Build Output: a Worker with its assets, or, for `output: "static"`, the
 * pages alone, held to the same rules as a static build of the earlier
 * adapter.
 */
async function collectAstroBuildOutputArtifact(
  outputs: ReturnType<typeof asThemeBuildOutputs>,
  isStatic: boolean,
  sources: readonly SourceFile[],
  collections?: StorefrontCollectionsContent,
  nonce?: string,
): Promise<NativeThemeArtifact | NativeStaticArtifact> {
  if (!isStatic) {
    const artifact = await collectCloudflareBuildOutputArtifact(outputs);
    await refuseBuildMachineryInArtifact(artifact);
    return artifact;
  }
  const worker = await readCloudflareBuildOutputWorker(outputs);
  // A static site has no server code to read a binding or a secret, and
  // nothing deploys a Worker for it: a declaration would bind nothing.
  if (
    worker.siteBindings.bindings.length > 0 ||
    worker.siteBindings.secrets.length > 0
  ) {
    throw new Error(
      `SITE_BINDING_STATIC: cloudflare.config.ts declares ${[...worker.siteBindings.bindings, ...worker.siteBindings.secrets].map((entry) => entry.name).join(", ")}, and astro.config sets output: "static", which deploys no Worker to read them. Remove them, or render the pages that read them on the server.`,
    );
  }
  const assetsPrefix = `${CLOUDFLARE_BUILD_OUTPUT_ASSETS_DIRECTORY}/`;
  if (
    worker.mainModule !== null ||
    ((await outputs.readText(`${assetsPrefix}_headers`)) ?? "") !==
      ASTRO_STATIC_HEADERS
  ) {
    throw new Error(
      "ASTRO_STATIC_CONFIG_INVALID: Expected a client-only deployment.",
    );
  }
  const pages = await staticAstroPageArtifacts(
    outputs,
    nonce,
    sources,
    collections,
  );
  const files = new Map<string, ThemeBuildOutputFile>();
  for (const value of outputs.values()) {
    const key = value.path;
    if (key.startsWith(`${CLOUDFLARE_BUILD_OUTPUT_BUNDLE_DIRECTORY}/`)) {
      throw new Error("ASTRO_STATIC_UNEXPECTED_OUTPUT: " + key);
    }
    if (key.startsWith("dist/")) {
      throw new Error("ASTRO_STATIC_UNEXPECTED_OUTPUT: " + key);
    }
    if (!key.startsWith(`${CLOUDFLARE_BUILD_OUTPUT_ROOT}/`)) continue;
    if (!key.startsWith(assetsPrefix)) continue;
    const name = key.slice(assetsPrefix.length);
    if (name === "_headers") continue;
    const path = "runtime/client/" + name;
    if (/\.html?$/i.test(name) && !pages.includes(path)) {
      throw new Error("ASTRO_STATIC_UNREGISTERED_HTML: " + name);
    }
    files.set(path, value);
  }
  if (pages.some((page) => !files.has(page)))
    throw new Error("ASTRO_STATIC_HTML_MISSING");
  return {
    files,
    staticEntry: pages[0]!,
    clientAssetsDirectory: "runtime/client",
  };
}

const STATIC_ASSETS_WORKER_ENTRY = `export default {
  fetch(request, env) {
    if (env && env.ASSETS && typeof env.ASSETS.fetch === "function") {
      return env.ASSETS.fetch(request);
    }
    return new Response("Not Found", { status: 404 });
  },
};
`;

const ADAPTERLESS_IGNORED_CLIENT_FILES = new Set([
  "wrangler.json",
  ".dev.vars",
  ".assetsignore",
  "_headers",
  "_redirects",
  "_routes.json",
]);

async function isVerifiedAdapterlessStaticBuild(
  outputs: ReturnType<typeof asThemeBuildOutputs>,
  nonce: string | undefined,
  sources: readonly SourceFile[],
): Promise<boolean> {
  if (!isAdapterlessAllStaticAstroCandidate(sources)) return false;
  const raw = await outputs.readText(NATIVE_STATIC_ADAPTERLESS_PATH);
  if (!raw) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }
  const record = parsed as { adapterlessStatic?: unknown; nonce?: unknown };
  if (record.adapterlessStatic !== true) return false;
  if (typeof record.nonce !== "string" || record.nonce.length < 16) {
    return false;
  }
  if (nonce !== undefined && record.nonce !== nonce) return false;
  return true;
}

async function finalizeAdapterlessStaticArtifact(args: {
  outputs: ReturnType<typeof asThemeBuildOutputs>;
  assetsPrefix: string;
  serverSourceDirectory: string;
  unexpectedPrefixes: readonly string[];
  name: string;
  compatibilityDate: string;
  compatibilityFlags: readonly string[];
  notices?: readonly NonNullable<NativeThemeArtifact["warnings"]>[number][];
}): Promise<NativeThemeArtifact> {
  const { outputs, assetsPrefix, unexpectedPrefixes } = args;
  let staticHeaders: string | undefined;
  let staticRedirects: string | undefined;
  let notFoundHandling: "404-page" | undefined;

  const headersRaw = await outputs.readText(`${assetsPrefix}_headers`);
  if (headersRaw !== undefined) {
    const parsed = parseStaticHeadersFile(headersRaw);
    if (!parsed.ok) throw new Error(parsed.message);
    staticHeaders = headersRaw;
  }
  const redirectsRaw = await outputs.readText(`${assetsPrefix}_redirects`);
  if (redirectsRaw !== undefined) {
    const split = splitWorkerStaticRedirects(redirectsRaw);
    if (!split.ok) throw new Error(split.message);
    staticRedirects = split.value.workerRedirects;
    notFoundHandling = split.value.notFoundHandling;
  }
  const routesRaw = await outputs.readText(`${assetsPrefix}_routes.json`);
  if (routesRaw !== undefined) {
    const parsed = parsePagesRoutesJson(routesRaw);
    if (!parsed.ok) throw new Error(parsed.message);
  }

  const files = new Map<string, ThemeBuildOutputFile>();
  let hasHtml = false;
  for (const value of outputs.values()) {
    const key = value.path;
    if (unexpectedPrefixes.some((prefix) => key.startsWith(prefix))) {
      throw new Error("ASTRO_STATIC_UNEXPECTED_OUTPUT: " + key);
    }
    if (!key.startsWith(assetsPrefix)) continue;
    const name = key.slice(assetsPrefix.length);
    if (ADAPTERLESS_IGNORED_CLIENT_FILES.has(name) || /\.map$/i.test(name)) {
      continue;
    }
    const targetPath = `runtime/client/${name}`;
    if (/\.html?$/i.test(name)) hasHtml = true;
    files.set(targetPath, value);
  }
  if (files.size === 0 || !hasHtml) {
    throw new Error(
      "NATIVE_ARTIFACT_INCOMPLETE: the static build produced no HTML assets.",
    );
  }
  if (notFoundHandling === "404-page" && !files.has("runtime/client/404.html")) {
    throw new Error(
      "STATIC_REDIRECTS_INVALID: _redirects routes 404 to /404.html, but no 404.html was built.",
    );
  }
  if (!notFoundHandling && files.has("runtime/client/404.html")) {
    notFoundHandling = "404-page";
  }

  const workerEntry = "runtime/server/entry.mjs";
  const wranglerPath = "runtime/server/wrangler.json";
  files.set(
    workerEntry,
    heldThemeBuildOutputFile(workerEntry, STATIC_ASSETS_WORKER_ENTRY),
  );
  files.set(
    wranglerPath,
    heldThemeBuildOutputFile(
      wranglerPath,
      `${JSON.stringify(
        {
          name: args.name,
          main: "entry.mjs",
          compatibility_date: args.compatibilityDate,
          compatibility_flags: [...args.compatibilityFlags],
          assets: {
            directory: "../client",
            binding: "ASSETS",
            ...(notFoundHandling ? { not_found_handling: notFoundHandling } : {}),
          },
        },
        null,
        2,
      )}\n`,
    ),
  );

  const metadata: Record<string, unknown> = {
    ...(staticHeaders !== undefined ? { staticHeaders } : {}),
    ...(staticRedirects !== undefined ? { staticRedirects } : {}),
    ...(notFoundHandling !== undefined ? { notFoundHandling } : {}),
  };
  const artifact: NativeThemeArtifact = {
    files,
    workerEntry,
    clientAssetsDirectory: "runtime/client",
    sourceDirectories: {
      server: args.serverSourceDirectory,
      client: args.assetsPrefix.replace(/\/$/, ""),
    },
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...(args.notices && args.notices.length > 0 ? { warnings: args.notices } : {}),
  };
  await refuseBuildMachineryInArtifact(artifact);
  return artifact;
}

async function collectAdapterlessStaticArtifact75(
  outputs: ReturnType<typeof asThemeBuildOutputs>,
): Promise<NativeThemeArtifact> {
  const worker = await readCloudflareBuildOutputWorker(outputs);
  if (
    worker.siteBindings.bindings.length > 0 ||
    worker.siteBindings.secrets.length > 0 ||
    worker.imagesBinding !== null
  ) {
    const names = [
      ...worker.siteBindings.bindings.map((entry) => entry.name),
      ...worker.siteBindings.secrets.map((entry) => entry.name),
      ...(worker.imagesBinding ? [worker.imagesBinding] : []),
    ];
    throw new Error(
      `SITE_BINDING_STATIC: A pure-static adapterless build cannot carry Worker bindings (${names.join(", ")}).`,
    );
  }
  if (worker.mainModule !== null) {
    throw new Error(
      "NATIVE_ARTIFACT_INCOMPLETE: expected a client-only static build with no Worker entry.",
    );
  }
  return finalizeAdapterlessStaticArtifact({
    outputs,
    assetsPrefix: `${CLOUDFLARE_BUILD_OUTPUT_ASSETS_DIRECTORY}/`,
    serverSourceDirectory: CLOUDFLARE_BUILD_OUTPUT_BUNDLE_DIRECTORY,
    unexpectedPrefixes: [`${CLOUDFLARE_BUILD_OUTPUT_BUNDLE_DIRECTORY}/`, "dist/"],
    name: worker.name,
    compatibilityDate: worker.compatibilityDate,
    compatibilityFlags: worker.compatibilityFlags,
    notices: worker.notices,
  });
}

async function collectAdapterlessStaticArtifact74(
  outputs: ReturnType<typeof asThemeBuildOutputs>,
  deploy: string | undefined,
): Promise<NativeThemeArtifact> {
  const config = await outputs.readText("dist/client/wrangler.json");
  const worker = config ? parseJsonc(config) : null;
  let deployConfigPath: unknown;
  try {
    deployConfigPath = deploy ? (JSON.parse(deploy) as { configPath?: unknown }).configPath : undefined;
  } catch {
    deployConfigPath = undefined;
  }
  if (
    !deploy ||
    deployConfigPath !== "../../dist/client/wrangler.json" ||
    !worker ||
    typeof worker !== "object" ||
    Array.isArray(worker) ||
    "main" in worker ||
    !("assets" in worker) ||
    JSON.stringify((worker as { assets?: unknown }).assets) !== '{"directory":"."}'
  ) {
    throw new Error(
      "NATIVE_ARTIFACT_INCOMPLETE: expected a client-only dist/client/wrangler.json deployment.",
    );
  }
  const record = worker as WorkerConfig & {
    name?: unknown;
    compatibility_date?: unknown;
    compatibility_flags?: unknown;
  };
  const site = astroSessionStore(record);
  const { images: _images, ...others } = site.worker;
  const unmapped = unmappedBindings(others);
  if (
    (site.siteBindings &&
      (site.siteBindings.bindings.length > 0 || site.siteBindings.secrets.length > 0)) ||
    record.images !== undefined ||
    unmapped.length > 0
  ) {
    throw new Error(
      `SITE_BINDING_STATIC: A pure-static adapterless build cannot carry Worker bindings (${[
        ...(site.siteBindings?.bindings.map((entry) => entry.name) ?? []),
        ...(site.siteBindings?.secrets.map((entry) => entry.name) ?? []),
        ...(record.images !== undefined ? ["images"] : []),
        ...unmapped,
      ].join(", ")}).`,
    );
  }
  const compatibilityDate =
    typeof record.compatibility_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(record.compatibility_date)
      ? record.compatibility_date
      : null;
  if (!compatibilityDate) {
    throw new Error(
      "NATIVE_ARTIFACT_INCOMPLETE: dist/client/wrangler.json sets no compatibility_date.",
    );
  }
  const compatibilityFlags = Array.isArray(record.compatibility_flags)
    ? record.compatibility_flags.filter((flag): flag is string => typeof flag === "string")
    : [];
  return finalizeAdapterlessStaticArtifact({
    outputs,
    assetsPrefix: "dist/client/",
    serverSourceDirectory: "dist/server",
    unexpectedPrefixes: ["dist/server/"],
    name: typeof record.name === "string" ? record.name : "theme",
    compatibilityDate,
    compatibilityFlags,
  });
}

/** Nothing of the prerender machinery or the build's tool state is deployed. */
async function refuseBuildMachineryInArtifact(
  artifact: NativeThemeArtifact,
): Promise<void> {
  for (const [path, file] of artifact.files) {
    if (path.includes("/.prerender/")) {
      throw new Error(
        `NATIVE_PRERENDER_SHIM_LEAKED: the prerender bundle is in the artifact (${path}).`,
      );
    }
    if (path.startsWith("runtime/server/")) {
      const text = await readThemeBuildOutputText(file);
      if (
        text.includes(ASTRO_PRERENDER_SHIM_MARKER) ||
        text.includes(EXTERNAL_ASSET_PRELOAD_MARKER)
      ) {
        throw new Error(
          `NATIVE_PRERENDER_SHIM_LEAKED: Morph's prerender wrapper is in the deployable Worker (${path}).`,
        );
      }
    }
    if (path.includes(".wrangler/") || path.includes(".cloudflare/")) {
      throw new Error(
        `NATIVE_ARTIFACT_TOOL_STATE: the build's tool state is in the artifact (${path}).`,
      );
    }
    if (path.includes(".morph/")) {
      throw new Error(
        `NATIVE_PRERENDER_SHIM_LEAKED: a Morph build record is in the artifact (${path}).`,
      );
    }
  }
}

export function astroWranglerSiteBindings(
  files: readonly Readonly<{ path: string; content?: unknown }>[],
) {
  const stringFiles = files.filter(
    (f): f is { path: string; content: string } => typeof f.content === "string",
  );
  const pages = detectPagesFunctionsProject(stringFiles);
  if (pages.kind === "refused") {
    throw new Error(pages.refusal.message);
  }
  if (pages.kind === "pages-functions") {
    return pages.metadata.siteBindings;
  }
  const configs = files.filter(f => f.path === "wrangler.jsonc" || f.path === "wrangler.json");
  if (!configs.length) return null;
  const file = configs[0]!;
  if (configs.length !== 1 || typeof file.content !== "string")
    throw new Error("NATIVE_WRANGLER_CONFIG: Provide one readable Wrangler configuration.");
  let config: unknown;
  try {
    config = parseJsonc(file.content);
  } catch {
    throw new Error(`NATIVE_WRANGLER_CONFIG: Cannot read ${file.path}.`);
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error(`NATIVE_WRANGLER_CONFIG: Invalid ${file.path}.`);
  const selected = selectWranglerEnvironment(config as Record<string, unknown>, {
    file: file.path,
    packageJson: stringFiles.find((f) => f.path === "package.json")?.content,
  });
  if (!selected.ok) throw new Error(selected.message);
  const result = checkedWranglerResources(selected.config, file.path);
  if (result && !result.ok) throw new Error(result.message);
  return result?.declaration ?? null;
}
