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
  THEME_PREVIEW_DEP_OPTIMIZE_EXCLUDES,
  THEME_PREVIEW_DEP_OPTIMIZE_INCLUDES,
  THEME_PREVIEW_SERVER_BASE_PATH,
  THEME_PREVIEW_SERVER_HMR_PATH,
  themePreviewServerSourcePlugin,
  themePreviewServerSourcePluginSource,
  themePreviewContentWritePluginSource,
  themePreviewSsrRouteDeletePluginSource,
  THEME_PREVIEW_START_CLIENT_OPTIMIZE_BASE_INCLUDES,
  THEME_PREVIEW_START_CLIENT_OPTIMIZE_INCLUDES,
  THEME_PREVIEW_START_CLIENT_OPTIMIZE_ROUTER_INCLUDES,
  THEME_PREVIEW_START_CLIENT_OPTIMIZE_UNEXCLUDES,
  themePreviewStartOptimizeDepsPluginSource,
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

describe("Start Live Preview client optimizeDeps plugin", () => {
  it("keeps Experiment 2b and 2c groups clean and excludes Start virtual/server entries", () => {
    expect(THEME_PREVIEW_START_CLIENT_OPTIMIZE_INCLUDES).toEqual([
      ...THEME_PREVIEW_START_CLIENT_OPTIMIZE_BASE_INCLUDES,
      ...THEME_PREVIEW_START_CLIENT_OPTIMIZE_ROUTER_INCLUDES,
    ]);
    for (const spec of THEME_PREVIEW_START_CLIENT_OPTIMIZE_INCLUDES) {
      expect(spec).not.toMatch(/\/ssr\/server$/);
      expect(spec).not.toMatch(/^@tanstack\/(react-)?start/);
      expect(spec).not.toMatch(/^@tanstack\/start-/);
      expect(spec).not.toMatch(/^cloudflare:/);
    }
    for (const pkg of THEME_PREVIEW_START_CLIENT_OPTIMIZE_UNEXCLUDES) {
      expect(pkg).not.toMatch(/^@tanstack\/(react-)?start/);
      expect(pkg).not.toMatch(/^@tanstack\/start-/);
      expect(pkg).not.toMatch(/^cloudflare:/);
    }
  });

  it("applies only to client serve, respects author excludes/noDiscovery, skips missing packages, and preserves Start excludes", () => {
    const root = mkdtempSync(join(tmpdir(), "morph-start-optdeps-"));
    const toolchain = mkdtempSync(join(tmpdir(), "morph-start-optdeps-tc-"));
    try {
      mkdirSync(join(root, "src/routes"), { recursive: true });
      const writePkg = (
        name: string,
        pkgJson: Record<string, unknown>,
        files: string[],
      ) => {
        const dir = join(toolchain, "node_modules", name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "package.json"), JSON.stringify(pkgJson));
        for (const f of files) {
          const full = join(dir, f);
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, "export {};\n");
        }
      };
      // Present packages (including subpath exports & ESM-only), intentionally omit cookie-es.
      writePkg(
        "@tanstack/router-core",
        {
          name: "@tanstack/router-core",
          exports: {
            ".": { import: "./dist/index.js" },
            "./ssr/client": { import: "./dist/ssr-client.js" },
            "./isServer": { import: "./dist/is-server.js" },
          },
        },
        ["dist/index.js", "dist/ssr-client.js", "dist/is-server.js"],
      );
      writePkg(
        "@tanstack/history",
        { name: "@tanstack/history", module: "./dist/index.js" },
        ["dist/index.js"],
      );
      writePkg(
        "seroval",
        { name: "seroval", exports: { ".": "./dist/index.js" } },
        ["dist/index.js"],
      );
      writePkg(
        "seroval-plugins",
        { name: "seroval-plugins", exports: { "./web": "./dist/web.js" } },
        ["dist/web.js"],
      );
      writePkg(
        "@tanstack/react-router",
        {
          name: "@tanstack/react-router",
          exports: {
            ".": { import: "./dist/index.js" },
            "./ssr/client": { import: "./dist/ssr-client.js" },
          },
        },
        ["dist/index.js", "dist/ssr-client.js"],
      );

      const fsMod = {
        existsSync: (p: string) => {
          try {
            readFileSync(p);
            return true;
          } catch {
            try {
              const st = join(p, ".");
              return st === join(root, "src/routes");
            } catch {
              return false;
            }
          }
        },
        readFileSync,
      };
      const pathMod = { join, dirname };
      const buildPlugin = (opts?: {
        authorExclude?: string[];
        authorNoDiscovery?: boolean;
        authorHasEntries?: boolean;
      }) => {
        const src = themePreviewStartOptimizeDepsPluginSource({
          toolchainRoot: toolchain,
          hostWorkspaceRootExpr: JSON.stringify(root),
          authorExcludeExpr: `new Set(${JSON.stringify(opts?.authorExclude ?? [])})`,
          authorNoDiscoveryExpr: JSON.stringify(opts?.authorNoDiscovery ?? false),
          authorHasEntriesExpr: JSON.stringify(opts?.authorHasEntries ?? false),
        });
        return new Function("fs", "path", `return ${src};`)(fsMod, pathMod) as {
          name: string;
          enforce: string;
          configEnvironment(
            name: string,
            envConfig: { optimizeDeps?: { exclude?: string[]; include?: string[]; entries?: string | string[]; noDiscovery?: boolean } },
            env: { command: "serve" | "build" },
          ): { optimizeDeps: { exclude: string[]; include: string[]; entries?: string[] } } | undefined;
          configResolved(config: {
            command: "serve" | "build";
            environments?: { client?: { optimizeDeps?: { exclude?: string[]; noDiscovery?: boolean } } };
          }): void;
        };
      };

      const plugin = buildPlugin();
      expect(plugin.name).toBe("morph-preview-start-optimize-deps");
      expect(plugin.enforce).toBe("post");

      // No-op on build and on SSR environment.
      expect(plugin.configEnvironment("client", {}, { command: "build" })).toBeUndefined();
      expect(plugin.configEnvironment("ssr", {}, { command: "serve" })).toBeUndefined();

      // Active on client serve; skips missing cookie-es; preserves Start & cloudflare excludes.
      const res = plugin.configEnvironment(
        "client",
        {
          optimizeDeps: {
            exclude: [
              "cloudflare:workers",
              "@tanstack/react-start",
              "@tanstack/start-client-core",
              "@tanstack/react-router",
              "@tanstack/router-core",
            ],
            include: ["react"],
            entries: ["src/router.tsx"],
          },
        },
        { command: "serve" },
      );
      expect(res?.optimizeDeps.exclude).toEqual([
        "cloudflare:workers",
        "@tanstack/react-start",
        "@tanstack/start-client-core",
      ]);
      expect(res?.optimizeDeps.include).toEqual(
        expect.arrayContaining([
          "react",
          "@tanstack/router-core",
          "@tanstack/router-core/ssr/client",
          "@tanstack/router-core/isServer",
          "@tanstack/history",
          "seroval",
          "seroval-plugins/web",
          "@tanstack/react-router",
          "@tanstack/react-router/ssr/client",
        ]),
      );
      expect(res?.optimizeDeps.include).not.toContain("cookie-es");
      expect(res?.optimizeDeps.entries).toEqual([
        "src/router.tsx",
        "src/routes/**/*.{ts,tsx}",
      ]);

      // configResolved removes re-added @tanstack/react-router on serve only, keeping Start excludes.
      const resolvedServe = {
        command: "serve" as const,
        environments: {
          client: {
            optimizeDeps: {
              exclude: [
                "@tanstack/react-start",
                "@tanstack/react-router",
                "cloudflare:workers",
              ],
            },
          },
        },
      };
      plugin.configResolved(resolvedServe);
      expect(resolvedServe.environments.client.optimizeDeps.exclude).toEqual([
        "@tanstack/react-start",
        "cloudflare:workers",
      ]);

      const resolvedBuild = {
        command: "build" as const,
        environments: {
          client: { optimizeDeps: { exclude: ["@tanstack/react-router"] } },
        },
      };
      plugin.configResolved(resolvedBuild);
      expect(resolvedBuild.environments.client.optimizeDeps.exclude).toEqual([
        "@tanstack/react-router",
      ]);

      // Respects author exclude, authorHasEntries, and authorNoDiscovery.
      const authorExcluded = buildPlugin({
        authorExclude: ["@tanstack/react-router"],
        authorHasEntries: true,
      });
      const excludedRes = authorExcluded.configEnvironment(
        "client",
        { optimizeDeps: { exclude: ["@tanstack/react-router"] } },
        { command: "serve" },
      );
      expect(excludedRes?.optimizeDeps.exclude).toContain("@tanstack/react-router");
      expect(excludedRes?.optimizeDeps.include).not.toContain("@tanstack/react-router");
      expect(excludedRes?.optimizeDeps.include).not.toContain("@tanstack/react-router/ssr/client");
      expect(excludedRes?.optimizeDeps.entries).toBeUndefined();
      const resolvedAuthorExcluded = {
        command: "serve" as const,
        environments: {
          client: { optimizeDeps: { exclude: ["@tanstack/react-router"] } },
        },
      };
      authorExcluded.configResolved(resolvedAuthorExcluded);
      expect(resolvedAuthorExcluded.environments.client.optimizeDeps.exclude).toEqual([
        "@tanstack/react-router",
      ]);

      const noDisc = buildPlugin({ authorNoDiscovery: true });
      expect(noDisc.configEnvironment("client", {}, { command: "serve" })).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(toolchain, { recursive: true, force: true });
    }
  });
});
