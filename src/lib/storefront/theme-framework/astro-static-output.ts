import { readThemeLockfile } from "../compiler/theme-lockfiles";
import { staticAstro5Graph } from "../compiler/static-astro5-graph";
import { parseWranglerConfigFile } from "./wrangler-toml";
import { parse } from "@babel/parser";
import type { Node } from "@babel/types";

import {
  literalOptions,
  runtimeValue,
  singleRuntimeImport,
} from "./literal-config";
import { detectPagesFunctionsProject } from "./pages-functions";
import { selectThemeToolchain } from "./theme-toolchain-selection";
import { astroCloudflareSetup } from "./theme-toolchains";

function off(node?: Node) {
  return !node || (node.type === "BooleanLiteral" && !node.value);
}

/** Astro's own reading of the export (core/routing/prerender.js). */
const ON_DEMAND = /^\s*export\s+(?:const|let|var)\s+prerender\s*=\s*false;?/m;
const PAGE_SESSION_USAGE = /\b(?:Astro|context|ctx)\.session\b/;

/**
 * Whether a file of `src/pages` asks to be rendered on demand. With one, a
 * project with an adapter builds a Worker under `output: "static"` too.
 */
export const astroRendersOnDemand = ({
  path,
  content,
}: {
  path: string;
  content: string;
}) =>
  path.startsWith("src/pages/") &&
  !path.split("/").some((segment) => segment.startsWith("_")) &&
  ON_DEMAND.test(content);

/** Only a literal, adapter-backed configuration whose every page is
 * prerendered can opt in to assets-only collection. Other builds still have
 * to prove a complete Worker artifact. */
export function staticAstroConfig(
  files: readonly { path: string; content: string }[],
): boolean {
  const configs = files.filter((file) =>
    /^astro\.config\.[^/]+$/.test(file.path),
  );
  if (
    configs.length !== 1 ||
    !/^astro\.config\.(?:m?[jt]s)$/.test(configs[0]!.path)
  )
    return false;
  if (files.some(astroRendersOnDemand)) return false;
  try {
    const { program } = parse(configs[0]!.content, {
      sourceType: "module",
      plugins: configs[0]!.path.endsWith("ts") ? ["typescript"] : [],
    });
    const body = program.body.filter(
      (node) => node.type !== "ImportDeclaration" || node.importKind !== "type",
    );
    if (body.length !== 3) return false;
    let adapter: string | undefined;
    let define: string | undefined;
    for (const decl of body.slice(0, 2)) {
      if (decl.type !== "ImportDeclaration") return false;
      const spec = singleRuntimeImport(decl);
      if (!spec) return false;
      if (
        decl.source.value === "@astrojs/cloudflare" &&
        spec.type === "ImportDefaultSpecifier"
      ) {
        adapter = spec.local.name;
      } else if (
        decl.source.value === "astro/config" &&
        spec.type === "ImportSpecifier" &&
        spec.imported.type === "Identifier" &&
        spec.imported.name === "defineConfig"
      ) {
        define = spec.local.name;
      } else return false;
    }
    const statement = body[2];
    if (!adapter || !define || statement?.type !== "ExportDefaultDeclaration")
      return false;
    const call = runtimeValue(statement.declaration);
    if (
      call.type !== "CallExpression" ||
      call.callee.type !== "Identifier" ||
      call.callee.name !== define ||
      call.arguments.length !== 1
    )
      return false;
    const config = literalOptions(call.arguments[0], [
      "output",
      "adapter",
      "session",
      "devToolbar",
      "telemetry",
    ]);
    if (!config || !off(config.get("session")) || !off(config.get("telemetry")))
      return false;
    const toolbar = config.get("devToolbar");
    if (toolbar) {
      const value = literalOptions(toolbar, ["enabled"]);
      if (!value || !off(value.get("enabled"))) return false;
    }
    const output = config.get("output");
    if (
      output &&
      (output.type !== "StringLiteral" || output.value !== "static")
    )
      return false;
    const cf = config.get("adapter");
    if (
      cf?.type !== "CallExpression" ||
      cf.callee.type !== "Identifier" ||
      cf.callee.name !== adapter ||
      cf.arguments.length > 1
    )
      return false;
    if (!cf.arguments.length) return true;
    const opts = literalOptions(cf.arguments[0], [
      "imageService",
      "inspectorPort",
      "remoteBindings",
    ]);
    if (
      !opts ||
      !off(opts.get("inspectorPort")) ||
      !off(opts.get("remoteBindings"))
    )
      return false;
    const image = opts.get("imageService");
    return (
      !image ||
      (image.type === "StringLiteral" &&
        ["passthrough", "compile"].includes(image.value))
    );
  } catch {
    return false;
  }
}

const ROOT_WORKER_CONFIG_PATHS = new Set([
  "cloudflare.config.ts",
  "wrangler.jsonc",
  "wrangler.json",
  "wrangler.toml",
]);

function staticObjectKey(prop: Node): string | null {
  if (prop.type !== "ObjectProperty" || prop.computed) return null;
  if (prop.key.type === "Identifier") return prop.key.name;
  if (prop.key.type === "StringLiteral") return prop.key.value;
  return null;
}

/**
 * Whether an Astro project is a candidate to keep Astro's default
 * `output: "static"` with Node prerendering instead of forcing a server Worker.
 *
 * Fail-closed: lacking an adapter alone is NOT sufficient. Any explicit
 * adapter, server output, non-empty redirects, on-demand route export,
 * Actions, Server Islands (`server:defer`), session middleware, Worker config,
 * Pages Functions, or unverifiable `astro.config.*` returns `false`.
 * The build/preview integration also verifies `astro:routes:resolved` has no
 * non-internal on-demand routes before accepting the static output.
 */
export function isAdapterlessAllStaticAstroCandidate(
  files: readonly Readonly<{ path: string; content?: unknown }>[],
): boolean {
  const textFiles = files.filter(
    (file): file is Readonly<{ path: string; content: string }> =>
      typeof file.content === "string",
  );
  const configs = textFiles.filter((file) =>
    /^astro\.config\.[^/]+$/.test(file.path),
  );
  if (
    configs.length !== 1 ||
    !/^astro\.config\.(?:m?[jt]s)$/.test(configs[0]!.path)
  ) {
    return false;
  }
  if (detectPagesFunctionsProject(textFiles).kind !== "none") return false;
  const configsForWorker = files.filter((file) => ROOT_WORKER_CONFIG_PATHS.has(file.path));
  if (configsForWorker.length) {
    const [config] = configsForWorker;
    if (configsForWorker.length !== 1 || !config || typeof config.content !== "string" ||
        !/^wrangler[.]jsonc?$/.test(config.path) || !usesStaticNodeRenderer(textFiles)) return false;
    try {
      const parsed = parseWranglerConfigFile(config.path, config.content);
      if (Object.keys(parsed).some(key => !["$schema", "name", "compatibility_date", "assets"].includes(key))) return false;
      const assets = parsed.assets as Record<string, unknown> | undefined;
      if (!assets || !["dist", "./dist", "dist/", "./dist/"].includes(String(assets.directory)) ||
          typeof assets.directory !== "string" ||
          Object.keys(assets).some(key => !["directory", "not_found_handling"].includes(key)) ||
          (assets.not_found_handling !== undefined && assets.not_found_handling !== "404-page")) return false;
    } catch {
      return false;
    }
  }
  if (textFiles.some(astroRendersOnDemand)) return false;
  if (
    files.some((file) =>
      /^src\/actions(?:\/index)?\.(?:m?[jt]s)$/.test(file.path),
    )
  ) {
    return false;
  }
  if (
    textFiles.some((file) =>
      /\.(?:astro|mdx)$/.test(file.path)
        ? file.content.includes("server:defer")
        : /^src\/middleware(?:\/index)?\.(?:m?[jt]s)$/.test(file.path) &&
          file.content.includes("session"),
    )
  ) {
    return false;
  }
  if (
    textFiles.some(
      (file) =>
        file.path.startsWith("src/pages/") &&
        !file.path.split("/").some((segment) => segment.startsWith("_")) &&
        /\.(?:astro|m?[jt]s)$/.test(file.path) &&
        PAGE_SESSION_USAGE.test(file.content),
    )
  ) {
    return false;
  }
  try {
    const { program } = parse(configs[0]!.content, {
      sourceType: "module",
      plugins: configs[0]!.path.endsWith("ts") ? ["typescript"] : [],
    });
    let defineConfigName: string | undefined = "defineConfig";
    for (const node of program.body) {
      if (node.type !== "ImportDeclaration" || node.importKind === "type") {
        continue;
      }
      if (node.source.value === "@astrojs/cloudflare") return false;
      if (node.source.value === "astro/config") {
        for (const spec of node.specifiers) {
          if (
            spec.type === "ImportSpecifier" &&
            spec.imported.type === "Identifier" &&
            spec.imported.name === "defineConfig"
          ) {
            defineConfigName = spec.local.name;
          }
        }
      }
    }
    const defaultExport = program.body.find(
      (node) => node.type === "ExportDefaultDeclaration",
    );
    if (!defaultExport || defaultExport.type !== "ExportDefaultDeclaration") {
      return false;
    }
    const exported = runtimeValue(defaultExport.declaration);
    let configObj: Node;
    if (exported.type === "ObjectExpression") {
      configObj = exported;
    } else if (
      exported.type === "CallExpression" &&
      exported.callee.type === "Identifier" &&
      exported.callee.name === defineConfigName &&
      exported.arguments.length === 1
    ) {
      configObj = runtimeValue(exported.arguments[0]!);
    } else {
      return false;
    }
    if (configObj.type !== "ObjectExpression") return false;
    for (const prop of configObj.properties) {
      const key = staticObjectKey(prop);
      if (key === null || prop.type !== "ObjectProperty") return false;
      const value = runtimeValue(prop.value);
      if (key === "adapter") {
        if (value.type !== "Identifier" || value.name !== "undefined") {
          return false;
        }
      } else if (key === "output") {
        if (value.type !== "StringLiteral" || value.value !== "static") {
          return false;
        }
      } else if (key === "redirects") {
        if (value.type !== "ObjectExpression" || value.properties.length > 0) {
          return false;
        }
      } else if (key === "session") {
        if (
          !off(value) &&
          !(value.type === "Identifier" && value.name === "undefined")
        ) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * A site that names no adapter and has a Wrangler file, on the adapter that
 * refuses such a file. `astro build` loads no adapter for it, and Wrangler
 * deploys what it wrote, so Morph supplies none either.
 */
function keepsWranglerFileWithoutAdapter(
  files: readonly { path: string; content: string }[],
): boolean {
  if (!files.some((file) => /^wrangler\.jsonc?$/.test(file.path))) return false;
  const manifest = files.find((file) => file.path === "package.json");
  if (!manifest || manifest.content.includes('"@astrojs/cloudflare"')) return false;
  return (
    astroCloudflareSetup(selectThemeToolchain("astro", files)) ===
    "cloudflare-config"
  );
}

/** A static site built by its own Astro, with no adapter supplied. */
export function usesStaticNodeRenderer(files: readonly { path: string; content: string }[]) {
  if (keepsWranglerFileWithoutAdapter(files)) return true;
  const pnpm = files.find((file) => file.path === "pnpm-lock.yaml");
  if (pnpm?.content.includes("astro@5.0.5")) {
    const lock = readThemeLockfile("pnpm", pnpm.content);
    return lock.ok && !!staticAstro5Graph(lock.packages);
  }
  const lock = files.find((file) => file.path === "package-lock.json");
  if (!lock || !lock.content.includes("7.3.1")) return false;
  try {
    const packages = JSON.parse(lock.content)?.packages;
    return packages?.["node_modules/astro"]?.version === "7.3.1" &&
      !packages["node_modules/@astrojs/cloudflare"];
  } catch {
    return false;
  }
}
