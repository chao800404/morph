import {
  THEME_MORPH_SDK_ASTRO_MIDDLEWARE,
  themeMorphSdkAliasesSource,
  themeMorphSdkAstroMiddlewareFile,
  themeMorphSdkFiles,
} from "../compiler/theme-morph-sdk";
import { svgIsolationVitePluginSource } from "../theme-svg-isolation";
import { GENERATED_PREVIEW_BRIDGE_SOURCES } from "../compiler/preview-bridge-sources.generated";
import {
  THEME_PREVIEW_BRIDGE_PATH,
  themePreviewBridgeEntrySource,
} from "../compiler/theme-preview-bridge-entry";
import {
  THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH,
  THEME_PREVIEW_CONTENT_MODULE_PATH,
  THEME_PREVIEW_CONTENT_SNAPSHOT_MODULE_PATH,
  themePreviewContentDataSource,
  themePreviewContentModuleSource,
  themePreviewContentPluginSource,
  themePreviewContentSnapshotModuleSource,
} from "../compiler/theme-preview-content";
import {
  THEME_PREVIEW_SERVER_HMR_PATH,
  previewHttpHmrPluginSource,
  themePreviewFsAllowRoots,
  themePreviewServerSourcePluginSource,
} from "../compiler/theme-preview-dev-server";
import {
  THEME_PREVIEW_START_CLIENT_PATH,
  THEME_PREVIEW_START_WORKER_PATH,
  themePreviewStartWorkerSource,
} from "../compiler/theme-preview-start-runtime";
import {
  isBinaryWorkspaceFile,
  themeWorkspaceFingerprint,
  type PlanThemeWorkspaceInput,
  type PrepareThemeWorkspaceResult,
  type ThemeWorkspacePlanFile,
} from "../compiler/theme-sandbox-workspace";
import { ASTRO_PRERENDER_ENTRY } from "./astro-native-prerender";
import {
  COLLECTIONS_SCHEMA_FILE,
  astroCollectionLoaders,
  astroCollectionSchemasSource,
  collectionsSchemaFileContent,
} from "../collections/astro-collection-loaders";
import { COLLECTIONS_DECLARATION_PATH } from "../collections/collection-declaration";
import {
  nativeLocalSettingsFileKind,
  nativeProjectFileWarnings,
} from "./cloudflare-native-build";
import { astroWranglerSiteBindings, nativeAstroAllowedPackages } from "./astro-native-build";
import {
  configDeclaresOptions,
  configDeclaresViteProxy,
} from "./config-source";
import { astroCloudflareSetup } from "./theme-toolchains";
import {
  ASTRO_CLOUDFLARE_CONFIG_PATH,
  selectThemeToolchain,
} from "./theme-toolchain-selection";
import {
  PREVIEW_NAVIGATION_GLOBAL,
  THEME_FRAMEWORK_PREVIEW_NAVIGATION,
} from "./theme-preview-navigation";
import {
  astroPreviewLocatePluginSource,
  astroPreviewMarkerNonce,
} from "./astro-preview-locate";
import {
  isIgnoredThemeProjectFile,
  isMorphWorkspaceStatePath,
} from "../compiler/theme-workspace-path";
import {
  ASTRO_HIDE_PREVIEW_PLAN_PATH,
  astroHidePreviewPlanFrom,
  astroHidePreviewPlanText,
} from "./astro-hide-plan";
import { ATOMIC_WRITE_TEMP_PATTERN } from "../compiler/atomic-write-temp";
import { themeNpmrcUse } from "../compiler/theme-dependency-install";
import {
  astroRouteManifestHookSource,
  astroRouteManifestWorkspaceFiles,
} from "./route-manifest-container";
import { buildPreviewWorkerConfig, previewD1MigrationsTarget } from "../site-bindings/site-binding-preview";
import { normalizeSiteMigrationsDir } from "../site-bindings/site-d1-migration-files";
import type { SiteBindingDeclaration } from "../site-bindings/site-binding-types";
import { siteD1MigrationsVitePluginSource } from "../site-bindings/site-binding-live-preview";

/**
 * The workspace an Astro Live Preview runs in (docs/astro-theme-plan.md 2.4,
 * 2.5; A6).
 *
 * `astro dev` serves the project with its own `astro.config.*`, imported
 * unchanged by a wrapper Morph writes beside it, which only:
 *
 * - replaces the adapter with Morph's own `cloudflare(...)` call: no debugger
 *   port, no persisted Miniflare state, no remote bindings (section 7). A
 *   build runs the author's adapter as written; this is the preview only;
 * - turns the dev toolbar off;
 * - adds Morph's integration: the same Vite plugins every Live Preview has
 *   (HTTP HMR relay, server-source boundary, SVG isolation, draft content),
 *   an import guard judged on where an import resolves, and the dev server's
 *   filesystem, watch and HMR settings.
 *
 * The request path is the Start Live Preview's (2.5, R3): a preview Wrangler
 * config whose `main` is Morph's preview Worker entry wrapping Astro's own
 * server entry, given to the Cloudflare plugin through
 * `CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH`. That one entry adds the content
 * origin header, refuses internal outbound requests and puts the editor's
 * scripts first in `<head>`.
 *
 * No file-language pass runs yet: `.astro` source gets no editor identity
 * until L1.5 (A6) and L2 (A7).
 *
 * On the Astro 7.5 toolchain (`@astrojs/cloudflare` 15, `astroCloudflareSetup`)
 * the Cloudflare plugin reads no Wrangler config and no config path from the
 * environment: its only config is the project's `cloudflare.config.ts`, which
 * the preview leaves as written. The request path is kept another way. The
 * adapter's Worker entry is `@astrojs/cloudflare/entrypoints/server`; Morph's
 * integration resolves that specifier, for every importer but Morph's own
 * preview Worker entry and installed packages, to the preview Worker entry,
 * which wraps Astro's server entry exactly as above. No preview Wrangler
 * config is written. A project that still has a Wrangler file and no
 * `cloudflare.config.ts` is refused with the adapter's own remedy, as its
 * build is (astro-native-build.ts).
 *
 * A site's own bindings (D1, KV, R2, `send_email`, rate limit) are the
 * adapter's: its Cloudflare plugin gives each a local Miniflare stand-in from
 * `cloudflare.config.ts`, kept local and in memory by the preview's adapter
 * call, and no secret has a value. Adapter 14 uses local Wrangler stand-ins. Morph adds what the
 * plugin does not do, the site's D1 migrations at start
 * (site-binding-live-preview.ts).
 */

/** The wrapper config `astro dev` is started with. */
export const ASTRO_PREVIEW_CONFIG_PATH = ".morph/astro.preview.config.mjs";
/** Morph's integration the wrapper adds. */
export const ASTRO_PREVIEW_INTEGRATION_PATH =
  ".morph/astro-preview-integration.mjs";
/** The preview's Wrangler config; its `main` is the preview Worker entry. */
export const ASTRO_PREVIEW_WRANGLER_PATH = ".morph/wrangler.preview.json";

const ASTRO_CONFIG = /^astro\.config\.(mjs|js|ts|mts)$/;

/**
 * Adapter options a Theme may pass that the preview's own adapter call does
 * not carry over (2.4). Named so the preview says which; carrying them over
 * from a static object literal is later work.
 */
const ADAPTER_OPTIONS_NOT_CARRIED = [
  "imageService",
  "sessionKVBindingName",
  "imagesBindingName",
  "prerenderEnvironment",
] as const;

/** How the dev server of an Astro Live Preview is started. */
export const ASTRO_PREVIEW_DEV_SERVER = {
  kind: "astro-dev",
  configPath: ASTRO_PREVIEW_CONFIG_PATH,
  viteCacheDirectory: ".vite",
  env: {
    // Workspace-relative: the dev server runs in the workspace root.
    CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH: ASTRO_PREVIEW_WRANGLER_PATH,
    ASTRO_TELEMETRY_DISABLED: "1",
  },
} as const;

/** Source of the client module every Astro Live Preview page loads. */
export function astroPreviewClientSource(locateNonce: string | null = null): string {
  return `import { documentPreviewRuntimeChannel } from "/src/morph/preview/preview-runtime.ts";
${
    locateNonce
      ? `
// L1.5a (docs/astro-theme-plan.md 3.6.2.2): elements are selected by
// their source location, and boundary markers carry this preview's nonce.
globalThis.__morphPreviewSourceSelection = { nonce: ${JSON.stringify(locateNonce)} };
`
      : ""
  }
// Read first, before anything can navigate away from the query the editor's
// channel is carried in.
documentPreviewRuntimeChannel();

// An Astro page is server-rendered HTML with islands; nothing hydrates the
// document as a whole, so the bridge loads once the document is parsed. No
// router is handed to it: an Astro page navigates as a document, and the
// bridge is told so before it loads (theme-preview-navigation.ts).
globalThis.${PREVIEW_NAVIGATION_GLOBAL} = ${JSON.stringify(THEME_FRAMEWORK_PREVIEW_NAVIGATION.astro)};

// Astro's <ClientRouter /> would swap the next page into this document, whose
// own navigation entry (the content snapshot the editor is told it shows)
// still names the page it was loaded as. So that every page is its own
// document, links and forms are given Astro's own opt-out before its
// listeners read them, and navigate() is handed back to the browser. A
// navigate() that carries form fields is left to Astro: the browser would
// load the page without them.
const loadAsDocument = (element) => element?.setAttribute?.("data-astro-reload", "");
document.addEventListener(
  "click",
  (event) => loadAsDocument(event.composedPath()[0]?.closest?.("a, area")),
  { capture: true },
);
document.addEventListener("submit", (event) => loadAsDocument(event.target), { capture: true });
document.addEventListener("astro:before-preparation", (event) => {
  if (!event.formData) event.preventDefault();
});
if (document.readyState === "loading") {
  await new Promise((resolve) =>
    document.addEventListener("DOMContentLoaded", resolve, { once: true }),
  );
}
await import("/${THEME_PREVIEW_CONTENT_MODULE_PATH}");
await import("/${THEME_PREVIEW_BRIDGE_PATH}");
`;
}

function wrapperConfigSource(themeConfigPath: string, supplied: boolean): string {
  return `// Written by Morph for this Live Preview (astro-preview-workspace.ts). The
// project's own config is imported unchanged; Morph replaces the adapter with
// the preview's own and adds its integration, last. A build does neither.
import { fileURLToPath } from "node:url";
import cloudflare from "@astrojs/cloudflare";
import themeConfig from ${JSON.stringify(`../${themeConfigPath}`)};
// Astro closes the Vite config runner before setup and route hooks import
// their modules. Keep those hooks on Node's loader, as in the build.
import { createRequire } from "node:module";
const { morphAstroPreview } = createRequire(import.meta.url)(${JSON.stringify(`./${ASTRO_PREVIEW_INTEGRATION_PATH.split("/").pop()}`)});

const own = (await themeConfig) ?? {};

export default {
  ...own,
  root: fileURLToPath(new URL("..", import.meta.url)),
  adapter: ${supplied} && own.adapter === undefined && (own.output ?? "static") === "static"
    ? cloudflare({ inspectorPort: false, persistState: false, remoteBindings: false, imageService: "passthrough" })
    : cloudflare({ inspectorPort: false, persistState: false, remoteBindings: false }),
  devToolbar: { enabled: false },
  integrations: [...(own.integrations ?? []), morphAstroPreview()],
};
`;
}

/**
 * The import guard of an Astro Live Preview: the build's rule (an import
 * resolves inside the workspace or inside an approved package), with the one
 * thing only a dev server does. A dependency Vite pre-bundled resolves into
 * the dependency cache (`depsCacheDir`, in the workspace), which names no
 * package, so it is judged by the package the Theme asked for.
 *
 * Judged by where the path is, never by reading it: Vite names a
 * dependency's file in the cache as soon as it discovers the dependency,
 * before its optimizer has written the directory, so the file may not exist
 * yet when its import is resolved.
 */
function previewImportGuardSource(): string {
  return `{
    name: "morph:astro-preview-import-guard",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!importer || typeof source !== "string") return null;
      if (/^(\\0|virtual:|cloudflare:|node:|astro:)/.test(source)) return null;
      const from = importer.replace(/\\\\/g, "/");
      if (from.startsWith("\\0") || from.includes("/node_modules/")) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved || resolved.external) return resolved ?? null;
      const id = resolved.id.split("?")[0].replace(/\\\\/g, "/");
      if (id.startsWith("\\0") || !path.isAbsolute(id)) return resolved;
      if (insideDepsCache(id)) {
        const bare = source.split("?")[0];
        if (bare.startsWith(".") || bare.startsWith("/") || path.isAbsolute(bare)) {
          // One pre-bundled chunk importing another.
          if (insideDepsCache(from.split("?")[0])) return resolved;
          throw new Error('UNAPPROVED_DEPENDENCY_PATH: Theme imports "' + source + '" by path from the dev server\\'s dependency cache.');
        }
        const segments = bare.split("/");
        const name = segments[0].startsWith("@") ? segments[0] + "/" + segments[1] : segments[0];
        if (!approved(name, from)) {
          throw new Error('UNAPPROVED_DEPENDENCY: Theme imports "' + source + '" from package "' + name + '", which is not an approved dependency.');
        }
        return resolved;
      }
      const packages = id.lastIndexOf("/node_modules/");
      if (packages >= 0) {
        const parts = id.slice(packages + "/node_modules/".length).split("/");
        const name = parts[0].startsWith("@") ? parts[0] + "/" + parts[1] : parts[0];
        if (!approved(name, from)) {
          throw new Error('UNAPPROVED_DEPENDENCY: Theme imports "' + source + '" from package "' + name + '", which is not an approved dependency.');
        }
        return resolved;
      }
      const relative = path.relative(workspaceRoot, fs.realpathSync(id));
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error('WORKSPACE_PATH_ESCAPE: Import "' + source + '" resolves outside the Theme.');
      }
      return resolved;
    },
  }`;
}

/**
 * `@astrojs/cloudflare` 15 only: the adapter's Worker entry, asked for by
 * the Cloudflare plugin (no importer), by a virtual module or by a Theme's own
 * Worker entry, is Morph's preview Worker entry. That entry's own import of
 * the same specifier, and an installed package's, resolve as written.
 */
function previewWorkerEntryPluginSource(): string {
  return `{
    name: "morph:astro-preview-worker-entry",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (source !== ${JSON.stringify(ASTRO_PRERENDER_ENTRY)}) return null;
      const from = (importer ?? "").split("?")[0].replace(/\\\\/g, "/");
      if (from === previewWorkerEntry || from.includes("/node_modules/")) return null;
      return this.resolve(previewWorkerEntry, undefined, { ...options, skipSelf: true });
    },
  }`;
}

function integrationSource(options: {
  allowedPackages: readonly string[];
  /** Importable by Morph's preview Worker entry alone. */
  platformPackages: readonly string[];
  fsAllow: readonly string[];
  locateNonce: string | null;
  /** Whether the preview Worker entry is supplied by resolution (adapter 15). */
  resolvesWorkerEntry: boolean;
  /** Whether the site's D1 migrations are served to the Worker. */
  siteD1Migrations: boolean;
  fixedD1?: { binding: string; directory: string };
}): string {
  return `// Written by Morph for this Live Preview (astro-preview-workspace.ts).
${
  options.locateNonce
    ? `import crypto from "node:crypto";
`
    : ""
}import fs from "node:fs";
${
  options.locateNonce
    ? `import { createRequire } from "node:module";
`
    : ""
}import path from "node:path";
import { fileURLToPath } from "node:url";

const workspaceRoot = fs.realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const allowedPackages = new Set(${JSON.stringify([...new Set(options.allowedPackages)].sort())});
// What the install plan added to the Theme's packages (the toolchain's
// adapter, where the lockfile installs none). Morph's own Worker entry
// imports it; the Theme did not install it and may not.
const platformPackages = new Set(${JSON.stringify([...new Set(options.platformPackages)].sort())});
const platformEntry = path.join(workspaceRoot, ${JSON.stringify(THEME_PREVIEW_START_WORKER_PATH)}).replace(/\\\\/g, "/");
// The workspace's node_modules is a link to the shared, pinned toolchain;
// Vite's default cache under it would be shared by every preview, and written
// into the toolchain itself.
const depsCacheDir = path.join(workspaceRoot, ".vite");
// Path segments, not a string prefix: \`.vite-other/\` and \`.vite/../\` are
// not the cache.
const insideDepsCache = (file) => {
  const relative = path.relative(depsCacheDir, file);
  return relative !== "" && relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
};
// A supplied package's own code, which imports its own subpaths (the
// adapter's image service, 2026-12-17 trial 3): its installed directory, or
// its pre-bundle in the cache, named as Vite's optimizer names a dependency
// (\`/\` as \`_\`, \`.\` as \`__\`). A shared \`chunk-*\` names no package and
// is not one; a Theme file is never one.
const platformChunkNames = [...platformPackages].map((name) =>
  name.replace(/[/:]/g, "_").replace(/\\./g, "__"),
);
const insidePlatformPackage = (importer) => {
  const file = importer.split("?")[0];
  for (const name of platformPackages) {
    if (file.includes("/node_modules/" + name + "/")) return true;
  }
  if (!insideDepsCache(file)) return false;
  const base = path.basename(file);
  return platformChunkNames.some(
    (chunk) => base === chunk + ".js" || base.startsWith(chunk + "_"),
  );
};
const approved = (name, importer) =>
  allowedPackages.has(name) ||
  (platformPackages.has(name) &&
    (importer.split("?")[0] === platformEntry || insidePlatformPackage(importer)));

const importGuard = ${previewImportGuardSource()};
${
  options.resolvesWorkerEntry
    ? `const previewWorkerEntry = path.join(workspaceRoot, ${JSON.stringify(THEME_PREVIEW_START_WORKER_PATH)}).replace(/\\\\/g, "/");
const previewWorkerEntryPlugin = ${previewWorkerEntryPluginSource()};
`
    : ""
}${
  options.siteD1Migrations
    ? `// The site's D1 migrations, for the preview Worker entry to apply to the
// dev server's own local database (site-binding-live-preview.ts).
const siteD1MigrationsPlugin = ${siteD1MigrationsVitePluginSource("workspaceRoot", options.fixedD1)};
`
    : ""
}const previewServerSourcePlugin = ${themePreviewServerSourcePluginSource()};
const previewSvgIsolationPlugin = ${svgIsolationVitePluginSource()};
const previewContentPlugin = ${themePreviewContentPluginSource()};
const previewHttpHmrPlugin = ${previewHttpHmrPluginSource()};
// The platform's copy of the Morph SDK (.morph/sdk/), by its exact names.
const morphSdkAliases = ${themeMorphSdkAliasesSource("workspaceRoot")};

// Collections (collections v1 design, "Live Preview"): the content config's
// morphLoader reads the draft entries from this preview's own content
// endpoint. A loader runs in this process with no request and no dev server
// address, so the same endpoint (previewContentPlugin, the draft snapshot
// file) is also served on a loopback port for it, and handed over as
// @morph/sdk/astro's MORPH_COLLECTIONS_SOURCE.
const COLLECTIONS_SOURCE = Symbol.for("morph.sdk.collectionsSource");
const collectionsDataPath = path.join(workspaceRoot, ${JSON.stringify(THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH)});
// Each declared collection's schema for its loader, from the field types Morph
// wrote for this preview (astro-collection-loaders.ts).
${astroCollectionSchemasSource("workspaceRoot", { keepUndeclared: true })}

async function startCollectionsSource() {
  // One for the life of the process: a dev server restart runs the setup
  // again, and the source it finds is still this preview's.
  if (globalThis[COLLECTIONS_SOURCE]) return;
  const http = await import("node:http");
  let handler = null;
  previewContentPlugin.configureServer({
    config: { root: workspaceRoot },
    middlewares: { use: (next) => { handler = next; } },
  });
  const server = http.createServer((req, res) => {
    handler(req, res, () => {
      res.statusCode = 404;
      res.end("Not found");
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  // Never holds the process open.
  server.unref();
  let schemas = await collectionSchemas();
  let declared = 0;
  let settled = 0;
  // Fixed for the life of the process: Theme code, which runs in it, cannot
  // put another source (or origin) in its place.
  Object.defineProperty(globalThis, COLLECTIONS_SOURCE, {
    value: Object.freeze({
      origin: "http://127.0.0.1:" + server.address().port,
      schema: (name) => (Object.hasOwn(schemas, name) ? schemas[name] : undefined),
      declared: () => { declared += 1; },
      loaded: () => { settled += 1; },
      failed: () => { settled += 1; },
      // For this integration: the schema file follows the workspace
      // declaration, and a refresh is told from one that did nothing.
      refreshSchemas: async () => { schemas = await collectionSchemas(); },
      counts: () => ({ declared, settled }),
    }),
    writable: false,
    configurable: false,
    enumerable: false,
  });
}

// Runs the Morph loaders again when the draft snapshot file changes: a
// content sync wrote other entries. Polled, as the dev server's own watch is:
// a container's writes are not filesystem events.
//
// Astro's refreshContent does nothing, and says nothing, while the content
// config is being loaded again, which the same content sync causes (it
// writes a module under src/ too). So a refresh is repeated until a Morph
// loader has run, for a few seconds at most; a later sync starts it again.
function watchCollections(refreshContent, server) {
  if (typeof refreshContent !== "function") return;
  let running = false;
  let again = false;
  const refresh = async () => {
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        const source = globalThis[COLLECTIONS_SOURCE];
        if (!source || source.counts().declared === 0) continue;
        await source.refreshSchemas();
        const before = source.counts().settled;
        for (let attempt = 0; attempt < 40 && source.counts().settled === before; attempt += 1) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250));
          await refreshContent({ loaders: ["morph-loader"] });
        }
      } while (again);
    } catch (error) {
      server.config.logger.error("Morph collections could not be read again: " + ((error && error.message) || error));
    } finally {
      running = false;
    }
  };
  fs.watchFile(collectionsDataPath, { interval: 250, persistent: false }, (current, previous) => {
    if (current.mtimeMs !== previous.mtimeMs || current.size !== previous.size) void refresh();
  });
}

${
  options.locateNonce
    ? `// The locate plugin maps its edits with magic-string as the astro package
// itself resolves it: Astro's own dependency, pinned by the toolchain, no path
// assumed. Loaded by the plugin when the dev server starts; a failure stops
// the preview (ASTRO_PREVIEW_LOCATE_NO_SOURCE_MAP).
const loadMagicString = () => {
  const fromWorkspace = createRequire(path.join(workspaceRoot, "package.json"));
  const fromAstro = createRequire(fromWorkspace.resolve("astro/package.json"));
  const loaded = fromAstro("magic-string");
  return loaded.default ?? loaded.MagicString ?? loaded;
};
const previewLocatePlugin = ${astroPreviewLocatePluginSource(options.locateNonce)};
`
    : ""
}
// Astro reads its virtual CSS and script modules by their component's
// absolute filename. Outside the root, Astro expects Vite's /@fs prefix.
// Match only the actual installed Astro components, never a Theme path.
const installedComponentPlugin = {
  name: "morph:astro-installed-component",
  enforce: "pre",
  resolveId(source, importer) {
    if (!source.includes("/node_modules/astro/components/")) return null;
    const id = source.startsWith("/@fs/") ? source.slice(4) : source;
    const [file, query] = id.split("?");
    if (!file.endsWith(".astro") || !query || !file.startsWith("/") || file.startsWith(workspaceRoot + "/")) return null;
    const params = new URLSearchParams(query);
    if (!params.has("astro") || !["style", "script"].includes(params.get("type"))) return null;
    const from = importer?.split("?")[0];
    if (from !== file && from !== path.join(workspaceRoot, "index.html")) return null;
    const dir = path.join(workspaceRoot, "node_modules/astro/components");
    if (!fs.existsSync(dir) || path.dirname(file) !== fs.realpathSync(dir)) return null;
    if (!/^[A-Za-z0-9_-]+[.]astro$/.test(path.basename(file))) return null;
    return "/@fs" + id;
  },
};
// The module behind astro:i18n, which @astrojs/cloudflare leaves out of the
// server modules it bundles before the first request. Found only when a page
// imports it, it makes Vite start its server modules again, and that page's
// first request answers 500.
const i18nPrebundlePlugin = {
  name: "morph:astro-i18n-prebundle",
  configEnvironment(name) {
    if (name !== "ssr" && name !== "prerender") return;
    return { optimizeDeps: { include: ["astro/virtual-modules/i18n.js"] } };
  },
};
export function morphAstroPreview() {
  return {
    name: "morph:astro-preview",
    hooks: {
      "astro:config:setup": async ({ updateConfig, addMiddleware, command }) => {
        // Before Astro's content sync, which runs the content loaders.
        if (command === "dev") await startCollectionsSource();
        // Each render runs as its own request's, so @morph/sdk/astro reads
        // the draft source this preview names; before the author's own.
        addMiddleware({ order: "pre", entrypoint: path.join(workspaceRoot, ${JSON.stringify(THEME_MORPH_SDK_ASTRO_MIDDLEWARE)}) });
        updateConfig({
          vite: {
            resolve: { alias: morphSdkAliases },
            cacheDir: depsCacheDir,
            plugins: [${options.locateNonce ? "\n              previewLocatePlugin," : ""}
              previewServerSourcePlugin,
              previewSvgIsolationPlugin,
              previewContentPlugin,
              previewHttpHmrPlugin,
              installedComponentPlugin,
              i18nPrebundlePlugin,${options.resolvesWorkerEntry ? "\n              previewWorkerEntryPlugin," : ""}${options.siteD1Migrations ? "\n              siteD1MigrationsPlugin," : ""}
              importGuard,
            ],
            server: {
              // The port the transport exposes, or none: never another one
              // the exposed address does not point at.
              strictPort: true,
              // Only the workspace and the pinned toolchain are readable over
              // HTTP.
              fs: { strict: true, allow: ${JSON.stringify(options.fsAllow)} },
              // A container's writes arrive through the Sandbox API, not as
              // filesystem events; the local transport overrides this.
              // Polling sees a save's temporary file too: ignored, as none of
              // the Theme's (ATOMIC_WRITE_TEMP_PATTERN).
              watch: { usePolling: true, interval: 100, ignored: [${ATOMIC_WRITE_TEMP_PATTERN}] },
              hmr: { path: ${JSON.stringify(THEME_PREVIEW_SERVER_HMR_PATH)} },
            },
          },
        });
      },
      "astro:server:setup": ({ refreshContent, server }) => {
        watchCollections(refreshContent, server);
      },
      // Runs again on every change under src/ while astro dev serves.
      ${astroRouteManifestHookSource("workspaceRoot")},
    },
  };
}
`;
}

/** Only local resources. No customer ids or secret values. */
function previewWranglerSource(previewId: string, site: SiteBindingDeclaration | null): string {
  return `${JSON.stringify(
    {
      ...(site ? buildPreviewWorkerConfig({}, site) : {}),
      name: `morph-preview-${previewId}`
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "-")
        .slice(0, 63),
      main: `../${THEME_PREVIEW_START_WORKER_PATH}`,
      compatibility_date: "2026-09-01",
      compatibility_flags: ["nodejs_compat"],
    },
    null,
    2,
  )}\n`;
}

export function planAstroPreviewWorkspace(
  input: PlanThemeWorkspaceInput,
): PrepareThemeWorkspaceResult {
  const refuse = (
    stage: string,
    errorMessage: string,
  ): PrepareThemeWorkspaceResult => ({
    ok: false,
    stage,
    errorMessage,
    errors: [{ severity: "error", message: errorMessage }],
  });
  if (input.mode !== "preview-server") {
    return refuse(
      "preview-framework",
      "THEME_FRAMEWORK_UNAVAILABLE: An Astro project is built natively; there is no platform build to lay out.",
    );
  }
  const configs = input.files.filter((file) => ASTRO_CONFIG.test(file.path));
  if (configs.length !== 1) {
    return refuse(
      "preview-framework",
      configs.length === 0
        ? "NATIVE_ASTRO_CONFIG: The project has no astro.config.mjs."
        : `NATIVE_ASTRO_CONFIG: The project has more than one Astro config (${configs.map((file) => file.path).join(", ")}).`,
    );
  }
  const themeConfig = configs[0]!;
  // The toolchain the Theme's own files choose, as its build records it
  // (theme-toolchain-selection.ts), and the Cloudflare setup of its adapter.
  const toolchain = selectThemeToolchain("astro", input.files);
  const setup = astroCloudflareSetup(toolchain);
  const authoredPaths = new Set(input.files.map((file) => file.path));
  const adapterVersion = toolchain.directDependencies["@astrojs/cloudflare"] ?? "";
  if (
    setup === "cloudflare-config" &&
    !authoredPaths.has(ASTRO_CLOUDFLARE_CONFIG_PATH)
  ) {
    const wranglerFile = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"].find(
      (path) => authoredPaths.has(path),
    );
    if (wranglerFile) {
      // The adapter refuses to start on such a project; said here, with its
      // remedy, before a dev server is launched.
      return refuse(
        "preview-framework",
        `NATIVE_CLOUDFLARE_CONFIG: The project has ${wranglerFile} but no ${ASTRO_CLOUDFLARE_CONFIG_PATH}, and it runs on Astro ${toolchain.directDependencies.astro ?? ""} with @astrojs/cloudflare ${adapterVersion}, which no longer reads Wrangler configuration files. Run \`cf migrate --bundler vite\` to write ${ASTRO_CLOUDFLARE_CONFIG_PATH}, then remove ${wranglerFile}; or remove ${wranglerFile} to use the adapter's defaults.`,
      );
    }
  }
  const previewWarnings: Array<{ path: string; message: string }> = [];
  if (setup === "wrangler" && authoredPaths.has(ASTRO_CLOUDFLARE_CONFIG_PATH)) {
    previewWarnings.push({
      path: ASTRO_CLOUDFLARE_CONFIG_PATH,
      message: `${ASTRO_CLOUDFLARE_CONFIG_PATH} is not read: this Theme runs on @astrojs/cloudflare ${adapterVersion}, which reads wrangler.jsonc. A build refuses a project that has it; move the project to Astro 7.5 with @astrojs/cloudflare 15, or remove the file.`,
    });
  }
  const configText = isBinaryWorkspaceFile(themeConfig)
    ? ""
    : themeConfig.content;
  const dropped = configDeclaresOptions(
    configText,
    ADAPTER_OPTIONS_NOT_CARRIED,
  );
  if (dropped.length > 0) {
    previewWarnings.push({
      path: themeConfig.path,
      message: `The Live Preview runs the Cloudflare adapter with its own settings, so ${dropped.join(", ")} from this config do not apply in the preview. A build uses them as written.`,
    });
  }
  const proxies = configDeclaresViteProxy(configText);
  if (proxies.length > 0) {
    previewWarnings.push({
      path: themeConfig.path,
      message: `The Theme declares ${proxies.join(" and ")}. Live Preview refuses outbound requests and the published site does not run Vite's proxy; these settings cannot be used here.`,
    });
  }
  for (const warning of nativeProjectFileWarnings(
    input.files.map((file) => file.path),
    // The preview runs on the set a build installed, with these settings.
    themeNpmrcUse(
      input.files.flatMap((file) =>
        "content" in file && typeof file.content === "string"
          ? [{ path: file.path, content: file.content }]
          : [],
      ),
    ),
  )) {
    previewWarnings.push({
      path: warning.path ?? themeConfig.path,
      message: warning.message,
    });
  }

  // Real `.env*`, `.dev.vars*` and package-manager configs are left out, as a
  // build refuses them: the dev server would load them and Vite would inline
  // `VITE_*` values into the page. The notice names the path, never content.
  for (const file of input.files) {
    const kind = nativeLocalSettingsFileKind(file.path);
    if (kind === null) continue;
    previewWarnings.push({
      path: file.path,
      message:
        kind === "variables"
          ? `${file.path} is a local variables file. Morph leaves it out of the Live Preview; secrets and variables reach a Theme only from Morph. A build refuses a project that has it.`
          : `${file.path} is a package manager configuration. Morph leaves it out of the Live Preview and installs Theme packages with its own settings. A build refuses a project that has it.`,
    });
  }

  // The content config's use of morphLoader, in the one form Morph can prove,
  // as a build requires it (astro-collection-loaders.ts): a preview that ran
  // another form would show data a build then refuses.
  const collectionLoaders = astroCollectionLoaders(
    input.files.filter(
      (file): file is Extract<typeof file, { content: string }> =>
        !isBinaryWorkspaceFile(file),
    ),
  );
  if (!collectionLoaders.ok) {
    return refuse("preview-workspace", collectionLoaders.message);
  }
  const collectionsDeclaration = input.files.find(
    (file) => file.path === COLLECTIONS_DECLARATION_PATH,
  );

  const workspaceRoot = "/workspace";
  const hostWorkspaceRoot = input.hostWorkspaceRoot ?? workspaceRoot;
  // Source locations and boundary candidates (L1.5a): hints for the editor,
  // never a write target. This preview's own nonce tells its markers apart.
  const locateNonce = astroPreviewMarkerNonce(input.buildId);
  const toolchainRoot = input.toolchainRoot ?? toolchain.root;
  const at = (relative: string) => `${workspaceRoot}/${relative}`;

  // `.morph/records/` and `.morph/vite-cache/` are Morph's in every
  // workspace: a Theme's own file there is left out, as a Start plan
  // leaves it out.
  const workspaceFiles: ThemeWorkspacePlanFile[] = input.files
    .filter(
      (file) =>
        !isMorphWorkspaceStatePath(file.path) &&
        !isIgnoredThemeProjectFile(file.path) &&
        nativeLocalSettingsFileKind(file.path) === null,
    )
    .map((file) =>
      isBinaryWorkspaceFile(file)
        ? { path: at(file.path), binary: file.binary }
        : { path: at(file.path), content: file.content },
    );
  let site: SiteBindingDeclaration | null = null;
  try {
    if (setup === "wrangler") site = astroWranglerSiteBindings(input.files);
  } catch (error) {
    return refuse("preview-workspace", error instanceof Error ? error.message : String(error));
  }
  const target = site ? previewD1MigrationsTarget(site) : null;
  const directory = target && normalizeSiteMigrationsDir(target.sourceDir);
  const fixedD1 = target && directory ? { binding: target.binding, directory } : undefined;
  const siteD1Migrations = setup === "cloudflare-config" || !!fixedD1;
  const generated: Array<{ path: string; content: string }> = [
    {
      path: ASTRO_PREVIEW_CONFIG_PATH,
      content: wrapperConfigSource(themeConfig.path, input.platformPackages?.includes("@astrojs/cloudflare") === true),
    },
    {
      path: ASTRO_PREVIEW_INTEGRATION_PATH,
      content: integrationSource({
        allowedPackages:
          input.allowedPackages ?? nativeAstroAllowedPackages([], toolchain),
        platformPackages: input.platformPackages ?? [],
        fsAllow: themePreviewFsAllowRoots({ hostWorkspaceRoot, toolchainRoot }),
        locateNonce,
        resolvesWorkerEntry: setup === "cloudflare-config",
        siteD1Migrations,
        ...(fixedD1 ? { fixedD1 } : {}),
      }),
    },
    // The adapter before 15 is given the preview Worker entry through a
    // Wrangler config; 15 reads none (see the header).
    ...(setup === "wrangler"
      ? [
          {
            path: ASTRO_PREVIEW_WRANGLER_PATH,
            content: previewWranglerSource(input.buildId, site),
          },
        ]
      : []),
    // The route manifest's capture, which the integration's
    // astro:routes:resolved hook imports (route-manifest-container.ts).
    ...astroRouteManifestWorkspaceFiles(),
    {
      path: THEME_PREVIEW_START_WORKER_PATH,
      // One content snapshot per request, stamped on the page: what the
      // editor's basis acknowledgement compares with Core's confirmation
      // (handoff/2026-11-24/astro-basis-ack-prereq.md, option 1). Start
      // previews do not set it.
      content: themePreviewStartWorkerSource(
        input.buildId,
        ASTRO_PRERENDER_ENTRY,
        {
          pinRequestSnapshot: true,
          preloadBridge: true,
          // The site's D1 migrations, applied at the first request
          // (the integration serves them).
          siteD1Migrations,
        },
      ),
    },
    {
      path: THEME_PREVIEW_START_CLIENT_PATH,
      content: astroPreviewClientSource(locateNonce),
    },
    // The SDK the Theme reads content with, as every Start workspace has it.
    ...themeMorphSdkFiles(),
    themeMorphSdkAstroMiddlewareFile(),
    ...GENERATED_PREVIEW_BRIDGE_SOURCES.map((module) => ({
      path: module.path,
      content: module.content,
    })),
    { path: THEME_PREVIEW_BRIDGE_PATH, content: themePreviewBridgeEntrySource() },
    {
      path: THEME_PREVIEW_CONTENT_MODULE_PATH,
      content: themePreviewContentModuleSource(),
    },
    {
      path: THEME_PREVIEW_CONTENT_SNAPSHOT_MODULE_PATH,
      content: themePreviewContentSnapshotModuleSource(input.previewContent),
    },
    {
      path: THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH,
      content: themePreviewContentDataSource(input.previewContent),
    },
    // The declared collections' field types, for the loaders' schemas: from
    // the workspace draft of the declaration, never a file of the Theme's.
    {
      path: COLLECTIONS_SCHEMA_FILE,
      content: collectionsSchemaFileContent(
        collectionsDeclaration && !isBinaryWorkspaceFile(collectionsDeclaration)
          ? collectionsDeclaration.content
          : null,
      ),
    },
    // D3 Hide: the guards the locate plugin applies, as Core planned them
    // with the parser; with no plan from the caller, every page unguarded
    // (a page whose Document hides a section then fails, never shows it).
    {
      path: ASTRO_HIDE_PREVIEW_PLAN_PATH,
      content: astroHidePreviewPlanText(
        input.astroHidePlan ??
          astroHidePreviewPlanFrom(
            input.files.filter(
              (file): file is Extract<typeof file, { content: string }> =>
                !isBinaryWorkspaceFile(file),
            ),
            null,
          ),
      ),
    },
  ];
  const authored = new Set(input.files.map((file) => file.path));
  for (const file of generated) {
    if (authored.has(file.path)) {
      return refuse(
        "preview-workspace",
        `NATIVE_RESERVED_PATH: "${file.path}" is a file Morph writes for the Live Preview.`,
      );
    }
    workspaceFiles.push({ path: at(file.path), content: file.content });
  }

  return {
    ok: true,
    workspaceRoot,
    routeRegistry: null,
    hoistedContentFields: [],
    annotatedElements: {},
    previewSections: {},
    strippedEditorMarkers: {},
    previewWarnings,
    workspaceFiles,
    workspaceFingerprint: themeWorkspaceFingerprint(workspaceFiles),
  };
}
