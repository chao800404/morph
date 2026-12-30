import { startWorkersPreset } from "./start-workers-preset";
import { InvalidThemeRoutesError } from "../theme-route-refusal";
import {
  isBinaryWorkspaceFile,
  planOwnConfigStartPreviewWorkspace,
  planThemeSandboxWorkspace,
  themeWorkspaceFingerprint,
  type PlanThemeWorkspaceInput,
  type PrepareThemeWorkspaceResult,
  type ThemeWorkspacePlanFile,
} from "../compiler/theme-sandbox-workspace";
import {
  isThemeStartConfigPath,
  resolveThemeStartServerEntry,
} from "../compiler/theme-start-toolchain";
import { THEME_PREVIEW_START_WORKER_PATH } from "../compiler/theme-preview-start-runtime";
import {
  SANDBOX_TOOLCHAIN_ROOT,
  THEME_PREVIEW_SERVER_HMR_PATH,
  previewHttpHmrPluginSource,
  themePreviewContentWritePluginSource,
  themePreviewFsAllowRoots,
  themePreviewServerSourcePluginSource,
  themePreviewSsrRouteDeletePluginSource,
} from "../compiler/theme-preview-dev-server";
import {
  THEME_PREVIEW_CONTENT_FILE_PATHS,
  themePreviewContentPluginSource,
} from "../compiler/theme-preview-content";
import { themePreviewRequestTracePluginSource } from "../compiler/theme-preview-request-trace";
import { themePreviewKeepIdleConnectionsPluginSource } from "../compiler/theme-preview-keep-idle-connections";
import { previewRouteEvidenceTokenPluginSource } from "../compiler/theme-preview-route-evidence";
import { themeMorphSdkAliasesSource } from "../compiler/theme-morph-sdk";
import { previewBridgeIdentity } from "../compiler/preview-bridge-identity";
import { THEME_WORKSPACE_VITE_CACHE_RELATIVE_DIRECTORY } from "../compiler/theme-workspace-path";
import { ATOMIC_WRITE_TEMP_PATTERN } from "../compiler/atomic-write-temp";
import { svgIsolationVitePluginSource } from "../theme-svg-isolation";
import {
  NATIVE_WRANGLER_CONFIG_PATH,
  nativeAllowedPackages,
  nativeStartSiteBindings,
  planNativeStartBuild,
} from "./tanstack-start-native-build";
import {
  SITE_BINDING_WRANGLER_KEYS,
  previewD1MigrationsTarget,
  previewDeclaredSecrets,
  previewLocalBindingsWranglerConfig,
} from "../site-bindings/site-binding-preview";
import { siteD1MigrationsVitePluginSource } from "../site-bindings/site-binding-live-preview";
import { normalizeSiteMigrationsDir } from "../site-bindings/site-d1-migration-files";
import type { SiteBindingDeclaration } from "../site-bindings/site-binding-types";
import { configDeclaresViteProxy } from "./config-source";
import {
  cloudflarePluginMarkCheckSource,
  nativeBuildLoaderSource,
  nativeImportGuardPluginSource,
} from "./tanstack-start-native-wrapper";
import type { ThemePreviewDevServer } from "./theme-framework.types";

/**
 * The Live Preview of a TanStack Start Theme that carries its own build
 * configuration (docs: ~/handoff/2026-12-10/category-a-design.md, section 2,
 * "A1 preview parity").
 *
 * The bug this closes: the preview used to drop the project's `vite.config.*`
 * and `wrangler.json(c)` and serve the Theme with the platform's own config,
 * while its build refused (or built differently) the very same source. A
 * Theme previewed fine and then failed to publish, or showed something its
 * own config would never produce.
 *
 * The preview follows the build's own switch (`MORPH_NATIVE_START_BUILD`,
 * passed in as `nativeStartBuild`) on both transports, because both plan
 * their workspace through this function:
 *
 * - **Off:** refused with `NATIVE_START_BUILD_UNAVAILABLE`, naming the files,
 *   as the build is (theme-build-materializer.ts). Nothing is written; the
 *   Theme is never served with another configuration.
 * - **On:** served by a `vite-dev` dev server whose config
 *   (`NATIVE_PREVIEW_CONFIG_PATH`) imports the project's own config,
 *   unchanged, as the native build's wrapper does
 *   (tanstack-start-native-wrapper.ts):
 *   - the native build's own checks first, by planning that build
 *     (`planNativeStartBuild`): one Vite config, the Wrangler key contract
 *     (author shape, every refusal), no `wrangler.toml`, `.dev.vars*`,
 *     `.env*`, package-manager config, nothing under `.morph/` or
 *     `.wrangler/`;
 *   - the editor's part of a full Start Live Preview, without the managed
 *     build's configuration or its refusals
 *     (`planOwnConfigStartPreviewWorkspace`): editor bindings and Hide
 *     gates on the authored source, the bridge, the draft content, the SDK
 *     copy, the import protection, the route manifest's capture;
 *   - the preview's Wrangler config (`NATIVE_PREVIEW_WRANGLER_PATH`): the
 *     build's checked copy of the project's, with `main` set to Morph's
 *     preview Worker, which wraps the project's own `main`;
 *   - the build's module hook, holding `cloudflare()` options to the build's
 *     table and also forcing `persistState: false`
 *     (`nativeBuildLoaderSource({ adapterOptions, livePreview: true })`).
 *
 * A Theme without its own configuration (every Starter) is planned by
 * `planThemeSandboxWorkspace` with exactly the input it was given.
 *
 * Saving one of these files restarts the preview through a new, fenced start
 * (`isThemePreviewRestartPath`); a sync never writes them.
 */

/** The wrapper config the dev server is started with. */
export const NATIVE_PREVIEW_CONFIG_PATH = ".morph/vite.preview.config.ts";
/** The preview's Wrangler config; its `main` is the preview Worker entry. */
export const NATIVE_PREVIEW_WRANGLER_PATH = ".morph/wrangler.preview.json";
/** The module the dev server's Node process imports first, and its hook. */
export const NATIVE_PREVIEW_HOOKS_PATH = ".morph/native-preview-hooks.mjs";
export const NATIVE_PREVIEW_LOADER_PATH = ".morph/native-preview-loader.mjs";

/** The stage a refused own-config preview reports. Its message is the author's to read. */
export const NATIVE_PREVIEW_STAGE = "native-preview";

/**
 * `NODE_OPTIONS` of the dev server: the module hook, relative to its working
 * directory, the workspace root. The transports compose it with the route
 * manifest's capture hook (`composeNodeOptions`).
 */
export const NATIVE_PREVIEW_NODE_OPTIONS = `--import=./${NATIVE_PREVIEW_HOOKS_PATH}`;

/** How the dev server of an own-config Start Live Preview is started. */
export const NATIVE_START_PREVIEW_DEV_SERVER: ThemePreviewDevServer = {
  kind: "vite-dev",
  configPath: NATIVE_PREVIEW_CONFIG_PATH,
  viteCacheDirectory: `${THEME_WORKSPACE_VITE_CACHE_RELATIVE_DIRECTORY}/node_modules/.vite`,
  env: {
    // Workspace-relative: the dev server runs in the workspace root.
    CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH: NATIVE_PREVIEW_WRANGLER_PATH,
    NODE_OPTIONS: NATIVE_PREVIEW_NODE_OPTIONS,
  },
};

const WORKSPACE_ROOT = "/workspace";

/** The project's own build configuration files among `files`, sorted. */
export function themeOwnStartConfigPaths(
  files: readonly Readonly<{ path: string }>[],
): string[] {
  return files
    .map((file) => file.path.replace(/\\/g, "/"))
    .filter(isThemeStartConfigPath)
    .sort();
}

/**
 * Whether a Start Theme's Live Preview runs with its own configuration: it
 * carries one, and the native build is on. The editor's start reads this to
 * run such a preview on the full Start runtime, the only one a native Theme
 * has.
 */
export function previewsWithOwnStartConfig(
  files: readonly Readonly<{ path: string }>[],
  nativeStartBuild: boolean,
): boolean {
  return nativeStartBuild && themeOwnStartConfigPaths(files).length > 0;
}

/**
 * The refusal of an own-config Live Preview while the native build is off,
 * in the words its build is refused with (theme-build-materializer.ts).
 */
export function nativeStartPreviewUnavailableMessage(
  configPaths: readonly string[],
): string {
  return `NATIVE_START_BUILD_UNAVAILABLE: This Theme carries its own build configuration (${configPaths.join(", ")}). Morph cannot preview or build a Theme with its own configuration here yet, and will not silently preview it with a different one: its build would be refused the same way. The files stay in the Theme's source; remove them to preview and build with Morph's configuration.`;
}

function refuse(errorMessage: string): PrepareThemeWorkspaceResult {
  return {
    ok: false,
    stage: NATIVE_PREVIEW_STAGE,
    errorMessage,
    errors: [{ severity: "error", message: errorMessage }],
  };
}

/**
 * The TanStack Start adapter's workspace planner: a preview of a Theme with
 * its own configuration is refused or planned natively; everything else is
 * `planThemeSandboxWorkspace`, called with exactly the input it was given.
 */
export function planStartThemeWorkspace(
  input: PlanThemeWorkspaceInput,
): PrepareThemeWorkspaceResult {
  if (input.mode !== "preview-server") return planThemeSandboxWorkspace(input);
  try {
    const configPaths = themeOwnStartConfigPaths(input.files);
    if (configPaths.length === 0) return planThemeSandboxWorkspace(input);
    if (input.nativeStartBuild !== true) {
      return refuse(nativeStartPreviewUnavailableMessage(configPaths));
    }
    return planNativeStartPreviewWorkspace(input);
  } catch (error) {
    // Planning precedes the sandbox claim. A thrown failure there can see
    // the previous owner and look superseded. Both transports already retire
    // a refused plan under their normal ownership checks.
    if (!(error instanceof InvalidThemeRoutesError)) throw error;
    return {
      ok: false,
      stage: "preview-workspace",
      errorMessage: error.message,
      errors: [{ severity: "error", message: error.message }],
    };
  }
}

/**
 * The project's `main`, as the preview Worker at the workspace root imports
 * it: a project path from the build's copy (`../src/server.ts`, relative to
 * `.morph/`) becomes `./src/server.ts`; a package specifier stays as written.
 */
function serverEntryFromCopy(
  main: unknown,
  files: readonly Readonly<{ path: string }>[],
): string {
  if (typeof main !== "string" || main === "") {
    return resolveThemeStartServerEntry(files);
  }
  return main.startsWith("../") ? `./${main.slice(3)}` : main;
}

/**
 * The preview's Wrangler config: the build's checked copy, its name the
 * preview's, its `main` Morph's preview Worker. The dev server serves the
 * client itself. Keep the assets binding and checked Worker-first routes.
 */
function previewWranglerSource(
  buildCopy: Readonly<Record<string, unknown>>,
  previewId: string,
  siteBindings: SiteBindingDeclaration | null = null,
): string {
  const { assets, ...rest } = buildCopy as Record<string, unknown> & {
    assets?: Record<string, unknown>;
  };
  const binding =
    assets && typeof assets === "object" ? assets.binding : undefined;
  // The site's own bindings (theme-owned-bindings plan §3 f): the build's
  // copy carries none, so the preview gets a local stand-in for each
  // declared one (empty, in memory: the loader forces persistState false,
  // remoteBindings false). Never an id, bucket or namespace of the author's
  // file, and no value: a declared secret is read from the
  // dev server's environment, where Morph put what stands for it.
  const local: Record<string, unknown[]> = {};
  if (siteBindings) {
    const stand_ins = previewLocalBindingsWranglerConfig(siteBindings);
    for (const key of SITE_BINDING_WRANGLER_KEYS) {
      if (stand_ins[key].length > 0) local[key] = stand_ins[key];
    }
  }
  return `${JSON.stringify(
    {
      ...rest,
      name: `morph-preview-${previewId}`
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "-")
        .slice(0, 63),
      main: `../${THEME_PREVIEW_START_WORKER_PATH}`,
      ...(assets?.run_worker_first || typeof binding === "string"
        ? { assets: { binding, run_worker_first: assets?.run_worker_first } }
        : {}),
      ...local,
      ...(siteBindings ? previewDeclaredSecrets(siteBindings) : {}),
    },
    null,
    2,
  )}\n`;
}

function previewHooksSource(): string {
  return `// Written by Morph for this Live Preview (tanstack-start-native-preview.ts).
import { register } from "node:module";

register(${JSON.stringify(`./${NATIVE_PREVIEW_LOADER_PATH.split("/").pop()}`)}, import.meta.url);
`;
}

/**
 * The import guard of an own-config Start Live Preview: the native build's
 * rule (an import resolves inside the workspace or inside an approved
 * package, judged after the project's own aliases), plus what only a dev
 * server does:
 *
 * - a dependency Vite pre-bundled resolves into this preview's dependency
 *   cache (under `.morph/vite-cache`), which names no package, so it is
 *   judged by the package the Theme asked for;
 * - a dev-server module that is no file (`/@react-refresh`) resolves to an
 *   id with nothing on disk behind it; a plugin serves it, and no Theme
 *   file can be read through it, so it passes;
 * - Vite's own `/@fs` URLs into the pinned toolchain, and Start's lookup of
 *   a server function's package by absolute path, as the platform's Start
 *   preview allows them (theme-sandbox-workspace.ts).
 *
 * First in the plugin list and `enforce: "pre"`, so no project resolver
 * answers an import before it.
 */
function previewImportGuardSource(): string {
  return `{
    name: "morph:native-preview-import-guard",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!importer || typeof source !== "string") return null;
      if (/^(\\0|virtual:|cloudflare:|node:)/.test(source)) return null;
      if (source.startsWith("/@fs" + toolchainModules + "/")) return null;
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
          // Start's dev style collector looks a pre-bundled module up again
          // by its URL on the dev server, from the module that imported the
          // package by name.
          if (bare.startsWith("/") && path.join(workspaceRoot, bare) === id) return resolved;
          throw new Error('UNAPPROVED_DEPENDENCY_PATH: Theme imports "' + source + '" by path from the dev server\\'s dependency cache.');
        }
        const segments = bare.split("/");
        const name = segments[0].startsWith("@") ? segments[0] + "/" + segments[1] : segments[0];
        if (!allowedPackages.has(name)) {
          throw new Error('UNAPPROVED_DEPENDENCY: Theme imports "' + source + '" from package "' + name + '", which is not an approved dependency.');
        }
        return resolved;
      }
      if (
        /[?&]server-fn-module-lookup(?:&|$)/.test(source) &&
        (id + "/").startsWith(toolchainModules + "/")
      ) {
        return resolved;
      }
      const packages = id.lastIndexOf("/node_modules/");
      if (packages >= 0) {
        const parts = id.slice(packages + "/node_modules/".length).split("/");
        const name = parts[0].startsWith("@") ? parts[0] + "/" + parts[1] : parts[0];
        if (!allowedPackages.has(name)) {
          throw new Error('UNAPPROVED_DEPENDENCY: Theme imports "' + source + '" from package "' + name + '", which is not an approved dependency.');
        }
        return resolved;
      }
      if (!fs.existsSync(id)) return resolved;
      const relative = path.relative(workspaceRoot, fs.realpathSync(id));
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error('WORKSPACE_PATH_ESCAPE: Import "' + source + '" resolves outside the Theme.');
      }
      return resolved;
    },
  }`;
}

/**
 * The wrapper config's source, importing the project's config at
 * `themeConfigPath`.
 *
 * Never overrides the author's config: the project's `resolve` (aliases,
 * `tsconfigPaths`), `define`, `plugins`, `css`, `build`, `ssr`,
 * `optimizeDeps` and the `server` settings a preview can honour (`proxy`,
 * `headers`, ...) apply as written. Morph composes alongside it:
 *
 * - its Live Preview plugins, first, so their endpoints answer before the
 *   Worker, with the import guard ahead of every project resolver;
 * - the SDK aliases, which `mergeConfig` puts before the project's own
 *   `resolve.alias` entries;
 * - `__MORPH_START_LIVE_PREVIEW__`;
 *
 * and sets only what the preview host must control: `root`, `base: "/"`
 * (framed at the root of its own origin), `cacheDir` (this workspace's own,
 * under `.morph/vite-cache`), and of `server` the port's strictness, the
 * file-system allow list, the watcher and the HMR path. Host and port are
 * the launch's (`--host`, `--port`).
 *
 * These are defaults for a well-behaved project, not a security boundary.
 * Vite runs every project plugin's `config()` and `configResolved()` hooks
 * after this wrapper returns, so a project plugin can still re-alias the
 * SDK, widen `server.fs`, change the HMR path or drop the import guard. The
 * project config is arbitrary code in the preview container anyway: the
 * boundary is the Sandbox, and everything inside it (files, tokens, served
 * confirmations) must be treated as author-controlled by Core.
 */
export function nativePreviewConfigSource(options: {
  mdxReactProvider?: boolean;
  themeConfigPath: string;
  allowedPackages: readonly string[];
  fsAllow: readonly string[];
  toolchainRoot: string;
  hostWorkspaceRoot: string;
  nonce: string;
  /** The site's D1 target whose migrations the preview applies, if any. */
  siteD1?: Readonly<{ binding: string; directory: string }> | null;
}): string {
  const allowed = [...new Set(options.allowedPackages)].sort();
  return `// Written by Morph for this Live Preview (tanstack-start-native-preview.ts).
// The project's own config is imported unchanged, as the build's wrapper
// imports it; Morph composes its Live Preview plugins, the SDK aliases and
// the dev server settings the preview host controls alongside it.
import fs from "node:fs";
import path from "node:path";
import { mergeConfig } from "vite";
import themeConfig from ${JSON.stringify(`../${options.themeConfigPath}`)};

const workspaceRoot = fs.realpathSync(process.cwd());
const allowedPackages = new Set(${JSON.stringify(allowed)});
const morphBuildNonce = ${JSON.stringify(options.nonce)};
// The pinned toolchain's packages, as the dev server resolves them.
const toolchainModules = ${JSON.stringify(`${options.toolchainRoot}/node_modules`)};
// This workspace's own dependency cache: Vite's default under node_modules
// would be the toolchain every preview shares.
const depsCacheDir = path.join(workspaceRoot, ${JSON.stringify(THEME_WORKSPACE_VITE_CACHE_RELATIVE_DIRECTORY)}, "node_modules", ".vite");
const insideDepsCache = (file) => {
  const relative = path.relative(depsCacheDir, file);
  return relative !== "" && relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
};

const importGuard = ${previewImportGuardSource()};
// Inert unless the container acceptance job turns it on.
const previewRequestTracePlugin = ${themePreviewRequestTracePluginSource()};
const previewKeepIdleConnectionsPlugin = ${themePreviewKeepIdleConnectionsPluginSource()};
const previewServerSourcePlugin = ${themePreviewServerSourcePluginSource()};
const previewSvgIsolationPlugin = ${svgIsolationVitePluginSource()};
const previewContentPlugin = ${themePreviewContentPluginSource()};
const previewHttpHmrPlugin = ${previewHttpHmrPluginSource()};
const previewSsrRouteDeletePlugin = ${themePreviewSsrRouteDeletePluginSource(options.hostWorkspaceRoot)};
const previewContentWritePlugin = ${themePreviewContentWritePluginSource(options.hostWorkspaceRoot, THEME_PREVIEW_CONTENT_FILE_PATHS)};
const previewRouteEvidenceTokenPlugin = ${previewRouteEvidenceTokenPluginSource(options.hostWorkspaceRoot)};
${
  options.siteD1
    ? `// The site's D1 migrations, for the preview Worker entry to apply to the
// dev server's own local database (site-binding-live-preview.ts).
const siteD1MigrationsPlugin = ${siteD1MigrationsVitePluginSource("workspaceRoot", options.siteD1)};
`
    : ""
}// The platform's copy of the Morph SDK, by its exact names.
const morphSdkAliases = ${themeMorphSdkAliasesSource("workspaceRoot")};

export default async (env) => {
  const own = typeof themeConfig === "function" ? await themeConfig(env) : await themeConfig;
${cloudflarePluginMarkCheckSource(options.themeConfigPath)}  const merged = mergeConfig(own ?? {}, {
    resolve: { alias: morphSdkAliases },
    // Starter 32's client loader lays unsaved edits over its read only in
    // the full Start Live Preview (theme-preview-start-runtime.ts).
    define: { __MORPH_START_LIVE_PREVIEW__: "true" },
  });
${
  options.mdxReactProvider && allowed.includes("@mdx-js/react")
    ? `  // The MDX compiler introduces the provider after Vite scans imports.
  // Late discovery can reload the Worker mid-render or split React at hydration.
  const provider = { include: ["@mdx-js/react"] };
  const enabled = (deps) => !deps?.noDiscovery && !deps?.disabled &&
    !deps?.exclude?.includes("@mdx-js/react");
  const needsProvider = (deps) => enabled(deps) && !deps?.include?.includes("@mdx-js/react");
  const serverDeps = merged.environments?.ssr?.optimizeDeps;
  if (enabled(merged.optimizeDeps) && enabled(merged.ssr?.optimizeDeps) && needsProvider(serverDeps)) {
    merged.environments = mergeConfig(merged.environments ?? {}, { ssr: { optimizeDeps: provider } });
  }
  if (needsProvider(merged.optimizeDeps) && enabled(merged.environments?.client?.optimizeDeps)) {
    merged.optimizeDeps = mergeConfig(merged.optimizeDeps ?? {}, provider);
  }
`
    : ""
}  const ownServer = merged.server ?? {};
  const { host: _host, port: _port, strictPort: _strictPort, fs: _fs, watch: _watch, hmr: _hmr, ...keptServer } = ownServer;
  const ownWorkerPlugins = own?.worker?.plugins;
  return {
    ...merged,
    root: workspaceRoot,
    base: "/",
    cacheDir: depsCacheDir,
    plugins: [
      importGuard,
      previewRequestTracePlugin,
      previewKeepIdleConnectionsPlugin,
      previewServerSourcePlugin,
      previewSvgIsolationPlugin,
      previewContentPlugin,
      previewHttpHmrPlugin,
      previewSsrRouteDeletePlugin,
      previewContentWritePlugin,
      previewRouteEvidenceTokenPlugin,${options.siteD1 ? "\n      siteD1MigrationsPlugin," : ""}
      ...(merged.plugins ?? []),
    ],
    // Every Web Worker bundle as the build has it: the resolved-path guard
    // first, ahead of the project's own worker plugins.
    worker: {
      ...merged.worker,
      plugins: () => [
        ${nativeImportGuardPluginSource({ hookOrderPre: true })},
        ...(typeof ownWorkerPlugins === "function" ? ownWorkerPlugins() ?? [] : []),
      ],
    },
    server: {
      ...keptServer,
      // The port the transport exposes, or none.
      strictPort: true,
      // Only the workspace and the pinned toolchain are readable over HTTP.
      fs: { strict: true, allow: ${JSON.stringify(options.fsAllow)} },
      // A container's writes arrive through the Sandbox API, not as
      // filesystem events; the local transport overrides this. A save's
      // temporary file is none of the Theme's.
      watch: { usePolling: true, interval: 100, ignored: [${ATOMIC_WRITE_TEMP_PATTERN}] },
      hmr: { path: ${JSON.stringify(THEME_PREVIEW_SERVER_HMR_PATH)} },
    },
  };
};
`;
}

/**
 * The workspace of an own-config Start Live Preview; see the comment at the
 * top. Refuses whatever the native build would refuse, with the build's own
 * message.
 */
export function planNativeStartPreviewWorkspace(
  input: PlanThemeWorkspaceInput,
): PrepareThemeWorkspaceResult {
  const textFiles = input.files.flatMap((file) =>
    isBinaryWorkspaceFile(file)
      ? []
      : [{ path: file.path.replace(/\\/g, "/"), content: file.content }],
  );
  // Its own installed set, for a Theme that brings one
  // (theme-dependency-install.ts); else what the platform approved.
  const allowedPackages = nativeAllowedPackages(
    input.allowedPackages ?? input.approvedDependencies,
  );
  // The build's own plan, for its checks and its checked Wrangler copy. Its
  // workspace is not the preview's: the preview keeps editor markers.
  const build = planNativeStartBuild(textFiles, { allowedPackages });
  if (!build.ok) return refuse(build.message);
  const copyFile = build.workspaceFiles.find(
    (file) => file.path === NATIVE_WRANGLER_CONFIG_PATH,
  );
  let buildCopy: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = copyFile ? JSON.parse(copyFile.content) : null;
    buildCopy =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
  } catch {
    buildCopy = null;
  }
  if (!buildCopy) {
    return refuse(
      "NATIVE_WRANGLER_CONFIG: The build's copy of the project's Wrangler config could not be read.",
    );
  }
  const configPaths = themeOwnStartConfigPaths(textFiles);
  // planNativeStartBuild admitted exactly one.
  const viteConfigPath = configPaths.find((path) =>
    path.startsWith("vite.config."),
  )!;

  // The site's own bindings, read from the author's Wrangler config as the
  // build reads them; the build's plan above already held it to the
  // contract, so a failure here is the same refusal.
  let siteBindings: SiteBindingDeclaration | null;
  try {
    siteBindings = nativeStartSiteBindings(textFiles);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  const siteD1Target = siteBindings ? previewD1MigrationsTarget(siteBindings) : null;
  const siteD1Directory = siteD1Target
    ? normalizeSiteMigrationsDir(siteD1Target.sourceDir)
    : null;
  const siteD1 =
    siteD1Target && siteD1Directory
      ? { binding: siteD1Target.binding, directory: siteD1Directory }
      : null;

  const base = planOwnConfigStartPreviewWorkspace(input, {
    serverEntry: serverEntryFromCopy(buildCopy.main, textFiles),
    ...(siteD1 ? { siteD1Migrations: true } : {}),
  });
  if (!base.ok) return base;
  if (!base.routeRegistry) {
    return refuse(
      "NATIVE_START_ROUTES: This Theme carries its own build configuration but has no TanStack Start routes under src/routes/. A Theme with its own configuration is previewed by running its Start server.",
    );
  }

  const at = (relative: string) => `${WORKSPACE_ROOT}/${relative}`;
  const authoredByPath = new Map(textFiles.map((file) => [file.path, file]));
  const workspaceFiles: ThemeWorkspacePlanFile[] = [...base.workspaceFiles];
  const add = (relative: string, content: string) =>
    workspaceFiles.push({ path: at(relative), content });
  // Nitro calls Start directly in dev, bypassing the preview Worker's
  // content and outbound guards. Only the disposable preview uses Morph's
  // checked workerd host. The source revision and Nitro build stay intact.
  const preset = startWorkersPreset(
    new Map(textFiles.map(({ path, content }) => [path, content])),
    "file://" + SANDBOX_TOOLCHAIN_ROOT + "/node_modules/@cloudflare/vite-plugin/dist/index.mjs",
  );
  for (const path of configPaths) {
    add(
      path,
      preset?.path === path
        ? preset.content
        : authoredByPath.get(path)!.content,
    );
  }
  const hostWorkspaceRoot = input.hostWorkspaceRoot ?? WORKSPACE_ROOT;
  const toolchainRoot = input.toolchainRoot ?? SANDBOX_TOOLCHAIN_ROOT;
  // The shim and the wrapper share it: the wrapper's mark check knows a
  // Cloudflare plugin made through this preview's checked call.
  const nonce = input.buildId;
  add(
    NATIVE_PREVIEW_CONFIG_PATH,
    nativePreviewConfigSource({
      themeConfigPath: viteConfigPath,
      mdxReactProvider: /\bproviderImportSource\s*:\s*["']@mdx-js\/react["']/.test(
        authoredByPath.get(viteConfigPath)!.content,
      ),
      allowedPackages,
      fsAllow: themePreviewFsAllowRoots({ hostWorkspaceRoot, toolchainRoot }),
      toolchainRoot,
      hostWorkspaceRoot,
      nonce,
      siteD1,
    }),
  );
  add(
    NATIVE_PREVIEW_WRANGLER_PATH,
    previewWranglerSource(buildCopy, input.buildId, siteBindings),
  );
  add(NATIVE_PREVIEW_HOOKS_PATH, previewHooksSource());
  add(
    NATIVE_PREVIEW_LOADER_PATH,
    nativeBuildLoaderSource({
      adapterOptions: { configFile: viteConfigPath, nonce },
      livePreview: true,
    }),
  );

  const proxies = configDeclaresViteProxy(
    textFiles.find((file) => file.path === viteConfigPath)?.content ?? "",
  );
  const previewWarnings = [
    ...base.previewWarnings,
    ...(proxies.length > 0
      ? [
          {
            path: viteConfigPath,
            message: `The Theme declares ${proxies.join(" and ")}. Live Preview refuses outbound requests and the published site does not run Vite's proxy; these settings cannot be used here.`,
          },
        ]
      : []),
  ];
  return {
    ...base,
    workspaceFiles,
    workspaceFingerprint: themeWorkspaceFingerprint(workspaceFiles),
    previewWarnings,
    previewBridge: previewBridgeIdentity(workspaceFiles, WORKSPACE_ROOT, {
      startPreview: true,
    }),
    devServer: NATIVE_START_PREVIEW_DEV_SERVER,
  };
}
