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
 * Start Live Preview client `optimizeDeps` pre-bundling lists (Experiment 2c,
 * with Experiment 2b preserved separately as the explicit fallback group).
 *
 * Unlike the legacy client-only preview, the full Start Live Preview runs
 * Start's server in workerd and does NOT stub Start server APIs on the Rollup
 * path. Even so, `@tanstack/react-start` and `@tanstack/start-client-core`
 * import virtual modules (`#tanstack-start-entry`, `#tanstack-router-entry`)
 * and stay excluded, while `ssr/server` entries reach `node:stream` and are
 * never listed here. Only browser-safe modules without virtual-module imports
 * are pre-bundled so the browser avoids ~90 unbundled `/@fs/` round trips.
 */
export const THEME_PREVIEW_START_CLIENT_OPTIMIZE_BASE_INCLUDES: readonly string[] =
  [
    "@tanstack/router-core",
    "@tanstack/router-core/ssr/client",
    "@tanstack/router-core/isServer",
    "@tanstack/history",
    "seroval",
    "seroval-plugins/web",
    "cookie-es",
  ];

export const THEME_PREVIEW_START_CLIENT_OPTIMIZE_ROUTER_INCLUDES: readonly string[] =
  ["@tanstack/react-router", "@tanstack/react-router/ssr/client"];

export const THEME_PREVIEW_START_CLIENT_OPTIMIZE_INCLUDES: readonly string[] = [
  ...THEME_PREVIEW_START_CLIENT_OPTIMIZE_BASE_INCLUDES,
  ...THEME_PREVIEW_START_CLIENT_OPTIMIZE_ROUTER_INCLUDES,
];

export const THEME_PREVIEW_START_CLIENT_OPTIMIZE_UNEXCLUDES: readonly string[] =
  [
    "@tanstack/router-core",
    "@tanstack/history",
    "seroval",
    "seroval-plugins",
    "cookie-es",
    "@tanstack/react-router",
  ];

export type ThemePreviewStartOptimizeDepsPluginOptions = Readonly<{
  toolchainRoot: string;
  /** JS expression evaluating to the workspace root directory string. */
  hostWorkspaceRootExpr: string;
  /** Optional JS expression evaluating to a `Set<string>` of author excludes. */
  authorExcludeExpr?: string;
  /** Optional JS expression evaluating to a boolean for author `noDiscovery`. */
  authorNoDiscoveryExpr?: string;
  /** Optional JS expression evaluating to a boolean for author `entries`. */
  authorHasEntriesExpr?: string;
}>;

/**
 * Self-contained Vite plugin (`enforce: "post"`) that pre-bundles Start Live
 * Preview's browser-safe client dependencies during `vite serve` only.
 *
 * - Never touches `build`, `ssr`, or non-`client` environments.
 * - Respects author `noDiscovery: true`, explicit `exclude`, and explicit
 *   `entries` (used by native Start previews).
 * - Checks package existence and subpath exports before adding to `include`,
 *   skipping missing packages without crashing.
 * - Never removes `@tanstack/react-start`, `@tanstack/start-client-core`,
 *   `@tanstack/react-start-client`, `@tanstack/start-fn-stubs`,
 *   `@tanstack/react-router-devtools`, `@tanstack/start-static-server-functions`,
 *   or `cloudflare:*` from `exclude`.
 */
export function themePreviewStartOptimizeDepsPluginSource(
  options: ThemePreviewStartOptimizeDepsPluginOptions,
): string {
  const toolchainModules = `${options.toolchainRoot}/node_modules`;
  const authorExcludeExpr = options.authorExcludeExpr ?? "new Set()";
  const authorNoDiscoveryExpr = options.authorNoDiscoveryExpr ?? "false";
  const authorHasEntriesExpr = options.authorHasEntriesExpr ?? "false";
  return `(() => {
  const candidateIncludes = ${JSON.stringify(THEME_PREVIEW_START_CLIENT_OPTIMIZE_INCLUDES)};
  const candidateUnexcludes = ${JSON.stringify(THEME_PREVIEW_START_CLIENT_OPTIMIZE_UNEXCLUDES)};
  const optDepsToolchainModules = ${JSON.stringify(toolchainModules)};
  const optDepsWorkspaceRoot = ${options.hostWorkspaceRootExpr};
  const optDepsAuthorExclude = ${authorExcludeExpr};
  const optDepsAuthorNoDiscovery = ${authorNoDiscoveryExpr};
  const optDepsAuthorHasEntries = ${authorHasEntriesExpr};

  const basePackageOf = (specifier) => {
    const parts = specifier.split("/");
    return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  };
  const isExcludedByAuthor = (specifier) =>
    optDepsAuthorExclude.has(specifier) || optDepsAuthorExclude.has(basePackageOf(specifier));

  const pickExportTarget = (value) => {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = pickExportTarget(item);
        if (found) return found;
      }
      return null;
    }
    if (value && typeof value === "object") {
      for (const key of ["browser", "import", "module", "default"]) {
        if (Object.prototype.hasOwnProperty.call(value, key)) {
          const found = pickExportTarget(value[key]);
          if (found) return found;
        }
      }
    }
    return null;
  };

  const canResolveSpecifier = (specifier) => {
    const basePkg = basePackageOf(specifier);
    const subpath = specifier === basePkg ? "." : "." + specifier.slice(basePkg.length);
    const roots = [
      path.join(optDepsWorkspaceRoot, "node_modules", basePkg, "package.json"),
      path.join(optDepsToolchainModules, basePkg, "package.json"),
    ];
    for (const pkgJsonPath of roots) {
      if (!fs.existsSync(pkgJsonPath)) continue;
      let pkg;
      try {
        pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      } catch {
        continue;
      }
      const pkgDir = path.dirname(pkgJsonPath);
      const exp = pkg && pkg.exports;
      if (exp !== undefined && exp !== null) {
        if (typeof exp === "string" || (typeof exp === "object" && !Array.isArray(exp) && !Object.keys(exp).some((k) => k.startsWith(".")))) {
          if (subpath === ".") {
            const target = pickExportTarget(exp);
            if (target && fs.existsSync(path.join(pkgDir, target.replace(/^\\.\\//, "")))) return true;
          }
          continue;
        }
        if (typeof exp === "object" && !Array.isArray(exp)) {
          if (Object.prototype.hasOwnProperty.call(exp, subpath)) {
            const target = pickExportTarget(exp[subpath]);
            if (target && fs.existsSync(path.join(pkgDir, target.replace(/^\\.\\//, "")))) return true;
            continue;
          }
          const wildcardKeys = Object.keys(exp)
            .filter((k) => k.includes("*"))
            .sort((a, b) => b.indexOf("*") - a.indexOf("*"));
          for (const key of wildcardKeys) {
            const starIdx = key.indexOf("*");
            const prefix = key.slice(0, starIdx);
            const suffix = key.slice(starIdx + 1);
            if (
              subpath.startsWith(prefix) &&
              subpath.endsWith(suffix) &&
              subpath.length >= prefix.length + suffix.length
            ) {
              const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
              const rawTarget = pickExportTarget(exp[key]);
              if (rawTarget) {
                const target = rawTarget.replace("*", matched).replace(/^\\.\\//, "");
                if (fs.existsSync(path.join(pkgDir, target))) return true;
              }
            }
          }
          continue;
        }
      }
      if (subpath === ".") {
        const entry = typeof pkg.module === "string" ? pkg.module : typeof pkg.main === "string" ? pkg.main : "index.js";
        if (fs.existsSync(path.join(pkgDir, entry.replace(/^\\.\\//, "")))) return true;
      } else {
        const rel = subpath.replace(/^\\.\\//, "");
        if (
          [rel, rel + ".js", rel + ".mjs", path.join(rel, "index.js"), path.join(rel, "index.mjs")].some((candidate) =>
            fs.existsSync(path.join(pkgDir, candidate)),
          )
        ) {
          return true;
        }
      }
    }
    return false;
  };

  const allowedUnexcludes = candidateUnexcludes.filter((pkg) => !isExcludedByAuthor(pkg));
  const allowedUnexcludeSet = new Set(allowedUnexcludes);

  return {
    name: "morph-preview-start-optimize-deps",
    enforce: "post",
    configEnvironment(name, envConfig, env) {
      if (env.command !== "serve" || name !== "client") return;
      if (optDepsAuthorNoDiscovery || envConfig?.optimizeDeps?.noDiscovery === true) return;
      const resolvedIncludes = candidateIncludes.filter(
        (spec) => !isExcludedByAuthor(spec) && canResolveSpecifier(spec),
      );
      const curExclude = Array.isArray(envConfig?.optimizeDeps?.exclude)
        ? envConfig.optimizeDeps.exclude
        : [];
      const nextExclude = curExclude.filter((pkg) => !allowedUnexcludeSet.has(pkg));
      const curInclude = Array.isArray(envConfig?.optimizeDeps?.include)
        ? envConfig.optimizeDeps.include
        : [];
      const nextInclude = [...new Set([...curInclude, ...resolvedIncludes])];
      const patch = {
        exclude: nextExclude,
        include: nextInclude,
      };
      if (!optDepsAuthorHasEntries && fs.existsSync(path.join(optDepsWorkspaceRoot, "src/routes"))) {
        const curEntries = envConfig?.optimizeDeps?.entries;
        const entryArr = Array.isArray(curEntries)
          ? curEntries
          : typeof curEntries === "string"
            ? [curEntries]
            : [];
        patch.entries = [...new Set([...entryArr, "src/routes/**/*.{ts,tsx}"])];
      }
      return { optimizeDeps: patch };
    },
    configResolved(config) {
      if (config.command !== "serve") return;
      const clientOpt = config.environments?.client?.optimizeDeps;
      if (!clientOpt || optDepsAuthorNoDiscovery || clientOpt.noDiscovery === true) return;
      if (Array.isArray(clientOpt.exclude)) {
        clientOpt.exclude = clientOpt.exclude.filter((pkg) => !allowedUnexcludeSet.has(pkg));
      }
    },
  };
})()`;
}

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
