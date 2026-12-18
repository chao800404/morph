/**
 * Test support: the parser Worker of one compiler-rs version and a stand-in
 * for Core in one local workerd (Miniflare, the runtime under `wrangler
 * dev`), wired with a real service binding named exactly as Core's
 * configuration names it for that version (`ASTRO_PARSER_0_6_0`). Nothing
 * here reaches the network or a Cloudflare account.
 *
 * `binding` is that service binding, handed to Node through Miniflare's
 * bindings proxy, so a test calls the parser the way Core does. `core` is the
 * stand-in Worker itself, for what Node cannot drive through the proxy: a
 * request body that keeps the stream open (see `coreStandIn`).
 *
 * The versions are the package's Wrangler configs
 * (`wrangler.compiler-<version>.jsonc`), each with its entry
 * (`src/entries/compiler-<version>.ts`); nothing else lists them.
 *
 * Node-only; never imported by a Worker.
 */
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { experimental_readRawConfig } from "wrangler";

import {
  astroParserBindingName,
  astroParserWorkerName,
  isAstroParserCompilerVersion,
} from "../contract";

export const PACKAGE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const CONFIG_PATTERN = /^wrangler\.compiler-(\d+\.\d+\.\d+)\.jsonc$/;
const WASM_MODULE = "astro.wasm32-wasi.wasm";
const MODULES_ROOT = "/astro-parser";

/** The aliased binding package of one version (package.json). */
export function astroCompilerBindingPackage(version: string): string {
  return `@astrojs/compiler-binding-wasm32-wasi-${version}`;
}

const wasmSpecifier = (version: string) =>
  `${astroCompilerBindingPackage(version)}/${WASM_MODULE}`;

/** Every compiler-rs version this package ships a parser Worker for, ascending. */
export function astroParserVersions(): string[] {
  return readdirSync(PACKAGE_DIR)
    .flatMap((name) => CONFIG_PATTERN.exec(name)?.[1] ?? [])
    .sort((a, b) => {
      const pa = a.split(".").map(Number);
      const pb = b.split(".").map(Number);
      return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
    });
}

function checkedVersion(version: string): string {
  if (
    !isAstroParserCompilerVersion(version) ||
    !astroParserVersions().includes(version)
  ) {
    throw new Error(
      `ASTRO_PARSER_VERSION_UNKNOWN: no parser Worker for @astrojs/compiler-rs "${version}" (this package ships ${astroParserVersions().join(", ")})`,
    );
  }
  return version;
}

/** The Wrangler config of one version's Worker, absolute. */
export function astroParserConfigPath(version: string): string {
  return join(PACKAGE_DIR, `wrangler.compiler-${checkedVersion(version)}.jsonc`);
}

/** The entry module of one version's Worker, absolute. */
export function astroParserEntryPath(version: string): string {
  return join(
    PACKAGE_DIR,
    "src",
    "entries",
    `compiler-${checkedVersion(version)}.ts`,
  );
}

/**
 * The stand-in for Core. `POST /hold?ms=N` calls the parser with a body that
 * sends one element, then keeps the stream open for N ms before closing it:
 * the parser takes its slot before reading, so this holds the slot that long.
 * It answers with the parser's status and payload.
 */
const coreStandIn = (bindingName: string) => `
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/hold") return new Response("not found", { status: 404 });
    const ms = Number(url.searchParams.get("ms") ?? "0");
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    writer.write(new TextEncoder().encode("<p>held</p>"));
    setTimeout(() => writer.close().catch(() => {}), ms);
    const response = await env.${bindingName}.fetch(
      "https://astro-parser/parse/v1?mode=outline",
      { method: "POST", body: readable },
    );
    return new Response(await response.text(), { status: response.status });
  },
};
`;

export interface AstroParserBindingLike {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

export interface LocalAstroParser {
  /** The compiler-rs version this parser runs. */
  compiler: string;
  /** Core's binding name for it (`astroParserBindingName`). */
  bindingName: string;
  binding: AstroParserBindingLike;
  /** Fetches the Core stand-in (only `/hold`). */
  core(path: string, init?: RequestInit): Promise<Response>;
  /** The JSON log lines both Workers wrote so far, parsed. */
  logs(): Record<string, unknown>[];
  dispose(): Promise<void>;
}

/**
 * The parser's compatibility settings, from a version's Wrangler config (the
 * first version's when none is named; the configs are held equal).
 */
export function astroParserCompat(version?: string): {
  compatibilityDate: string;
  compatibilityFlags: string[];
} {
  const { rawConfig } = experimental_readRawConfig({
    config: astroParserConfigPath(version ?? astroParserVersions()[0]!),
  });
  return {
    compatibilityDate: rawConfig.compatibility_date!,
    compatibilityFlags: rawConfig.compatibility_flags ?? [],
  };
}

/** Bundles one version's entry the way the Worker runtime resolves packages. */
export async function bundleAstroParserWorker(version: string): Promise<string> {
  const specifier = wasmSpecifier(version);
  const result = await build({
    entryPoints: [astroParserEntryPath(version)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["browser", "module", "main"],
    logLevel: "silent",
    plugins: [
      {
        name: "compiled-wasm",
        setup(build) {
          build.onResolve({ filter: /\.wasm$/ }, (args) => {
            if (args.path === specifier)
              return { path: `./${WASM_MODULE}`, external: true };
            // Any other `.wasm` would be a second compiler in one isolate.
            throw new Error(
              `the ${version} entry imports ${args.path}, not ${specifier}`,
            );
          });
        },
      },
    ],
  });
  return result.outputFiles[0].text;
}

export function astroParserWasmBytes(version: string): Uint8Array {
  const require = createRequire(join(PACKAGE_DIR, "package.json"));
  return readFileSync(require.resolve(wasmSpecifier(checkedVersion(version))));
}

export async function startLocalAstroParser(
  version: string,
): Promise<LocalAstroParser> {
  const [script, wasm] = [
    await bundleAstroParserWorker(version),
    astroParserWasmBytes(version),
  ];
  const bindingName = astroParserBindingName(version);
  const workerName = astroParserWorkerName(version);
  // The Core stand-in runs with the parser's settings, which a test in Core
  // keeps equal to Core's own.
  const compat = astroParserCompat(version);
  const lines: string[] = [];
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      host: "127.0.0.1",
      port: 0,
      // Kept rather than printed: one JSON line per request would bury the
      // test output. Warnings and errors still go to stderr.
      handleStructuredLogs({ level, message }) {
        if (level === "log" || level === "info") lines.push(message);
        else process.stderr.write(`[astro-parser ${level}] ${message}\n`);
      },
      workers: [
        {
          name: "core",
          modules: true,
          script: coreStandIn(bindingName),
          ...compat,
          serviceBindings: { [bindingName]: workerName },
        },
        {
          name: workerName,
          modulesRoot: MODULES_ROOT,
          modules: [
            {
              type: "ESModule",
              path: `${MODULES_ROOT}/worker.mjs`,
              contents: script,
            },
            {
              type: "CompiledWasm",
              path: `${MODULES_ROOT}/${WASM_MODULE}`,
              contents: wasm,
            },
          ],
          ...compat,
        },
      ],
    }),
  );
  try {
    const url = await mf.ready;
    const bindings = await mf.getBindings<Record<string, unknown>>("core");
    const binding = bindings[bindingName] as AstroParserBindingLike;
    return {
      compiler: version,
      bindingName,
      binding,
      core: (path, init) => fetch(new URL(path, url), init),
      logs: () =>
        lines.flatMap((line) => {
          const json = line.slice(line.indexOf("{"));
          try {
            return [JSON.parse(json) as Record<string, unknown>];
          } catch {
            return [];
          }
        }),
      dispose: () => mf.dispose(),
    };
  } catch (error) {
    await mf.dispose().catch(() => {});
    throw error;
  }
}
