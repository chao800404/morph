import { parse, parseExpression } from "@babel/parser";
import type { Node } from "@babel/types";
import { literalOptions, runtimeValue, singleRuntimeImport } from "./literal-config";

const allowed = new Map([
  ["vite", "defineConfig"],
  ["@tanstack/react-start/plugin/vite", "tanstackStart"],
  ["@cloudflare/vite-plugin", "cloudflare"],
  ["@tailwindcss/vite", "default"],
  ["@vitejs/plugin-react", "default"],
]);

export function startSsgPaths(node: Node | undefined): string[] | null {
  const opts = literalOptions(node, ["prerender", "pages"]);
  return fixedPages(opts);
}

function fixedPages(opts: Map<string, Node> | null): string[] | null {
  const prerender = literalOptions(opts?.get("prerender"), [
    "enabled",
    "crawlLinks",
    "autoStaticPathsDiscovery",
  ]);
  for (const key of ["enabled", "crawlLinks", "autoStaticPathsDiscovery"]) {
    const flag = prerender?.get(key);
    if (flag?.type !== "BooleanLiteral" || flag.value !== (key === "enabled"))
      return null;
  }
  const pages = opts?.get("pages");
  if (pages?.type !== "ArrayExpression") return null;
  const paths: string[] = [];
  for (const page of pages.elements) {
    const path = literalOptions(page ?? undefined, ["path"])?.get("path");
    if (
      path?.type !== "StringLiteral" ||
      !/^\/(?:[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*)?$/.test(path.value)
    )
      return null;
    paths.push(path.value);
  }
  return paths.length &&
    new Set(paths.map((p) => p.toLowerCase())).size === paths.length
    ? paths
    : null;
}

/** The same literal Start plugin call supplies both the editor range and
 * the immutable page list. Custom plugins and computed config remain author-owned. */
function literalStartCall(source: string) {
  try {
    const { program } = parse(source, {
      sourceType: "module",
      plugins: ["typescript"],
    });
    const bindings = new Map<string, string>();
    let config: Node | undefined;
    for (const statement of program.body) {
      if (statement.type === "ExportDefaultDeclaration") {
        config = runtimeValue(statement.declaration);
        continue;
      }
      if (statement.type !== "ImportDeclaration") return null;
      if (statement.importKind === "type") continue;
      const spec = singleRuntimeImport(statement);
      if (!spec) return null;
      const name =
        spec.type === "ImportDefaultSpecifier"
          ? "default"
          : spec.type === "ImportSpecifier" &&
              spec.imported.type === "Identifier"
            ? spec.imported.name
            : null;
      if (
        !name ||
        allowed.get(statement.source.value) !== name ||
        bindings.has(spec.local.name)
      )
        return null;
      bindings.set(spec.local.name, statement.source.value);
    }
    if (
      config?.type !== "CallExpression" ||
      config.callee.type !== "Identifier" ||
      bindings.get(config.callee.name) !== "vite" ||
      config.arguments.length !== 1
    )
      return null;
    const plugins = literalOptions(config.arguments[0], ["plugins"])?.get(
      "plugins",
    );
    if (plugins?.type !== "ArrayExpression") return null;
    let start;
    const used = new Set<string>();
    for (const plugin of plugins.elements) {
      if (
        plugin?.type !== "CallExpression" ||
        plugin.callee.type !== "Identifier"
      )
        return null;
      const mod = bindings.get(plugin.callee.name);
      if (!mod || used.has(mod) || mod === "vite") return null;
      used.add(mod);
      if (mod === "@tanstack/react-start/plugin/vite") {
        start = plugin;
      } else if (
        mod === "@cloudflare/vite-plugin" &&
        plugin.arguments.length === 1
      ) {
        const env = literalOptions(plugin.arguments[0], [
          "viteEnvironment",
        ])?.get("viteEnvironment");
        const name = literalOptions(env, ["name"])?.get("name");
        if (name?.type !== "StringLiteral" || name.value !== "ssr") return null;
      } else if (plugin.arguments.length) return null;
    }
    if (
      !start ||
      start.arguments.length > 1 ||
      !used.has("@cloudflare/vite-plugin") ||
      !used.has("@vitejs/plugin-react")
    )
      return null;
    if (
      start.start == null ||
      start.end == null ||
      start.callee.type !== "Identifier"
    )
      return null;
    return {
      options: start.arguments[0],
      from: start.start,
      to: start.end,
      callee: start.callee.name,
    };
  } catch {
    return null;
  }
}

export function startPrerenderConfig(source: string) {
  const call = literalStartCall(source);
  if (!call) return null;
  const { options, ...range } = call;
  const paths = options ? startSsgPaths(options) : [];
  return paths ? { ...range, paths } : null;
}

export type NativeStartSpa = Readonly<{
  maskPath: string;
  artifactPath: string;
  paths: readonly string[];
}>;

// Start adds the mask to its prerender queue but writes outputPath + ".html".
// Never let the fixed-page editor rewrite a call containing SPA options.
export function nativeStartSpa(
  files: readonly { path: string; content: string }[],
): NativeStartSpa | null {
  const config = uniqueStartConfig(files);
  if (!config) return null;
  return startSpaOptions(literalStartCall(config.content)?.options);
}

export function startSpaOptions(node: Node | undefined): NativeStartSpa | null {
  const options = literalOptions(node, [
    "spa",
    "prerender",
    "pages",
  ]);
  const spa = literalOptions(options?.get("spa"), [
    "enabled",
    "maskPath",
    "prerender",
  ]);
  if (!spa || !options) return null;
  const enabled = spa.get("enabled");
  if (enabled && (enabled.type !== "BooleanLiteral" || !enabled.value))
    return null;
  const prerender = spa.has("prerender")
    ? literalOptions(spa.get("prerender"), ["outputPath"])
    : new Map<string, Node>();
  if (!prerender) return null;
  const mask = spa.get("maskPath");
  const output = prerender.get("outputPath");
  if (
    (mask && mask.type !== "StringLiteral") ||
    (output && output.type !== "StringLiteral")
  )
    return null;
  const maskPath = mask?.value ?? "/";
  const outputPath = output?.value ?? "/_shell";
  const safePath = /^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/;
  if (
    (maskPath !== "/" && !safePath.test(maskPath)) ||
    !safePath.test(outputPath)
  )
    return null;
  const paths = options.size === 1 ? [] : fixedPages(options);
  if (!paths) return null;
  return {
    maskPath,
    artifactPath: "runtime/client" + outputPath + ".html",
    paths,
  };
}

function uniqueStartConfig(
  files: readonly { path: string; content: string }[],
) {
  const configs = files.filter((file) => /^vite\.config\./.test(file.path));
  const config = configs[0];
  return configs.length === 1 &&
    config &&
    /^vite\.config\.(ts|js|mjs)$/.test(config.path)
    ? config
    : null;
}

export function nativeStartPages(
  files: readonly { path: string; content: string }[],
) {
  const config = uniqueStartConfig(files);
  return config ? (startPrerenderConfig(config.content)?.paths ?? []) : [];
}

export function startBuildNeedsSeal(
  files: readonly { path: string; content: string }[],
) {
  return nativeStartPages(files).length > 0 || nativeStartSpa(files) !== null;
}

/** Change only the supported plugin call. Never replace custom options or comments. */
export function startPageEdit(source: string, path: string) {
  const config = startPrerenderConfig(source);
  if (!config || !/^\/(?:[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*)?$/.test(path))
    return null;
  const { from, to, callee, paths } = config;
  const original = source.slice(from, to);
  if (/\/\*|\/\//.test(original)) return null;
  // The editor serializes the entire plugin call as JS. Read typed options
  // for the build, but never erase their assertions on a page toggle.
  try {
    if (parseExpression(original).type !== "CallExpression") return null;
  } catch {
    return null;
  }
  const pages = paths.includes(path)
    ? paths.filter((p) => p !== path)
    : [...paths, path];
  const options = pages.length
    ? JSON.stringify(
        {
          prerender: {
            enabled: true,
            crawlLinks: false,
            autoStaticPathsDiscovery: false,
          },
          pages: pages.map((path) => ({ path })),
        },
        null,
        2,
      )
    : "";
  const text = callee + "(" + options + ")";
  if (!startPrerenderConfig(source.slice(0, from) + text + source.slice(to)))
    return null;
  return { from, to, text };
}

/** Public HTML can answer both its file URL and Cloudflare's extensionless
 * spelling. Never let either replace a route or the SPA fallback. */
export function independentPublicHtml(path: string, routes: ReadonlySet<string>): boolean {
  if (!path.startsWith("runtime/client/")) return false;
  const url = path.slice("runtime/client".length).normalize("NFC").toLowerCase();
  if (!/\.html?$/.test(url) || /\/(?:_shell|404)\.html?$/.test(url) ||
      /[%?#\\]/.test(url) || url.slice(1).split("/").some(part => !part || part.startsWith("."))) return false;
  const clean = url.replace(/\.html?$/, "");
  const index = clean.replace(/\/index$/, "") || "/";
  return !routes.has(url) && !routes.has(clean) && !routes.has(index);
}
