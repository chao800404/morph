// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Connect, ViteDevServer } from "vite";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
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
  themePreviewSsrRouteDeletePluginSource,
} from "./theme-preview-dev-server";
import { START_TOOLCHAIN } from "./sandbox-toolchain.test-support";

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
  const relayPlugin = () =>
    new Function(`return ${previewHttpHmrPluginSource()};`)() as {
      transform(code: string, id: string): { code: string } | null;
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

describe("the HTTP HMR relay's route-tree prewarm", () => {
  type Payload = Record<string, unknown>;
  type ModuleNode = {
    url: string;
    transformResult: { code: string } | null;
    importedModules: Set<ModuleNode>;
  };
  const node = (url: string, code: string | null = null): ModuleNode => ({
    url,
    transformResult: code === null ? null : { code },
    importedModules: new Set(),
  });

  function setup(options: {
    /** What the tree imported before this change; `null`: never loaded. */
    before?: ModuleNode[] | null;
    /** What the regenerated tree imports, once it is transformed again. */
    routes?: ModuleNode[];
    warmup?: (url: string) => Promise<void>;
    depsOptimizer?: {
      scanProcessing?: Promise<void>;
      metadata: { discovered: Record<string, unknown> };
    };
  }) {
    const tree = node("/src/routeTree.gen.ts", "tree");
    const before = options.before === undefined ? [] : options.before;
    let treeLoaded = before !== null;
    for (const route of before ?? []) tree.importedModules.add(route);
    const warmed: string[] = [];
    const sent: Payload[] = [];
    const flight = { now: 0, most: 0 };
    const environment = {
      hot: { send: (payload: Payload) => void sent.push(payload) },
      ...(options.depsOptimizer ? { depsOptimizer: options.depsOptimizer } : {}),
      moduleGraph: {
        getModuleByUrl: async (url: string) =>
          url === "/src/routeTree.gen.ts" && treeLoaded ? tree : undefined,
      },
      warmupRequest: async (url: string) => {
        warmed.push(url);
        flight.now += 1;
        flight.most = Math.max(flight.most, flight.now);
        try {
          await options.warmup?.(url);
        } finally {
          flight.now -= 1;
        }
        if (url === "/src/routeTree.gen.ts") {
          // Transforming the tree again is what gives it its new imports.
          treeLoaded = true;
          tree.importedModules = new Set(options.routes ?? []);
        }
        // Warming a module transforms it, as Vite's own pre-transform does.
        const found = (options.routes ?? []).find((route) => route.url === url);
        if (found && found.transformResult === null) {
          found.transformResult = { code: `export {} // ${url}` };
        }
      },
    };
    const plugin = new Function(`return ${previewHttpHmrPluginSource()};`)() as {
      configureServer(server: unknown): void;
    };
    plugin.configureServer({
      environments: { client: environment },
      middlewares: { use: () => undefined },
    });
    return {
      warmed,
      sent,
      flight,
      send: environment.hot.send,
      routes: options.routes ?? [],
    };
  }

  const treeUpdate = {
    type: "update",
    updates: [
      {
        type: "js-update",
        path: "/src/routeTree.gen.ts",
        acceptedPath: "/src/routeTree.gen.ts",
        timestamp: 5,
      },
    ],
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("warms the tree, then only the routes this change added to it", async () => {
    const about = node("/src/routes/about.tsx");
    const home = node("/src/routes/index.tsx", "already transformed");
    // Imported before this change and never fetched: not this change's page.
    const idle = node("/src/routes/idle.tsx");
    const ctx = setup({ before: [home, idle], routes: [home, idle, about] });

    ctx.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(30);

    expect(ctx.warmed).toEqual(["/src/routeTree.gen.ts", "/src/routes/about.tsx"]);
    // The payload still reaches the relay's own send, unchanged.
    expect(ctx.sent).toEqual([treeUpdate]);
  });

  it("recognizes a tree change that arrives as a full-reload naming the file", async () => {
    const ctx = setup({});
    ctx.send({
      type: "full-reload",
      path: "*",
      triggeredBy: "/workspace/src/routeTree.gen.ts",
    });
    await vi.advanceTimersByTimeAsync(30);
    expect(ctx.warmed).toEqual(["/src/routeTree.gen.ts"]);
  });

  it("warms the split component of a route TanStack split", async () => {
    const about = node("/src/routes/about.tsx");
    const ctx = setup({
      routes: [about],
      warmup: async (url) => {
        if (url === "/src/routes/about.tsx") {
          about.transformResult = {
            code: 'import("/src/routes/about.tsx?tsr-split=component")',
          };
        }
      },
    });
    ctx.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(30);
    expect(ctx.warmed).toEqual([
      "/src/routeTree.gen.ts",
      "/src/routes/about.tsx",
      "/src/routes/about.tsx?tsr-split=component",
    ]);
  });

  it("does nothing for payloads that are not the route tree", async () => {
    const ctx = setup({});
    ctx.send({
      type: "update",
      updates: [{ type: "js-update", path: "/src/routes/about.tsx", timestamp: 1 }],
    });
    ctx.send({ type: "full-reload", triggeredBy: "/workspace/src/other.ts" });
    ctx.send({ type: "prune", paths: ["/src/routeTree.gen.ts"] });
    await vi.advanceTimersByTimeAsync(100);
    expect(ctx.warmed).toEqual([]);
  });

  it("coalesces tree payloads that arrive together into one warm", async () => {
    const ctx = setup({});
    ctx.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(10);
    ctx.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(100);
    expect(ctx.warmed.filter((url) => url === "/src/routeTree.gen.ts")).toHaveLength(1);
  });

  it("never throws into the HMR path, adds no journal entry, and logs a failure once", async () => {
    const ctx = setup({
      warmup: async () => {
        throw new Error("transform exploded");
      },
    });
    expect(() => ctx.send(treeUpdate)).not.toThrow();
    await vi.advanceTimersByTimeAsync(30);
    ctx.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(30);
    expect(ctx.sent).toEqual([treeUpdate, treeUpdate]);
    const failures = vi
      .mocked(console.warn)
      .mock.calls.filter((call) => String(call[0]).includes("prewarm"));
    expect(failures).toHaveLength(1);
  });

  it("warms no route of a tree it never saw before: none can be told new", async () => {
    const ctx = setup({
      before: null,
      routes: [node("/src/routes/index.tsx"), node("/src/routes/about.tsx")],
    });
    ctx.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(30);
    expect(ctx.warmed).toEqual(["/src/routeTree.gen.ts"]);

    // The next change is compared with what that warm found.
    const added = node("/src/routes/added.tsx");
    ctx.routes.push(added);
    ctx.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(30);
    expect(ctx.warmed).toEqual([
      "/src/routeTree.gen.ts",
      "/src/routeTree.gen.ts",
      "/src/routes/added.tsx",
    ]);
  });

  it("warms at most four new routes of one tree change", async () => {
    const routes = [1, 2, 3, 4, 5, 6].map((n) => node(`/src/routes/p${n}.tsx`));
    const ctx = setup({ routes });
    ctx.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(30);
    expect(ctx.warmed).toEqual([
      "/src/routeTree.gen.ts",
      "/src/routes/p1.tsx",
      "/src/routes/p2.tsx",
      "/src/routes/p3.tsx",
      "/src/routes/p4.tsx",
    ]);
  });

  it("asks Vite for one module at a time", async () => {
    const routes = [1, 2, 3].map((n) => node(`/src/routes/p${n}.tsx`));
    const ctx = setup({
      routes,
      warmup: async (url) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const route = routes.find((entry) => entry.url === url);
        if (route) {
          route.transformResult = {
            code: `import("${url}?tsr-split=component")`,
          };
        }
      },
    });
    ctx.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(200);
    expect(ctx.warmed).toHaveLength(7);
    expect(ctx.flight.most).toBe(1);
  });

  it("runs one warm at a time, and after it only the newest tree change", async () => {
    let releaseFirst!: () => void;
    let held = false;
    const ctx = setup({
      warmup: (url) => {
        if (url !== "/src/routeTree.gen.ts" || held) return Promise.resolve();
        held = true;
        return new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      },
    });
    ctx.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(30);
    expect(ctx.warmed).toEqual(["/src/routeTree.gen.ts"]);

    // Three more tree changes while the first warm is still in Vite.
    for (let i = 0; i < 3; i += 1) {
      ctx.send(treeUpdate);
      await vi.advanceTimersByTimeAsync(30);
    }
    expect(ctx.warmed).toEqual(["/src/routeTree.gen.ts"]);
    expect(ctx.flight.most).toBe(1);

    releaseFirst();
    await vi.advanceTimersByTimeAsync(30);
    // One run for the three of them, not three.
    expect(ctx.warmed).toEqual(["/src/routeTree.gen.ts", "/src/routeTree.gen.ts"]);
    expect(ctx.flight.most).toBe(1);
  });

  it("does not warm while Vite's dependency optimizer has work pending", async () => {
    const scanning = setup({
      routes: [node("/src/routes/about.tsx")],
      depsOptimizer: {
        scanProcessing: new Promise(() => undefined),
        metadata: { discovered: {} },
      },
    });
    scanning.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(30);
    expect(scanning.warmed).toEqual([]);

    const discovered = setup({
      routes: [node("/src/routes/about.tsx")],
      depsOptimizer: { metadata: { discovered: { "some-package": {} } } },
    });
    discovered.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(30);
    expect(discovered.warmed).toEqual([]);

    const settled = setup({
      routes: [node("/src/routes/about.tsx")],
      depsOptimizer: { metadata: { discovered: {} } },
    });
    settled.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(30);
    expect(settled.warmed).toEqual([
      "/src/routeTree.gen.ts",
      "/src/routes/about.tsx",
    ]);
  });

  it("stops a warm once a transform leaves the optimizer a dependency to process", async () => {
    const optimizer = { metadata: { discovered: {} as Record<string, unknown> } };
    const ctx = setup({
      routes: [node("/src/routes/about.tsx"), node("/src/routes/more.tsx")],
      depsOptimizer: optimizer,
      warmup: async (url) => {
        if (url === "/src/routes/about.tsx") {
          optimizer.metadata.discovered["new-package"] = {};
        }
      },
    });
    ctx.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(30);
    expect(ctx.warmed).toEqual([
      "/src/routeTree.gen.ts",
      "/src/routes/about.tsx",
    ]);
  });

  it("logs a failed warm by error name and code only, never its message", async () => {
    const ctx = setup({
      warmup: async () => {
        throw Object.assign(
          new SyntaxError(
            'Unexpected token in /src/routes/customer-jane-doe.tsx: const key = "sk_live_1"',
          ),
          { code: "PARSE_ERROR", stack: "at /workspace/src/routes/customer-jane-doe.tsx:3" },
        );
      },
    });
    ctx.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(30);
    const failures = vi
      .mocked(console.warn)
      .mock.calls.filter((call) => String(call[0]).includes("prewarm"));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toHaveLength(1);
    const line = String(failures[0]![0]);
    const logged = JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>;
    expect(logged).toEqual({
      at: expect.any(String),
      outcome: "failed",
      name: "SyntaxError",
      code: "PARSE_ERROR",
    });
    expect(line).not.toMatch(/customer-jane-doe|sk_live|Unexpected token|workspace/);
  });

  it("does not log a failure's name or code that is not a plain identifier", async () => {
    const ctx = setup({
      warmup: async () => {
        throw Object.assign(new Error("boom"), {
          name: "Error in /src/routes/customer-jane-doe.tsx",
          code: "see /workspace/src/routes/customer-jane-doe.tsx",
        });
      },
    });
    ctx.send(treeUpdate);
    await vi.advanceTimersByTimeAsync(30);
    const line = String(
      vi
        .mocked(console.warn)
        .mock.calls.find((call) => String(call[0]).includes("prewarm"))![0],
    );
    expect(JSON.parse(line.slice(line.indexOf("{")))).toEqual({
      at: expect.any(String),
      outcome: "failed",
      name: "Error",
      code: null,
    });
  });

  it("does not wait for the warm: the payload goes on before it settles", async () => {
    const ctx = setup({ warmup: () => new Promise(() => undefined) });
    ctx.send(treeUpdate);
    expect(ctx.sent).toEqual([treeUpdate]);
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
