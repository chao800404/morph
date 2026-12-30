import { detectPagesFunctionsProject } from "./pages-functions";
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
  PREVIEW_CONTENT_TICKET_HEADER,
  PREVIEW_PIN_HEADER,
  THEME_PREVIEW_START_CLIENT_PATH,
  THEME_PREVIEW_START_CONTENT_ORIGIN,
  THEME_PREVIEW_START_WORKER_PATH,
  PREVIEW_INSTANCE_HEADER,
  holdPinnedRender,
  pinnedRenderForRead,
  previewServedContentTiming,
  releasePinWithBody,
  themePreviewStartWorkerSource,
} from "../compiler/theme-preview-start-runtime";
import { themePreviewDiagnosticScriptSource } from "../compiler/theme-preview-diagnostic-script";
import { previewBridgePreloadLinks } from "../compiler/preview-bridge-preload";
import {
  PREVIEW_ADDRESS_PROBE_BODY,
  START_PREVIEW_ADDRESS_PROBE_PATH,
  START_PREVIEW_ID_HEADER,
} from "../service/preview-address-probe";
import {
  THEME_PREVIEW_CONTENT_UNREADABLE_BODY,
  THEME_PREVIEW_CONTENT_UNREADABLE_STATUS,
} from "../compiler/theme-preview-content";
import { isAdapterlessAllStaticAstroCandidate, usesStaticNodeRenderer } from "./astro-static-output";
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
  installsAnotherAstroMinor,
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
import { sha256 } from "../compiler/theme-compiler-hasher";
import {
  EXTERNAL_ASSET_BLOBS_DIR,
  EXTERNAL_ASSET_MANIFEST_PATH,
  EXTERNAL_ASSET_PRELOAD_PATH,
  externalAssetPreloadSource,
  serializeOfflineExternalAssetsManifest,
} from "../external-assets/external-asset-offline-replay";
import { createOfflineImageHandler } from "./astro-preview-offline-images";
import { validateExternalAssetManifestEntries } from "../external-assets/external-asset-types";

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
/** Node-prerender preview middleware (pins content snapshot, injects HEAD_SCRIPTS). */
export const ASTRO_PREVIEW_NODE_MIDDLEWARE_PATH =
  ".morph/astro-preview-node-middleware.mjs";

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
    // Not the site's request: it would ask the admin to allow npm's registry.
    ASTRO_DISABLE_UPDATE_CHECK: "true",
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

function wrapperConfigSource(
  themeConfigPath: string,
  supplied: boolean,
  staticAdapterlessCandidate: boolean,
  nativeStatic: boolean,
): string {
  const adapterExpr = staticAdapterlessCandidate
    ? `adapterlessStatic
    ? cloudflare({ inspectorPort: false, persistState: false, remoteBindings: false, imageService: "compile", prerenderEnvironment: "node" })
    : ${supplied} && own.adapter === undefined && (own.output ?? "static") === "static"
      ? cloudflare({ inspectorPort: false, persistState: false, remoteBindings: false, imageService: "passthrough" })
      : cloudflare({ inspectorPort: false, persistState: false, remoteBindings: false })`
    : `${supplied} && own.adapter === undefined && (own.output ?? "static") === "static"
    ? cloudflare({ inspectorPort: false, persistState: false, remoteBindings: false, imageService: "passthrough" })
    : cloudflare({ inspectorPort: false, persistState: false, remoteBindings: false })`;
  const integrationCall = staticAdapterlessCandidate
    ? "morphAstroPreview({ nodePrerender: adapterlessStatic })"
    : "morphAstroPreview()";
  return `// Written by Morph for this Live Preview (astro-preview-workspace.ts). The
// project's own config is imported unchanged; Morph replaces the adapter with
// the preview's own and adds its integration, last. A build does neither.
import { fileURLToPath } from "node:url";
${nativeStatic ? "" : 'import cloudflare from "@astrojs/cloudflare";'}
import themeConfig from ${JSON.stringify(`../${themeConfigPath}`)};
// Astro closes the Vite config runner before setup and route hooks import
// their modules. Keep those hooks on Node's loader, as in the build.
import { createRequire } from "node:module";
const { morphAstroPreview } = createRequire(import.meta.url)(${JSON.stringify(`./${ASTRO_PREVIEW_INTEGRATION_PATH.split("/").pop()}`)});

const own = (await themeConfig) ?? {};
${nativeStatic ? 'if (own.adapter !== undefined || (own.output ?? "static") !== "static") throw new Error("ASTRO_STATIC_OUTPUT_REQUIRED");' : ""}
const adapterlessStatic =
  ${staticAdapterlessCandidate} &&
  own.adapter === undefined &&
  (own.output ?? "static") === "static" &&
  !(own.redirects && typeof own.redirects === "object" && Object.keys(own.redirects).length > 0);

export default {
  ...own,
  root: fileURLToPath(new URL("..", import.meta.url)),
  ${nativeStatic ? "" : `adapter: ${adapterExpr},`}
  devToolbar: { enabled: false },
  integrations: [...(own.integrations ?? []), ${nativeStatic ? "morphAstroPreview({ nodePrerender: true, nativeStatic: true })" : integrationCall}],
};
`;
}

function previewContentResolverSource(): string {
  const source = themePreviewContentModuleSource();
  const bodyStart = source.indexOf("function templateTypeForPath");
  const bodyEnd = source.indexOf("export function updatePreviewContent");
  if (bodyStart < 0 || bodyEnd < 0) {
    throw new Error("PREVIEW_CONTENT_RESOLVER_CONTRACT_CHANGED");
  }
  return source
    .slice(bodyStart, bodyEnd)
    .replace(
      "export function previewContentForPath",
      "function previewContentForPath",
    );
}

function astroPreviewNodeMiddlewareSource(): string {
  const headScripts =
    `<script>${themePreviewDiagnosticScriptSource()}</script>` +
    previewBridgePreloadLinks() +
    `<script type="module" async src="/${THEME_PREVIEW_START_CLIENT_PATH}"></script>`;
  return `// Written by Morph for this Live Preview (astro-preview-workspace.ts).
// Active only for adapterless all-static Node-prerender previews.
const CONTENT_ORIGIN_WORKER = ${JSON.stringify(THEME_PREVIEW_START_CONTENT_ORIGIN)};
const PREVIEW_PIN_HEADER = ${JSON.stringify(PREVIEW_PIN_HEADER)};
const HEAD_SCRIPTS = ${JSON.stringify(headScripts)};
const NODE_CONTENT_KEY = Symbol.for("morph.preview.nodeContent");
const PROBE_PATH = ${JSON.stringify(START_PREVIEW_ADDRESS_PROBE_PATH)};
const PROBE_BODY = ${JSON.stringify(PREVIEW_ADDRESS_PROBE_BODY)};
const PREVIEW_ID_HEADER = ${JSON.stringify(START_PREVIEW_ID_HEADER)};
const TICKET_HEADER = ${JSON.stringify(PREVIEW_CONTENT_TICKET_HEADER)};
const INSTANCE_HEADER = ${JSON.stringify(PREVIEW_INSTANCE_HEADER)};
const releasePinWithBody = ${releasePinWithBody.toString()};

function injectHeadScripts(html) {
  if (html.includes("/${THEME_PREVIEW_START_CLIENT_PATH}")) return html;
  const headMatch = /<head(?:\\s[^>]*)?>/i.exec(html);
  if (headMatch) {
    const at = headMatch.index + headMatch[0].length;
    return html.slice(0, at) + HEAD_SCRIPTS + html.slice(at);
  }
  const bodyMatch = /<body(?:\\s[^>]*)?>/i.exec(html);
  if (bodyMatch) {
    const at = bodyMatch.index + bodyMatch[0].length;
    return html.slice(0, at) + HEAD_SCRIPTS + html.slice(at);
  }
  return html + HEAD_SCRIPTS;
}

export async function onRequest(context, next) {
  const nodeContent = globalThis[NODE_CONTENT_KEY];
  const url = new URL(context.request.url);
  if (url.pathname === PROBE_PATH) {
    if (context.request.method !== "GET" && context.request.method !== "HEAD") {
      return new Response(null, { status: 405, headers: { Allow: "GET, HEAD", "cache-control": "no-store" } });
    }
    const probe = nodeContent ? nodeContent.probe() : { previewId: "", ticket: 0, instance: "" };
    return new Response(context.request.method === "GET" ? PROBE_BODY : null, {
      status: 200,
      headers: {
        "cache-control": "no-store",
        "content-type": "text/plain; charset=utf-8",
        [PREVIEW_ID_HEADER]: probe.previewId,
        [TICKET_HEADER]: String(probe.ticket),
        [INSTANCE_HEADER]: probe.instance,
      },
    });
  }
  if (context.request.headers.get("x-morph-content-origin") === CONTENT_ORIGIN_WORKER) {
    return next();
  }
  const pinned = nodeContent
    ? nodeContent.pinRequest()
    : { origin: null, token: null, timing: null };
  const reqHeaders = new Headers(context.request.headers);
  reqHeaders.delete("x-morph-content-origin");
  reqHeaders.delete(PREVIEW_PIN_HEADER);
  if (pinned.origin) reqHeaders.set("x-morph-content-origin", pinned.origin);
  if (pinned.token) reqHeaders.set(PREVIEW_PIN_HEADER, pinned.token);
  const patchedRequest = new Request(context.request, { headers: reqHeaders });
  try {
    Object.defineProperty(context, "request", {
      value: patchedRequest,
      configurable: true,
      enumerable: true,
    });
  } catch {
    context.request.headers.delete("x-morph-content-origin");
    context.request.headers.delete(PREVIEW_PIN_HEADER);
    if (pinned.origin) context.request.headers.set("x-morph-content-origin", pinned.origin);
    if (pinned.token) context.request.headers.set(PREVIEW_PIN_HEADER, pinned.token);
  }
  let response;
  try {
    response = await next();
  } catch (error) {
    if (nodeContent && pinned.token) nodeContent.releasePin(pinned.token);
    throw error;
  }
  const type = (response.headers.get("content-type") || "").toLowerCase();
  if (!type.startsWith("text/html")) {
    if (nodeContent && pinned.token) {
      if (response.body && nodeContent.pins) {
        return releasePinWithBody(nodeContent.pins, pinned.token, response);
      }
      nodeContent.releasePin(pinned.token);
    }
    return response;
  }
  let html;
  try {
    html = await response.text();
  } finally {
    if (nodeContent && pinned.token) nodeContent.releasePin(pinned.token);
  }
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  if (pinned.timing && !(headers.get("server-timing") || "").includes("morph-content;")) {
    headers.append("Server-Timing", pinned.timing);
  }
  return new Response(injectHeadScripts(html), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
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
      // astro:assets resolves the adapter service without an importer.
      // Vite substitutes its synthetic index.html on the SSR side only.
      if (nodePrerender && options?.ssr === true &&
          source === "@astrojs/cloudflare/image-service-workerd" &&
          platformPackages.has("@astrojs/cloudflare") &&
          from === path.join(workspaceRoot, "index.html") && !fs.existsSync(from)) {
        const installed = path.join(workspaceRoot, "node_modules/@astrojs/cloudflare/dist/entrypoints/image-service-workerd.js");
        if (id === path.join(depsCacheDir, "deps_ssr", "@astrojs_cloudflare_image-service-workerd.js") ||
            (fs.existsSync(installed) && id === fs.realpathSync(installed))) return resolved;
      }
      if (insideDepsCache(id)) {
        const bare = source.split("?")[0];
        if (bare.startsWith(".") || bare.startsWith("/") || path.isAbsolute(bare)) {
          // One pre-bundled chunk importing another.
          if (insideDepsCache(from.split("?")[0])) return resolved;
          // Vite's optimizer can hand an absolute path inside .vite/deps_*
          // directly (e.g. MDX astro/jsx-runtime). Admit it only when
          // _metadata.json and realpath(node_modules) both prove the exact
          // package and that package is approved for this importer.
          if (bare === id && approvedOptimizedDep(id, from)) return resolved;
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
      // Vite resolves the literal directory of import.meta.glob before walking
      // its matches. Check that real directory, then check each concrete import.
      const imageGlob = /[/][*][*][/][*][.][{](?:jpe?g|png|gif|webp|tiff|svg)(?:,(?:jpe?g|png|gif|webp|tiff|svg))*[}]$/i.exec(id);
      const target = imageGlob ? id.slice(0, imageGlob.index) : id;
      const relative = path.relative(workspaceRoot, fs.realpathSync(target));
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
  /** `astroPreviewLocatePluginSource`'s parserRoot. */
  parserRoot?: string;
  nativeStatic: boolean;
  images: { requestUrl: string; finalUrl: string; digest: string; mimeType: string }[];
  buildId: string;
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
  options.locateNonce || options.images.length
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

function packageNameFromSpecifier(spec) {
  if (typeof spec !== "string" || !spec) return null;
  const parts = spec.split("/");
  if (!parts[0]) return null;
  if (parts[0].startsWith("@")) return parts[1] ? parts[0] + "/" + parts[1] : null;
  return parts[0];
}

function packageNameFromNodeModulesPath(filePath) {
  const normalized = filePath.replace(/\\\\/g, "/");
  const idx = normalized.lastIndexOf("/node_modules/");
  if (idx < 0) return null;
  return packageNameFromSpecifier(normalized.slice(idx + "/node_modules/".length));
}

function packageNameFromOptimizedKey(depKey) {
  if (typeof depKey !== "string" || !depKey) return null;
  if (depKey.includes(" > ")) {
    const tail = depKey.slice(depKey.lastIndexOf(" > ") + 3).trim();
    return packageNameFromSpecifier(tail);
  }
  if (path.isAbsolute(depKey) || depKey.replace(/\\\\/g, "/").includes("/node_modules/")) {
    return packageNameFromNodeModulesPath(depKey);
  }
  return packageNameFromSpecifier(depKey.split("?")[0]);
}

function isStrictlyInside(parentDir, candidate) {
  const rel = path.relative(parentDir, candidate);
  return rel !== "" && rel.split(path.sep)[0] !== ".." && !path.isAbsolute(rel);
}

function approvedOptimizedDep(id, from) {
  const relative = path.relative(depsCacheDir, id);
  const parts = relative.split(path.sep);
  if (parts.length !== 2) return false;
  const [subdir, filename] = parts;
  if (!/^deps(?:_[A-Za-z0-9_-]+)?$/.test(subdir)) return false;
  if (!filename.endsWith(".js") || filename.startsWith("chunk-") || filename === "_metadata.json") {
    return false;
  }
  let cacheReal;
  let idReal;
  let metaReal;
  let nodeModulesReal;
  try {
    cacheReal = fs.realpathSync(depsCacheDir);
    idReal = fs.realpathSync(id);
    if (!isStrictlyInside(cacheReal, idReal)) return false;
    const metaPath = path.join(depsCacheDir, subdir, "_metadata.json");
    metaReal = fs.realpathSync(metaPath);
    if (!isStrictlyInside(cacheReal, metaReal)) return false;
    nodeModulesReal = fs.realpathSync(path.join(workspaceRoot, "node_modules"));
  } catch {
    return false;
  }
  let metadata;
  try {
    metadata = JSON.parse(fs.readFileSync(metaReal, "utf8"));
  } catch {
    return false;
  }
  const optimized = metadata && metadata.optimized;
  if (!optimized || typeof optimized !== "object" || Array.isArray(optimized)) return false;
  let matchedPkg = null;
  for (const [depKey, entry] of Object.entries(optimized)) {
    if (!entry || typeof entry !== "object" || entry.file !== filename || typeof entry.src !== "string") {
      continue;
    }
    let srcReal;
    try {
      srcReal = fs.realpathSync(path.resolve(path.join(depsCacheDir, subdir), entry.src));
    } catch {
      return false;
    }
    if (!isStrictlyInside(nodeModulesReal, srcReal)) return false;
    const srcPkg = packageNameFromNodeModulesPath(srcReal);
    const keyPkg = packageNameFromOptimizedKey(depKey);
    if (!srcPkg || !keyPkg || srcPkg !== keyPkg) return false;
    matchedPkg = srcPkg;
    break;
  }
  if (matchedPkg) {
    if (!approved(matchedPkg, from)) {
      throw new Error('UNAPPROVED_DEPENDENCY: Theme imports "' + id + '" from package "' + matchedPkg + '", which is not an approved dependency.');
    }
    return true;
  }
  const chunks = metadata && metadata.chunks;
  if (!chunks || typeof chunks !== "object" || Array.isArray(chunks)) return false;
  const isListedChunk = Object.values(chunks).some(
    (entry) => entry && typeof entry === "object" && entry.file === filename,
  );
  if (!isListedChunk) return false;
  const metaDir = path.join(depsCacheDir, subdir);
  // Every source in the chunk's sourcemap must resolve strictly inside node_modules.
  // Vite 8 / Rolldown also emits one synthetic helper chunk (rolldown-runtime-*.js)
  // with no sourcemap, marked by "// \\0rolldown/runtime.js"; both cases still must
  // pass the provenance BFS from an approved optimized entry below.
  let isSyntheticRolldownRuntime = false;
  if (/^rolldown-runtime-[A-Za-z0-9_-]+\\.js$/.test(filename) && !fs.existsSync(idReal + ".map")) {
    try {
      const head = fs.readFileSync(idReal, "utf8").slice(0, 64);
      isSyntheticRolldownRuntime = head.startsWith("// \\0rolldown/runtime.js\\n") || head.startsWith("// \\\\0rolldown/runtime.js\\n");
    } catch {
      return false;
    }
    if (!isSyntheticRolldownRuntime) return false;
  }
  if (!isSyntheticRolldownRuntime) {
    let mapReal;
    try {
      mapReal = fs.realpathSync(idReal + ".map");
      if (!isStrictlyInside(cacheReal, mapReal)) return false;
      const map = JSON.parse(fs.readFileSync(mapReal, "utf8"));
      if (!map || !Array.isArray(map.sources) || map.sources.length === 0) return false;
      for (const src of map.sources) {
        if (typeof src !== "string" || !src) return false;
        const srcReal = fs.realpathSync(path.resolve(metaDir, src));
        if (!isStrictlyInside(nodeModulesReal, srcReal)) return false;
      }
    } catch {
      return false;
    }
  }
  // Provenance: the chunk must be transitively imported by an approved optimized entry
  // inside the exact same optimizer cache directory.
  const queue = [];
  const seen = new Set();
  for (const [depKey, entry] of Object.entries(optimized)) {
    if (!entry || typeof entry !== "object" || typeof entry.file !== "string" || typeof entry.src !== "string") {
      continue;
    }
    let srcReal;
    try {
      srcReal = fs.realpathSync(path.resolve(metaDir, entry.src));
    } catch {
      continue;
    }
    if (!isStrictlyInside(nodeModulesReal, srcReal)) continue;
    const srcPkg = packageNameFromNodeModulesPath(srcReal);
    const keyPkg = packageNameFromOptimizedKey(depKey);
    if (!srcPkg || !keyPkg || srcPkg !== keyPkg || !approved(srcPkg, from)) continue;
    if (!seen.has(entry.file)) {
      seen.add(entry.file);
      queue.push(entry.file);
    }
  }
  const relImportRe = /(?:import|export)\\s+(?:[^"']*?\\s+from\\s+)?["']\\.\\/([A-Za-z0-9_.@-]+\\.js)["']/g;
  while (queue.length > 0 && seen.size <= 1000) {
    const current = queue.shift();
    if (!current || current.includes("/") || current.includes("\\\\")) continue;
    let code;
    try {
      const curReal = fs.realpathSync(path.join(metaDir, current));
      if (!isStrictlyInside(cacheReal, curReal)) continue;
      code = fs.readFileSync(curReal, "utf8");
    } catch {
      continue;
    }
    relImportRe.lastIndex = 0;
    let match;
    while ((match = relImportRe.exec(code)) !== null) {
      const nextFile = match[1];
      if (nextFile === filename) return true;
      if (!seen.has(nextFile)) {
        seen.add(nextFile);
        queue.push(nextFile);
      }
    }
  }
  return false;
}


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
const NODE_CONTENT_KEY = Symbol.for("morph.preview.nodeContent");
const PREVIEW_ID = ${JSON.stringify(options.buildId)};
const PREVIEW_PIN_HEADER = ${JSON.stringify(PREVIEW_PIN_HEADER)};
const collectionsDataPath = path.join(workspaceRoot, ${JSON.stringify(THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH)});
// Each declared collection's schema for its loader, from the field types Morph
// wrote for this preview (astro-collection-loaders.ts).
${astroCollectionSchemasSource("workspaceRoot", { keepUndeclared: true })}

function createNodeContentController(origin) {
  let snapshot = null;
  const pinnedRenders = new Map();
  ${previewContentResolverSource()}
  const holdPinnedRender = ${holdPinnedRender.toString()};
  const pinnedRenderForRead = ${pinnedRenderForRead.toString()};
  const previewServedContentTiming = ${previewServedContentTiming.toString()};
  const snapshotTicket = (value) => {
    const ticket = value && value.contentTicket;
    return Number.isSafeInteger(ticket) && ticket > 0 ? ticket : 0;
  };
  const readLatest = () => {
    let read;
    try {
      read = JSON.parse(fs.readFileSync(collectionsDataPath, "utf8"));
    } catch {
      snapshot = null;
      return null;
    }
    if (!isReadablePreviewSnapshot(read)) {
      snapshot = null;
      return null;
    }
    const ticket = snapshotTicket(read);
    if (ticket === 0 && snapshotTicket(snapshot) > 0) {
      snapshot = null;
      return null;
    }
    if (ticket < snapshotTicket(snapshot)) return snapshot;
    snapshot = JSON.parse(JSON.stringify(read));
    return snapshot;
  };
  const answerPinned = (token, searchParams) => {
    const read = pinnedRenderForRead(pinnedRenders, token);
    if (read.refusal) {
      return { status: ${THEME_PREVIEW_CONTENT_UNREADABLE_STATUS}, body: ${JSON.stringify(THEME_PREVIEW_CONTENT_UNREADABLE_BODY)} };
    }
    const live = snapshot;
    snapshot = read.snapshot;
    let content = null;
    try {
      content = previewContentForQuery(searchParams);
    } catch {
      content = null;
    } finally {
      snapshot = live;
    }
    return content
      ? { status: 200, body: content }
      : { status: ${THEME_PREVIEW_CONTENT_UNREADABLE_STATUS}, body: ${JSON.stringify(THEME_PREVIEW_CONTENT_UNREADABLE_BODY)} };
  };
  return Object.freeze({
    origin,
    pins: pinnedRenders,
    pinRequest() {
      const latest = readLatest();
      const pinned = latest ? { ok: true, snapshot: latest } : { ok: false, snapshot: null };
      const token = holdPinnedRender(pinnedRenders, pinned, Date.now());
      return {
        origin,
        token,
        timing: latest ? previewServedContentTiming(latest) : null,
      };
    },
    releasePin(token) {
      if (token) pinnedRenders.delete(token);
    },
    probe() {
      const latest = readLatest();
      if (!latest || !isReadablePreviewSnapshot(latest)) {
        return { previewId: PREVIEW_ID, ticket: 0, instance: "" };
      }
      return {
        previewId: PREVIEW_ID,
        ticket: snapshotTicket(latest),
        instance: typeof latest.previewInstance === "string" ? latest.previewInstance : "",
      };
    },
    answerPinned,
  });
}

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
  let nodeContent = null;
  const server = http.createServer((req, res) => {
    const pinToken = req.headers[PREVIEW_PIN_HEADER];
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (nodeContent && url.pathname === "/_morph/content" && typeof pinToken === "string") {
      const answer = nodeContent.answerPinned(pinToken, url.searchParams);
      res.writeHead(answer.status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(answer.body));
      return;
    }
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
  const origin = "http://127.0.0.1:" + server.address().port;
  nodeContent = createNodeContentController(origin);
  if (!globalThis[NODE_CONTENT_KEY]) {
    Object.defineProperty(globalThis, NODE_CONTENT_KEY, {
      value: nodeContent,
      writable: false,
      configurable: false,
      enumerable: false,
    });
  }
  let schemas = await collectionSchemas();
  let declared = 0;
  let settled = 0;
  // Fixed for the life of the process: Theme code, which runs in it, cannot
  // put another source (or origin) in its place.
  Object.defineProperty(globalThis, COLLECTIONS_SOURCE, {
    value: Object.freeze({
      origin,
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
const previewLocatePlugin = ${astroPreviewLocatePluginSource(options.locateNonce, { staticSite: options.nativeStatic, parserRoot: options.parserRoot })};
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
    if (!source.includes("/node_modules/") || !source.includes(".astro?")) return null;
    const id = source.startsWith("/@fs/") ? source.slice(4) : source;
    const [file, query] = id.split("?");
    if (!file.endsWith(".astro") || !query || !file.startsWith("/") || file.startsWith(workspaceRoot + "/")) return null;
    const params = new URLSearchParams(query);
    if (!params.has("astro") || !["style", "script"].includes(params.get("type"))) return null;
    const from = importer?.split("?")[0];
    if (from !== file && from !== path.join(workspaceRoot, "index.html")) return null;
    if (!/^[A-Za-z0-9_-]+[.]astro$/.test(path.basename(file))) return null;
    if (file.includes("/node_modules/astro/components/")) {
      const dir = path.join(workspaceRoot, "node_modules/astro/components");
      if (!fs.existsSync(dir) || path.dirname(file) !== fs.realpathSync(dir)) return null;
    } else {
      // pnpm packages such as Starlight also ship Astro components outside
      // Vite's root. Verify the actual installation, not a path substring.
      const pkg = packageNameFromNodeModulesPath(file);
      if (!pkg || !allowedPackages.has(pkg) || path.normalize(file) !== file) return null;
      const dir = path.join(workspaceRoot, "node_modules", pkg);
      if (!fs.existsSync(dir) || !fs.existsSync(file) ||
          fs.realpathSync(file) !== file || !isStrictlyInside(fs.realpathSync(dir), file)) return null;
    }
    // Asked with no importer for a component script's address, Astro adds the
    // prefix to the answer itself; the browser then asks for that address.
    if (params.get("type") === "script" && from !== file && id === source) return id;
    return "/@fs" + id;
  },
};
// The module behind astro:i18n, which @astrojs/cloudflare leaves out of the
// server modules it bundles before the first request. Found only when a page
// imports it, it makes Vite start its server modules again, and that page's
// first request answers 500.
function createI18nPrebundlePlugin(nodePrerender) {
  return {
    name: "morph:astro-i18n-prebundle",
    configEnvironment(name) {
      if (nodePrerender) {
        if (name === "prerender") return;
        if (name === "ssr") {
          return { optimizeDeps: { noDiscovery: true, include: ["astro/virtual-modules/i18n.js"] } };
        }
        return;
      }
      if (name !== "ssr" && name !== "prerender") return;
      return { optimizeDeps: { include: ["astro/virtual-modules/i18n.js"] } };
    },
  };
}
export function morphAstroPreview(options = {}) {
  const nodePrerender = options.nodePrerender === true;
  const importGuard = ${previewImportGuardSource()};
  const i18nPrebundlePlugin = createI18nPrebundlePlugin(nodePrerender);
${options.images.length ? `
  let offlineImages;
  function configureImages({ config }) {
    if (!nodePrerender) return;
    const fromWorkspace = createRequire(path.join(workspaceRoot, "package.json"));
    const fromAstro = createRequire(fromWorkspace.resolve("astro/package.json"));
    const { isRemoteAllowed } = fromAstro("@astrojs/internal-helpers/remote");
    const { readOfflineAsset } = createRequire(import.meta.url)("./external-assets-preload.mjs");
    offlineImages = (${createOfflineImageHandler.toString()})(
      ${JSON.stringify(options.images)},
      (url) => isRemoteAllowed(url, config.image),
      readOfflineAsset,
    );
  }
` : ""}
  const nodeProbePlugin = {
    name: "morph:astro-preview-node-probe",
    configureServer(server) {
      if (!nodePrerender) return;
      ${options.images.length ? "server.middlewares.use(offlineImages);" : ""}
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url || "/").split("?")[0];
        if (pathname !== ${JSON.stringify(START_PREVIEW_ADDRESS_PROBE_PATH)}) return next();
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.writeHead(405, { Allow: "GET, HEAD", "cache-control": "no-store" }).end();
          return;
        }
        const nodeContent = globalThis[NODE_CONTENT_KEY];
        const probe = nodeContent
          ? nodeContent.probe()
          : { previewId: PREVIEW_ID, ticket: 0, instance: "" };
        res.writeHead(200, {
          "cache-control": "no-store",
          "content-type": "text/plain; charset=utf-8",
          [${JSON.stringify(START_PREVIEW_ID_HEADER)}]: probe.previewId,
          [${JSON.stringify(PREVIEW_CONTENT_TICKET_HEADER)}]: String(probe.ticket),
          [${JSON.stringify(PREVIEW_INSTANCE_HEADER)}]: probe.instance,
        });
        res.end(req.method === "GET" ? ${JSON.stringify(PREVIEW_ADDRESS_PROBE_BODY)} : undefined);
      });
    },
  };
  // A page asked for by its file's name moves to its address, as Cloudflare
  // sends a visitor of the published site ("/about.html" to "/about"), so a
  // link written that way opens the page the editor knows. A page whose own
  // address ends in ".html", and a file of public/, are answered as they are.
  let pageRoutes = [];
  const pageFilePlugin = {
    name: "morph:astro-preview-page-file",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const [pathname, query] = (req.url || "/").split(/\\?(.*)/s);
        if ((req.method !== "GET" && req.method !== "HEAD") || !pathname.endsWith(".html") ||
            !String(req.headers.accept || "").includes("text/html")) return next();
        let asked;
        try {
          asked = decodeURI(pathname);
        } catch {
          return next();
        }
        if (pageRoutes.some((route) => route.patternRegex.test(asked) &&
              (!route.params.length || !route.isPrerendered || route.pattern.includes(".html"))) ||
            fs.existsSync(path.join(workspaceRoot, "public", path.posix.normalize(asked)))) return next();
        const name = pathname.slice(pathname.lastIndexOf("/") + 1, -".html".length);
        res.writeHead(307, {
          location: (name === "index" ? "./" : "./" + name) + (query ? "?" + query : ""),
          "cache-control": "no-store",
        }).end();
      });
    },
  };
  const routeManifestHooks = {
    ${astroRouteManifestHookSource("workspaceRoot")},
  };
  return {
    name: "morph:astro-preview",
    hooks: {
      ${options.images.length ? '"astro:config:done": configureImages,' : ""}
      "astro:config:setup": async ({ updateConfig, addMiddleware, command }) => {
        // Before Astro's content sync, which runs the content loaders.
        if (command === "dev") await startCollectionsSource();
        if (nodePrerender) {
          addMiddleware({ order: "pre", entrypoint: path.join(workspaceRoot, ${JSON.stringify(ASTRO_PREVIEW_NODE_MIDDLEWARE_PATH)}) });
        }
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
              ...(options.nativeStatic ? [] : [i18nPrebundlePlugin]),
              nodeProbePlugin,
              pageFilePlugin,${options.resolvesWorkerEntry ? "\n              previewWorkerEntryPlugin," : ""}${options.siteD1Migrations ? "\n              siteD1MigrationsPlugin," : ""}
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
      "astro:routes:resolved": async (resolved) => {
        pageRoutes = resolved.routes.filter((route) => route.patternRegex && route.origin !== "internal");
        if (nodePrerender) {
          const dynamicRoute = resolved.routes.find(
            (route) => !route.isPrerendered && route.origin !== "internal",
          );
          if (dynamicRoute) {
            throw new Error(
              "ASTRO_ADAPTER_REQUIRED: " +
                dynamicRoute.pattern +
                " requires on-demand rendering, which is not allowed in an adapterless static preview. Add @astrojs/cloudflare to astro.config.",
            );
          }
        }
        await routeManifestHooks["astro:routes:resolved"](resolved);
      },
      "astro:server:setup": ({ refreshContent, server }) => {
        watchCollections(refreshContent, server);
      },
    },
  };
}
`;
}

/** Only local resources and secrets' names. No customer ids or secret values. */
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
  const previewSources = input.files.filter(
      (file): file is Extract<typeof file, { content: string }> =>
        !isBinaryWorkspaceFile(file),
  );
  const pagesFunctions = detectPagesFunctionsProject(previewSources).kind === "pages-functions";
  const staticAdapterlessCandidate = !pagesFunctions && isAdapterlessAllStaticAstroCandidate(previewSources);
  const nativeStatic = pagesFunctions || (staticAdapterlessCandidate && usesStaticNodeRenderer(previewSources));
  if (
    setup === "cloudflare-config" &&
    // Such a site runs without an adapter, here and in its build.
    !nativeStatic &&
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
  const validatedExternalAssets =
    input.externalAssets && input.externalAssets.length > 0
      ? validateExternalAssetManifestEntries(input.externalAssets)
      : [];
  const generated: Array<{ path: string; content: string }> = [
    {
      path: ASTRO_PREVIEW_CONFIG_PATH,
      content: wrapperConfigSource(
        themeConfig.path,
        input.platformPackages?.includes("@astrojs/cloudflare") === true,
        staticAdapterlessCandidate,
        nativeStatic,
      ),
    },
    {
      path: ASTRO_PREVIEW_INTEGRATION_PATH,
      content: integrationSource({
        ...(installsAnotherAstroMinor(previewSources, toolchain)
          ? { parserRoot: toolchain.root }
          : {}),
        nativeStatic,
        images: validatedExternalAssets
          .filter((asset) => asset.kind === "image" && !asset.varyUserAgent)
          .map(({ requestUrl, finalUrl, digest, mimeType }) => ({
            requestUrl, finalUrl, digest, mimeType,
          })),
        buildId: input.buildId,
        allowedPackages:
          input.allowedPackages ?? nativeAstroAllowedPackages([], toolchain),
        platformPackages: input.platformPackages ?? [],
        fsAllow: themePreviewFsAllowRoots({ hostWorkspaceRoot, toolchainRoot }),
        locateNonce,
        // Without an adapter there is no preview Worker to find.
        resolvesWorkerEntry: setup === "cloudflare-config" && !nativeStatic,
        siteD1Migrations,
        ...(fixedD1 ? { fixedD1 } : {}),
      }),
    },
    {
      path: ASTRO_PREVIEW_NODE_MIDDLEWARE_PATH,
      content: astroPreviewNodeMiddlewareSource(),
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
  const externalAssetsNonce =
    validatedExternalAssets.length > 0
      ? sha256(`morph-preview-ext-assets:${input.buildId}`).slice(0, 32)
      : null;
  if (validatedExternalAssets.length > 0) {
    const seenExternalDigests = new Set<string>();
    for (const asset of validatedExternalAssets) {
      if (seenExternalDigests.has(asset.digest)) continue;
      seenExternalDigests.add(asset.digest);
      workspaceFiles.push({
        path: at(`${EXTERNAL_ASSET_BLOBS_DIR}/${asset.digest}`),
        binary: { digest: asset.digest, sizeBytes: asset.sizeBytes },
      });
    }
  }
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
  if (externalAssetsNonce && validatedExternalAssets.length > 0) {
    workspaceFiles.push(
      {
        path: at(EXTERNAL_ASSET_MANIFEST_PATH),
        content: serializeOfflineExternalAssetsManifest(
          externalAssetsNonce,
          validatedExternalAssets,
        ),
      },
      {
        path: at(EXTERNAL_ASSET_PRELOAD_PATH),
        content: externalAssetPreloadSource({
          workspaceRoot: hostWorkspaceRoot,
          nonce: externalAssetsNonce,
        }),
      },
    );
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
    ...(externalAssetsNonce
      ? {
          devServer: {
            ...ASTRO_PREVIEW_DEV_SERVER,
            env: {
              ...ASTRO_PREVIEW_DEV_SERVER.env,
              NODE_OPTIONS: `--import ./${EXTERNAL_ASSET_PRELOAD_PATH}`,
            },
          },
        }
      : {}),
  };
}
