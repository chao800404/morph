// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createServer,
  type Connect,
  type Plugin,
  type ViteDevServer,
} from "vite";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  isPreviewDevInfrastructureSpecifier,
  previewHttpHmrPluginSource,
  THEME_PREVIEW_HMR_FAILED_EVENT,
  previewDevInfrastructureGuardSource,
  SANDBOX_TOOLCHAIN_ROOT,
  THEME_PREVIEW_CLIENT_PRELOAD_HEADER,
  THEME_PREVIEW_DEP_OPTIMIZE_EXCLUDES,
  THEME_PREVIEW_DEP_OPTIMIZE_INCLUDES,
  THEME_PREVIEW_SERVER_BASE_PATH,
  THEME_PREVIEW_SERVER_HMR_PATH,
  themePreviewStartClientPreloadPluginSource,
  themePreviewServerSourcePlugin,
  themePreviewServerSourcePluginSource,
  themePreviewContentWritePluginSource,
  themePreviewSsrRouteDeletePluginSource,
} from "./theme-preview-dev-server";
import { START_TOOLCHAIN } from "./sandbox-toolchain.test-support";
import {
  importToolchainModule,
  localThemeToolchainModules,
} from "./local-theme-toolchain";

describe("server source HTTP boundary", () => {
  it("uses the same refusal in generated configs without blocking ordinary client modules", () => {
    for (const plugin of [
      themePreviewServerSourcePlugin(),
      new Function(`return ${themePreviewServerSourcePluginSource()}`)(),
    ]) {
      let middleware!: Connect.NextHandleFunction;
      const configure = plugin.configureServer as (
        server: ViteDevServer,
      ) => void;
      configure({
        middlewares: {
          use(fn: Connect.NextHandleFunction) {
            middleware = fn;
          },
        },
      } as unknown as ViteDevServer);
      for (const url of [
        "/src/data.server.ts",
        "/src/data.server.ts?raw",
        "/src/data.server.ts.map",
        "/@fs/workspace/src/data.server.mjs",
        "/src/data%2eserver.ts",
        "/src/data.server.tsx?import",
      ]) {
        const headers: Record<string, string> = {};
        const response = {
          statusCode: 200,
          setHeader(name: string, value: string) {
            headers[name] = value;
          },
          end() {},
        };
        let passed = false;
        middleware(
          { url } as Parameters<Connect.NextHandleFunction>[0],
          response as unknown as Parameters<Connect.NextHandleFunction>[1],
          () => {
            passed = true;
          },
        );
        expect(response.statusCode).toBe(403);
        expect(headers["Cache-Control"]).toBe("no-store");
        expect(passed).toBe(false);
      }
      for (const url of [
        "/src/routes/index.tsx",
        "/src/server.ts",
        "/src/data.server.ts/assets.png",
        "/api/search",
        "/robots.txt",
      ]) {
        let passed = false;
        middleware(
          { url } as Parameters<Connect.NextHandleFunction>[0],
          {} as Parameters<Connect.NextHandleFunction>[1],
          () => {
            passed = true;
          },
        );
        expect(passed).toBe(true);
      }
    }
  });
});

const compileGuard = (): ((source: string) => boolean) =>
  new Function(`return (${previewDevInfrastructureGuardSource()});`)() as (
    source: string,
  ) => boolean;

describe("preview dev infrastructure allowance", () => {
  it("allows the dev client and refresh runtime Vite serves from the pinned toolchain", () => {
    for (const source of [
      `/@fs${SANDBOX_TOOLCHAIN_ROOT}/node_modules/vite/dist/client/client.mjs`,
      `/@fs${SANDBOX_TOOLCHAIN_ROOT}/node_modules/@vitejs/plugin-react/dist/refresh-runtime.js`,
    ]) {
      expect(isPreviewDevInfrastructureSpecifier(source)).toBe(true);
    }
  });

  it("stays a toolchain allowance rather than a filesystem escape hatch", () => {
    for (const source of [
      "/@fs/etc/passwd",
      "/@fs/workspace/../../etc/shadow",
      "/@fs/opt/other-toolchain/node_modules/evil.js",
      `/@fs${SANDBOX_TOOLCHAIN_ROOT}/secrets.env`,
      `${SANDBOX_TOOLCHAIN_ROOT}/node_modules/vite/dist/client/client.mjs`,
      `../..${START_TOOLCHAIN.root}/node_modules/vite/dist/client/client.mjs`,
    ]) {
      expect(isPreviewDevInfrastructureSpecifier(source)).toBe(false);
    }
  });

  it("emits a guard that decides exactly what the in-process predicate decides", () => {
    const guard = compileGuard();
    for (const source of [
      `/@fs${SANDBOX_TOOLCHAIN_ROOT}/node_modules/vite/dist/client/client.mjs`,
      "/@fs/etc/passwd",
      "react",
      "./Hero",
      "/workspace/src/Hero.tsx",
    ]) {
      expect(guard(source)).toBe(isPreviewDevInfrastructureSpecifier(source));
    }
  });

  it("excludes the Start entry points whose stubs are Rollup plugins", () => {
    // Pre-bundling never calls a Rollup resolveId, so anything the preview
    // stubs must stay off that path or the stub silently does not apply.
    expect(THEME_PREVIEW_DEP_OPTIMIZE_EXCLUDES).toContain(
      "@tanstack/react-start",
    );
    expect(THEME_PREVIEW_DEP_OPTIMIZE_EXCLUDES).toContain(
      "@tanstack/react-start/server",
    );
    // The packages that actually import node:async_hooks, rather than only
    // the entry point a Theme names.
    expect(THEME_PREVIEW_DEP_OPTIMIZE_EXCLUDES).toContain(
      "@tanstack/start-storage-context",
    );
    expect(THEME_PREVIEW_DEP_OPTIMIZE_EXCLUDES).toContain(
      "@tanstack/start-server-core",
    );
  });

  it("pre-bundles router-core's browser entries and nothing on the stubbed path", () => {
    expect(THEME_PREVIEW_DEP_OPTIMIZE_INCLUDES).toEqual([
      "@tanstack/router-core",
      "@tanstack/router-core/ssr/client",
      "@tanstack/router-core/isServer",
    ]);
    // The server entry reaches Node built-ins; the preview never loads it.
    expect(THEME_PREVIEW_DEP_OPTIMIZE_INCLUDES).not.toContain(
      "@tanstack/router-core/ssr/server",
    );
    // Nothing both included and excluded, and no Start package included:
    // pre-bundling one would take it off the path its stub answers on.
    for (const name of THEME_PREVIEW_DEP_OPTIMIZE_INCLUDES) {
      expect(THEME_PREVIEW_DEP_OPTIMIZE_EXCLUDES).not.toContain(name);
      expect(name).not.toMatch(/^@tanstack\/(react-)?start/);
    }
  });

  it("keeps Theme assets and HMR out of the outer Morph Vite namespace", () => {
    expect(THEME_PREVIEW_SERVER_BASE_PATH).toBe("/__morph-theme-preview__/");
    expect(THEME_PREVIEW_SERVER_HMR_PATH).toBe("hmr");
  });
});

describe("the HTTP HMR relay's edit to Vite's client", () => {
  const relayPlugin = () => {
    const plugin = new Function(`return ${previewHttpHmrPluginSource()};`)() as {
      transform: {
        handler(code: string, id: string): { code: string } | null;
      };
    };
    return { transform: plugin.transform.handler };
  };
  const viteClient = () => {
    const require = createRequire(import.meta.url);
    const root = dirname(require.resolve("vite/package.json"));
    const id = join(root, "dist/client/client.mjs");
    return { id, code: readFileSync(id, "utf8") };
  };

  it("applies to the pinned Vite client, and has it say when a hot update failed", () => {
    const { id, code } = viteClient();
    const transformed = relayPlugin().transform(code, id)!.code;

    expect(transformed).toContain("globalThis.__morphApplyViteHmrPayload");
    expect(transformed).toContain(
      `warnFailedUpdate(err, path) { try { globalThis.dispatchEvent(new Event(${JSON.stringify(THEME_PREVIEW_HMR_FAILED_EVENT)})); } catch {}`,
    );
  });

  it("refuses a client it no longer recognises rather than serve it unedited", () => {
    const { id, code } = viteClient();
    for (const changed of [
      code.replace("warnFailedUpdate(err, path) {", "warnFailedUpdate(e, p) {"),
      code.replace(
        "transport.connect(createHMRHandler(handleMessage));",
        "transport.connect(handleMessage);",
      ),
    ]) {
      expect(() => relayPlugin().transform(changed, id)).toThrow(
        "MORPH_PREVIEW_HMR_CLIENT_CONTRACT_CHANGED",
      );
    }
  });

  it("refuses a client where an edit would have two places to land", () => {
    const { id, code } = viteClient();
    expect(() =>
      relayPlugin().transform(
        `${code}
class Other { warnFailedUpdate(err, path) {} }`,
        id,
      ),
    ).toThrow("MORPH_PREVIEW_HMR_CLIENT_CONTRACT_CHANGED");
  });

  it("leaves every other module alone", () => {
    expect(
      relayPlugin().transform("warnFailedUpdate(err, path) {}", "/src/x.ts"),
    ).toBeNull();
  });
});

describe("the HTTP HMR relay's account of files no page uses", () => {
  let root = "";
  let server: ViteDevServer | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("counts a written file that is in no module graph, and only such a file", { timeout: 40_000 }, async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "morph-hmr-relay-")));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, ".gitignore"), "dist/\n");
    writeFileSync(join(root, "README.md"), "a\n");
    writeFileSync(join(root, "package-lock.json"), "{}\n");
    writeFileSync(join(root, "src/used.js"), "export const a = 1;\n");
    mkdirSync(join(root, "public"));
    writeFileSync(join(root, "public/logo.txt"), "a\n");
    writeFileSync(join(root, "src/server-only.js"), "export const b = 1;\n");
    server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      cacheDir: join(root, ".cache"),
      server: { port: 0, host: "127.0.0.1", watch: { usePolling: true, interval: 50 } },
      plugins: [new Function(`return ${previewHttpHmrPluginSource()};`)() as Plugin],
    });
    await server.listen();
    const origin = `http://127.0.0.1:${(server.httpServer!.address() as AddressInfo).port}`;
    await server.transformRequest("/src/used.js");
    await server.transformRequest("/src/server-only.js", { ssr: true });
    const relay = async (query: string) =>
      (await (await fetch(`${origin}/_morph/hmr?${query}`)).json()) as {
        sequence: number;
        unaffected: number;
        affecting: number;
        entries: unknown[];
      };
    const unaffected = async () => (await relay("cursor=1")).unaffected;
    expect(await unaffected()).toBe(0);

    writeFileSync(join(root, ".gitignore"), "dist/\n# more\n");
    await vi.waitFor(async () => expect(await unaffected()).toBe(1), 5_000);
    writeFileSync(join(root, "README.md"), "a, longer\n");
    await vi.waitFor(async () => expect(await unaffected()).toBe(2), 5_000);
    // Told where the wait ends, with nothing to apply.
    expect(await relay("after=0")).toEqual({
      sequence: 0,
      unaffected: 2,
      affecting: 0,
      entries: [],
    });

    // A page's module is an update, not an unused file.
    writeFileSync(join(root, "src/used.js"), "export const a = 1234;\n");
    const used = await relay("after=0");
    expect(used.entries).toHaveLength(1);
    expect(used.unaffected).toBe(2);
    // Used by the server alone, or a public file: a page can show either, and
    // was sent neither. The lockfile names the packages every page runs on.
    // Each is counted, so that no unused file written with it answers for it.
    let affecting = used.affecting;
    expect(affecting).toBe(1);
    for (const [file, text] of [
      ["public/logo.txt", "a, longer\n"],
      ["src/server-only.js", "export const b = 1234;\n"],
      ["package-lock.json", '{ "a": 1234 }\n'],
    ] as const) {
      writeFileSync(join(root, file), text);
      affecting += 1;
      await vi.waitFor(
        async () => expect((await relay("cursor=1")).affecting).toBe(affecting),
        5_000,
      );
    }
    expect(await unaffected()).toBe(2);
  });
});

describe("the page's account of how far the HTTP HMR relay was", () => {
  let root = "";
  let server: ViteDevServer | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("names it beside whatever the page's own server sends", { timeout: 40_000 }, async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "morph-hmr-stamp-")));
    writeFileSync(join(root, "used.js"), "export const a = 1;\n");
    let release: (() => void) | null = null;
    server = await createServer({
      root,
      configFile: false,
      appType: "custom",
      logLevel: "silent",
      cacheDir: join(root, ".cache"),
      server: { port: 0, host: "127.0.0.1", watch: { usePolling: true, interval: 50 } },
      plugins: [
        new Function(`return ${previewHttpHmrPluginSource()};`)() as Plugin,
        {
          name: "pages",
          // After the relay, as a framework answers its pages.
          configureServer: (vite) => () => {
            vite.middlewares.use((req, res, next) => {
              const own = 'theme;desc="own"';
              if (req.url === "/object") {
                res.writeHead(200, { "Server-Timing": own, "set-cookie": ["a=1", "b=2"] });
              } else if (req.url === "/array") {
                res.writeHead(200, "OK", ["Server-Timing", own, "set-cookie", "a=1", "set-cookie", "b=2"]);
              } else if (req.url === "/slow") {
                release = () => res.end("slow");
                return;
              } else if (req.url !== "/plain") return next();
              res.end("page");
            });
          },
        },
      ],
    });
    await server.listen();
    const origin = `http://127.0.0.1:${(server.httpServer!.address() as AddressInfo).port}`;
    await server.transformRequest("/used.js");
    const page = (path: string) =>
      fetch(`${origin}${path}`, { headers: { accept: "text/html" } });
    const relay = async () =>
      (await (await fetch(`${origin}/_morph/hmr?cursor=1`)).json()) as {
        sequence: number;
        affecting: number;
      };
    for (const path of ["/object", "/array"]) {
      const { headers } = await page(path);
      expect(headers.get("server-timing")).toBe(
        'theme;desc="own", morph-writes;desc="0.0"',
      );
      expect(headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    }
    expect((await page("/plain")).headers.get("server-timing")).toBe(
      'morph-writes;desc="0.0"',
    );
    // A module or a fetch is no page.
    expect(
      (await fetch(`${origin}/plain`)).headers.get("server-timing"),
    ).toBeNull();

    // Written while the page is on its way: the page names where the relay
    // was when it was asked for.
    const slow = page("/slow");
    await vi.waitFor(() => expect(release).not.toBeNull(), 5_000);
    writeFileSync(join(root, "used.js"), "export const a = 1234;\n");
    await vi.waitFor(
      async () => expect((await relay()).affecting).toBe(1),
      5_000,
    );
    release!();
    expect((await slow).headers.get("server-timing")).toBe(
      'morph-writes;desc="0.0"',
    );
  });
});

describe("a module written to while the page loads", () => {
  it("is loaded once, whatever address its importer was given", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "morph-self-import-")));
    const modules = localThemeToolchainModules("tanstack-start");
    mkdirSync(join(root, "src"));
    writeFileSync(
      join(root, "src/client.tsx"),
      "export function App() { return null; }\n",
    );
    writeFileSync(join(root, "src/entry.ts"), 'import "./client";\n');
    const vite = await importToolchainModule<typeof import("vite")>(
      modules,
      "vite",
    );
    const react = await importToolchainModule<{ default: () => Plugin[] }>(
      modules,
      "@vitejs/plugin-react",
    );
    const relay = new Function(
      `return ${previewHttpHmrPluginSource()};`,
    )() as Plugin;
    // The relay stands before the React plugin in some of the configs.
    for (const plugins of [
      [relay, react.default()],
      [react.default(), relay],
    ]) {
      const server = await vite.createServer({
        root,
        configFile: false,
        logLevel: "silent",
        server: { middlewareMode: true, ws: false },
        optimizeDeps: { noDiscovery: true },
        plugins,
      });
      try {
        const { client } = server.environments;
        const graph = client.moduleGraph;
        await client.transformRequest("/src/client.tsx");
        const written = async (at: number) =>
          graph.invalidateModule(
            (await graph.getModuleByUrl("/src/client.tsx"))!,
            new Set(),
            at,
            true,
          );
        await written(111);
        const entry = (await client.transformRequest("/src/entry.ts"))!.code;
        expect(entry).toContain("/src/client.tsx?t=111");
        // A second write, after the page was told ?t=111 and before it asked.
        await written(222);
        const code = (await client.transformRequest("/src/client.tsx"))!.code;
        // Its own address, not the one Vite would give it now: a second
        // address is a second instance, and a client entry hydrates twice.
        expect(code).not.toContain("?t=222");
        expect(code).not.toContain("__vite_react_currentExports");
        expect(code).toContain(
          "import(import.meta.url).then((currentExports) => {",
        );
        expect(code).toContain("import.meta.hot.accept((nextExports) => {");
      } finally {
        await server.close();
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
});

describe("draft content write HMR guard", () => {
  type ModuleNode = {
    id: string | null;
    file: string;
    importers: Set<ModuleNode>;
    importedModules: Set<ModuleNode>;
  };
  const plugin = new Function(
    `return ${themePreviewContentWritePluginSource("/preview/one/", [
      ".morph-preview-content.json",
      "src/morph/preview-content-snapshot.ts",
    ])};`,
  )() as {
    perEnvironmentWatchChangeDuringDev: boolean;
    watchChange: (
      this: {
        environment: {
          name: string;
          moduleGraph: {
            getModulesByFile: (file: string) => Set<ModuleNode> | undefined;
          };
        };
      },
      id: string,
    ) => void;
  };
  const DATA = "/preview/one/.morph-preview-content.json";
  const node = (file: string, id: string | null = file): ModuleNode => ({
    id,
    file,
    importers: new Set(),
    importedModules: new Set(),
  });
  const imports = (importer: ModuleNode, imported: ModuleNode) => {
    importer.importedModules.add(imported);
    imported.importers.add(importer);
  };
  const write = (
    file: string,
    entries: Set<ModuleNode> | undefined,
    environment = "ssr",
    id = file,
  ) =>
    plugin.watchChange.call(
      {
        environment: {
          name: environment,
          moduleGraph: {
            getModulesByFile: (asked) => (asked === file ? entries : undefined),
          },
        },
      },
      id,
    );

  it("asks Vite for the hook in the server environment too", () => {
    expect(plugin.perEnvironmentWatchChangeDuringDev).toBe(true);
  });

  it("takes only the stylesheet's watch entry out of the server graph", () => {
    const css = node("/preview/one/src/styles/global.css");
    const worker = node("/preview/one/__morph_preview_worker.ts");
    const data = node(DATA);
    const watched = node(DATA, null);
    imports(css, watched);
    imports(worker, data);
    const entries = new Set([data, watched]);

    write(DATA, entries, "ssr", "\\preview\\one\\.morph-preview-content.json");

    expect([...entries]).toEqual([data]);
    expect(watched.importers.size).toBe(0);
    expect(css.importedModules.size).toBe(0);
    expect([...data.importers]).toEqual([worker]);
  });

  it("keeps a watch entry that something other than a stylesheet holds", () => {
    const css = node("/preview/one/src/styles/global.css");
    const loader = node("/preview/one/src/data.ts");
    const watched = node(DATA, null);
    imports(css, watched);
    imports(loader, watched);
    const entries = new Set([watched]);

    write(DATA, entries);

    expect([...entries]).toEqual([watched]);
    expect([...watched.importers]).toEqual([loader]);
  });

  it("leaves the browser's graph and every other file to Vite", () => {
    for (const [file, environment] of [
      [DATA, "client"],
      ["/preview/one/src/routes/index.tsx", "ssr"],
      ["/preview/two/.morph-preview-content.json", "ssr"],
    ] as const) {
      const css = node("/preview/one/src/styles/global.css");
      const watched = node(file, null);
      imports(css, watched);
      const entries = new Set([watched]);
      write(file, entries, environment);
      expect([...entries]).toEqual([watched]);
      expect([...watched.importers]).toEqual([css]);
    }
    expect(() => write(DATA, undefined)).not.toThrow();
  });
});

describe("SSR deleted fixed-page route HMR guard", () => {
  type ModuleNode = {
    id?: string | null;
    file: string;
    importers: Set<{ file: string }>;
  };
  type HotUpdateContext = {
    environment: {
      name: string;
      moduleGraph: { invalidateModule: ReturnType<typeof vi.fn> };
    };
  };
  const routeDeletePlugin = (hostWorkspaceRoot?: string) =>
    new Function(
      `return ${themePreviewSsrRouteDeletePluginSource(hostWorkspaceRoot)};`,
    )() as {
      name: string;
      enforce: string;
      hotUpdate: (
        this: HotUpdateContext,
        opts: {
          type: "create" | "update" | "delete";
          file: string;
          modules: ModuleNode[];
          timestamp: number;
        },
      ) => unknown[] | undefined;
    };

  const makeContext = (name = "ssr"): HotUpdateContext => ({
    environment: {
      name,
      moduleGraph: { invalidateModule: vi.fn() },
    },
  });

  it("invalidates isolated deleted fixed-page SSR modules and returns []", () => {
    const plugin = routeDeletePlugin();
    expect(plugin.name).toBe("morph-preview-ssr-route-delete");
    expect(plugin.enforce).toBe("post");

    const file = "/workspace/src/routes/about.tsx";
    const routeMod: ModuleNode = {
      id: file,
      file,
      importers: new Set([{ file: "/workspace/src/routeTree.gen.ts" }]),
    };
    const cssWatchMod: ModuleNode = {
      id: null,
      file,
      importers: new Set([{ file: "/workspace/src/styles/global.css" }]),
    };
    const splitMod: ModuleNode = {
      id: `${file}?tsr-split=component`,
      file,
      importers: new Set(),
    };
    const ctx = makeContext("ssr");

    const result = plugin.hotUpdate.call(ctx, {
      type: "delete",
      file,
      modules: [routeMod, cssWatchMod, splitMod],
      timestamp: 12345,
    });

    expect(result).toEqual([]);
    expect(ctx.environment.moduleGraph.invalidateModule).toHaveBeenCalledTimes(3);
    expect(
      ctx.environment.moduleGraph.invalidateModule,
    ).toHaveBeenNthCalledWith(1, routeMod, expect.any(Set), 12345, true);
    expect(
      ctx.environment.moduleGraph.invalidateModule,
    ).toHaveBeenNthCalledWith(2, cssWatchMod, expect.any(Set), 12345, true);
    expect(
      ctx.environment.moduleGraph.invalidateModule,
    ).toHaveBeenNthCalledWith(3, splitMod, expect.any(Set), 12345, true);
  });

  it("supports a custom hostWorkspaceRoot with trailing slash", () => {
    const plugin = routeDeletePlugin("/tmp/morph-local-preview/");
    const file = "/tmp/morph-local-preview/src/routes/promo.tsx";
    const routeMod: ModuleNode = {
      file,
      importers: new Set([
        { file: "/tmp/morph-local-preview/src/routeTree.gen.ts" },
        { file },
      ]),
    };
    const ctx = makeContext("ssr");

    const result = plugin.hotUpdate.call(ctx, {
      type: "delete",
      file,
      modules: [routeMod],
      timestamp: 99,
    });

    expect(result).toEqual([]);
    expect(ctx.environment.moduleGraph.invalidateModule).toHaveBeenCalledTimes(1);
  });

  it("falls back to Vite default HMR when an external module imports the deleted route", () => {
    const plugin = routeDeletePlugin();
    const file = "/workspace/src/routes/about.tsx";
    const ctx = makeContext("ssr");

    const result = plugin.hotUpdate.call(ctx, {
      type: "delete",
      file,
      modules: [
        {
          id: file,
          file,
          importers: new Set([
            { file: "/workspace/src/routeTree.gen.ts" },
            { file: "/workspace/src/components/Nav.tsx" },
          ]),
        },
      ],
      timestamp: 123,
    });

    expect(result).toBeUndefined();
    expect(ctx.environment.moduleGraph.invalidateModule).not.toHaveBeenCalled();
  });

  it("falls back for a file-only entry imported by JS or a code module imported by CSS", () => {
    const plugin = routeDeletePlugin();
    const file = "/workspace/src/routes/about.tsx";

    for (const badMod of [
      {
        id: null,
        file,
        importers: new Set([{ file: "/workspace/src/components/Nav.tsx" }]),
      },
      {
        id: file,
        file,
        importers: new Set([{ file: "/workspace/src/styles/global.css" }]),
      },
    ] satisfies ModuleNode[]) {
      const ctx = makeContext("ssr");
      const result = plugin.hotUpdate.call(ctx, {
        type: "delete",
        file,
        modules: [badMod],
        timestamp: 123,
      });

      expect(result).toBeUndefined();
      expect(ctx.environment.moduleGraph.invalidateModule).not.toHaveBeenCalled();
    }
  });

  it("falls back when an earlier plugin adds a non-matching module (e.g. import-glob)", () => {
    const plugin = routeDeletePlugin();
    const file = "/workspace/src/routes/about.tsx";
    const ctx = makeContext("ssr");

    const result = plugin.hotUpdate.call(ctx, {
      type: "delete",
      file,
      modules: [
        {
          file,
          importers: new Set([{ file: "/workspace/src/routeTree.gen.ts" }]),
        },
        {
          file: "/workspace/src/components/Glob.tsx",
          importers: new Set<{ file: string }>(),
        },
      ],
      timestamp: 123,
    });

    expect(result).toBeUndefined();
    expect(ctx.environment.moduleGraph.invalidateModule).not.toHaveBeenCalled();
  });

  it.each([
    "/workspace/src/routes/__root.tsx",
    "/workspace/src/routes/index.tsx",
    "/workspace/src/routes/_layout.tsx",
    "/workspace/src/routes/$slug.tsx",
    "/workspace/src/routes/products.$slug.tsx",
    "/workspace/src/routes/nested/page.tsx",
  ])("leaves special or non-flat route %s to Vite", (file) => {
    const plugin = routeDeletePlugin();
    const ctx = makeContext("ssr");

    const result = plugin.hotUpdate.call(ctx, {
      type: "delete",
      file,
      modules: [
        {
          file,
          importers: new Set([{ file: "/workspace/src/routeTree.gen.ts" }]),
        },
      ],
      timestamp: 123,
    });

    expect(result).toBeUndefined();
    expect(ctx.environment.moduleGraph.invalidateModule).not.toHaveBeenCalled();
  });

  it("leaves non-delete events, non-ssr environments, and empty module lists alone", () => {
    const plugin = routeDeletePlugin();
    const file = "/workspace/src/routes/about.tsx";
    const mod: ModuleNode = {
      file,
      importers: new Set([{ file: "/workspace/src/routeTree.gen.ts" }]),
    };

    for (const [envName, type, modules] of [
      ["ssr", "update", [mod]],
      ["ssr", "create", [mod]],
      ["client", "delete", [mod]],
      ["ssr", "delete", []],
    ] as const) {
      const ctx = makeContext(envName);
      const result = plugin.hotUpdate.call(ctx, {
        type,
        file,
        modules: [...modules],
        timestamp: 123,
      });
      expect(result).toBeUndefined();
      expect(
        ctx.environment.moduleGraph.invalidateModule,
      ).not.toHaveBeenCalled();
    }
  });
});

describe("Start client preload warmup plugin", () => {
  type Handler = (
    req: {
      url?: string;
      method?: string;
      headers?: Record<string, string>;
      rawHeaders?: string[];
    },
    res: { once: (event: string, cb: () => void) => void },
    next: () => void,
  ) => void;

  const createHarness = (opts?: {
    transformMap?: Record<string, string>;
    hashes?: {
      browserHash?: string;
      optimized?: Record<string, { file?: string; browserHash: string }>;
    };
  }) => {
    const plugin = new Function(
      `return ${themePreviewStartClientPreloadPluginSource({
        probePath: "/_morph/preview-health",
        excludedPaths: [
          "/src/morph/preview-bridge.ts",
          "/src/morph/preview-content.ts",
          "/__morph_preview_client.ts",
        ],
      })};`,
    )() as {
      name: string;
      apply: string;
      configureServer: (server: unknown) => void;
    };
    let middleware: Handler | null = null;
    const watchers = new Map<string, Array<(filePath?: string) => void>>();
    const metadata = {
      browserHash: opts?.hashes?.browserHash ?? "aaaaaaaa",
      optimized: opts?.hashes?.optimized ?? {},
    };
    const transformRequest = vi.fn(async (url: string) => ({
      code: opts?.transformMap?.[url] ?? "",
    }));
    plugin.configureServer({
      config: { cacheDir: "/workspace/.morph/vite-cache/node_modules/.vite" },
      environments: {
        client: {
          transformRequest,
          depsOptimizer: { metadata },
        },
      },
      watcher: {
        on(event: string, cb: (filePath?: string) => void) {
          watchers.set(event, [...(watchers.get(event) ?? []), cb]);
        },
      },
      middlewares: {
        use(fn: Handler) {
          middleware = fn;
        },
      },
    });
    const emit = (
      url: string,
      optsReq?: {
        method?: string;
        headers?: Record<string, string>;
        rawHeaders?: string[];
      },
    ) => {
      const finishCbs: Array<() => void> = [];
      const req = {
        url,
        method: optsReq?.method ?? "GET",
        headers: { ...(optsReq?.headers ?? {}) },
        rawHeaders: [...(optsReq?.rawHeaders ?? [])],
      };
      const res = {
        once(event: string, cb: () => void) {
          if (event === "finish" || event === "close") finishCbs.push(cb);
        },
      };
      const next = vi.fn();
      middleware!(req, res, next);
      return {
        req,
        next,
        finish: () => {
          const cbs = finishCbs.splice(0, finishCbs.length);
          cbs.forEach((cb) => cb());
        },
      };
    };
    return { plugin, metadata, transformRequest, emit, watchers };
  };

  it("strips spoofed incoming preload headers and warms asynchronously after probe finish", async () => {
    const entry = "/@id/virtual:tanstack-start-dev-client-entry";
    const entryTransformId = "virtual:tanstack-start-dev-client-entry";
    const h = createHarness({
      transformMap: {
        [entryTransformId]: `
          import { injectIntoGlobalHook } from "/@react-refresh";
          await import("/@fs/opt/morph-toolchain/client.tsx");
        `,
        "/@fs/opt/morph-toolchain/client.tsx": `
          import "/src/styles/app.css";
          import "/src/morph/preview-bridge.ts";
          import "/src/morph/preview/preview-runtime.ts";
          import React from "/node_modules/.vite/deps/react.js?v=aaaaaaaa";
          import "/src/router.tsx";
        `,
      },
    });
    expect(h.plugin.name).toBe("morph-preview-start-client-preload");
    expect(h.plugin.apply).toBe("serve");

    // Spoofed header (both headers and rawHeaders) must be deleted immediately.
    const spoofed = h.emit("/", {
      headers: {
        accept: "text/html",
        [THEME_PREVIEW_CLIENT_PRELOAD_HEADER]: '["//evil.example/a.js"]',
      },
      rawHeaders: [
        "Accept",
        "text/html",
        "X-Morph-Preview-Client-Preload",
        '["//evil.example/a.js"]',
      ],
    });
    expect(spoofed.next).toHaveBeenCalledTimes(1);
    expect(spoofed.req.headers?.[THEME_PREVIEW_CLIENT_PRELOAD_HEADER]).toBeUndefined();
    expect(spoofed.req.rawHeaders).toEqual(["Accept", "text/html"]);
    spoofed.finish();

    // Probe finish triggers warmup without blocking next().
    const probe = h.emit("/_morph/preview-health");
    expect(probe.next).toHaveBeenCalledTimes(1);
    probe.finish();
    await new Promise((resolve) => setTimeout(resolve, 100));

    const html = h.emit("/", {
      headers: { accept: "text/html" },
      rawHeaders: ["Accept", "text/html"],
    });
    expect(html.next).toHaveBeenCalledTimes(1);
    const urls = JSON.parse(
      html.req.headers?.[THEME_PREVIEW_CLIENT_PRELOAD_HEADER] ?? "[]",
    ) as string[];
    const rawIdx = html.req.rawHeaders.indexOf(THEME_PREVIEW_CLIENT_PRELOAD_HEADER);
    expect(rawIdx).toBeGreaterThan(-1);
    expect(JSON.parse(html.req.rawHeaders[rawIdx + 1]!)).toEqual(urls);
    expect(urls).toContain(entry);
    expect(urls).toContain("/@react-refresh");
    expect(urls).toContain("/@fs/opt/morph-toolchain/client.tsx");
    expect(urls).toContain("/node_modules/.vite/deps/react.js?v=aaaaaaaa");
    expect(
      h.transformRequest.mock.calls.some(([url]) => String(url).includes("react.js")),
    ).toBe(false);
    expect(urls).toContain("/src/router.tsx");
    // Excluded: CSS, bridge modules.
    expect(urls.some((u) => u.endsWith(".css"))).toBe(false);
    expect(urls.some((u) => u.includes("preview-bridge"))).toBe(false);
    expect(urls.some((u) => u.includes("preview-runtime"))).toBe(false);
  });

  it("drops stale ?v= cache when browserHash rotates and clears cache on watcher change", async () => {
    const entryTransformId = "virtual:tanstack-start-dev-client-entry";
    const h = createHarness({
      hashes: { browserHash: "11111111" },
      transformMap: {
        [entryTransformId]: `import React from "/node_modules/.vite/deps/react.js?v=11111111";`,
      },
    });
    const probe = h.emit("/_morph/preview-health");
    probe.finish();
    await new Promise((resolve) => setTimeout(resolve, 40));

    const fresh = h.emit("/", { headers: { accept: "text/html" } });
    expect(fresh.req.headers?.[THEME_PREVIEW_CLIENT_PRELOAD_HEADER]).toContain(
      "react.js?v=11111111",
    );

    // Rotate optimizer browserHash -> stale URLs must NOT be sent.
    h.metadata.browserHash = "22222222";
    const stale = h.emit("/", { headers: { accept: "text/html" } });
    expect(stale.req.headers?.[THEME_PREVIEW_CLIENT_PRELOAD_HEADER]).toBeUndefined();

    // Watcher change invalidates cache for source files, not cacheDir or content snapshot.
    const h2 = createHarness({
      hashes: { browserHash: "33333333" },
      transformMap: {
        [entryTransformId]: `import React from "/node_modules/.vite/deps/react.js?v=33333333";`,
      },
    });
    const probe2 = h2.emit("/_morph/preview-health");
    probe2.finish();
    await new Promise((resolve) => setTimeout(resolve, 40));
    h2.watchers
      .get("add")
      ?.forEach((cb) => cb("/workspace/.morph/vite-cache/node_modules/.vite/deps/react.js"));
    h2.watchers
      .get("change")
      ?.forEach((cb) => cb("/workspace/.morph-preview-content.json"));
    const kept = h2.emit("/", { headers: { accept: "text/html" } });
    expect(kept.req.headers?.[THEME_PREVIEW_CLIENT_PRELOAD_HEADER]).toContain(
      "react.js?v=33333333",
    );
    h2.watchers
      .get("change")
      ?.forEach((cb) => cb("/workspace/src/routes/index.tsx"));
    const afterChange = h2.emit("/", { headers: { accept: "text/html" } });
    expect(afterChange.req.headers?.[THEME_PREVIEW_CLIENT_PRELOAD_HEADER]).toBeUndefined();
  });

  it("validates per-dep browserHash in metadata.optimized and drops only stale dep URLs", async () => {
    const entryTransformId = "virtual:tanstack-start-dev-client-entry";
    const h = createHarness({
      hashes: {
        browserHash: "99999999",
        optimized: {
          react: {
            file: "/workspace/.morph/vite-cache/node_modules/.vite/deps/react.js",
            browserHash: "aaaaaaaa",
          },
          "react-dom": {
            file: "/workspace/.morph/vite-cache/node_modules/.vite/deps/react-dom.js",
            browserHash: "bbbbbbbb",
          },
        },
      },
      transformMap: {
        [entryTransformId]: `
          import "/node_modules/.vite/deps/react.js?v=aaaaaaaa";
          import "/node_modules/.vite/deps/react-dom.js?v=cccccccc";
        `,
      },
    });
    const probe = h.emit("/_morph/preview-health");
    probe.finish();
    await new Promise((resolve) => setTimeout(resolve, 40));

    const html = h.emit("/", { headers: { accept: "text/html" } });
    const urls = JSON.parse(
      html.req.headers?.[THEME_PREVIEW_CLIENT_PRELOAD_HEADER] ?? "[]",
    ) as string[];
    expect(urls).toContain("/node_modules/.vite/deps/react.js?v=aaaaaaaa");
    expect(urls.some((u) => u.includes("react-dom.js"))).toBe(false);
  });

  it("re-warms automatically after mid-warmup invalidation and resets flag after idle invalidation", async () => {
    const entryTransformId = "virtual:tanstack-start-dev-client-entry";
    let releaseFirst: (() => void) | null = null;
    let callCount = 0;
    const watchers = new Map<string, Array<(filePath?: string) => void>>();
    let middleware: Handler | null = null;
    const plugin = new Function(
      `return ${themePreviewStartClientPreloadPluginSource({
        probePath: "/_morph/preview-health",
        excludedPaths: ["/src/morph/preview-bridge.ts"],
      })};`,
    )() as { configureServer: (server: unknown) => void };
    plugin.configureServer({
      config: { cacheDir: "/workspace/.morph/vite-cache/node_modules/.vite" },
      environments: {
        client: {
          transformRequest: vi.fn(async (url: string) => {
            if (url === entryTransformId) {
              callCount += 1;
              if (callCount === 1) {
                await new Promise<void>((resolve) => {
                  releaseFirst = resolve;
                });
                return { code: 'import "/src/old-entry.tsx";' };
              }
              return { code: 'import "/src/fresh-entry.tsx";' };
            }
            return { code: "" };
          }),
          depsOptimizer: { metadata: { browserHash: "aaaaaaaa", optimized: {} } },
        },
      },
      watcher: {
        on(event: string, cb: (filePath?: string) => void) {
          watchers.set(event, [...(watchers.get(event) ?? []), cb]);
        },
      },
      middlewares: {
        use(fn: Handler) {
          middleware = fn;
        },
      },
    });
    const emit = (url: string, headers: Record<string, string> = {}) => {
      const finishCbs: Array<() => void> = [];
      const req = { url, method: "GET", headers: { ...headers }, rawHeaders: [] as string[] };
      middleware!(req, { once: (ev, cb) => ev === "finish" && finishCbs.push(cb) }, vi.fn());
      return { req, finish: () => finishCbs.forEach((cb) => cb()) };
    };

    // Start warmup, fire a source-file watcher event mid-flight, then finish first request.
    emit("/_morph/preview-health").finish();
    await new Promise((r) => setTimeout(r, 20));
    expect(callCount).toBe(1);
    watchers.get("change")?.forEach((cb) => cb("/workspace/src/routeTree.gen.ts"));
    releaseFirst?.();
    await new Promise((r) => setTimeout(r, 120));

    const afterMid = emit("/", { accept: "text/html" });
    const midUrls = JSON.parse(
      afterMid.req.headers?.[THEME_PREVIEW_CLIENT_PRELOAD_HEADER] ?? "[]",
    ) as string[];
    expect(callCount).toBeGreaterThanOrEqual(2);
    expect(midUrls).toContain("/src/fresh-entry.tsx");
    expect(midUrls).not.toContain("/src/old-entry.tsx");
    afterMid.finish();

    // Idle invalidation clears cache and resets flag so the next HTML GET triggers re-warmup after finish.
    const countBeforeIdle = callCount;
    watchers.get("change")?.forEach((cb) => cb("/workspace/src/routes/index.tsx"));
    const afterIdle = emit("/", { accept: "text/html" });
    expect(afterIdle.req.headers?.[THEME_PREVIEW_CLIENT_PRELOAD_HEADER]).toBeUndefined();
    afterIdle.finish();
    await new Promise((r) => setTimeout(r, 120));
    expect(callCount).toBeGreaterThan(countBeforeIdle);
    const rewarmed = emit("/", { accept: "text/html" });
    expect(rewarmed.req.headers?.[THEME_PREVIEW_CLIENT_PRELOAD_HEADER]).toContain(
      "/src/fresh-entry.tsx",
    );
  });

  it("waits for waitForRequestsIdle before transforming and skips discovered deps still processing", async () => {
    const entryTransformId = "virtual:tanstack-start-dev-client-entry";
    let idleResolved = false;
    let releaseIdle: (() => void) | null = null;
    const idlePromise = new Promise<void>((resolve) => {
      releaseIdle = () => {
        idleResolved = true;
        resolve();
      };
    });
    let transformCalledBeforeIdle = false;
    let middleware: Handler | null = null;
    const plugin = new Function(
      `return ${themePreviewStartClientPreloadPluginSource({
        probePath: "/_morph/preview-health",
        excludedPaths: ["/src/morph/preview-bridge.ts"],
      })};`,
    )() as { configureServer: (server: unknown) => void };
    plugin.configureServer({
      config: { cacheDir: "/workspace/.morph/vite-cache/node_modules/.vite" },
      environments: {
        client: {
          waitForRequestsIdle: () => idlePromise,
          transformRequest: vi.fn(async (url: string) => {
            if (!idleResolved) transformCalledBeforeIdle = true;
            if (url === entryTransformId) {
              return {
                code: `
                  import "/src/app.tsx";
                  import "/node_modules/.vite/deps/react.js?v=aaaaaaaa";
                  import "/node_modules/.vite/deps/pending-dep.js?v=bbbbbbbb";
                `,
              };
            }
            return { code: "" };
          }),
          depsOptimizer: {
            metadata: {
              browserHash: "aaaaaaaa",
              optimized: {
                react: {
                  file: "/workspace/.morph/vite-cache/node_modules/.vite/deps/react.js",
                  browserHash: "aaaaaaaa",
                },
              },
              discovered: {
                "pending-dep": {
                  file: "/workspace/.morph/vite-cache/node_modules/.vite/deps/pending-dep.js",
                  browserHash: "bbbbbbbb",
                  // Truthy non-thenable marker simulates an entry still marked processing at commit check time.
                  processing: true,
                },
              },
            },
          },
        },
      },
      watcher: { on: vi.fn() },
      middlewares: {
        use(fn: Handler) {
          middleware = fn;
        },
      },
    });
    const emit = (url: string, headers: Record<string, string> = {}) => {
      const finishCbs: Array<() => void> = [];
      const req = { url, method: "GET", headers: { ...headers }, rawHeaders: [] as string[] };
      middleware!(req, { once: (ev, cb) => ev === "finish" && finishCbs.push(cb) }, vi.fn());
      return { req, finish: () => finishCbs.forEach((cb) => cb()) };
    };

    emit("/_morph/preview-health").finish();
    await new Promise((r) => setTimeout(r, 30));
    expect(transformCalledBeforeIdle).toBe(false);
    releaseIdle?.();
    await new Promise((r) => setTimeout(r, 80));

    const html = emit("/", { accept: "text/html" });
    const urls = JSON.parse(
      html.req.headers?.[THEME_PREVIEW_CLIENT_PRELOAD_HEADER] ?? "[]",
    ) as string[];
    expect(urls).toContain("/node_modules/.vite/deps/react.js?v=aaaaaaaa");
    expect(urls.some((u) => u.includes("pending-dep.js"))).toBe(false);
  });

  it("yields warmup while an HTML GET is in flight and runs automatically once it finishes", async () => {
    const entryTransformId = "virtual:tanstack-start-dev-client-entry";
    const h = createHarness({
      transformMap: {
        [entryTransformId]: `import "/src/after-ssr.tsx";`,
      },
    });
    // HTML request arrives BEFORE probe warmup runs (in flight).
    const htmlInFlight = h.emit("/", { headers: { accept: "text/html" } });
    const probe = h.emit("/_morph/preview-health");
    probe.finish();
    await new Promise((r) => setTimeout(r, 60));
    expect(h.transformRequest).not.toHaveBeenCalled();

    // Finish the HTML response -> deferred warmup fires cleanly.
    htmlInFlight.finish();
    await new Promise((r) => setTimeout(r, 120));
    expect(h.transformRequest).toHaveBeenCalledWith(entryTransformId);

    const warmHtml = h.emit("/", { headers: { accept: "text/html" } });
    expect(warmHtml.req.headers?.[THEME_PREVIEW_CLIENT_PRELOAD_HEADER]).toContain(
      "/src/after-ssr.tsx",
    );
    warmHtml.finish();
  });
});
