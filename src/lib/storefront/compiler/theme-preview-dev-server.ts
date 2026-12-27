/**
 * Root of the TanStack Start toolchain in `Dockerfile.sandbox`: only a default,
 * for callers that name no root (tests). Sandbox builds and previews always
 * pass the root from the toolchain registry (theme-toolchains.ts), and a test
 * keeps this literal equal to the registry's Start root. A literal, because
 * this module stays self-contained.
 *
 * Theme source can never install packages during a request, so every module a
 * Theme is allowed to import already lives in its toolchain when the
 * container starts.
 */
import type { Plugin } from "vite";

import { PREVIEW_SERVED_WRITES_TIMING } from "@/lib/storefront/editor/preview-protocol";

export const SANDBOX_TOOLCHAIN_ROOT =
  "/opt/morph-toolchain/tanstack-start-1.170";

/** Browser HTTP access must not expose server-only source, including Vite's
 * inline sourcesContent maps and ?raw responses. SSR module-runner transforms
 * do not pass through this HTTP middleware and remain available to Start.
 * Keep this factory self-contained: the container config emits the same code.
 */
export function themePreviewServerSourcePlugin(): Plugin {
  return {
    name: "morph-preview-server-source-boundary",
    enforce: "pre",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        let pathname: string;
        try {
          pathname = decodeURIComponent(
            (request.url ?? "").split(/[?#]/, 1)[0]!,
          );
        } catch {
          response.statusCode = 400;
          response.end("Invalid request path");
          return;
        }
        if (!/\.server\.[cm]?[jt]sx?(?:\.map)?$/i.test(pathname)) {
          next();
          return;
        }
        response.statusCode = 403;
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("Content-Type", "text/plain; charset=utf-8");
        response.end("Server-only source is not available over HTTP");
      });
    },
  };
}

export function themePreviewServerSourcePluginSource(): string {
  return `(${themePreviewServerSourcePlugin.toString()})()`;
}

/**
 * URL namespace owned by the Theme's Vite server.
 *
 * In local development the Morph app and the exposed container both enter
 * through the same outer Vite process on port 3000. A root-relative Vite URL
 * such as `/node_modules/.vite/deps/react.js` is otherwise consumed by that
 * outer server before the hostname-aware Worker proxy can see it. The result
 * is a page from the Theme server importing React from Morph's optimizer.
 * Keeping every Theme dev asset under one prefix lets the outer server pass
 * the request through to the preview-host proxy as intended.
 */
export const THEME_PREVIEW_SERVER_BASE_PATH = "/__morph-theme-preview__/";

/**
 * HMR path relative to the preview base. Vite prefixes `server.hmr.path` with
 * `base`, so passing the full namespace here would duplicate it.
 */
export const THEME_PREVIEW_SERVER_HMR_PATH = "hmr";

/**
 * Module specifiers Vite's own dev server asks for, which a build never does.
 *
 * A dev server injects its HMR client and the React Refresh runtime into the
 * page, and serves them from the toolchain through Vite's `/@fs/` prefix. To
 * the dependency enforcer that reads as a Theme reaching into `node_modules`
 * by absolute path, which is exactly what it exists to refuse — so the Live
 * Preview server dies on its own infrastructure before a Theme renders.
 *
 * The allowance is deliberately narrow. It matches `/@fs/` paths under the
 * pinned toolchain only, so it cannot become a general filesystem escape: a
 * Theme asking for `/@fs/etc/passwd`, or for any path outside the toolchain,
 * still hits the containment check. It applies only while Vite is serving;
 * `vite build` must keep refusing every one of these.
 */
export function isPreviewDevInfrastructureSpecifier(source: string): boolean {
  if (typeof source !== "string") return false;
  return source.startsWith(`/@fs${SANDBOX_TOOLCHAIN_ROOT}/node_modules/`);
}

/**
 * The same predicate, emitted as source for a config generated in a container.
 *
 * The generated `vite.config.ts` cannot import Morph's modules, so the rule
 * has to travel as text. Built from the same constant as the in-process
 * predicate above, because two copies of a security boundary drift silently.
 *
 * The toolchain root is a parameter because it is the one thing here that is a
 * property of *where* the server runs; the rule itself is identical in a
 * container and on a checkout.
 */
export function previewDevInfrastructureGuardSource(
  toolchainRoot: string = SANDBOX_TOOLCHAIN_ROOT,
): string {
  return `(source) =>
  typeof source === "string" &&
  source.startsWith(${JSON.stringify(`/@fs${toolchainRoot}/node_modules/`)})`;
}

/**
 * The only roots a dev server may serve files from.
 *
 * `/@fs/` is a dev-server URL, not an import the dependency enforcer can
 * judge: by the time it appears, the question is which files Vite will read
 * off disk. Vite answers that with `server.fs`, so containment for this class
 * of request belongs there and nowhere else. Left unset it falls back to a
 * search for the workspace root, which is a guess — and a guess is not a
 * boundary. Pinned to the workspace plus the toolchain's `node_modules`, so
 * the rest of the image, `/etc` included, is unreachable over HTTP.
 */
export const THEME_PREVIEW_FS_ALLOW_ROOTS: readonly string[] =
  themePreviewFsAllowRoots();

/**
 * Both roots of the same rule, for a server that is not the container.
 *
 * The guard above and this list answer "where does this server run", not "what
 * may it reach": a local server has the workspace in a checkout directory and
 * the pinned packages in that checkout's own `node_modules`, and the boundary
 * it needs is the same shape — the workspace, plus the toolchain, and nothing
 * else. One function so the two roots cannot be half-updated, and so the
 * container's answer above is this call with no arguments rather than a second
 * copy of it.
 */
export function themePreviewFsAllowRoots({
  hostWorkspaceRoot = "/workspace",
  toolchainRoot = SANDBOX_TOOLCHAIN_ROOT,
}: {
  hostWorkspaceRoot?: string;
  toolchainRoot?: string;
} = {}): readonly string[] {
  return [hostWorkspaceRoot, `${toolchainRoot}/node_modules`];
}

/**
 * Packages the dev server must not hand to esbuild for dependency
 * pre-bundling.
 *
 * Pre-bundling runs esbuild directly and never calls a Rollup plugin's
 * `resolveId`, so the preview's server-API stubs do not apply to anything
 * pre-bundled. Start's storage context then reaches a real `node:async_hooks`,
 * Vite externalizes it for the browser, and the preview dies on
 * `AsyncLocalStorage is not a constructor` — a module the preview never runs.
 *
 * Excluding these keeps them on the normal resolve path, where the stub plugin
 * is the thing that answers. Ignored by `vite build`, which has no
 * pre-bundling step for them.
 */
export const THEME_PREVIEW_DEP_OPTIMIZE_EXCLUDES: readonly string[] = [
  "@tanstack/react-start",
  "@tanstack/react-start/server",
  "@tanstack/start-client-core",
  "@tanstack/start-fn-stubs",
  // The packages that actually reach for `node:async_hooks`. Listing only the
  // entry point a Theme imports was not enough: these are pulled in
  // transitively, pre-bundled on their own, and the stub never saw them — the
  // preview then failed on a module it had a replacement for all along.
  "@tanstack/start-storage-context",
  "@tanstack/start-server-core",
];

/**
 * Dependencies the Live Preview pre-bundles although nothing a Theme imports
 * names them, because excluded packages reach them.
 *
 * `@tanstack/start-client-core` and `@tanstack/react-start-client` import
 * `@tanstack/router-core`. With those excluded, Vite never discovered it, and
 * the browser fetched its 34 internal modules one by one through the preview
 * proxy — the last requests to finish, 45-54 s into opening the editor, in
 * three measured runs (see the progress log). Pre-bundled, they are one
 * module. `@tanstack/react-router`, which Vite does discover, also carried a
 * copy of it inside its own bundle; with an entry of its own, both are meant
 * to share one.
 *
 * Only the entries the preview's browser code uses. `ssr/server` is left out:
 * it is the one that reaches Node built-ins, and nothing in the preview loads
 * it. None of these is on the stubbed path above — router-core imports no
 * Start server API — so pre-bundling them cannot bypass a stub. One package
 * at a time, measured before and after; add others only on the same evidence.
 */
export const THEME_PREVIEW_DEP_OPTIMIZE_INCLUDES: readonly string[] = [
  "@tanstack/router-core",
  "@tanstack/router-core/ssr/client",
  "@tanstack/router-core/isServer",
];

/**
 * Window event the preview's Vite client fires when a hot update could not be
 * applied — a module it fetched answered with an error, usually because it no
 * longer compiles.
 *
 * Vite's own answer is to keep the previous page and raise its overlay from
 * the error it broadcasts. Here that broadcast reaches the page only through
 * the HTTP relay, which is read when the editor writes, so the overlay never
 * comes and the page would go on showing source that no longer exists. The
 * page's first script reloads it instead (theme-preview-diagnostic-script):
 * the module it then cannot load is reported like any page that cannot come
 * up, which the editor explains and recovers from once a fix is written.
 */
export const THEME_PREVIEW_HMR_FAILED_EVENT =
  "morph:storefront-preview-hmr-failed";

/** Lets the current document keep its editor channel across Vite's reload. */
export const THEME_PREVIEW_BEFORE_HMR_RELOAD_EVENT =
  "morph:storefront-preview-before-hmr-reload";

/**
 * Source of the Live Preview's HTTP HMR relay, a Vite plugin object
 * expression for a generated config.
 *
 * Cloudflare's local preview-port bridge cannot carry Vite's HMR WebSocket
 * reliably. The relay keeps Vite's own update calculation and browser
 * handler, but moves each payload across an HTTP request on the
 * already-isolated preview origin; the browser still applies the native
 * payload, so component state survives source edits. Shared by every
 * framework's preview config, so each relays the same way.
 */
export function previewHttpHmrPluginSource(): string {
  return `(() => {
  let unaffected = 0;
  let affecting = 0;
  let environments = [];
  let publicDir = "";
  return {
  name: "morph-preview-http-hmr",
  enforce: "post",
  configureServer(server) {
    environments = Object.values(server.environments);
    publicDir = server.config.publicDir;
    let sequence = 0;
    const entries = [];
    const waiters = new Set();
    // Written files Vite handled that no module graph holds (a README, a
    // migration, .gitignore). Vite sends the page nothing for one, so the
    // page is told of it here: a write that needed no update, not one lost.
    // A file a page may show is counted apart: were nothing sent for one, the
    // page would still show the old.
    unaffected = 0;
    affecting = 0;
    let quietTimer = null;
    const wakeAfterQuiet = () => {
      if (quietTimer !== null) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => {
        quietTimer = null;
        for (const wake of waiters) wake();
        waiters.clear();
      }, 120);
    };
    const hot = server.environments.client.hot;
    const send = hot.send.bind(hot);
    hot.send = (payload, ...rest) => {
      if (payload && typeof payload === "object" && payload.type !== "connected") {
        sequence += 1;
        entries.push({ sequence, payload });
        if (entries.length > 500) entries.splice(0, entries.length - 500);
        wakeAfterQuiet();
      }
      return send(payload, ...rest);
    };
    // A page is told how far the relay was when it was asked for. A file
    // written while the page is on its way sends its update to a document that
    // is leaving, and the next one starts from the relay's position when it
    // runs, which is after it. Added when the headers are sent, because a
    // Theme's Worker sends a Server-Timing of its own in place of one set here.
    const nameWrites = (res, writes) => {
      const writeHead = res.writeHead;
      res.writeHead = function (status, ...rest) {
        res.writeHead = writeHead;
        const headers = rest.at(-1);
        if (headers && typeof headers === "object") {
          rest.pop();
          const pairs = !Array.isArray(headers)
            ? Object.entries(headers)
            : Array.isArray(headers[0])
              ? headers
              : headers.flatMap((name, index) =>
                  index % 2 === 0 ? [[name, headers[index + 1]]] : [],
                );
          const sent = new Set();
          for (const [name, value] of pairs) {
            if (value === undefined) continue;
            const key = String(name).toLowerCase();
            if (sent.has(key)) res.appendHeader(name, value);
            else res.setHeader(name, value);
            sent.add(key);
          }
        }
        res.appendHeader("Server-Timing", ${JSON.stringify(PREVIEW_SERVED_WRITES_TIMING)} + ';desc="' + writes + '"');
        return writeHead.call(res, status, ...rest);
      };
    };
    server.middlewares.use((req, res, next) => {
      const url = new URL(req.url || "/", "http://preview.invalid");
      if (
        url.pathname !== "/__morph-theme-preview__/_morph/hmr" &&
        url.pathname !== "/_morph/hmr"
      ) {
        if (req.method === "GET" && /\\btext\\/html\\b/.test(req.headers.accept || "")) {
          nameWrites(res, sequence + "." + affecting);
        }
        return next();
      }
      const after = Number(url.searchParams.get("after") || "0");
      const respond = () => {
        if (res.writableEnded) return;
        res.statusCode = 200;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.setHeader("cache-control", "no-store");
        res.end(JSON.stringify({
          sequence,
          unaffected,
          affecting,
          entries: entries.filter((entry) => entry.sequence > after),
        }));
      };
      if (url.searchParams.has("cursor") || entries.some((entry) => entry.sequence > after)) {
        setTimeout(respond, quietTimer === null ? 0 : 140);
        return;
      }
      waiters.add(respond);
      setTimeout(() => {
        waiters.delete(respond);
        respond();
      }, 5_000);
    });
  },
  hotUpdate({ file }) {
    // Asked of every environment's graph: a page can show what only the
    // server read. A public file is in none, and a page can show it too. The
    // package files name what every module is made of.
    if (this.environment.name !== "client") return;
    if (
      (publicDir && file.startsWith(publicDir.replace(/\\\\/g, "/") + "/")) ||
      /\\/(?:package\\.json|package-lock\\.json|npm-shrinkwrap\\.json|pnpm-lock\\.yaml|yarn\\.lock|bun\\.lockb?)$/.test(file) ||
      environments.some((environment) => environment.moduleGraph?.getModulesByFile(file)?.size)
    ) {
      affecting += 1;
    } else {
      unaffected += 1;
    }
  },
  // After Vite has given every import its address, so the edits below are to
  // what the browser is sent.
  transform: { order: "post", handler(code, id) {
    if (!id.replace(/\\\\/g, "/").endsWith("/vite/dist/client/client.mjs")) {
      if (!code.includes("__vite_react_currentExports")) return null;
      // React Refresh has each module import itself, at the address Vite
      // gives it now. Written to since its importer was served, that is not
      // the address the browser asked for, and the browser runs the file
      // twice: a Theme's own client entry then hydrates the page twice and
      // breaks it (vitejs/vite#24142). A module's own address is always the
      // one it was loaded from.
      const own = code
        .replace(/^import \\* as __vite_react_currentExports from "[^"\\n]+";$/m, "")
        .replace(
          "const currentExports = __vite_react_currentExports;\\n  queueMicrotask(() => {",
          "\\n  import(import.meta.url).then((currentExports) => {",
        );
      return own.includes("__vite_react_currentExports") ? null : { code: own, map: null };
    }
    const connect = "transport.connect(createHMRHandler(handleMessage));";
    const failedUpdate = "warnFailedUpdate(err, path) {";
    const reload = "timer = setTimeout(() => {\\n\\t\\t\\tlocation.reload();";
    // Each edit lands on exactly one place it was written for. A client that
    // lost one, or grew a second, is not the one these edits fit: serving
    // it refuses loudly instead of editing the wrong line.
    const once = (needle) => code.split(needle).length === 2;
    if (!once(connect) || !once(failedUpdate) || !once(reload)) {
      throw new Error("MORPH_PREVIEW_HMR_CLIENT_CONTRACT_CHANGED");
    }
    return {
      code: code
        .replace(
          connect,
          "globalThis.__morphApplyViteHmrPayload = (payload) => handleMessage(payload);",
        )
        .replace(
          reload,
          reload.replace(
            "location.reload();",
            'if (globalThis.dispatchEvent(new Event(${JSON.stringify(THEME_PREVIEW_BEFORE_HMR_RELOAD_EVENT)}, { cancelable: true }))) location.reload();',
          ),
        )
        .replace(
          failedUpdate,
          failedUpdate +
            ' try { globalThis.dispatchEvent(new Event(${JSON.stringify(THEME_PREVIEW_HMR_FAILED_EVENT)})); } catch {}',
        ),
      map: null,
    };
  } },
};
})()`;
}

/**
 * Source of the SSR deleted-route HMR guard for Start Live Preview configs.
 *
 * When a flat fixed-page route (`<root>/src/routes/<slug>.tsx`) is deleted,
 * Vite's `moduleGraph.onFileDelete` clears the route from its split
 * sub-modules' `importers` set before `hotUpdate` runs, leaving the split
 * module unaccepted with zero importers so `propagateUpdate` broadcasts a
 * `full-reload` on the `ssr` environment and wipes the entire SSR ModuleRunner
 * cache right before `routeTree.gen.ts` is regenerated. Invalidating those
 * isolated route modules cleanly and returning `[]` avoids that cache wipe
 * while failing closed whenever any external code module still imports the
 * file. File-only watch entries (`id === null`) created by CSS scanners such as
 * `@tailwindcss/vite` are permitted when imported only by `.css` stylesheets.
 */
export function themePreviewSsrRouteDeletePluginSource(
  hostWorkspaceRoot = "/workspace",
): string {
  const normalizedRoot =
    hostWorkspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  const basePrefix = normalizedRoot === "/" ? "" : normalizedRoot;
  const routesPrefix = `${basePrefix}/src/routes/`;
  const routeTreeFile = `${basePrefix}/src/routeTree.gen.ts`;
  return `{
  name: "morph-preview-ssr-route-delete",
  enforce: "post",
  hotUpdate({ type, file, modules, timestamp }) {
    if (
      this.environment?.name !== "ssr" ||
      type !== "delete" ||
      typeof file !== "string"
    ) {
      return;
    }
    const normalizedFile = file.replace(/\\\\/g, "/");
    const routesPrefix = ${JSON.stringify(routesPrefix)};
    const routeTreeFile = ${JSON.stringify(routeTreeFile)};
    if (!normalizedFile.startsWith(routesPrefix)) return;
    const relativeRoute = normalizedFile.slice(routesPrefix.length);
    if (
      !/^[a-z0-9][a-z0-9-]*\\.tsx$/.test(relativeRoute) ||
      relativeRoute === "index.tsx"
    ) {
      return;
    }
    if (!Array.isArray(modules) || modules.length === 0) return;
    for (const mod of modules) {
      if (
        typeof mod?.file !== "string" ||
        mod.file.replace(/\\\\/g, "/") !== normalizedFile
      ) {
        return;
      }
      const isFileOnlyWatchEntry = mod.id === null;
      for (const importer of mod.importers ?? []) {
        if (typeof importer?.file !== "string") return;
        const importerFile = importer.file.replace(/\\\\/g, "/");
        if (
          importerFile !== routeTreeFile &&
          importerFile !== normalizedFile &&
          !(isFileOnlyWatchEntry && importerFile.endsWith(".css"))
        ) {
          return;
        }
      }
    }
    const invalidated = new Set();
    for (const mod of modules) {
      this.environment.moduleGraph.invalidateModule(mod, invalidated, timestamp, true);
    }
    return [];
  },
}`;
}

/**
 * Source of the plugin that keeps a draft content write from evaluating a
 * Start Live Preview's server modules again.
 *
 * Tailwind registers every file it scans as one the stylesheet depends on,
 * and it scans the workspace, so the two files Core writes a draft's content
 * to are among them. The root route imports the stylesheet, and on a file
 * change Vite drops the server's result for every importer in turn, before
 * any `hotUpdate` hook is asked: a content write dropped the whole server
 * graph. A request arriving while it was evaluated again could be handed a
 * half-evaluated module (vitejs/vite#24157) and answered 500.
 *
 * So the stylesheet's watch entry (`id === null`) for such a file leaves the
 * server graph in `watchChange`, which Vite awaits before that. A module that
 * imports one of the files keeps its own entry and is updated as Vite would
 * update it: the preview Worker reads the newest content. The browser's graph
 * is left alone, where a stylesheet accepts its own update.
 */
export function themePreviewContentWritePluginSource(
  hostWorkspaceRoot: string,
  contentPaths: readonly string[],
): string {
  const normalizedRoot =
    hostWorkspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  const basePrefix = normalizedRoot === "/" ? "" : normalizedRoot;
  const files = contentPaths.map((file) => `${basePrefix}/${file}`);
  return `{
  name: "morph-preview-content-write",
  enforce: "pre",
  // Without it Vite calls watchChange for the browser environment only.
  perEnvironmentWatchChangeDuringDev: true,
  watchChange(id) {
    if (this.environment.name === "client") return;
    const file = String(id).replace(/\\\\/g, "/");
    if (!${JSON.stringify(files)}.includes(file)) return;
    const entries = this.environment.moduleGraph.getModulesByFile(file);
    for (const entry of [...(entries ?? [])]) {
      if (entry.id !== null) continue;
      for (const importer of [...entry.importers]) {
        if (!importer.file?.endsWith(".css")) continue;
        importer.importedModules.delete(entry);
        entry.importers.delete(importer);
      }
      if (entry.importers.size === 0) entries.delete(entry);
    }
  },
}`;
}

/**
 * Internal dev-server -> preview-Worker header carrying bounded `<link rel="modulepreload">`
 * URLs discovered asynchronously from Start's client module graph. Stripped in
 * `__morph_preview_worker.ts` before `startEntry.fetch(...)` so Theme server
 * code never sees it.
 */
export const THEME_PREVIEW_CLIENT_PRELOAD_HEADER =
  "x-morph-preview-client-preload";

export type ThemePreviewStartClientPreloadOptions = Readonly<{
  probePath: string;
  headerName?: string;
  excludedPaths: readonly string[];
}>;

/**
 * Self-contained Vite dev-server plugin (`apply: "serve"`) for TanStack Start
 * Live Previews (managed and native).
 *
 * After the first readiness probe completes (zero `portReadyMs` impact), runs
 * a bounded, single-flight BFS warmup from
 * `/@id/virtual:tanstack-start-dev-client-entry` via `server.environments.client.transformRequest`.
 * On incoming HTML navigations it synchronously attaches fresh, hash-verified
 * URLs in `THEME_PREVIEW_CLIENT_PRELOAD_HEADER` (never awaiting warmup), which
 * the preview Worker turns into `<link rel="modulepreload">` tags before the
 * preview bridge preloads.
 */
export function themePreviewStartClientPreloadPluginSource(
  options: ThemePreviewStartClientPreloadOptions,
): string {
  const headerName = (
    options.headerName ?? THEME_PREVIEW_CLIENT_PRELOAD_HEADER
  ).toLowerCase();
  const excludedSet = options.excludedPaths.map((p) =>
    p.startsWith("/") ? p : `/${p}`,
  );
  return `(() => {
  const clientPreloadProbePath = ${JSON.stringify(options.probePath)};
  const clientPreloadHeaderName = ${JSON.stringify(headerName)};
  const clientPreloadExcludedPaths = new Set(${JSON.stringify(excludedSet)});
  const clientPreloadAllowedPrefixes = [
    "/@fs/",
    "/@id/",
    "/src/",
    "/.morph/",
    "/node_modules/.vite/deps/",
    "/@react-refresh",
    "/@vite/client",
  ];
  const clientPreloadStaticImportRe = /(?:^|[;\\n])\\s*(?:import|export)\\s+(?!type\\b)(?:[^;\\n"']*?\\s+from\\s+)?["'](\\/[^"']+)["']/g;
  const clientPreloadDynamicImportRe = /\\bimport\\s*\\(\\s*["'](\\/[^"']+)["']\\s*\\)/g;
  const clientPreloadIgnoredExtRe = /\\.(?:css|scss|sass|less|styl|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|json|glb|gltf|mp4|webm|wasm)$/i;
  const clientPreloadHtmlIgnoredExtRe = /\\.(?:[cm]?[jt]sx?|css|scss|sass|less|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|json|glb|gltf|mp4|webm|wasm|xml|txt)$/i;
  const clientPreloadEntryUrl = "/@id/virtual:tanstack-start-dev-client-entry";
  const clientPreloadMaxModules = 40;
  const clientPreloadMaxDepth = 12;
  const clientPreloadConcurrency = 6;
  const clientPreloadBudgetMs = 2500;

  return {
    name: "morph-preview-start-client-preload",
    enforce: "pre",
    apply: "serve",
    configureServer(server) {
      const clientEnv = server.environments && server.environments.client;
      if (!clientEnv || typeof clientEnv.transformRequest !== "function") return;

      let clientPreloadUrls = [];
      let clientPreloadWarmupStarted = false;
      let clientPreloadWarming = null;
      let clientPreloadGeneration = 0;
      let clientPreloadRewarmPending = false;
      let clientPreloadDebounceTimer = null;
      let clientPreloadHtmlInFlight = 0;

      const normalizedCacheDir =
        server.config && typeof server.config.cacheDir === "string" && server.config.cacheDir
          ? server.config.cacheDir.replace(/\\\\/g, "/").replace(/\\/+$/, "")
          : "";

      const isIgnorableWatchPath = (filePath) => {
        if (typeof filePath !== "string" || !filePath) return false;
        const normalized = filePath.replace(/\\\\/g, "/");
        if (
          normalizedCacheDir &&
          (normalized === normalizedCacheDir || normalized.startsWith(normalizedCacheDir + "/"))
        ) {
          return true;
        }
        if (
          normalized.includes("/.morph/vite-cache/") ||
          normalized.includes("/node_modules/")
        ) {
          return true;
        }
        if (
          normalized.endsWith("/.morph-preview-content.json") ||
          normalized.endsWith("/.morph/preview-route-manifest.json") ||
          normalized.endsWith("/.morph/workspace-fingerprint")
        ) {
          return true;
        }
        return /\\.(?:tmp|temp)(?:\\.[^/]+)?$|~$/i.test(normalized);
      };

      const getDepsMetadata = () =>
        (clientEnv.depsOptimizer && clientEnv.depsOptimizer.metadata) || null;

      const isAllowedModuleUrl = (raw) => {
        if (typeof raw !== "string") return false;
        if (!raw.startsWith("/") || raw.startsWith("//") || raw.length > 512) return false;
        if (/[\\r\\n"'<>]/.test(raw)) return false;
        const clean = raw.split(/[?#]/, 1)[0];
        if (!clean || clientPreloadIgnoredExtRe.test(clean)) return false;
        if (clean.startsWith("/__morph-theme-preview__/")) return false;
        if (clean.startsWith("/src/morph/preview/")) return false;
        if (clientPreloadExcludedPaths.has(clean)) return false;
        return clientPreloadAllowedPrefixes.some((prefix) =>
          prefix.endsWith("/") ? clean.startsWith(prefix) : clean === prefix,
        );
      };

      const isUrlHashFresh = (raw, meta) => {
        const match = /[?&]v=([0-9a-f]+)/i.exec(raw);
        if (!match) return true;
        if (!meta) return false;
        const hash = match[1];
        const clean = raw.split(/[?#]/, 1)[0] || "";
        if (clean.includes("/.vite/deps/")) {
          const basename = clean.slice(clean.lastIndexOf("/") + 1);
          const suffix = "/" + basename;
          for (const bucket of [meta.optimized, meta.chunks, meta.discovered]) {
            if (!bucket || typeof bucket !== "object") continue;
            const isDiscovered = bucket === meta.discovered;
            for (const info of Object.values(bucket)) {
              if (!info || typeof info !== "object" || typeof info.file !== "string") continue;
              const normFile = info.file.replace(/\\\\/g, "/");
              if (normFile === basename || normFile.endsWith(suffix)) {
                if (isDiscovered && info.processing) return false;
                return info.browserHash === hash;
              }
            }
          }
        }
        return meta.browserHash === hash;
      };

      const unwrapModuleUrl = (url) =>
        url.startsWith("/@id/") ? url.slice(5).replace("__x00__", "\\0") : url;

      const isOptimizedDepUrl = (url) =>
        typeof url === "string" && url.includes("/.vite/deps/");

      const extractImports = (code, url) => {
        const source =
          typeof url === "string" && url.includes("/.vite/deps/")
            ? code.slice(0, 8192)
            : code;
        const found = [];
        for (const re of [clientPreloadStaticImportRe, clientPreloadDynamicImportRe]) {
          re.lastIndex = 0;
          let match;
          while ((match = re.exec(source)) !== null) {
            const spec = match[1];
            if (spec && isAllowedModuleUrl(spec)) found.push(spec);
          }
        }
        return found;
      };

      const invalidateCache = () => {
        clientPreloadGeneration += 1;
        clientPreloadUrls = [];
        if (clientPreloadWarming) {
          clientPreloadRewarmPending = true;
        } else {
          clientPreloadWarmupStarted = false;
        }
      };

      const scheduleWarmup = (delayMs = 0) => {
        if (clientPreloadWarming) return;
        clientPreloadWarmupStarted = true;
        if (clientPreloadDebounceTimer !== null) {
          clearTimeout(clientPreloadDebounceTimer);
          clientPreloadDebounceTimer = null;
        }
        if (delayMs > 0) {
          const timer = setTimeout(() => {
            clientPreloadDebounceTimer = null;
            void runWarmup();
          }, delayMs);
          if (timer && typeof timer.unref === "function") timer.unref();
          clientPreloadDebounceTimer = timer;
          return;
        }
        setImmediate(() => {
          void runWarmup();
        });
      };

      const waitBounded = (promiseLike) =>
        Promise.race([
          Promise.resolve(promiseLike).catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, clientPreloadBudgetMs)),
        ]);

      const waitPendingDepOptimization = async () => {
        const meta = getDepsMetadata();
        if (!meta || !meta.discovered || typeof meta.discovered !== "object") return;
        const pending = [];
        for (const info of Object.values(meta.discovered)) {
          if (info && info.processing && typeof info.processing.then === "function") {
            pending.push(info.processing);
          }
        }
        if (pending.length > 0) {
          await waitBounded(Promise.allSettled(pending));
        }
      };

      const executeWarmup = async (myGen, attempt) => {
        if (typeof clientEnv.waitForRequestsIdle === "function") {
          await waitBounded(clientEnv.waitForRequestsIdle());
        }
        if (clientEnv.depsOptimizer && clientEnv.depsOptimizer.scanProcessing) {
          await waitBounded(clientEnv.depsOptimizer.scanProcessing);
        }
        await waitPendingDepOptimization();
        if (myGen !== clientPreloadGeneration) return;
        if (clientPreloadHtmlInFlight > 0) {
          if (clientPreloadUrls.length === 0) clientPreloadRewarmPending = true;
          return;
        }
        const bfsStartedAt = Date.now();
        const visited = new Set();
        const discovered = [];
        const queue = [{ url: clientPreloadEntryUrl, depth: 0 }];
        while (
          queue.length > 0 &&
          discovered.length < clientPreloadMaxModules &&
          Date.now() - bfsStartedAt < clientPreloadBudgetMs
        ) {
          if (clientPreloadHtmlInFlight > 0) {
            if (clientPreloadUrls.length === 0) clientPreloadRewarmPending = true;
            return;
          }
          const batch = [];
          while (queue.length > 0 && batch.length < clientPreloadConcurrency) {
            const item = queue.shift();
            if (!item || visited.has(item.url) || item.depth > clientPreloadMaxDepth) continue;
            visited.add(item.url);
            if (isOptimizedDepUrl(item.url)) {
              if (
                discovered.length < clientPreloadMaxModules &&
                !discovered.includes(item.url) &&
                isAllowedModuleUrl(item.url)
              ) {
                discovered.push(item.url);
              }
              continue;
            }
            batch.push(item);
          }
          if (batch.length === 0) continue;
          const results = await Promise.all(
            batch.map(async (item) => {
              let timer;
              try {
                const transformed = await Promise.race([
                  clientEnv.transformRequest(unwrapModuleUrl(item.url)),
                  new Promise((resolve) => {
                    timer = setTimeout(() => resolve(null), 1000);
                    if (timer && typeof timer.unref === "function") timer.unref();
                  }),
                ]);
                return { item, code: transformed && typeof transformed.code === "string" ? transformed.code : "" };
              } catch {
                return { item, code: "" };
              } finally {
                if (timer !== undefined) clearTimeout(timer);
              }
            }),
          );
          if (myGen !== clientPreloadGeneration) return;
          if (clientPreloadHtmlInFlight > 0) {
            if (clientPreloadUrls.length === 0) clientPreloadRewarmPending = true;
            return;
          }
          for (const { item, code } of results) {
            if (item.url !== clientPreloadEntryUrl && discovered.length < clientPreloadMaxModules) {
              if (!discovered.includes(item.url) && isAllowedModuleUrl(item.url)) {
                discovered.push(item.url);
              }
            }
            if (!code || item.depth >= clientPreloadMaxDepth) continue;
            for (const nextUrl of extractImports(code, item.url)) {
              if (!visited.has(nextUrl)) {
                queue.push({ url: nextUrl, depth: item.depth + 1 });
              }
            }
          }
        }
        if (myGen === clientPreloadGeneration && discovered.length > 0) {
          await waitPendingDepOptimization();
          if (myGen !== clientPreloadGeneration) return;
          const ordered = [clientPreloadEntryUrl, ...discovered].slice(0, clientPreloadMaxModules);
          const meta = getDepsMetadata();
          const freshOrdered = ordered.filter((u) => isUrlHashFresh(u, meta));
          if (freshOrdered.length === ordered.length || attempt >= 1) {
            clientPreloadUrls = freshOrdered;
          } else {
            await waitPendingDepOptimization();
            if (myGen !== clientPreloadGeneration) return;
            await executeWarmup(myGen, attempt + 1);
          }
        }
      };

      const runWarmup = async () => {
        if (clientPreloadWarming) return clientPreloadWarming;
        const myGen = clientPreloadGeneration;
        clientPreloadWarming = (async () => {
          try {
            await executeWarmup(myGen, 0);
          } catch {
            // Warmup is best-effort only; never disturb preview serving.
          } finally {
            clientPreloadWarming = null;
            if (clientPreloadRewarmPending && clientPreloadHtmlInFlight === 0) {
              clientPreloadRewarmPending = false;
              scheduleWarmup(50);
            }
          }
        })();
        return clientPreloadWarming;
      };

      if (server.watcher && typeof server.watcher.on === "function") {
        const onWatchEvent = (filePath) => {
          if (!isIgnorableWatchPath(filePath)) invalidateCache();
        };
        server.watcher.on("change", onWatchEvent);
        server.watcher.on("add", onWatchEvent);
        server.watcher.on("unlink", onWatchEvent);
      }

      const stripRequestHeader = (req, lowerName) => {
        if (req.headers) {
          for (const key of Object.keys(req.headers)) {
            if (key.toLowerCase() === lowerName) {
              delete req.headers[key];
            }
          }
        }
        if (Array.isArray(req.rawHeaders)) {
          const kept = [];
          for (let i = 0; i < req.rawHeaders.length; i += 2) {
            const key = req.rawHeaders[i];
            if (typeof key === "string" && key.toLowerCase() === lowerName) {
              continue;
            }
            kept.push(key, req.rawHeaders[i + 1]);
          }
          req.rawHeaders = kept;
        }
      };

      const setRequestHeader = (req, lowerName, value) => {
        stripRequestHeader(req, lowerName);
        if (req.headers) {
          req.headers[lowerName] = value;
        }
        if (Array.isArray(req.rawHeaders)) {
          req.rawHeaders.push(lowerName, value);
        }
      };

      server.middlewares.use((req, res, next) => {
        stripRequestHeader(req, clientPreloadHeaderName);
        const rawUrl = req.url || "/";
        const pathname = rawUrl.split(/[?#]/, 1)[0] || "/";
        if (pathname === clientPreloadProbePath) {
          if (!clientPreloadWarmupStarted) {
            res.once("finish", scheduleWarmup);
          }
          next();
          return;
        }
        const accept = String((req.headers && req.headers.accept) || "");
        if (
          req.method === "GET" &&
          accept.includes("text/html") &&
          !pathname.startsWith("/@") &&
          !pathname.startsWith("/src/") &&
          !pathname.startsWith("/.morph/") &&
          !pathname.startsWith("/node_modules/") &&
          !pathname.startsWith("/__morph-theme-preview__/") &&
          !clientPreloadHtmlIgnoredExtRe.test(pathname)
        ) {
          clientPreloadHtmlInFlight += 1;
          let htmlDone = false;
          const onHtmlDone = () => {
            if (htmlDone) return;
            htmlDone = true;
            clientPreloadHtmlInFlight = Math.max(0, clientPreloadHtmlInFlight - 1);
            if (
              clientPreloadHtmlInFlight === 0 &&
              clientPreloadRewarmPending &&
              !clientPreloadWarming &&
              clientPreloadUrls.length === 0
            ) {
              clientPreloadRewarmPending = false;
              scheduleWarmup(50);
            }
          };
          if (typeof res.once === "function") {
            res.once("finish", onHtmlDone);
            res.once("close", onHtmlDone);
          } else {
            onHtmlDone();
          }
          const meta = getDepsMetadata();
          const fresh = [];
          let droppedStale = false;
          for (const url of clientPreloadUrls) {
            if (isUrlHashFresh(url, meta)) {
              fresh.push(url);
            } else {
              droppedStale = true;
            }
          }
          if (droppedStale) {
            invalidateCache();
            clientPreloadRewarmPending = true;
          } else if (fresh.length > 0 && req.headers) {
            setRequestHeader(
              req,
              clientPreloadHeaderName,
              JSON.stringify(fresh.slice(0, clientPreloadMaxModules)),
            );
          } else if (!clientPreloadWarmupStarted) {
            clientPreloadRewarmPending = true;
          }
        }
        next();
      });
    },
  };
})()`;
}
