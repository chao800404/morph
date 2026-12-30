import {
  ASTRO_ALL_PRERENDERED_KEY,
  ASTRO_STATIC_WORKER_ROUTE,
  ASTRO_STATIC_WORKER_ROUTE_PATH,
  astroStaticWorkerRouteSource,
  type AstroStaticWorkerPlan,
} from "./astro-static-worker";
import {
  fetchPrerenderExternal,
  fetchWithSiteSecrets,
} from "./prerender-external-fetch";
import {
  THEME_MORPH_SDK_ASTRO_MIDDLEWARE,
  themeMorphSdkAliasesSource,
  themeMorphSdkAstroMiddlewareFile,
  themeMorphSdkFiles,
} from "../compiler/theme-morph-sdk";
import {
  NATIVE_PRERENDER_REFUSED_READS_PATH,
  NATIVE_PRERENDER_WITHOUT_SNAPSHOT,
  THEME_PRERENDER_CONTENT_FILE,
  answerSealedContentRead,
  answerSealedScopedRead,
  type NativePrerenderContent,
} from "../compiler/theme-prerender-content";
import {
  storefrontContentScopedBody,
  storefrontContentScopedRead,
} from "../service/storefront-content-read";
import {
  answerCollectionRead,
  collectionReadRecordPath,
  storefrontCollectionRead,
} from "../collections/collection-read";
import {
  COLLECTIONS_SCHEMA_FILE,
  astroCollectionSchemasSource,
  collectionsSchemaFileContent,
} from "../collections/astro-collection-loaders";
import { normalizeRoutePath } from "../theme-template-routes";
import {
  asThemeBuildOutputs,
  type ThemeBuildOutputs,
  type ThemeBuildOutputsInput,
} from "../compiler/theme-build-outputs";
import { nativeImportGuardPluginSource } from "./tanstack-start-native-wrapper";
import { AUTHOR_SITE_OUTPUT_PATH } from "../compiler/site-author-output";
import { themeWorkerBundleGuardPluginSource } from "../compiler/theme-worker-graph-guard";
import {
  astroRouteManifestHookSource,
  astroRouteManifestWorkspaceFiles,
} from "./route-manifest-container";
import {
  EXTERNAL_ASSET_PRELOAD_MARKER,
  tryReadCachedExternalAsset,
} from "../external-assets/external-asset-offline-replay";

/**
 * How an Astro build's prerendered pages read the build's sealed content.
 *
 * docs/astro-theme-plan.md 4.3 (A3). `@astrojs/cloudflare` prerenders inside
 * workerd, through a Vite preview server it starts with `configFile: false`,
 * so no plugin of the project's or Morph's reaches that server and the page's
 * request carries no `x-morph-content-origin`. Morph therefore:
 *
 * - starts a loopback-only **sealed content server** in the build's own Node
 *   process, from `astro:config:setup` to `astro:build:done`: before Astro's
 *   content sync, which runs the content loaders (`morphLoader`,
 *   @morph/sdk/astro) and comes before `astro:build:start`. It answers
 *   `GET /_morph/content` from the sealed `NativePrerenderContent` only,
 *   through the same `answerSealedContentRead` Start's middleware uses, and
 *   keys each read with Core's own `normalizeRoutePath`, so a page reads what
 *   the same path serves at runtime;
 * - wraps the adapter's Worker entry in the `prerender` environment only: each
 *   prerendered page's request gets the server's origin, every read of it is
 *   recorded, and a stamp goes back to the server (workerd cannot write files);
 * - binds every record to a nonce Morph makes for the build, and fails the
 *   build from the records (`astroPrerenderRecordsFailure`), not from
 *   `astro build`'s exit code or the HTML: a Theme that catches a failed read
 *   renders its defaults and the build still exits 0.
 *
 * A collection read (`morph.collections`, and `morphLoader` through it) is
 * answered by the same server from the same sealed file, and a refused one is
 * recorded the same way. A content loader runs in the build's Node process
 * outside any render, so the integration hands it the server's origin and
 * the declared collections' schemas (`MORPH_COLLECTIONS_SOURCE`), and fails
 * the build before prerendering when a collection the content config loads
 * with `morphLoader` was not read and stored whole: Astro itself logs a
 * loader's (or the whole content config's) failure and builds on, with an
 * empty collection.
 *
 * A read that fails also fails its page at once (fail-fast), through the
 * adapter's own `x-astro-prerender-error` path. The two defences are each
 * sufficient on their own; the build-time tests switch one off to prove it.
 *
 * Nothing here is in the deployable Worker: the wrapper is only in the
 * `prerender` environment's bundle, which Astro deletes after a successful
 * prerender, and `astroArtifactLeaks` refuses an artifact that has any of it.
 */

/** The config the build runs with: the project's, plus Morph's integration. */
export const ASTRO_WRAPPER_CONFIG_PATH = ".morph/astro.build.config.mjs";
/** Morph's build integration: content server, prerender wrapper, records. */
export const ASTRO_BUILD_INTEGRATION_PATH = ".morph/astro-build-integration.mjs";
/** One line per prerendered page whose render reached the wrapper. */
export const NATIVE_PRERENDER_STAMPS_PATH = ".morph/prerender-stamped.ndjson";
/** The pages Astro says it prerendered, and a closing line when it is done. */
export const NATIVE_PRERENDER_PAGES_PATH = ".morph/prerender-pages.ndjson";
/** Build-generated font manifest emitted by astro:fonts, bound to NONCE. */
export const NATIVE_PRERENDER_FONTS_PATH = ".morph/prerender-fonts.json";
/**
 * The build's environment entry naming the site's secrets with what stands
 * for each, as JSON: a prerender Worker has no other way to see them, and a
 * Wrangler config that declared them would write them beside the output.
 */
export const SITE_SECRET_PLACEHOLDERS_ENV = "MORPH_SITE_SECRETS";
/** One line per request a prerendered page made to another host. */
export const NATIVE_PRERENDER_EXTERNAL_PATH = ".morph/prerender-external.ndjson";
/** Written only when an adapterless static candidate resolved zero on-demand routes. */
export const NATIVE_STATIC_ADAPTERLESS_PATH = ".morph/static-adapterless.json";
/** In the wrapper's source, so a leak into the deployable Worker is found. */
export const ASTRO_PRERENDER_SHIM_MARKER = "__MORPH_ASTRO_PRERENDER_WRAPPER__";
/**
 * Each build's own Vite cache, a fresh directory with this prefix in the
 * build process's temporary directory, removed when that process exits.
 */
export const ASTRO_BUILD_VITE_CACHE_PREFIX = "morph-astro-build-vite-";
/**
 * The entry `@astrojs/cloudflare` writes into its prerender Worker config
 * (`experimental.prerenderWorker.config.main`, `dist/index.js`). If an adapter
 * release changes it, the wrapper no longer applies, and the build says so
 * (`ASTRO_ADAPTER_INCOMPATIBLE`) instead of prerendering without content.
 */
export const ASTRO_PRERENDER_ENTRY = "@astrojs/cloudflare/entrypoints/server";

const STAMP_PATH = "/_morph/prerender-stamp";
const EXTERNAL_PATH = "/_morph/prerender-external";
const MAX_STAMP_BYTES = 256 * 1024;

/**
 * Faults the build-time tests inject, one defence at a time. Never set by a
 * caller that builds a Theme: absent, every defence is on.
 */
export type AstroPrerenderTestFaults = Readonly<{
  /** The content server answers every read with 500, or never listens. */
  contentServer?: "http-500" | "absent";
  /** The wrapper looks for another entry, as after an adapter change. */
  entry?: string;
  /** Only the records decide: no fail-fast, no in-build adapter check. */
  failFast?: false;
}>;

/** Morph's files for an Astro build, beside the project's own. */
export function astroPrerenderWorkspaceFiles(options: {
  /** The project's Astro config, workspace-relative (`astro.config.mjs`). */
  themeConfigPath: string;
  /** What the prerender may read; absent, every read is refused. */
  prerenderContent?: NativePrerenderContent;
  /** This build's nonce; every record it accepts carries it. */
  nonce: string;
  /**
   * Packages the build may import (the import guard); absent, no guard —
   * the prerender-content tests, which build a fixed Theme.
   */
  allowedPackages?: readonly string[];
  /**
   * The Theme's Morph collections: the ones its content config loads with
   * `morphLoader` (`astroCollectionLoaders`), and the text of the source's
   * `src/morph/collections.ts` (null when it has none), from which the
   * loaders' schemas are made. Absent, the build expects no collection.
   */
  collections?: Readonly<{
    loaders: readonly string[];
    /** The morphLoader calls proven in the content config, by name. */
    loaderCalls?: Readonly<Record<string, number>>;
    declarationSource: string | null;
  }>;
  /** Set for a project that may need Morph's route to get its Worker (`planAstroStaticWorker`). */
  staticWorker?: AstroStaticWorkerPlan | null;
  /** True only for a verified adapterless all-static candidate (`isAdapterlessAllStaticAstroCandidate`). */
  allowStaticAdapterless?: boolean;
  nativeStatic?: boolean;
  /** Verified read-only external asset cache materialized into the workspace. */
  externalAssets?: Readonly<{
    manifestFile: string;
    blobsDir: string;
  }>;
  /**
   * Where requests to other hosts are answered (external-host-gateway.ts).
   * Absent, a page that makes one while it is prerendered is refused.
   */
  externalGateway?: string;
  /** Probe-only noop image service; NEVER set for real builds. */
  probeImageNoop?: boolean;
  /** Probe-only demand log path; NEVER set for real builds. */
  probeDemandsFile?: string;
  testFaults?: AstroPrerenderTestFaults;
}): readonly Readonly<{ path: string; content: string }>[] {
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(options.nonce)) {
    throw new Error("ASTRO_PRERENDER_NONCE_INVALID");
  }
  return [
    {
      path: ASTRO_WRAPPER_CONFIG_PATH,
      content: astroWrapperConfigSource(
        options.themeConfigPath,
        options.staticWorker,
        options.allowStaticAdapterless,
        options.probeImageNoop === true,
        options.nativeStatic,
      ),
    },
    ...(options.staticWorker
      ? [
          {
            path: ASTRO_STATIC_WORKER_ROUTE_PATH,
            content: astroStaticWorkerRouteSource(),
          },
        ]
      : []),
    {
      path: ASTRO_BUILD_INTEGRATION_PATH,
      content: astroBuildIntegrationSource({
        nonce: options.nonce,
        allowedPackages: options.allowedPackages,
        expectedCollections: options.collections?.loaders ?? [],
        expectedLoaderCalls: options.collections?.loaderCalls,
        externalAssets: options.externalAssets,
        externalGateway: options.externalGateway,
        probeDemandsFile: options.probeDemandsFile,
        testFaults: options.testFaults ?? {},
      }),
    },
    // The declared collections' field types, for the loaders' schemas: from
    // the build's source, never a file of the Theme's.
    {
      path: COLLECTIONS_SCHEMA_FILE,
      content: collectionsSchemaFileContent(
        options.collections?.declarationSource ?? null,
      ),
    },
    {
      path: THEME_PRERENDER_CONTENT_FILE,
      content: JSON.stringify(
        options.prerenderContent ?? NATIVE_PRERENDER_WITHOUT_SNAPSHOT,
      ),
    },
    // The SDK the Theme reads content with (@morph/sdk/astro).
    ...themeMorphSdkFiles(),
    themeMorphSdkAstroMiddlewareFile(),
    // The route manifest's capture, which the integration's
    // astro:routes:resolved hook imports.
    ...astroRouteManifestWorkspaceFiles(),
  ];
}

/**
 * The adapter options Morph builds a project that names no adapter with.
 * `compile`: images are transformed while the pages are prerendered, as a
 * static Astro build does, and none is transformed on demand (there is no
 * page rendered on demand), so the Worker needs no Images binding.
 */
export const ASTRO_SUPPLIED_ADAPTER_OPTIONS = {
  imageService: "compile",
  // Adapterless sites normally prerender in Node, including sharp and local file reads.
  prerenderEnvironment: "node",
} as const;

/**
 * The project's config, imported unchanged, with Morph's integration last.
 * Nothing of the author's is overridden; the root is the workspace, because
 * this file is not at the root.
 *
 * A project that names no adapter is Astro's default: a static site, every
 * page prerendered. Morph builds a Theme with `@astrojs/cloudflare` (a
 * prerendered page reads sealed content through the wrapped prerender
 * entry, and the artifact is the Worker the adapter writes), so for such a
 * project, and only for it, the wrapper supplies what the author left to
 * Astro's defaults:
 *
 * - the adapter, from the platform's toolchain, as a Live Preview already
 *   does for every project (astro-preview-workspace.ts);
 * - `output: "server"`, so the adapter writes a Worker. With "static" and no
 *   page rendered on demand it writes none, and a release without a Worker
 *   is a different release (astro-static-output.ts) that only a literal
 *   config can ask for;
 * - every page prerendered all the same (`prerenderEveryRoute`, in the
 *   integration): the pages are the ones `astro build` writes outside Morph,
 *   and the Worker renders none of them;
 * - `session: false` unless the project configures sessions: the adapter
 *   would otherwise add a SESSION KV binding nothing in the project asked
 *   for.
 *
 * A project that names an adapter and keeps `output: "static"` is built as
 * written, plus one route of Morph's when nothing else would make the adapter
 * write a Worker (astro-static-worker.ts). A project that asks for
 * `output: "server"` is built as written.
 */
export function astroWrapperConfigSource(
  themeConfigPath: string,
  staticWorker?: AstroStaticWorkerPlan | null,
  allowStaticAdapterless?: boolean,
  probeImageNoop?: boolean,
  nativeStatic = false,
): string {
  const probeServiceBlock = probeImageNoop
    ? `const probeImageOverride = {
  image: {
    ...(own.image && typeof own.image === "object" ? own.image : {}),
    service: { entrypoint: "astro/assets/services/noop" },
  },
};`
    : `const probeImageOverride = {};`;
  return `// Written by Morph for this build (astro-native-prerender.ts). The
// project's own config is imported unchanged; Morph adds only its
// integration, last, and the Cloudflare adapter when the project names none.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import themeConfig from ${JSON.stringify(`../${themeConfigPath}`)};
// Astro closes Vite's config runner before the build hooks run. Load only
// Morph's integration via Node so its deferred imports survive that close.
const { morphAstroBuild } = createRequire(import.meta.url)(${JSON.stringify(`./${ASTRO_BUILD_INTEGRATION_PATH.split("/").pop()}`)});

const own = (await themeConfig) ?? {};
// Astro's default project: no adapter, a static site.
const adapterless = own.adapter === undefined && (own.output ?? "static") === "static";
const hasRedirects = Boolean(own.redirects && typeof own.redirects === "object" && Object.keys(own.redirects).length > 0);
${nativeStatic ? 'if (!adapterless) throw new Error("ASTRO_STATIC_OUTPUT_REQUIRED");\nconst adapterlessStatic = true;' : `const adapterlessStatic = ${allowStaticAdapterless === true} && adapterless && !hasRedirects;`}
// A static site with an adapter and no route rendered on demand: given one
// of Morph's, so the adapter writes the Worker it is published as.
const staticWorker = own.adapter !== undefined && (own.output ?? "static") === "static"
  ? ${JSON.stringify(staticWorker ?? null)}
  : null;
${nativeStatic ? "const supplied = {};" : `const supplied = adapterless
  ? {
      adapter: (await import("@astrojs/cloudflare")).default(${JSON.stringify(ASTRO_SUPPLIED_ADAPTER_OPTIONS)}),
      output: adapterlessStatic ? "static" : "server",
      ...(own.session === undefined ? { session: false } : {}),
    }
  : {};`}
${probeServiceBlock}

export default {
  ...own,
  ...supplied,
  ...probeImageOverride,
  root: own.root ?? fileURLToPath(new URL("..", import.meta.url)),
  integrations: [...(own.integrations ?? []), morphAstroBuild({ prerenderEveryRoute: adapterless, adapterlessStatic, staticWorker${nativeStatic ? ", nativeStatic: true" : ""} })],
};
`;
}

/** The integration's source. */
export function astroBuildIntegrationSource(options: {
  nonce: string;
  allowedPackages?: readonly string[];
  /** The collections the content config loads with `morphLoader`. */
  expectedCollections?: readonly string[];
  /** How many morphLoader calls the content config was proven to make, by name. */
  expectedLoaderCalls?: Readonly<Record<string, number>>;
  externalGateway?: string;
  externalAssets?: Readonly<{
    manifestFile: string;
    blobsDir: string;
  }>;
  probeDemandsFile?: string;
  testFaults: AstroPrerenderTestFaults;
}): string {
  const faults = options.testFaults;
  const guard = options.allowedPackages
    ? `const allowedPackages = new Set(${JSON.stringify([...new Set(options.allowedPackages)].sort())});
const workspaceRoot = root;
const importGuard = ${nativeImportGuardPluginSource()};
// A Vite Web Worker is its own bundle, built with worker.plugins only, so
// the guard runs there too: the same plugin, listed first and with its
// resolveId ordered "pre", so no resolver of the Theme's answers before it,
// and then Morph's worker bundle guard (theme-worker-graph-guard.ts) for
// what reaches a worker without passing through it.
const workerImportGuard = {
  ...importGuard,
  resolveId: { order: "pre", handler: importGuard.resolveId },
};
const workerBundleGuard = ${themeWorkerBundleGuardPluginSource({
        allowedPackages: "allowedPackages",
        workspaceRoot: "workspaceRoot",
        dependencyRoots: '[path.join(workspaceRoot, "node_modules")]',
      })};
// Defence in depth, not the boundary: a native Astro build runs the Theme's
// own config, integrations and Vite plugins, and one of their hooks that runs
// after this one can replace worker.plugins. The Sandbox container the build
// runs in is the security boundary; this guard holds a Theme's workers to the
// approved packages and the workspace when its own code does not undo it.
//
// Set on the Vite config the build resolves, after Astro and the Theme's
// integrations have merged theirs: the Theme's own worker plugins (a
// function, or the older array) are kept, after Morph's guard. Set in place,
// not merged: merging a function into an array would leave neither.
const WORKER_GUARDED = Symbol.for("morph.astro.workerGuarded");
const workerGuardConfigPlugin = {
  name: "morph:astro-worker-guard",
  config(viteConfig) {
    const own = viteConfig.worker?.plugins;
    if (own && own[WORKER_GUARDED]) return;
    // Nested as given (Vite flattens a worker's plugin list, promises
    // included), so a Theme's list is kept whatever its shape.
    const plugins = () => [
      workerImportGuard,
      (typeof own === "function" ? own() : own) ?? [],
      workerBundleGuard,
    ];
    plugins[WORKER_GUARDED] = true;
    viteConfig.worker = { ...(viteConfig.worker ?? {}), plugins };
  },
};`
    : "const importGuard = null;\nconst workerGuardConfigPlugin = null;";
  return `// Written by Morph for this build (astro-native-prerender.ts).
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import { pipeline } from "node:stream";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const NONCE = ${JSON.stringify(options.nonce)};
const FAIL_FAST = ${JSON.stringify(faults.failFast !== false)};
const CONTENT_SERVER_FAULT = ${JSON.stringify(faults.contentServer ?? null)};
const ENTRY = ${JSON.stringify(faults.entry ?? ASTRO_PRERENDER_ENTRY)};
const NODE_ENTRY = ${JSON.stringify(faults.entry ?? "astro/entrypoints/prerender")};
const ADAPTER_ENTRY = ${JSON.stringify(ASTRO_PRERENDER_ENTRY)};
const CONTENT_FILE = ${JSON.stringify(THEME_PRERENDER_CONTENT_FILE)};
const REFUSED_READS = ${JSON.stringify(NATIVE_PRERENDER_REFUSED_READS_PATH)};
const STAMPS = ${JSON.stringify(NATIVE_PRERENDER_STAMPS_PATH)};
const ownPage = (req) => req.headers["x-morph-own-page"] === "1";
const PAGES = ${JSON.stringify(NATIVE_PRERENDER_PAGES_PATH)};
const FONTS_MANIFEST = ${JSON.stringify(NATIVE_PRERENDER_FONTS_PATH)};
const STATIC_ADAPTERLESS = ${JSON.stringify(NATIVE_STATIC_ADAPTERLESS_PATH)};
const AUTHOR_SITE_OUTPUT = ${JSON.stringify(AUTHOR_SITE_OUTPUT_PATH)};
const EXTERNAL_ASSETS_CFG = ${JSON.stringify(options.externalAssets ?? null)};
const EXTERNAL_GATEWAY = ${JSON.stringify(options.externalGateway ?? null)};
const EXTERNAL_PATH = ${JSON.stringify(EXTERNAL_PATH)};
const EXTERNAL_READS = ${JSON.stringify(NATIVE_PRERENDER_EXTERNAL_PATH)};
const SITE_SECRETS = JSON.parse(process.env[${JSON.stringify(SITE_SECRET_PLACEHOLDERS_ENV)}] || "{}");
const PROBE_DEMANDS_FILE = ${JSON.stringify(options.probeDemandsFile ?? null)};
const STAMP_PATH = ${JSON.stringify(STAMP_PATH)};
const VITE_CACHE_PREFIX = ${JSON.stringify(ASTRO_BUILD_VITE_CACHE_PREFIX)};
const MAX_STAMP_BYTES = ${MAX_STAMP_BYTES};
const WITHOUT_SNAPSHOT = ${JSON.stringify(NATIVE_PRERENDER_WITHOUT_SNAPSHOT)};
const EXPECTED_COLLECTIONS = ${JSON.stringify([...new Set(options.expectedCollections ?? [])].sort())};
// One call each unless the planner counted more (astro-collection-loaders.ts).
const EXPECTED_LOADER_CALLS = ${JSON.stringify(
    Object.fromEntries(
      [...new Set(options.expectedCollections ?? [])]
        .sort()
        .map((name) => [name, options.expectedLoaderCalls?.[name] ?? 1]),
    ),
  )};
// Where @morph/sdk/astro's morphLoader finds its source (MORPH_COLLECTIONS_SOURCE).
const COLLECTIONS_SOURCE = Symbol.for("morph.sdk.collectionsSource");
const VIRTUAL_ENTRY = "\\0morph-astro-prerender-entry";
const VIRTUAL_SECRETS = "\\0morph-astro-prerender-secrets";
const FONTS_RESOLVER_VIRTUAL_ID = "\\0virtual:astro:assets/fonts/runtime/font-file-url-resolver";

// Core's own key for a content path, and the one answer every content
// server of a native build gives (theme-template-routes.ts,
// theme-prerender-content.ts), by source.
const normalizeRoutePath = (${normalizeRoutePath.toString()});
const answerSealedContentRead = (${answerSealedContentRead.toString()});
// The SDK's scoped reads (storefront-content-read.ts), answered the same way.
const storefrontContentScopedRead = (${storefrontContentScopedRead.toString()});
const storefrontContentScopedBody = (${storefrontContentScopedBody.toString()});
const answerSealedScopedRead = (${answerSealedScopedRead.toString()});
// The collection reads (collection-read.ts), answered the same way.
const storefrontCollectionRead = (${storefrontCollectionRead.toString()});
const answerCollectionRead = (${answerCollectionRead.toString()});
const collectionReadRecordPath = (${collectionReadRecordPath.toString()});
// Build-generated font manifest helpers (astro-native-prerender.ts).
const parseAstroFontsResolverModule = (${parseAstroFontsResolverModule.toString()});
const buildPrerenderFontsManifest = (${buildPrerenderFontsManifest.toString()});

// A page path as a URL path: Astro names prerendered pages decoded ("/關於")
// and requests them encoded, as Astro.url.pathname is.
const pageKey = (page) => normalizeRoutePath(new URL(String(page), "http://astro.invalid").pathname);
// Under build.format "file" or "preserve" Astro renders the page of "/about"
// at "/about.html": one ".html" added to the address of every page it writes
// flat (core/build/common.js, getUrlForPath), and to no endpoint. Taking that
// one off again gives each page its own address, about.html.astro's
// ("/about.html.html") included.
let flatPages = false;
let endpointRoutes = [];
let astroSiteBase = "/";
const pageAddress = (page) => {
  const key = pageKey(page);
  if (!flatPages || !key.endsWith(".html")) return key;
  const base = astroSiteBase.replace(/\\/+$/, "");
  const inside = base && key.startsWith(base + "/") ? key.slice(base.length) : key;
  if (endpointRoutes.some((route) => route.patternRegex.test(inside) || route.patternRegex.test(decodeURI(inside)))) return key;
  return inside === "/index.html" ? base || "/" : key.slice(0, -".html".length);
};

const root = fs.realpathSync(process.cwd());
// The platform's copy of the Morph SDK (.morph/sdk/), by its exact names.
const MORPH_SDK_MIDDLEWARE = ${JSON.stringify(THEME_MORPH_SDK_ASTRO_MIDDLEWARE)};
const morphSdkAliases = ${themeMorphSdkAliasesSource("root")};

// The packages are outside the workspace, behind its node_modules link. Astro
// reads a component's style and script by the component's filename, and takes
// a path outside the site's root for one relative to it, unless it carries
// Vite's /@fs prefix. Only that lookup is given the prefix: the module keeps
// its id, so the output is the one a site with its packages inside it builds.
const installedComponentPlugin = {
  name: "morph:astro-installed-component",
  configResolved(config) {
    const astro = config.plugins.find((plugin) => plugin.name === "astro:build");
    const link = path.join(root, "node_modules");
    if (!astro || !astro.load || !fs.existsSync(link)) return;
    const packages = fs.realpathSync(link) + path.sep;
    if (packages.startsWith(root + path.sep)) return;
    const load = astro.load;
    const own = typeof load === "function" ? load : load.handler;
    const handler = function (id, ...rest) {
      const installed = id.startsWith(packages) && id.includes(".astro?");
      return own.call(this, installed ? "/@fs" + id : id, ...rest);
    };
    astro.load = typeof load === "function" ? handler : { ...load, handler };
  },
};

// Judged on where an import resolves, as Start's build judges it
// (tanstack-start-native-wrapper.ts): inside the workspace, or inside an
// approved package; Astro's virtual modules resolve to plugin-made ids.
${guard}
const record = (file, entry) => {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.appendFileSync(target, JSON.stringify({ nonce: NONCE, ...entry }) + "\\n");
};

// A content loader runs in this process, outside any page.
const fetchPrerenderExternal = (${fetchPrerenderExternal.toString()});
if (EXTERNAL_GATEWAY && Object.keys(SITE_SECRETS).length > 0) {
  globalThis.fetch = (${fetchWithSiteSecrets.toString()})({
    fetch: globalThis.fetch,
    forwardUrl: EXTERNAL_GATEWAY,
    forward: fetchPrerenderExternal,
    read(origin, method, response) {
      const refused = response.headers.get("x-morph-external-refused");
      record(EXTERNAL_READS, { origin, method, status: refused ? null : response.status, refused });
    },
  });
}

// The workspace's node_modules is a link to the shared, pinned toolchain, so
// Vite's default cache (node_modules/.vite) is the toolchain's: every build on
// the machine would commit its dependency optimization (\`astro build\` runs one,
// in the dev server it syncs with) into the same directory, and two at once
// fail with ENOTEMPTY. Each build gets its own, outside the workspace, whose
// every file is read as the build's output. It is removed when the process
// exits, whether the build passed or failed; a process killed by a signal
// (a runner's timeout) leaves it in the temporary directory.
let viteCacheDir = null;
function buildViteCacheDir() {
  if (!viteCacheDir) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), VITE_CACHE_PREFIX));
    process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
    viteCacheDir = dir;
  }
  return viteCacheDir;
}

function readSealed() {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, CONTENT_FILE), "utf8"));
  } catch {
    return WITHOUT_SNAPSHOT;
  }
}

// A page's request to another host, passed on as it is. Whether the host is
// allowed is decided outside the container; what is kept here is only which
// hosts the build read, so that build is not taken for one that would come
// out the same again.
function passToExternalHost(req, res) {
  let origin = null;
  try {
    origin = new URL(String(req.headers["x-morph-external-url"])).origin;
  } catch {}
  const note = (status, refused) =>
    record(EXTERNAL_READS, { origin, method: req.method, status, refused });
  const headers = { ...req.headers, host: new URL(EXTERNAL_GATEWAY).host };
  delete headers.connection;
  const passed = http.request(EXTERNAL_GATEWAY, { method: req.method, headers }, (answer) => {
    const refused = answer.headers["x-morph-external-refused"] ?? null;
    note(refused ? null : answer.statusCode, refused);
    const sent = { ...answer.headers };
    for (const name of ["connection", "keep-alive", "transfer-encoding"]) delete sent[name];
    res.writeHead(answer.statusCode, sent);
    pipeline(answer, res, () => {});
  });
  passed.once("error", () => {
    if (res.headersSent) return res.destroy();
    note(null, "UNREACHABLE");
    res.writeHead(502, { "x-morph-external-refused": "UNREACHABLE" }).end();
  });
  pipeline(req, passed, () => {});
}

function startContentServer() {
  const sealed = readSealed();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (EXTERNAL_GATEWAY && url.pathname === EXTERNAL_PATH) {
      passToExternalHost(req, res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/_morph/content") {
      if (CONTENT_SERVER_FAULT === "http-500") {
        res.writeHead(500, { "content-type": "text/plain" }).end("content server fault");
        return;
      }
      // A collection read, before the page reads: it carries no path, and
      // is never answered with the content of "/".
      const collectionRead = storefrontCollectionRead(url.searchParams);
      if (collectionRead !== null) {
        const answer = collectionRead === "invalid"
          ? { refused: "PRERENDER_CONTENT_READ_INVALID: this content read cannot be answered" }
          : answerCollectionRead(sealed, collectionRead);
        if ("refused" in answer) {
          record(REFUSED_READS, { path: collectionReadRecordPath(collectionRead), reason: answer.refused });
          res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ refused: answer.refused }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify(answer.body));
        return;
      }
      const scopedRead = storefrontContentScopedRead(url.searchParams);
      if (scopedRead !== null) {
        // The path as the merged read keys it (already normalised by the
        // shared parser; normalised again here exactly as that read is).
        const read = scopedRead === "invalid"
          ? scopedRead
          : { ...scopedRead, path: ownPage(req) ? pageAddress(normalizeRoutePath(scopedRead.path)) : normalizeRoutePath(scopedRead.path) };
        const answer = read === "invalid"
          ? { refused: "PRERENDER_CONTENT_READ_INVALID: this content read cannot be answered" }
          : answerSealedScopedRead(sealed, read, "NATIVE_PRERENDER_PATH_NOT_SEALED: no static route of this build has this path");
        if ("refused" in answer) {
          const recorded = read === "invalid" ? "(invalid read)" : read.path;
          record(REFUSED_READS, { path: recorded, reason: answer.refused });
          res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ refused: answer.refused }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify(storefrontContentScopedBody(read, answer.content)));
        return;
      }
      const asked = normalizeRoutePath(url.searchParams.get("path") || "/");
      const key = ownPage(req) ? pageAddress(asked) : asked;
      const answer = answerSealedContentRead(sealed, key);
      if ("refused" in answer) {
        record(REFUSED_READS, { path: key, reason: answer.refused });
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ refused: answer.refused }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(answer.content));
      return;
    }
    if (req.method === "POST" && url.pathname === STAMP_PATH) {
      const chunks = [];
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_STAMP_BYTES) req.destroy();
        else chunks.push(chunk);
      });
      req.on("end", () => {
        let stamp;
        try {
          stamp = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          stamp = null;
        }
        if (!stamp || stamp.nonce !== NONCE || typeof stamp.path !== "string") {
          res.writeHead(400).end();
          return;
        }
        record(STAMPS, {
          path: pageAddress(stamp.path),
          status: stamp.status,
          reads: stamp.reads,
          failures: stamp.failures,
          refused: stamp.refused,
          detail: stamp.detail,
        });
        res.writeHead(204).end();
      });
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

// Each declared collection's schema for its loader, from the field types Morph
// wrote for this build (astro-collection-loaders.ts).
${astroCollectionSchemasSource("root")}

export function morphAstroBuild(options = {}) {
  // The project names no adapter (the wrapper config says so): every page is
  // prerendered, as \`astro build\` prerenders it outside Morph.
  const prerenderEveryRoute = options.prerenderEveryRoute === true;
  const adapterlessStatic = options.adapterlessStatic === true && prerenderEveryRoute;
  let verifiedAllPrerendered = false;
  let resolvedRouteCount = 0;
  const entry = prerenderEveryRoute ? NODE_ENTRY : ENTRY;
  // A static site that gets its Worker through Morph's route (astro-static-worker.ts).
  const staticWorker = options.staticWorker ?? null;
  let server = null;
  let origin = null;
  let entryHits = 0;
  // What the content config's morphLoader calls did (MorphCollectionsSource).
  const collections = { declared: new Map(), loaded: new Set(), failed: new Map(), stored: new Map() };
  let schemas = {};

  // The content config as Astro itself resolved it (its own observer, from
  // the file Astro runs from): each collection as it is loaded, whatever the
  // content config did to it after defining it. The planner's reading of
  // the source cannot see an assignment made later.
  async function resolvedCollections() {
    let observed;
    try {
      const astroEntry = createRequire(path.join(root, "package.json")).resolve("astro/package.json");
      const utils = await import(pathToFileURL(path.join(path.dirname(astroEntry), "dist", "content", "utils.js")).href);
      observed = utils.globalContentConfigObserver.get();
    } catch (error) {
      throw new Error("COLLECTION_LOADER_UNPROVEN: Morph could not read the content config Astro resolved (" + String((error && error.message) || error) + "), so a collection loaded with morphLoader cannot be checked.");
    }
    if (!observed || observed.status !== "loaded" || !observed.config || !observed.config.collections) {
      throw new Error("COLLECTION_LOADER_UNPROVEN: Astro has not resolved a content config (" + String(observed && observed.status) + "), so a collection loaded with morphLoader cannot be checked.");
    }
    return observed.config.collections;
  }
  // Every collection Morph loads must be, as resolved, what
  // defineCollection({ loader: morphLoader("name") }) makes: a morph-loader
  // carrying the schema Morph gave it, and no schema of the collection's own
  // (Astro reads the collection's before the loader's). Astro wraps a
  // loader's load when it parses the config, so which function loads is not
  // readable here; what a load stored is compared instead (storedAsLoaded).
  // \`only\` names the collection a running load is for.
  async function inspectCollections(only) {
    const resolved = await resolvedCollections();
    if (only !== undefined && !Object.hasOwn(resolved, only)) {
      throw new Error("COLLECTION_LOADER_UNPROVEN: morphLoader(" + JSON.stringify(only) + ") was run for a collection the content config does not export under that name.");
    }
    for (const key of Object.keys(resolved)) {
      if (only !== undefined && key !== only) continue;
      const collection = resolved[key];
      const loader = collection && collection.loader;
      const morph = Object.hasOwn(EXPECTED_LOADER_CALLS, key) || (loader && loader.name === "morph-loader");
      if (!morph) continue;
      if (!loader || typeof loader !== "object" || loader.name !== "morph-loader" || typeof loader.load !== "function" || loader.createSchema !== undefined) {
        throw new Error("COLLECTION_LOADER_UNPROVEN: the collection " + JSON.stringify(key) + " is not loaded by morphLoader(" + JSON.stringify(key) + "); src/content.config changed it after defining it. Write each Morph collection as defineCollection({ loader: morphLoader('name') }) and leave it as defined.");
      }
      if (collection.schema !== undefined || loader.schema !== (Object.hasOwn(schemas, key) ? schemas[key] : undefined)) {
        throw new Error("COLLECTION_SCHEMA_DUPLICATE: the collection " + JSON.stringify(key) + " has a schema of its own beside morphLoader, given after it was defined. Its fields are the ones src/morph/collections.ts declares; remove the schema.");
      }
    }
  }
  // What the collection's store holds once the sync is over is exactly what
  // morphLoader's own load put there: a load wrapped around it, or anything
  // else holding the store, added, changed or removed nothing.
  function storedAsLoaded() {
    for (const [name, { store, entries }] of collections.stored) {
      const held = new Map(store.entries());
      const same = held.size === entries.length && entries.every((entry) => {
        const stored = held.get(entry.id);
        return stored && stored.id === entry.id && JSON.stringify(stored.data) === JSON.stringify(entry.data);
      });
      if (!same) {
        throw new Error("COLLECTION_LOADER_UNPROVEN: the collection " + JSON.stringify(name) + " does not hold the entries morphLoader stored; something else wrote to it. Write each Morph collection as defineCollection({ loader: morphLoader('name') }) and leave it as defined.");
      }
    }
  }

  let astroBase = "/";
  let astroBuildAssets = "_astro";
  let clientOutDir = null;

  const prerenderFontsPlugin = {
    name: "morph:astro-prerender-fonts",
    applyToEnvironment(environment) {
      return environment.name === "prerender";
    },
    configResolved(config) {
      const configuredClient = config.environments && config.environments.client && config.environments.client.build && config.environments.client.build.outDir;
      if (typeof configuredClient === "string" && configuredClient) {
        clientOutDir = path.resolve(root, configuredClient);
      }
    },
    transform(code, id) {
      if (!prerenderEveryRoute || id !== FONTS_RESOLVER_VIRTUAL_ID || !clientOutDir) return null;
      const manifest = buildPrerenderFontsManifest({
        code,
        nonce: NONCE,
        workspaceRoot: root,
        clientOutDir,
        base: astroBase,
        buildAssets: astroBuildAssets,
        path,
        parseResolver: parseAstroFontsResolverModule,
      });
      if (!manifest) return null;
      const target = path.join(root, FONTS_MANIFEST);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(manifest) + "\\n");
      return null;
    },
  };

  const prerenderPlugin = {
    name: "morph:astro-prerender-content",
    enforce: "pre",
    applyToEnvironment(environment) {
      return environment.name === "prerender";
    },
    resolveId(id, importer) {
      if (id === VIRTUAL_SECRETS) return id;
      if (importer === VIRTUAL_ENTRY || id !== entry) return null;
      entryHits += 1;
      return VIRTUAL_ENTRY;
    },
    load(id) {
      if (id === VIRTUAL_SECRETS) return siteSecretsSource();
      if (id !== VIRTUAL_ENTRY) return null;
      if (!origin) this.error("ASTRO_PRERENDER_CONTENT_SERVER_UNAVAILABLE: the sealed content server has no address.");
      return prerenderWrapperSource(origin, prerenderEveryRoute);
    },
    buildEnd(error) {
      if (error || !FAIL_FAST || entryHits === 1) return;
      this.error(
        "ASTRO_ADAPTER_INCOMPATIBLE: the prerender entry " + JSON.stringify(entry) +
          " was resolved " + entryHits + " times, not once; this @astrojs/cloudflare is not one Morph can give prerendered pages their content.",
      );
    },
  };

  // The route manifest of the routes this build resolved, beside its
  // artifact (route-manifest-container.ts). Never fails the build.
  const routeManifestHooks = {
    ${astroRouteManifestHookSource("root")},
  };
  let endpoints = new Set();
  let redirects = new Set();
  let fallbacks = [];

  return {
    name: "morph:astro-build",
    hooks: {
      "astro:config:setup": async ({ updateConfig, addMiddleware, injectRoute, command }) => {
        if (staticWorker) {
          injectRoute({
            pattern: ${JSON.stringify(ASTRO_STATIC_WORKER_ROUTE)},
            entrypoint: path.join(root, ${JSON.stringify(ASTRO_STATIC_WORKER_ROUTE_PATH)}),
            prerender: false,
          });
        }
        if (command === "build" && !server) {
          // Before Astro's content sync, which runs the content loaders and
          // comes before astro:build:start. Never holds the process open.
          server = await startContentServer();
          server.unref();
          origin = "http://127.0.0.1:" + server.address().port;
          schemas = await collectionSchemas();
          // Fixed for the life of the build: Theme code, which runs in this
          // process, cannot put another source (or origin) in its place.
          Object.defineProperty(globalThis, COLLECTIONS_SOURCE, {
            value: Object.freeze({
              origin,
              schema: (name) => (Object.hasOwn(schemas, name) ? schemas[name] : undefined),
              declared: (name) => {
                collections.declared.set(String(name), (collections.declared.get(String(name)) || 0) + 1);
              },
              inspect: (name) => inspectCollections(String(name)),
              loaded: (name, stored) => {
                collections.loaded.add(String(name));
                if (stored) collections.stored.set(String(name), stored);
              },
              failed: (name, error) => {
                collections.failed.set(String(name), String((error && error.message) || error));
              },
            }),
            writable: false,
            configurable: false,
            enumerable: false,
          });
        }
        // Each render, prerendered ones included, runs as its own request's,
        // so @morph/sdk/astro reads the source the build names; before the
        // author's own middleware.
        addMiddleware({ order: "pre", entrypoint: path.join(root, MORPH_SDK_MIDDLEWARE) });
        updateConfig({
          // A redirect Astro prerenders (one to another site, a locale's
          // fallback) is written as Astro's own redirect page. The adapter
          // turns those pages off for a _redirects file, which Morph never
          // deploys.
          build: { redirects: true },
          // Astro's own cache, where a build keeps the entries its loaders
          // loaded (data-store.json): this build's, in its own workspace,
          // never the toolchain's node_modules/.astro, which every build on
          // the machine shares. Not the temporary Vite cache either: Astro
          // records this path in the server bundle, and a random one would
          // make two builds of the same input differ.
          cacheDir: pathToFileURL(path.join(root, ".morph-astro-cache") + path.sep),
          vite: {
            resolve: { alias: morphSdkAliases },
            cacheDir: buildViteCacheDir(),
            // The worker guard's config plugin, not the prerender plugin, in
            // worker bundles: a worker runs only in the browser.
            plugins: importGuard
              ? [importGuard, workerGuardConfigPlugin, installedComponentPlugin, prerenderFontsPlugin, prerenderPlugin]
              : [installedComponentPlugin, prerenderFontsPlugin, prerenderPlugin],
          },
        });
      },
      "astro:config:done": ({ config }) => {
        astroBase = typeof config.base === "string" && config.base ? config.base : "/";
        astroSiteBase = astroBase;
        astroBuildAssets =
          config.build && typeof config.build.assets === "string" && config.build.assets
            ? config.build.assets
            : "_astro";
        if (!clientOutDir && config.build && config.build.client) {
          try {
            clientOutDir = path.resolve(fileURLToPath(config.build.client));
          } catch {
            // Keep null when unavailable; configResolved sets it from Vite client env.
          }
        }
        flatPages = Boolean(config.build && config.build.format && config.build.format !== "directory");
      },
      "astro:route:setup": ({ route }) => {
        // A configured redirect is the Worker's to answer, with its status.
        // Prerendered, it would be a line of a _redirects file.
        if (route.type === "redirect") {
          route.prerender = false;
          return;
        }
        if (!prerenderEveryRoute) return;
        // With the adapter Morph supplied, Astro would render this page on
        // demand; without one, as the project is written, Astro refuses it
        // (NoAdapterInstalled). Refused here the same way, by Astro's own
        // reading of the export (core/routing/prerender.js).
        let source = "";
        try {
          source = fs.readFileSync(path.resolve(root, String(route.component)), "utf8");
        } catch {
          // Not a file of the project (an integration's route): check route.prerender below.
        }
        if (/^\\s*export\\s+const\\s+prerender\\s*=\\s*false;?/m.test(source)) {
          throw new Error("ASTRO_ADAPTER_REQUIRED: " + route.component + " asks to be rendered on demand (export const prerender = false), and the project names no adapter. Add @astrojs/cloudflare to astro.config, or remove the export so the page is prerendered.");
        }
        if (adapterlessStatic) {
          if (route.prerender === false) {
            throw new Error("ASTRO_ADAPTER_REQUIRED: " + (route.component || route.pattern) + " requires on-demand rendering, and the project names no adapter. Add @astrojs/cloudflare to astro.config, or prerender the route.");
          }
          return;
        }
        route.prerender = true;
      },
      "astro:routes:resolved": async (resolved) => {
        endpoints = new Set(resolved.routes.filter((route) => route.type === "endpoint").map((route) => route.pattern));
        endpointRoutes = resolved.routes.filter((route) => route.type === "endpoint" && route.patternRegex);
        redirects = new Set(resolved.routes.filter((route) => route.type === "redirect").map((route) => route.pattern));
        fallbacks = resolved.routes.flatMap((route) => route.fallbackRoutes ?? []);
        if (adapterlessStatic) {
          const dynamicRoute = resolved.routes.find(
            (route) => !route.isPrerendered && route.origin !== "internal",
          );
          if (dynamicRoute) {
            throw new Error(
              "ASTRO_ADAPTER_REQUIRED: " +
                dynamicRoute.pattern +
                " requires on-demand rendering, which is not allowed in an adapterless static build. Add @astrojs/cloudflare to astro.config.",
            );
          }
          verifiedAllPrerendered = true;
          resolvedRouteCount = resolved.routes.length;
        }
        // Decided from the routes Astro resolved, an integration's included:
        // the Worker of a site whose every page is a file renders none of the
        // project's code, so it needs none of the bindings the adapter adds
        // for pages rendered on demand (sessions, images).
        globalThis[Symbol.for(${JSON.stringify(ASTRO_ALL_PRERENDERED_KEY)})] = Boolean(
          staticWorker &&
            !staticWorker.keepsBindings &&
            resolved.routes.every(
              (route) =>
                route.isPrerendered ||
                route.origin === "internal" ||
                route.type === "redirect" ||
                route.pattern === ${JSON.stringify(ASTRO_STATIC_WORKER_ROUTE)},
            ),
        );
        await routeManifestHooks["astro:routes:resolved"](resolved);
      },
      "astro:build:start": async () => {
        try {
          const native = options.nativeStatic && adapterlessStatic;
          import.meta.resolve(native ? NODE_ENTRY : ADAPTER_ENTRY);
        } catch {
          throw new Error("ASTRO_ADAPTER_INCOMPATIBLE: " + JSON.stringify(ADAPTER_ENTRY) + " does not resolve; the project does not build with an @astrojs/cloudflare Morph can give prerendered pages their content.");
        }
        if (!server) {
          server = await startContentServer();
          server.unref();
          origin = "http://127.0.0.1:" + server.address().port;
        }
        if (CONTENT_SERVER_FAULT === "absent") {
          await new Promise((resolve) => server.close(resolve));
          server = null;
        }
        // The content sync is over. A collection the content config loads
        // with morphLoader must have been read and stored whole: Astro logs a
        // failed loader, or a content config it could not load, and builds on
        // with an empty collection. A refused read is already in the record,
        // which names the cause (failedBuildCause).
        // Every call made is one the planner read in src/content.config: a
        // name it did not see, or one more call of a name it did, is another
        // module's morphLoader, whose collection may carry a schema of its own.
        const unproven = [...collections.declared.keys()].filter((name) =>
          !Object.hasOwn(EXPECTED_LOADER_CALLS, name) || collections.declared.get(name) !== EXPECTED_LOADER_CALLS[name]);
        if (unproven.length > 0) {
          throw new Error("COLLECTION_LOADER_UNPROVEN: morphLoader was called for " + unproven.map((name) => JSON.stringify(name)).join(", ") + ", in a call src/content.config does not show as defineCollection({ loader: morphLoader('name') }). Call morphLoader only there, once for each collection it defines.");
        }
        // What Astro loaded is what it resolved, read once more now that the
        // sync is over; a load that was never run did not check it.
        if (collections.declared.size > 0 || EXPECTED_COLLECTIONS.length > 0) {
          await inspectCollections();
          storedAsLoaded();
        }
        const missing = EXPECTED_COLLECTIONS.filter((name) => !collections.loaded.has(name) || collections.failed.has(name));
        if (missing.length > 0) {
          throw new Error("COLLECTION_NOT_LOADED: " + missing.map((name) =>
            JSON.stringify(name) + " (" + (collections.failed.get(name) || "its loader did not run") + ")").join(", ") +
            ". Every collection loaded with morphLoader must be read whole before pages are built.");
        }
      },
      "astro:build:done": async ({ pages, dir, assets }) => {
        const recorded = new Set();
        const recordPage = (page) => {
          recorded.add(page);
          record(PAGES, { path: page });
        };
        for (const page of pages ?? []) {
          const name = typeof page === "string" ? page : page.pathname;
          recordPage(pageKey("/" + String(name).replace(/^\\/+/, "")));
        }
        // Astro lists only pages there. A prerendered endpoint (rss.xml.ts)
        // is rendered, and read content, the same way; it is written to a
        // file of its own path.
        // So is a prerendered redirect, whose file is the redirect page.
        for (const [pattern, files] of assets ?? []) {
          const redirect = redirects.has(pattern);
          if (!redirect && !endpoints.has(pattern)) continue;
          for (const file of files) {
            const name = "/" + file.href.slice(dir.href.length);
            recordPage(redirect ? pageAddress(name.replace(/\\/index\\.html$/, "/")) : pageKey(name));
          }
        }
        // Astro names a locale's fallback pages nowhere: they are the pages
        // it wrote on a fallback route's address that nothing above listed.
        if (fallbacks.length > 0) {
          for (const file of fs.readdirSync(dir, { recursive: true })) {
            const name = "/" + String(file).split(path.sep).join("/");
            const flat = flatPages && name.endsWith(".html") && !name.endsWith("/index.html");
            if (!flat && !name.endsWith("/index.html")) continue;
            const written = flat ? name.slice(0, -".html".length) + "/" : name.slice(0, -"index.html".length);
            const page = pageKey(written);
            if (recorded.has(page)) continue;
            const addresses = [written, written.slice(0, -1), encodeURI(written), encodeURI(written).slice(0, -1)];
            if (fallbacks.some((route) => addresses.some((address) => route.patternRegex.test(address)))) {
              recordPage(page);
            }
          }
        }
        record(PAGES, { done: true });
        // The project names no adapter: its own steps look for these files in
        // dist/ (site-author-output.ts).
        if (prerenderEveryRoute && !options.nativeStatic) {
          fs.writeFileSync(
            path.join(root, AUTHOR_SITE_OUTPUT),
            path.relative(root, fileURLToPath(dir)).split(path.sep).join("/"),
          );
        }
        if (adapterlessStatic && verifiedAllPrerendered) {
          const target = path.join(root, STATIC_ADAPTERLESS);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(
            target,
            JSON.stringify({
              nonce: NONCE,
              adapterlessStatic: true,
              routeCount: resolvedRouteCount,
            }) + "\\n",
          );
        }
        if (server) await new Promise((resolve) => server.close(resolve));
        server = null;
      },
    },
  };
}

// The prerender Worker's environment, before any of the site's modules.
function siteSecretsSource() {
  return [
    'import { env } from "cloudflare:workers";',
    "for (const [name, value] of Object.entries(" + JSON.stringify(SITE_SECRETS) + ")) {",
    "  env[name] ??= value;",
    "  process.env[name] ??= value;",
    "}",
  ].join("\\n");
}

function prerenderWrapperSource(contentOrigin, nodeBuild) {
  const needsExternalReplay = Boolean(nodeBuild && (EXTERNAL_ASSETS_CFG || PROBE_DEMANDS_FILE));
  return [
    ...(!nodeBuild && Object.keys(SITE_SECRETS).length > 0
      ? ["import " + JSON.stringify(VIRTUAL_SECRETS) + ";"]
      : []),
    'import { AsyncLocalStorage } from "node:async_hooks";',
    ...(nodeBuild
      ? [
          'import nodeCrypto from "node:crypto";',
          'import nodeFs from "node:fs";',
          'import nodePath from "node:path";',
          "import {app, manifest} from " + JSON.stringify(NODE_ENTRY) + ";",
        ]
      : ["import server from " + JSON.stringify(ADAPTER_ENTRY) + ";"]),
    "const MARKER = " + JSON.stringify(${JSON.stringify(ASTRO_PRERENDER_SHIM_MARKER)}) + ";",
    "const NONCE = " + JSON.stringify(NONCE) + ";",
    "const CONTENT_ORIGIN = " + JSON.stringify(contentOrigin) + ";",
    "const FAIL_FAST = " + JSON.stringify(FAIL_FAST) + ";",
    "const STAMP_PATH = " + JSON.stringify(STAMP_PATH) + ";",
    "const EXTERNAL_FORWARD = " + JSON.stringify(EXTERNAL_GATEWAY ? contentOrigin + EXTERNAL_PATH : null) + ";",
    "const fetchPrerenderExternal = (" + ${JSON.stringify(fetchPrerenderExternal.toString())} + ");",
    ...(nodeBuild
      ? [
          "const WORKSPACE_ROOT = " + JSON.stringify(root) + ";",
          "const PRERENDER_FONTS_FILE = " + JSON.stringify(FONTS_MANIFEST) + ";",
          "const readLocalFont = (" + ${JSON.stringify(tryReadLocalBuildFont.toString())} + ");",
        ]
      : []),
    ...(needsExternalReplay
      ? [
          "const EXTERNAL_ASSETS = " + JSON.stringify(EXTERNAL_ASSETS_CFG) + ";",
          "const PROBE_DEMANDS = " + JSON.stringify(PROBE_DEMANDS_FILE) + ";",
          "const readCachedExternalAsset = (" + ${JSON.stringify(tryReadCachedExternalAsset.toString())} + ");",
        ]
      : []),
    "(" + prerenderWrapper.toString() + ")(" +
      (nodeBuild
        ? "app, { fs: nodeFs, path: nodePath, crypto: nodeCrypto, workspaceRoot: WORKSPACE_ROOT, manifestFile: PRERENDER_FONTS_FILE, readLocalFont, externalAssets: " +
          (needsExternalReplay ? "EXTERNAL_ASSETS" : "null") +
          ", probeDemandsFile: " +
          (needsExternalReplay ? "PROBE_DEMANDS" : "null") +
          ", readCachedExternalAsset: " +
          (needsExternalReplay ? "readCachedExternalAsset" : "null") +
          " }"
        : "null, null") +
      ");",
    nodeBuild ? "export { app, manifest };" : "export default globalThis[Symbol.for(MARKER)];",
  ].join("\\n");
}

// Runs inside the prerender bundle, from the wrapper's own constants.
function prerenderWrapper(nodeApp, localFonts) {
  const pageScope = new AsyncLocalStorage();
  // A read of the page being rendered, by the address Astro renders it at.
  const readingItself = (request, url, scope) => {
    if (scope.page === null || url.searchParams.get("path") !== scope.page) return request;
    const headers = new Headers(request.headers);
    headers.set("x-morph-own-page", "1");
    return new Request(request, { headers });
  };
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async function morphPrerenderFetch(input, init) {
    const scope = pageScope.getStore();
    if (!scope) return realFetch(input, init);
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== CONTENT_ORIGIN || url.pathname !== "/_morph/content") {
      if (localFonts && localFonts.readLocalFont) {
        const fontResponse = localFonts.readLocalFont({
          request,
          url,
          requestOrigin: scope.requestOrigin,
          workspaceRoot: localFonts.workspaceRoot,
          manifestFile: localFonts.manifestFile,
          nonce: NONCE,
          fs: localFonts.fs,
          path: localFonts.path,
        });
        if (fontResponse) return fontResponse;
      }
      if (localFonts && localFonts.probeDemandsFile && url.protocol === "https:") {
        const target = localFonts.path.join(localFonts.workspaceRoot, localFonts.probeDemandsFile);
        const redact = (rawUrl) => {
          try {
            const u = new URL(rawUrl);
            u.username = "";
            u.password = "";
            u.hash = "";
            if (u.search) {
              const sp = new URLSearchParams();
              for (const k of u.searchParams.keys()) sp.append(k, "[REDACTED]");
              u.search = sp.toString();
            }
            return u.toString();
          } catch {
            return String(rawUrl).split("?")[0] + "?[REDACTED]";
          }
        };
        const p = url.pathname.toLowerCase();
        const kind = p.includes("/metadata/") || p.endsWith(".json")
          ? "font-metadata"
          : p.startsWith("/css") || p.endsWith(".css")
            ? "font-stylesheet"
            : /\\.(?:woff2|woff|ttf|otf)$/i.test(p) || url.hostname === "fonts.gstatic.com"
              ? "font"
              : "image";
        localFonts.fs.mkdirSync(localFonts.path.dirname(target), { recursive: true });
        localFonts.fs.appendFileSync(
          target,
          JSON.stringify({
            method: request.method.toUpperCase(),
            url: request.url,
            redactedUrl: redact(request.url),
            origin: url.origin,
            kind,
            phase: "prerender",
          }) + "\\n",
          "utf8",
        );
        const stub = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64",
        );
        const res = new Response(request.method.toUpperCase() === "HEAD" ? null : stub, {
          status: 200,
          headers: {
            "content-type": "image/png",
            "content-length": String(stub.byteLength),
            "x-morph-demand-probe": "stub",
          },
        });
        Object.defineProperty(res, "url", { value: request.url, configurable: true, enumerable: true });
        return res;
      }
      if (localFonts && localFonts.externalAssets && localFonts.readCachedExternalAsset && url.protocol === "https:") {
        try {
          return localFonts.readCachedExternalAsset({
            request,
            url,
            workspaceRoot: localFonts.workspaceRoot,
            manifestFile: localFonts.externalAssets.manifestFile,
            blobsDir: localFonts.externalAssets.blobsDir,
            nonce: NONCE,
            fs: localFonts.fs,
            path: localFonts.path,
            crypto: localFonts.crypto,
          });
        } catch (error) {
          // A saved file is used first; what is not saved may be allowed.
          const notSaved = String(error && error.message).startsWith("EXTERNAL_ASSET_NOT_CACHED");
          if (!EXTERNAL_FORWARD || !notSaved) {
            scope.blocked.push(url.origin);
            throw error;
          }
        }
      }
      if (EXTERNAL_FORWARD && url.protocol === "https:") {
        return fetchPrerenderExternal({ request, forwardUrl: EXTERNAL_FORWARD, send: realFetch });
      }
      // Only so the error says what happened; isolating the build is the
      // container's job (docs/astro-theme-plan.md 7.1).
      scope.blocked.push(url.origin);
      throw new Error("morph prerender: a request to " + url.origin + " is not allowed while prerendering");
    }
    const collection = url.searchParams.get("collection");
    const read = {
      path: collection === null ? url.searchParams.get("path") : "collection:" + collection,
      outcome: "pending",
      status: null,
    };
    scope.reads.push(read);
    let response;
    try {
      response = await realFetch(readingItself(request, url, scope));
    } catch (error) {
      read.outcome = "connect-failed";
      read.error = String((error && error.message) || error);
      throw error;
    }
    read.status = response.status;
    if (response.status === 404) read.outcome = "refused";
    else if (!response.ok) read.outcome = "non-2xx";
    else {
      try {
        await response.clone().json();
        read.outcome = "ok";
      } catch {
        read.outcome = "unparseable";
      }
    }
    return response;
  };
  // Astro's Node prerenderer calls app.render directly. Drain its body
  // within this request's scope before checking reads and stamping the page.
  if (nodeApp) {
    const render = nodeApp.render.bind(nodeApp);
    nodeApp.render = (request, options) => {
      const headers = new Headers(request.headers);
      headers.set("x-morph-content-origin", CONTENT_ORIGIN);
      const reqUrl = new URL(request.url);
      return scoped(reqUrl.pathname, async () => {
        const response = await render(new Request(request, { headers }), options);
        const body = response.body === null ? null : await response.arrayBuffer();
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      }, reqUrl.origin);
    };
    return;
  }
  globalThis[Symbol.for(MARKER)] = {
    async fetch(request, env, ctx) {
      const { pathname } = new URL(request.url);
      if (request.method !== "POST" || pathname !== "/__astro_prerender") {
        return server.fetch(request, env, ctx);
      }
      const body = await request.text();
      let page;
      try {
        page = new URL(JSON.parse(body).url).pathname;
      } catch {
        page = null;
      }
      const headers = new Headers(request.headers);
      headers.set("x-morph-content-origin", CONTENT_ORIGIN);
      return scoped(page, () => server.fetch(new Request(request.url, { method: "POST", headers, body }), env, ctx), null);
    },
  };
  async function scoped(page, run, requestOrigin) {
    const scope = { page, reads: [], blocked: [], requestOrigin };
    const response = await pageScope.run(scope, run);
    const failed = scope.reads.filter((read) => read.outcome !== "ok" && read.outcome !== "refused");
    const refused = scope.reads.filter((read) => read.outcome === "refused");
    let stampError = null;
    if (page === null) stampError = "the prerender request names no page";
    else {
      try {
        const sent = await realFetch(CONTENT_ORIGIN + STAMP_PATH, {
          method: "POST",
          body: JSON.stringify({
            nonce: NONCE,
            path: page,
            status: response.status,
            reads: scope.reads.length,
            failures: failed.length,
            refused: refused.length,
            detail: scope.reads.slice(0, 20),
          }),
        });
        if (sent.status !== 204) stampError = "the content server answered the stamp with " + sent.status;
      } catch (error) {
        stampError = String((error && error.message) || error);
      }
    }
    if (FAIL_FAST && (stampError || failed.length || refused.length)) {
      const reasons = scope.reads
        .filter((read) => read.outcome !== "ok")
        .map((read) =>
          read.outcome === "non-2xx"
            ? "non-2xx " + read.status + " for " + read.path
            : read.outcome + " for " + read.path,
        );
      if (stampError) reasons.push("stamp-lost: " + stampError);
      const message = "MORPH_PRERENDER_CONTENT_FAILED " + page + ": " + reasons.join("; ");
      // The default Node renderer consumes a Response even on error. Abort
      // here so an unreadable sealed document can never produce a page.
      if (nodeApp) throw new Error(message);
      return new Response(message, { status: 500, headers: { "x-astro-prerender-error": message } });
    }
    return response;
  }
}
`;
}

/** The other hosts a build's prerendered pages read, and were refused. */
export async function astroExternalHosts(
  input: ThemeBuildOutputsInput,
  nonce: string | undefined,
): Promise<Readonly<{ read: string[]; refused: string[] }>> {
  const found =
    nonce === undefined
      ? null
      : await readRecords(
          asThemeBuildOutputs(input),
          NATIVE_PRERENDER_EXTERNAL_PATH,
          nonce,
        );
  if (found && found.invalid > 0) {
    throw new Error(
      `NATIVE_PRERENDER_RECORD_INVALID: ${found.invalid} record(s) of other hosts are torn or belong to another build.`,
    );
  }
  const origins = (refused: boolean) => [
    ...new Set(
      (found?.records ?? [])
        .filter((entry) => Boolean(entry.refused) === refused)
        .map((entry) => String(entry.origin)),
    ),
  ].sort();
  return { read: origins(false), refused: origins(true) };
}

/** A failed Astro prerender, by the records alone. */
export type AstroPrerenderFailure = Readonly<{ code: string; message: string }>;

type PrerenderRecord = Record<string, unknown> & { nonce?: unknown };

async function readRecords(
  outputs: ThemeBuildOutputs,
  file: string,
  nonce: string,
): Promise<{ records: PrerenderRecord[]; invalid: number } | null> {
  const text = await outputs.readText(file);
  if (text === undefined) return null;
  const records: PrerenderRecord[] = [];
  let invalid = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (parsed as PrerenderRecord).nonce === nonce
      ) {
        records.push(parsed as PrerenderRecord);
      } else invalid += 1;
    } catch {
      invalid += 1;
    }
  }
  return { records, invalid };
}

/**
 * The pages an Astro build recorded it prerendered, as decoded paths
 * (`"/posts/清水模"`), from the record bound to this build's nonce. A static
 * build's named-param pages are taken from here alone: nothing a Theme, a
 * plugin or an earlier build wrote names a page.
 *
 * Throws `NATIVE_PRERENDER_RECORD_INVALID` when the record is missing, torn,
 * unfinished, of another nonce, or names a path that is not a URL path.
 */
export async function astroPrerenderedPagePaths(
  input: ThemeBuildOutputsInput,
  nonce: string | undefined,
): Promise<string[]> {
  const invalid = (detail: string) =>
    new Error(`NATIVE_PRERENDER_RECORD_INVALID: ${detail}`);
  const pages =
    nonce === undefined
      ? null
      : await readRecords(
          asThemeBuildOutputs(input),
          NATIVE_PRERENDER_PAGES_PATH,
          nonce,
        );
  if (!pages || !pages.records.some((entry) => entry.done === true)) {
    throw invalid("the build did not record which pages it prerendered.");
  }
  if (pages.invalid > 0) {
    throw invalid(
      `${pages.invalid} prerender record(s) are torn or belong to another build.`,
    );
  }
  return pages.records
    .filter((entry) => entry.done !== true)
    .map((entry) => {
      try {
        if (typeof entry.path !== "string") throw new Error("not a path");
        return decodeURIComponent(entry.path);
      } catch {
        throw invalid("a prerendered page's path cannot be read.");
      }
    });
}

function refusedReadsFailure(
  refused: readonly PrerenderRecord[],
): AstroPrerenderFailure {
  const reasons = new Map<string, string>();
  for (const read of refused) {
    const path = String(read.path);
    if (!reasons.has(path)) reasons.set(path, String(read.reason));
  }
  const detail = [...reasons]
    .slice(0, 10)
    .map(([path, reason]) => `${path} (${reason})`)
    .join(", ");
  return {
    code: "NATIVE_PRERENDER_CONTENT_UNAVAILABLE",
    message: `NATIVE_PRERENDER_CONTENT_UNAVAILABLE: prerendering read Morph content this build has not sealed: ${detail}. Build from the editor so the content is sealed with the build, or stop prerendering pages that read content.`,
  };
}

/**
 * Whether a build that stopped early — fail-fast ends it at the first failed
 * read, before any page list exists — stopped on a refused read of this
 * build's: `NATIVE_PRERENDER_CONTENT_UNAVAILABLE`, or null. A torn record
 * or one of another build is not evidence of anything, so it is null too.
 */
export async function astroRefusedReadsFailure(
  input: ThemeBuildOutputsInput,
  nonce: string,
): Promise<AstroPrerenderFailure | null> {
  const refused = await readRecords(
    asThemeBuildOutputs(input),
    NATIVE_PRERENDER_REFUSED_READS_PATH,
    nonce,
  );
  if (!refused || refused.invalid > 0 || refused.records.length === 0) {
    return null;
  }
  return refusedReadsFailure(refused.records);
}

/**
 * Whether an Astro build's prerender read only sealed content, from the
 * records its content server wrote, bound to this build's nonce.
 *
 * - a refused read: `NATIVE_PRERENDER_CONTENT_UNAVAILABLE`;
 * - a read that failed (no connection, non-2xx, unparseable):
 *   `NATIVE_PRERENDER_CONTENT_READ_FAILED` — the page may have rendered its
 *   defaults and the build exited 0;
 * - a prerendered page without a stamp, or stamps that are not exactly the
 *   prerendered pages: `NATIVE_PRERENDER_CONTENT_ORIGIN_MISSING`. A page that
 *   reads nothing needs no read, only its stamp: the stamp is the one proof
 *   the content origin reached it. A content server that was never there
 *   loses the stamps too, so this also covers it;
 * - a record missing, torn, or of another nonce: `NATIVE_PRERENDER_RECORD_INVALID`.
 */
export async function astroPrerenderRecordsFailure(
  input: ThemeBuildOutputsInput,
  nonce: string,
): Promise<AstroPrerenderFailure | null> {
  const outputs = asThemeBuildOutputs(input);
  const fail = (code: string, detail: string): AstroPrerenderFailure => ({
    code,
    message: `${code}: ${detail}`,
  });
  const pages = await readRecords(outputs, NATIVE_PRERENDER_PAGES_PATH, nonce);
  const stamps = (await readRecords(
    outputs,
    NATIVE_PRERENDER_STAMPS_PATH,
    nonce,
  )) ?? {
    records: [],
    invalid: 0,
  };
  const refused = (await readRecords(
    outputs,
    NATIVE_PRERENDER_REFUSED_READS_PATH,
    nonce,
  )) ?? { records: [], invalid: 0 };
  if (!pages || !pages.records.some((entry) => entry.done === true)) {
    return fail(
      "NATIVE_PRERENDER_RECORD_INVALID",
      "the build did not record which pages it prerendered.",
    );
  }
  const invalid = pages.invalid + stamps.invalid + refused.invalid;
  if (invalid > 0) {
    return fail(
      "NATIVE_PRERENDER_RECORD_INVALID",
      `${invalid} prerender record(s) are torn or belong to another build.`,
    );
  }
  if (refused.records.length > 0) return refusedReadsFailure(refused.records);
  const failed = stamps.records.filter(
    (stamp) => typeof stamp.failures !== "number" || stamp.failures > 0,
  );
  if (failed.length > 0) {
    return fail(
      "NATIVE_PRERENDER_CONTENT_READ_FAILED",
      `a content read failed while prerendering ${failed
        .slice(0, 10)
        .map((stamp) => String(stamp.path))
        .join(", ")}; the page may hold component defaults.`,
    );
  }
  const prerendered = pages.records
    .filter((entry) => entry.done !== true)
    .map((entry) => String(entry.path));
  const stamped = stamps.records.map((stamp) => String(stamp.path));
  const unstamped = prerendered.filter((path) => !stamped.includes(path));
  if (unstamped.length > 0 || stamped.length !== prerendered.length) {
    return fail(
      "NATIVE_PRERENDER_CONTENT_ORIGIN_MISSING",
      `${prerendered.length} page(s) prerendered, ${stamped.length} stamp(s) recorded${
        unstamped.length
          ? `; no stamp for ${unstamped.slice(0, 10).join(", ")}`
          : ""
      }. The content origin did not reach every prerendered page.`,
    );
  }
  return null;
}

/**
 * Anything of the prerender machinery in an Astro build's output: the
 * wrapper in the deployable server bundle, the prerender bundle directory
 * Astro leaves when prerendering fails, or Morph's records. Paths are the
 * workspace's (`dist/…`).
 */
export function astroArtifactLeaks(
  outputs: ReadonlyMap<string, Uint8Array | string>,
): readonly string[] {
  const leaks: string[] = [];
  for (const [path, content] of outputs) {
    if (!path.startsWith("dist/")) continue;
    if (path.includes("/.prerender/")) {
      leaks.push(`${path} (prerender bundle)`);
      continue;
    }
    if (path.includes(".morph/") || path.includes("prerender-stamped")) {
      leaks.push(`${path} (Morph record)`);
      continue;
    }
    const text =
      typeof content === "string" ? content : new TextDecoder().decode(content);
    if (
      text.includes(ASTRO_PRERENDER_SHIM_MARKER) ||
      text.includes(EXTERNAL_ASSET_PRELOAD_MARKER)
    ) {
      leaks.push(`${path} (prerender wrapper)`);
    }
  }
  return leaks;
}

/**
 * Parses Astro's emitted `virtual:astro:assets/fonts/runtime/font-file-url-resolver`
 * module source for the build's ephemeral font server origin and allowed asset URLs.
 * Self-contained so the build integration embeds this exact function source.
 */
export function parseAstroFontsResolverModule(
  code: string,
): { origin: string | null; urls: string[] } | null {
  if (typeof code !== "string" || !code) return null;
  const addrMatch =
    /const\s+__ASTRO_FONTS_SERVER_ADDRESS__\s*=\s*([^;]+);/.exec(code);
  const urlsMatch = /urls:\s*new\s+Set\(\s*(\[[\s\S]*?\])\s*\)/.exec(code);
  if (!addrMatch || !urlsMatch) return null;
  let parsedAddr: unknown;
  let parsedUrls: unknown;
  try {
    parsedAddr = JSON.parse(addrMatch[1]!.trim());
    parsedUrls = JSON.parse(urlsMatch[1]!.trim());
  } catch {
    return null;
  }
  if (!Array.isArray(parsedUrls)) return null;
  const urls: string[] = [];
  for (const item of parsedUrls) {
    if (typeof item !== "string" || !item) return null;
    urls.push(item);
  }
  let origin: string | null = null;
  if (parsedAddr !== null) {
    if (typeof parsedAddr !== "object" || Array.isArray(parsedAddr)) {
      return null;
    }
    const addr = parsedAddr as {
      address?: unknown;
      family?: unknown;
      port?: unknown;
    };
    if (typeof addr.address !== "string" || !addr.address) return null;
    if (
      addr.family !== "IPv4" &&
      addr.family !== "IPv6" &&
      addr.family !== 4 &&
      addr.family !== 6
    ) {
      return null;
    }
    if (
      typeof addr.port !== "number" ||
      !Number.isInteger(addr.port) ||
      addr.port < 1 ||
      addr.port > 65535
    ) {
      return null;
    }
    const host =
      addr.family === "IPv6" || addr.family === 6
        ? "[" + addr.address + "]"
        : addr.address;
    try {
      origin = new URL("http://" + host + ":" + addr.port).origin;
    } catch {
      return null;
    }
  }
  return { origin, urls };
}

export type PrerenderFontsManifest = Readonly<{
  nonce: string;
  origin: string | null;
  clientOutDir: string;
  fontsDir: string;
  files: Readonly<Record<string, string>>;
}>;

/**
 * Builds the nonce-bound manifest of font files generated by Astro's
 * `astro:fonts` plugin for the current build. Self-contained for embedding.
 */
export function buildPrerenderFontsManifest(input: {
  code: string;
  nonce: string;
  workspaceRoot: string;
  clientOutDir: string;
  base: string;
  buildAssets: string;
  path: Pick<typeof import("node:path"), "resolve" | "relative" | "isAbsolute" | "sep">;
  parseResolver?: typeof parseAstroFontsResolverModule;
}): PrerenderFontsManifest | null {
  const parser = input.parseResolver ?? parseAstroFontsResolverModule;
  const parsed = parser(input.code);
  if (!parsed) return null;
  const normalizeSegments = (raw: string): string[] | null => {
    const cleaned = String(raw || "");
    if (cleaned.includes("\\") || cleaned.includes("\0")) return null;
    const out: string[] = [];
    for (const part of cleaned.split("/")) {
      if (!part) continue;
      if (part === "." || part === "..") return null;
      out.push(part);
    }
    return out;
  };
  const isStrictlyInside = (parentDir: string, candidate: string): boolean => {
    const rel = input.path.relative(parentDir, candidate);
    return (
      rel !== "" &&
      rel.split(input.path.sep)[0] !== ".." &&
      !input.path.isAbsolute(rel)
    );
  };
  const baseSegments = normalizeSegments(input.base);
  const assetsSegments = normalizeSegments(input.buildAssets);
  if (!baseSegments || !assetsSegments || assetsSegments.length === 0) {
    return null;
  }
  const assetsSubdir = [...assetsSegments, "fonts"];
  const basePrefix = "/" + [...baseSegments, ...assetsSubdir].join("/") + "/";
  const workspaceRoot = input.path.resolve(input.workspaceRoot);
  const clientOutDir = input.path.resolve(input.clientOutDir);
  if (!isStrictlyInside(workspaceRoot, clientOutDir)) return null;
  const fontsDir = input.path.resolve(clientOutDir, ...assetsSubdir);
  if (!isStrictlyInside(clientOutDir, fontsDir)) return null;
  const fontFileRe = /^[A-Za-z0-9._-]+\.(?:woff2|woff|ttf|otf|eot)$/i;
  const files: Record<string, string> = {};
  for (const rawUrl of parsed.urls) {
    let urlObj: URL;
    const isAbsolutePath = rawUrl.startsWith("/");
    try {
      urlObj = isAbsolutePath
        ? new URL(rawUrl, "http://astro.invalid")
        : new URL(rawUrl);
    } catch {
      continue;
    }
    if (
      !isAbsolutePath &&
      urlObj.protocol !== "http:" &&
      urlObj.protocol !== "https:"
    ) {
      continue;
    }
    if (
      urlObj.pathname.includes("%") ||
      urlObj.pathname.includes("\\") ||
      urlObj.pathname.includes("\0") ||
      !urlObj.pathname.startsWith(basePrefix)
    ) {
      continue;
    }
    const fileName = urlObj.pathname.slice(basePrefix.length);
    if (!fontFileRe.test(fileName) || fileName.startsWith(".")) continue;
    files[urlObj.pathname + urlObj.search] = fileName;
    if (!isAbsolutePath) {
      files[urlObj.pathname] = fileName;
    }
  }
  return {
    nonce: input.nonce,
    origin: parsed.origin,
    clientOutDir,
    fontsDir,
    files,
  };
}

/**
 * Serves a verified build-generated font file directly from disk during Node
 * prerendering. Returns `null` for every request that is not strictly proven
 * to belong to this build's generated font assets, so `morphPrerenderFetch`
 * fails closed. Self-contained for embedding in the prerender wrapper.
 */
export function tryReadLocalBuildFont(input: {
  request: Request;
  url: URL;
  requestOrigin: string | null;
  workspaceRoot: string;
  manifestFile: string;
  nonce: string;
  fs: Pick<
    typeof import("node:fs"),
    "realpathSync" | "readFileSync" | "statSync"
  >;
  path: Pick<typeof import("node:path"), "join" | "relative" | "isAbsolute" | "sep">;
}): Response | null {
  const { request, url, requestOrigin, workspaceRoot, manifestFile, nonce, fs, path } =
    input;
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const rawPathMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*([^?#]*)/.exec(
    request.url,
  );
  if (!rawPathMatch) return null;
  const rawPath = rawPathMatch[1] ?? "";
  if (
    rawPath.includes("%") ||
    rawPath.includes("\\") ||
    rawPath.includes("..") ||
    rawPath.includes("\0") ||
    url.pathname.includes("%") ||
    url.pathname.includes("\\") ||
    url.pathname.includes("..") ||
    url.pathname.includes("\0")
  ) {
    return null;
  }
  const isStrictlyInside = (parentDir: string, candidate: string): boolean => {
    const rel = path.relative(parentDir, candidate);
    return (
      rel !== "" &&
      rel.split(path.sep)[0] !== ".." &&
      !path.isAbsolute(rel)
    );
  };
  let rootReal: string;
  let manifestReal: string;
  let manifest: PrerenderFontsManifest;
  try {
    rootReal = fs.realpathSync(workspaceRoot);
    manifestReal = fs.realpathSync(path.join(rootReal, manifestFile));
    if (!isStrictlyInside(rootReal, manifestReal)) return null;
    manifest = JSON.parse(fs.readFileSync(manifestReal, "utf8")) as PrerenderFontsManifest;
  } catch {
    return null;
  }
  if (
    !manifest ||
    typeof manifest !== "object" ||
    manifest.nonce !== nonce ||
    typeof manifest.clientOutDir !== "string" ||
    typeof manifest.fontsDir !== "string" ||
    !manifest.files ||
    typeof manifest.files !== "object" ||
    Array.isArray(manifest.files)
  ) {
    return null;
  }
  if (typeof manifest.origin === "string") {
    if (url.origin !== manifest.origin) return null;
  } else if (manifest.origin === null) {
    if (typeof requestOrigin !== "string" || url.origin !== requestOrigin) {
      return null;
    }
  } else {
    return null;
  }
  const key = url.pathname + url.search;
  if (!Object.hasOwn(manifest.files, key)) return null;
  const fileName = manifest.files[key];
  const fontFileRe = /^[A-Za-z0-9._-]+\.(woff2|woff|ttf|otf|eot)$/i;
  if (
    typeof fileName !== "string" ||
    fileName.startsWith(".") ||
    !fontFileRe.test(fileName)
  ) {
    return null;
  }
  const extMatch = fontFileRe.exec(fileName);
  const ext = extMatch ? extMatch[1]!.toLowerCase() : "";
  const mimeByExt: Record<string, string> = {
    woff2: "font/woff2",
    woff: "font/woff",
    ttf: "font/ttf",
    otf: "font/otf",
    eot: "font/eot",
  };
  const contentType = Object.hasOwn(mimeByExt, ext) ? mimeByExt[ext]! : null;
  if (!contentType) return null;
  let fileReal: string;
  let bytes: Uint8Array;
  try {
    const clientReal = fs.realpathSync(manifest.clientOutDir);
    const fontsReal = fs.realpathSync(manifest.fontsDir);
    if (!isStrictlyInside(rootReal, clientReal)) return null;
    if (!isStrictlyInside(clientReal, fontsReal)) return null;
    fileReal = fs.realpathSync(path.join(fontsReal, fileName));
    if (!isStrictlyInside(fontsReal, fileReal)) return null;
    if (!fs.statSync(fileReal).isFile()) return null;
    bytes = fs.readFileSync(fileReal);
  } catch {
    return null;
  }
  const body = request.method === "HEAD" ? null : new Uint8Array(bytes);
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": contentType,
      "content-length": String(bytes.byteLength),
      "cache-control": "no-store",
    },
  });
}

// Moved to a pure, client-safe module so Core's route checks read the same
// routes the build does; re-exported here so the build's imports stay.
export { astroRouteRegistry } from "../compiler/astro-route-registry";
