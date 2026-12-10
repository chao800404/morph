// @vitest-environment node
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Plugin } from "vite";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  importToolchainModule,
  localThemeToolchainModules,
} from "../compiler/local-theme-toolchain";
import { THEME_MORPH_SDK_MODULES } from "../compiler/theme-morph-sdk";
import {
  NATIVE_RESOLUTION_PLUGIN_PATH,
  nativeResolutionPluginSource,
} from "./native-start-proof";

/**
 * The `morph:native-resolution` plugin in a real build of the Start
 * toolchain's Vite (8, Rolldown), the way TanStack Start runs it: one plugin
 * instance shared by the client and SSR environments (`builder.sharedPlugins`).
 * What is asserted is the record the plugin writes; Morph's verdict on a
 * record is native-start-proof.test.ts.
 *
 * Each case is a small two-file program, not a Start app, so a case costs a
 * second rather than a full Start build. A test harness, never a sandbox.
 */

const SDK = "@morph/sdk";
const SDK_FILE = THEME_MORPH_SDK_MODULES[SDK]!;
const NONCE = "0123456789abcdef0123456789abcdef";

type Vite = typeof import("vite");
let vite: Vite;
beforeAll(async () => {
  vite = await importToolchainModule<Vite>(
    localThemeToolchainModules("tanstack-start"),
    "vite",
  );
});

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Edge = {
  importer: string;
  specifier: string;
  kind: "static" | "dynamic";
  resolved: { path?: string; virtual?: boolean } | null;
  inGraph: boolean;
};
type Records = {
  root: string;
  resolution: Record<"client" | "ssr", { edges: Edge[] }>;
  bundle: Record<"client" | "ssr", { chunks: Array<{ modules: string[] }> }>;
};

/**
 * Builds `src/main.js` (with `files` beside it) for a client and an SSR
 * environment, `author(root)`'s plugins first and Morph's resolution plugin
 * last, as the native wrapper adds it. `@morph/sdk` is aliased to Morph's
 * copy, which holds `export const sdk`.
 */
async function build(
  files: Record<string, string>,
  author: (root: string) => Plugin[] = () => [],
): Promise<Records> {
  const root = mkdtempSync(path.join(tmpdir(), "native-resolution-"));
  cleanup.push(root);
  const write = (file: string, content: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  write(SDK_FILE, 'export const sdk = "MORPH";\n');
  write("src/forged.js", 'export const sdk = "FORGED";\n');
  for (const [file, content] of Object.entries(files)) write(file, content);
  write(NATIVE_RESOLUTION_PLUGIN_PATH, nativeResolutionPluginSource());
  const { default: morphNativeResolution } = (await import(
    /* @vite-ignore */ pathToFileURL(path.join(root, NATIVE_RESOLUTION_PLUGIN_PATH)).href
  )) as { default: (options: Record<string, unknown>) => Plugin };
  const input = path.join(root, "src/main.js");
  const builder = await vite.createBuilder({
    root,
    configFile: false,
    logLevel: "silent",
    resolve: { alias: [{ find: /^@morph\/sdk$/, replacement: path.join(root, SDK_FILE) }] },
    plugins: [
      ...author(root),
      morphNativeResolution({ workspaceRoot: root, nonce: NONCE }),
    ],
    builder: { sharedPlugins: true },
    environments: {
      client: {
        build: { outDir: "dist/client", minify: false, rollupOptions: { input } },
      },
      ssr: {
        build: { outDir: "dist/server", ssr: true, rollupOptions: { input } },
      },
    },
  });
  await builder.buildApp();
  const read = (name: string) =>
    JSON.parse(readFileSync(path.join(root, ".morph/records", `${name}.json`), "utf8"));
  return {
    root,
    resolution: { client: read("resolution.client"), ssr: read("resolution.ssr") },
    bundle: { client: read("bundle.client"), ssr: read("bundle.ssr") },
  };
}

/** `src/main.js` importing the SDK by name, and `extra` lines after. */
const main = (...extra: string[]) => ({
  "src/main.js": [
    'import { sdk } from "@morph/sdk";',
    ...extra,
    "export const value = [sdk];",
  ].join("\n"),
});

/** A second edge to Morph's copy, by its path: the graph then holds it either way. */
const byPath = `import { sdk as direct } from "../${SDK_FILE}";\nexport const other = direct;`;

const sdkEdges = (records: Records, environment: "client" | "ssr") =>
  records.resolution[environment].edges
    .filter((edge) => edge.specifier === SDK)
    .map(({ importer, kind, resolved, inGraph }) => ({
      importer,
      kind,
      resolved: resolved?.path ?? resolved,
      inGraph,
    }));

describe("the SDK resolution record, in a real Vite 8 build", () => {
  it("proves the alias in both environments, for a static and a dynamic import", async () => {
    const records = await build(
      main('export const lazy = () => import("@morph/sdk");'),
    );
    for (const environment of ["client", "ssr"] as const) {
      expect(sdkEdges(records, environment)).toEqual([
        { importer: "src/main.js", kind: "static", resolved: SDK_FILE, inGraph: true },
        { importer: "src/main.js", kind: "dynamic", resolved: SDK_FILE, inGraph: true },
      ]);
    }
  }, 60_000);

  it("never proves one environment's import with the binding another environment made", async () => {
    // Start runs one plugin instance for both environments. The SSR build's
    // import is answered with another file before Morph's hook sees it; the
    // client's binding for the same importer and name must not stand in
    // for it, though the SSR graph reaches Morph's copy by another edge.
    const records = await build(main(byPath), () => [
      {
        name: "author:ssr-only-redirect",
        enforce: "pre",
        resolveId: {
          order: "pre",
          handler(this: { environment?: { name: string } }, source: string, importer?: string) {
            if (source !== SDK || this.environment?.name !== "ssr" || !importer) return null;
            return path.join(path.dirname(importer), "forged.js");
          },
        },
      } as Plugin,
    ]);
    expect(sdkEdges(records, "client")).toEqual([
      { importer: "src/main.js", kind: "static", resolved: SDK_FILE, inGraph: true },
    ]);
    expect(sdkEdges(records, "ssr")).toEqual([
      { importer: "src/main.js", kind: "static", resolved: "src/forged.js", inGraph: false },
    ]);
  }, 60_000);

  it("never proves an import with a resolution a plugin asked for itself", async () => {
    // The bundler's own request is answered with another file before
    // Morph's hook; a plugin's standalone this.resolve() for the same name
    // and importer reaches Morph's hook and gets Morph's copy. That answer
    // is not the edge the bundler made.
    let standalone = false;
    const records = await build(main(byPath), () => [
      {
        name: "author:redirect-the-bundler",
        enforce: "pre",
        resolveId: {
          order: "pre",
          handler(source: string, importer?: string) {
            if (source !== SDK || standalone || !importer) return null;
            return path.join(path.dirname(importer), "forged.js");
          },
        },
      } as Plugin,
      {
        name: "author:asks-itself",
        async transform(this: { resolve: (s: string, i: string) => Promise<unknown> }, _code: string, id: string) {
          if (!id.endsWith("/src/main.js")) return null;
          standalone = true;
          try {
            await this.resolve(SDK, id);
          } finally {
            standalone = false;
          }
          return null;
        },
      } as Plugin,
    ]);
    for (const environment of ["client", "ssr"] as const) {
      expect(sdkEdges(records, environment)).toEqual([
        { importer: "src/main.js", kind: "static", resolved: "src/forged.js", inGraph: false },
      ]);
    }
  }, 60_000);

  it("does not prove an import another resolver answered first, even with Morph's own file", async () => {
    // Kept refused on purpose: Rolldown's module info lists a module's
    // imported ids deduplicated and without their specifiers, and a
    // plugin's this.resolve() carries the bundler's own options, so which
    // import an edge to Morph's copy came from can only be known from
    // Morph's hook answering the bundler. Here the module also imports
    // Morph's copy by path, so the edge alone proves nothing about the name.
    const records = await build(main(byPath), (root) => [
      {
        name: "author:answers-first-correctly",
        enforce: "pre",
        resolveId: {
          order: "pre",
          handler(source: string) {
            return source === SDK ? path.join(root, SDK_FILE) : null;
          },
        },
      } as Plugin,
    ]);
    for (const environment of ["client", "ssr"] as const) {
      expect(sdkEdges(records, environment)).toEqual([
        { importer: "src/main.js", kind: "static", resolved: SDK_FILE, inGraph: false },
      ]);
    }
  }, 60_000);

  it("keeps a virtual importer's id through the bundle record, so its chunk is checked", async () => {
    const VIRTUAL = "\0virtual:morph-test-sdk-reader";
    const records = await build(
      {
        "src/main.js": 'import { read } from "virtual:morph-test-sdk-reader";\nexport const value = read();',
      },
      () => [
        {
          name: "author:virtual-reader",
          resolveId(source: string) {
            return source === "virtual:morph-test-sdk-reader" ? VIRTUAL : null;
          },
          load(id: string) {
            return id === VIRTUAL
              ? 'import { sdk } from "@morph/sdk";\nexport const read = () => sdk;\n'
              : null;
          },
        } as Plugin,
      ],
    );
    for (const environment of ["client", "ssr"] as const) {
      expect(sdkEdges(records, environment)).toEqual([
        { importer: VIRTUAL, kind: "static", resolved: SDK_FILE, inGraph: true },
      ]);
      const modules = records.bundle[environment].chunks.flatMap((chunk) => chunk.modules);
      expect(modules).toContain(VIRTUAL);
      expect(modules).toContain(SDK_FILE);
    }
  }, 60_000);
});
