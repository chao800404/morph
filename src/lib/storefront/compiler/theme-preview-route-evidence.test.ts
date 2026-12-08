// @vitest-environment node
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createContext, runInContext, runInNewContext } from "node:vm";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  notFound,
} from "@tanstack/react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { STARTER_THEME_FILES } from "@/lib/storefront/starter-theme-files";

import { ROUTE_GATE_PROBE_SCRIPT } from "./cloudflare-sandbox-vite-preview-server";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import {
  isBinaryWorkspaceFile,
  planThemeSandboxWorkspace,
} from "./theme-sandbox-workspace";
import {
  PREVIEW_ROUTE_EVIDENCE_MAC_HEADER,
  PREVIEW_ROUTE_EVIDENCE_MAX_ITEMS,
  PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER,
  PREVIEW_ROUTE_EVIDENCE_PROBE_PATH,
  PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER,
  PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE,
  THEME_PREVIEW_ROUTE_EVIDENCE_PATH,
  parsePreviewRouteEvidence,
  previewRouteEvidence,
  previewRouteEvidenceHandOver,
  previewRouteEvidenceMac,
  previewRouteEvidenceQuery,
  previewRouteEvidenceRefusal,
  previewRouteEvidenceTokenPath,
  previewRouteEvidenceTokenPluginSource,
  routeEvidencePasses,
  themePreviewRouteEvidenceSource,
} from "./theme-preview-route-evidence";
import {
  THEME_PREVIEW_START_WORKER_PATH,
  themePreviewStartWorkerSource,
} from "./theme-preview-start-runtime";
import { isPlatformOwnedThemeBuildPath } from "./theme-start-toolchain";

const TOKEN = "0123456789abcdef0123456789abcdef-test-token";
const ORIGIN = "http://127.0.0.1:5173";

type Asked = { path: string; routeId: string };
const query = (items: readonly Asked[]) =>
  encodeURIComponent(JSON.stringify(items));

const NONCE = "nonce-0123456789abcdef";
const ABOUT_ASK = [{ path: "/about", routeId: "/about" }];
/** The token's own header of the first design: never read any more. */
const OLD_TOKEN_HEADER = "x-morph-route-evidence-token";

/**
 * What a probe that knows the token sends: what it asks, a nonce of its
 * own, and the MAC of both. The token itself is in none of them.
 */
const signedHeaders = async (
  raw: string,
  token: string = TOKEN,
  nonce: string = NONCE,
): Promise<Record<string, string>> => ({
  [PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER]: raw,
  [PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER]: nonce,
  [PREVIEW_ROUTE_EVIDENCE_MAC_HEADER]:
    (await previewRouteEvidenceMac(token, "ask", nonce, raw)) ?? "x".repeat(64),
});

/**
 * The module as the workspace holds it, evaluated with stand-ins for what it
 * imports: Start's `createServerFn` (the handler itself is what a request
 * runs), `getRouterInstance`, `getRequest` and the token module.
 */
function loadEvidenceFunction(input: {
  token: unknown;
  router: unknown;
  request: () => Request;
}) {
  const getRouterInstance = vi.fn(async () => input.router);
  const context: Record<string, unknown> = {
    Response,
    URL,
    TextEncoder,
    crypto: globalThis.crypto,
    token: input.token,
    createServerFn: (options: { method?: string }) => ({
      handler: (handler: () => Promise<Response>) =>
        Object.assign(handler, { method: options?.method }),
    }),
    getRouterInstance,
    getRequest: () => input.request(),
  };
  const source = themePreviewRouteEvidenceSource()
    .replace(/^import .*$/gm, "")
    .replace(
      "export const morphPreviewRouteEvidence =",
      "globalThis.morphPreviewRouteEvidence =",
    );
  runInNewContext(source, context);
  return {
    call: context.morphPreviewRouteEvidence as (() => Promise<Response>) & {
      method?: string;
    },
    getRouterInstance,
  };
}

/** A router that answers like the pinned one for the ids it is given. */
const stubRouter = (ids: readonly string[], matches: Record<string, string>) => ({
  routesById: Object.fromEntries(ids.map((id) => [id, {}])),
  getMatchedRoutes: (pathname: string) => [
    [],
    {},
    matches[pathname] ? { id: matches[pathname] } : undefined,
  ],
});

const requestWith = (headers: Record<string, string>) => () =>
  new Request(`${ORIGIN}/_serverFn/some-id`, { headers });

describe("the route evidence server function of a Start Live Preview", () => {
  it("is a Start server function that reads Start's own request-scoped router, and no route", () => {
    const source = themePreviewRouteEvidenceSource();
    expect(source).toContain(
      'import { createServerFn, getRouterInstance } from "@tanstack/react-start";',
    );
    expect(source).toContain(
      'import { getRequest } from "@tanstack/react-start/server";',
    );
    expect(source).toContain(
      `import token from ${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE)};`,
    );
    expect(source).toContain("createServerFn({ method: \"GET\" })");
    expect(source).toContain("await getRouterInstance()");
    // Not a route of the Theme's tree, not request middleware, no loader.
    expect(source).not.toContain("createFileRoute");
    expect(source).not.toContain("createMiddleware");
    expect(source).not.toContain("createStart");
    // The token itself is never part of the file Vite serves, and no
    // request is asked to carry it.
    expect(source).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(source).not.toContain(OLD_TOKEN_HEADER);
  });

  it("refuses a request that does not prove it knows the token, and never asks for the router", async () => {
    const router = stubRouter(["__root__", "/", "/about"], { "/about": "/about" });
    const raw = query(ABOUT_ASK);
    const signed = await signedHeaders(raw);
    for (const headers of [
      { [PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER]: raw },
      {
        [PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER]: raw,
        [PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER]: NONCE,
      },
      // The token itself, as the first design sent it: proves nothing now.
      { [PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER]: raw, [OLD_TOKEN_HEADER]: TOKEN },
      {
        ...signed,
        [PREVIEW_ROUTE_EVIDENCE_MAC_HEADER]: TOKEN,
      },
      // Made with another token.
      await signedHeaders(raw, `${TOKEN}-other`),
      // Made for another question, or another nonce.
      {
        ...signed,
        [PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER]: query([
          { path: "/secret", routeId: "/secret" },
        ]),
      },
      { ...signed, [PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER]: `${NONCE}-2` },
      // The answer's MAC is not the question's.
      {
        ...signed,
        [PREVIEW_ROUTE_EVIDENCE_MAC_HEADER]: (await previewRouteEvidenceMac(
          TOKEN,
          "answer",
          NONCE,
          raw,
        ))!,
      },
    ] as Array<Record<string, string>>) {
      const fn = loadEvidenceFunction({ token: TOKEN, router, request: requestWith(headers) });
      const response = await fn.call();
      expect(response.status, JSON.stringify(headers)).toBe(403);
      expect(await response.json()).toEqual({ v: 1, refused: true });
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get(PREVIEW_ROUTE_EVIDENCE_MAC_HEADER)).toBeNull();
      expect(fn.getRouterInstance).not.toHaveBeenCalled();
    }
  });

  it("refuses every request when the server was given no token", async () => {
    const router = stubRouter(["/about"], { "/about": "/about" });
    for (const token of ["", undefined, null, "short"]) {
      const fn = loadEvidenceFunction({
        token,
        router,
        request: requestWith(
          await signedHeaders(
            query(ABOUT_ASK),
            typeof token === "string" ? token : "",
          ),
        ),
      });
      const response = await fn.call();
      expect(response.status).toBe(403);
      expect(fn.getRouterInstance).not.toHaveBeenCalled();
    }
  });

  it("answers only what was asked for, and signs the answer for the request's nonce", async () => {
    const router = stubRouter(["__root__", "/", "/about", "/secret", "/$"], {
      "/about": "/about",
      "/secret": "/secret",
      "/missing": "/$",
    });
    const asked = [
      { path: "/about", routeId: "/about" },
      { path: "/missing", routeId: "/gone" },
    ];
    const headers = await signedHeaders(query(asked));
    const fn = loadEvidenceFunction({
      token: TOKEN,
      router,
      request: requestWith(headers),
    });
    expect(fn.call.method).toBe("GET");
    const response = await fn.call();
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      v: 1,
      available: true,
      items: [
        { path: "/about", routeId: "/about", inRouter: true, matchedId: "/about", fuzzy: false },
        { path: "/missing", routeId: "/gone", inRouter: false, matchedId: "/$", fuzzy: false },
      ],
    });
    // No other route of the tree is named.
    expect(text).not.toContain("/secret");
    expect(text).not.toContain("__root__");
    expect(fn.getRouterInstance).toHaveBeenCalledTimes(1);
    // Only a holder of the token makes this MAC, over these very bytes and
    // this request's nonce; what the request carried does not make it.
    const mac = response.headers.get(PREVIEW_ROUTE_EVIDENCE_MAC_HEADER);
    expect(mac).toBe(
      createHmac("sha256", TOKEN).update(`answer\n${NONCE}\n${text}`).digest("hex"),
    );
    expect(mac).not.toBe(headers[PREVIEW_ROUTE_EVIDENCE_MAC_HEADER]);
    expect([...response.headers].flat().join("\n")).not.toContain(TOKEN);
  });

  it("refuses a query it cannot read rather than answering something else", async () => {
    const router = stubRouter(["/about"], { "/about": "/about" });
    for (const raw of [
      "",
      "not-json",
      query([]),
      encodeURIComponent(JSON.stringify({ path: "/about", routeId: "/about" })),
      query([{ path: "about", routeId: "/about" }]),
      query([{ path: "//evil.example/about", routeId: "/about" }]),
      query([{ path: "/about", routeId: "" }]),
      query(Array.from({ length: 33 }, () => ({ path: "/about", routeId: "/about" }))),
    ]) {
      const fn = loadEvidenceFunction({
        token: TOKEN,
        router,
        request: requestWith(await signedHeaders(raw)),
      });
      const response = await fn.call();
      expect(response.status, raw).toBe(400);
      expect(fn.getRouterInstance).not.toHaveBeenCalled();
    }
  });

  it("says the evidence is unavailable when the router is not the one it knows", async () => {
    for (const router of [
      null,
      {},
      { routesById: {}, getMatchedRoutes: () => ({ foundRoute: { id: "/about" } }) },
    ]) {
      const fn = loadEvidenceFunction({
        token: TOKEN,
        router,
        request: requestWith(await signedHeaders(query(ABOUT_ASK))),
      });
      const response = await fn.call();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ v: 1, available: false });
    }
  });

  it("applies the router's own input rewrite before matching, as Start does", () => {
    const router = {
      ...stubRouter(["/about"], { "/about": "/about" }),
      rewrite: {
        input: ({ url }: { url: URL }) => {
          const next = new URL(url);
          next.pathname = url.pathname.replace(/^\/en/, "") || "/";
          return next;
        },
      },
    };
    expect(
      previewRouteEvidence(router, ORIGIN, [{ path: "/en/about", routeId: "/about" }]),
    ).toEqual({
      v: 1,
      available: true,
      items: [
        { path: "/en/about", routeId: "/about", inRouter: true, matchedId: "/about", fuzzy: false },
      ],
    });
  });
});

describe("the guard's parts", () => {
  it("compares the whole token, and refuses without one", () => {
    expect(previewRouteEvidenceRefusal(TOKEN, TOKEN)).toBeNull();
    expect(previewRouteEvidenceRefusal(TOKEN, null)).toBe("token");
    expect(previewRouteEvidenceRefusal(TOKEN, TOKEN + "x")).toBe("token");
    expect(previewRouteEvidenceRefusal(TOKEN, TOKEN.toUpperCase())).toBe("token");
    expect(previewRouteEvidenceRefusal("", "")).toBe("no-token");
    expect(previewRouteEvidenceRefusal(undefined, "anything")).toBe("no-token");
  });

  it("makes a MAC only a holder of the token can, bound to its purpose, the nonce and the text", async () => {
    const mac = await previewRouteEvidenceMac(TOKEN, "ask", NONCE, "text");
    expect(mac).toMatch(/^[0-9a-f]{64}$/);
    // HMAC-SHA-256 as anyone computes it: the probe does, with Node's own.
    expect(mac).toBe(
      createHmac("sha256", TOKEN).update(`ask\n${NONCE}\ntext`).digest("hex"),
    );
    for (const other of [
      await previewRouteEvidenceMac(TOKEN, "answer", NONCE, "text"),
      await previewRouteEvidenceMac(TOKEN, "ask", `${NONCE}-2`, "text"),
      await previewRouteEvidenceMac(TOKEN, "ask", NONCE, "text2"),
      await previewRouteEvidenceMac(`${TOKEN}-other`, "ask", NONCE, "text"),
    ]) {
      expect(other).toMatch(/^[0-9a-f]{64}$/);
      expect(other).not.toBe(mac);
    }
    // Nothing without a token, or for a nonce that could run into the text.
    for (const [token, nonce, text] of [
      ["", NONCE, "text"],
      ["short", NONCE, "text"],
      [undefined, NONCE, "text"],
      [TOKEN, null, "text"],
      [TOKEN, "short", "text"],
      [TOKEN, `${NONCE}\nask`, "text"],
      [TOKEN, "n".repeat(129), "text"],
      [TOKEN, NONCE, null],
    ] as Array<[unknown, string | null, string | null]>) {
      expect(await previewRouteEvidenceMac(token, "ask", nonce, text)).toBeNull();
    }
  });

  it("reads a query of exactly as many pairs as one request may ask", () => {
    const pairs = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        path: `/p${index}`,
        routeId: `/p${index}`,
      }));
    expect(PREVIEW_ROUTE_EVIDENCE_MAX_ITEMS).toBe(32);
    expect(
      previewRouteEvidenceQuery(query(pairs(PREVIEW_ROUTE_EVIDENCE_MAX_ITEMS))),
    ).toHaveLength(PREVIEW_ROUTE_EVIDENCE_MAX_ITEMS);
    expect(
      previewRouteEvidenceQuery(query(pairs(PREVIEW_ROUTE_EVIDENCE_MAX_ITEMS + 1))),
    ).toBeNull();
  });

  it("reads a query of at most 32 same-origin paths", () => {
    expect(previewRouteEvidenceQuery(query([{ path: "/about", routeId: "/about" }]))).toEqual([
      { path: "/about", routeId: "/about" },
    ]);
    expect(previewRouteEvidenceQuery(null)).toBeNull();
    expect(previewRouteEvidenceQuery(query([{ path: "//host/x", routeId: "/x" }]))).toBeNull();
  });

  it("keeps the token outside the workspace Vite serves, one file per workspace", () => {
    expect(previewRouteEvidenceTokenPath("/workspace")).toBe(
      "/tmp/morph-preview-route-evidence/%2Fworkspace.token",
    );
    expect(previewRouteEvidenceTokenPath("/home/a/previews/one")).not.toBe(
      previewRouteEvidenceTokenPath("/home/a/previews/two"),
    );
    expect(
      previewRouteEvidenceTokenPath("/workspace").startsWith("/workspace/"),
    ).toBe(false);
  });
});

/** One Node process a dev server runs in: its globals and its disk. */
const nodeProcess = () => ({
  context: createContext({ crypto: globalThis.crypto }),
  written: new Map<string, { content: string; mode?: number }>(),
  renamed: [] as Array<[string, string]>,
});

/**
 * The token plugin as the generated Vite config holds it, evaluated with a
 * recording `fs`: once per load of the config, in the Node process given
 * (a new one unless told). Vite loads the config again, in the same
 * process, when it restarts its server in place.
 */
function loadTokenPlugin(root = "/workspace", node = nodeProcess()) {
  const { written, renamed } = node;
  const fs = {
    mkdirSync: vi.fn(),
    readFileSync: (file: string) => {
      const found = written.get(file);
      if (!found) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return found.content;
    },
    writeFileSync: (file: string, content: string, options?: { mode?: number }) => {
      written.set(file, { content, mode: options?.mode });
    },
    renameSync: (from: string, to: string) => {
      renamed.push([from, to]);
      written.set(to, written.get(from)!);
      written.delete(from);
    },
  };
  Object.assign(node.context, {
    fs,
    path: { dirname: (file: string) => file.slice(0, file.lastIndexOf("/")) },
  });
  const plugin = runInContext(
    `(${previewRouteEvidenceTokenPluginSource(root)})`,
    node.context,
  ) as {
    name: string;
    enforce: string;
    configureServer: (server: unknown) => void;
    resolveId: (source: string, importer?: string) => string | null;
    load: (this: { environment?: { name: string } }, id: string) => string | null;
  };
  return { plugin, written, renamed, fs, node };
}

describe("the per-server token (the generated Vite config's plugin)", () => {
  const tokenFile = previewRouteEvidenceTokenPath("/workspace");
  const evidenceFile = `/workspace/${THEME_PREVIEW_ROUTE_EVIDENCE_PATH}`;
  const workerFile = `/workspace/${THEME_PREVIEW_START_WORKER_PATH}`;

  it("writes a fresh token outside the workspace when a dev server is configured, owner-only", () => {
    const first = loadTokenPlugin();
    expect(first.written.size).toBe(0);
    first.plugin.configureServer({});
    const one = first.written.get(tokenFile)!;
    expect(one.content.length).toBeGreaterThanOrEqual(32);
    expect(one.mode).toBe(0o600);
    // Written whole, then moved into place: a reader never sees half of one.
    expect(first.renamed).toEqual([[`${tokenFile}.next`, tokenFile]]);
    expect(first.fs.mkdirSync).toHaveBeenCalledWith(
      "/tmp/morph-preview-route-evidence",
      { recursive: true, mode: 0o700 },
    );

    const second = loadTokenPlugin();
    second.plugin.configureServer({});
    expect(second.written.get(tokenFile)!.content).not.toBe(one.content);
  });

  it("keeps one key for the life of the Node process, so a config reload leaves the old server and the probe agreeing", () => {
    const ssr = { environment: { name: "ssr" } };
    const node = nodeProcess();
    const serving = loadTokenPlugin("/workspace", node);
    serving.plugin.configureServer({});
    const key = node.written.get(tokenFile)!.content;
    const servingId = serving.plugin.resolveId(PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE, evidenceFile)!;
    expect(serving.plugin.load.call(ssr, servingId)).toBe(
      `export default ${JSON.stringify(key)};`,
    );

    // Vite loads the config again and configures a new server in the same
    // process. Whether that server takes over or the reload is abandoned
    // and the old one keeps serving, the key file is what both hold.
    const reloaded = loadTokenPlugin("/workspace", node);
    reloaded.plugin.configureServer({});
    expect(node.written.get(tokenFile)!.content).toBe(key);
    // Not written again: nothing a reader could catch half-way.
    expect(node.renamed).toHaveLength(1);
    expect(serving.plugin.load.call(ssr, servingId)).toBe(
      `export default ${JSON.stringify(key)};`,
    );
    expect(
      reloaded.plugin.load.call(
        ssr,
        reloaded.plugin.resolveId(PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE, evidenceFile)!,
      ),
    ).toBe(`export default ${JSON.stringify(key)};`);

    // A file that is gone, or another process's, is put back as this one's.
    node.written.delete(tokenFile);
    loadTokenPlugin("/workspace", node).plugin.configureServer({});
    expect(node.written.get(tokenFile)!.content).toBe(key);
    node.written.set(tokenFile, { content: "another process's key, long enough to be one" });
    loadTokenPlugin("/workspace", node).plugin.configureServer({});
    expect(node.written.get(tokenFile)!.content).toBe(key);
    expect(node.written.get(tokenFile)!.mode).toBe(0o600);
  });

  it("hands the token to the platform's two modules, in the server environment only", () => {
    const { plugin, written } = loadTokenPlugin();
    plugin.configureServer({});
    const token = written.get(tokenFile)!.content;
    const resolved = plugin.resolveId(PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE, evidenceFile);
    expect(resolved).toMatch(
      /^\0virtual:morph-preview-route-evidence-token:[0-9a-f-]{36}$/,
    );
    // Start's split of the server function imports it too.
    expect(
      plugin.resolveId(
        PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE,
        `${evidenceFile}?tss-serverfn-split`,
      ),
    ).toBe(resolved);
    // The Worker entry judges a probe before Start is entered.
    expect(plugin.resolveId(PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE, workerFile)).toBe(
      resolved,
    );
    expect(plugin.load.call({ environment: { name: "ssr" } }, resolved!)).toBe(
      `export default ${JSON.stringify(token)};`,
    );
    // The browser's graph, or a graph that names no environment, gets none.
    expect(plugin.load.call({ environment: { name: "client" } }, resolved!)).toBe(
      'export default "";',
    );
    expect(plugin.load.call({}, resolved!)).toBe('export default "";');
    expect(plugin.load.call({ environment: { name: "ssr" } }, "/other")).toBeNull();
  });

  it("loads the token under no name a Theme module could write", () => {
    const { plugin } = loadTokenPlugin();
    plugin.configureServer({});
    const resolved = plugin.resolveId(PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE, evidenceFile)!;
    // Vite loads an id it is handed whoever imports it: the id the token is
    // loaded under is made per config load, and is not the public name.
    for (const id of [
      `\0${PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE}`,
      PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE,
      `\0${PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE}:`,
    ]) {
      expect(plugin.load.call({ environment: { name: "ssr" } }, id)).toBeNull();
    }
    expect(
      loadTokenPlugin().plugin.resolveId(PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE, evidenceFile),
    ).not.toBe(resolved);
  });

  it("resolves the token module for no other importer", () => {
    const { plugin } = loadTokenPlugin();
    for (const importer of [
      "/workspace/src/routes/index.tsx",
      "/workspace/src/start.ts",
      `/workspace/src/${THEME_PREVIEW_START_WORKER_PATH}`,
      `/workspace/src/${THEME_PREVIEW_ROUTE_EVIDENCE_PATH}`,
      undefined,
    ]) {
      expect(plugin.resolveId(PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE, importer)).toBeNull();
    }
    expect(plugin.resolveId("react", evidenceFile)).toBeNull();
  });

  it("gives no token when it could not be written", () => {
    const { plugin, fs } = loadTokenPlugin();
    fs.mkdirSync.mockImplementation(() => {
      throw new Error("EACCES");
    });
    plugin.configureServer({});
    expect(
      plugin.load.call(
        { environment: { name: "ssr" } },
        plugin.resolveId(PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE, evidenceFile)!,
      ),
    ).toBe('export default "";');
  });
});

describe("where the evidence is laid out", () => {
  const plan = (previewRuntime?: "start") => {
    const result = planThemeSandboxWorkspace({
      files: [...STARTER_THEME_FILES] as never,
      entry: "src/routes/index.tsx",
      buildId: "route-evidence-test",
      approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
      mode: "preview-server",
      ...(previewRuntime ? { previewRuntime } : {}),
    });
    if (!result.ok) throw new Error(result.errorMessage);
    return new Map(
      result.workspaceFiles.flatMap((file) =>
        isBinaryWorkspaceFile(file) ? [] : [[file.path, file.content] as const],
      ),
    );
  };

  it("lays the module, the Worker's hand-over and the token plugin out for a Start Live Preview", () => {
    const files = plan("start");
    expect(files.get(`/workspace/${THEME_PREVIEW_ROUTE_EVIDENCE_PATH}`)).toBe(
      themePreviewRouteEvidenceSource(),
    );
    const worker = files.get(`/workspace/${THEME_PREVIEW_START_WORKER_PATH}`)!;
    expect(worker).toContain(JSON.stringify(PREVIEW_ROUTE_EVIDENCE_PROBE_PATH));
    expect(worker).toContain(`import("./${THEME_PREVIEW_ROUTE_EVIDENCE_PATH}")`);
    const config = files.get("/workspace/vite.config.ts")!;
    expect(config).toContain(previewRouteEvidenceTokenPluginSource("/workspace"));
    expect(config).toContain(
      "...(previewRouteEvidenceTokenPlugin ? [previewRouteEvidenceTokenPlugin] : []),",
    );
    // No route of the Theme's tree: nothing under src/routes is Morph's.
    expect(
      [...files.keys()].filter((file) => file.includes("route_evidence")),
    ).toEqual([`/workspace/${THEME_PREVIEW_ROUTE_EVIDENCE_PATH}`]);
  });

  it("is a path no Theme file can take", () => {
    expect(isPlatformOwnedThemeBuildPath(THEME_PREVIEW_ROUTE_EVIDENCE_PATH)).toBe(true);
  });

  it("lays none of it out for the client-only preview", () => {
    const files = plan();
    expect(files.has(`/workspace/${THEME_PREVIEW_ROUTE_EVIDENCE_PATH}`)).toBe(false);
    expect(files.get("/workspace/vite.config.ts")).toContain(
      "const previewRouteEvidenceTokenPlugin = null;",
    );
  });

  it("leaves the Worker entry as it was unless asked (Astro's is unchanged)", () => {
    for (const options of [undefined, { pinRequestSnapshot: true }] as const) {
      const worker = themePreviewStartWorkerSource("preview-1", "./entry.mjs", options);
      expect(worker).not.toContain(PREVIEW_ROUTE_EVIDENCE_PROBE_PATH);
      expect(worker).not.toContain(THEME_PREVIEW_ROUTE_EVIDENCE_PATH);
    }
  });
});

/**
 * The Worker entry's part, run as the entry runs it: a probe is judged with
 * the token before Start (and so the Theme's own `src/start.ts` request
 * middleware) is entered, and what enters Start carries no token.
 */
describe("the Worker's hand-over of a probe", () => {
  type Options = {
    token?: unknown;
    target?: () => Promise<unknown>;
    answer?: Response;
  };
  const handOver = async (
    headers: Record<string, string>,
    options: Options = {},
  ) => {
    const start = vi.fn(
      async (_request: Request) =>
        options.answer ?? new Response("from start", { status: 200 }),
    );
    const response = await previewRouteEvidenceHandOver({
      request: new Request(`${ORIGIN}${PREVIEW_ROUTE_EVIDENCE_PROBE_PATH}`, {
        headers,
      }),
      token: "token" in options ? options.token : TOKEN,
      headers: {
        query: PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER,
        nonce: PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER,
        mac: PREVIEW_ROUTE_EVIDENCE_MAC_HEADER,
      },
      mac: previewRouteEvidenceMac,
      refusal: previewRouteEvidenceRefusal,
      target: options.target ?? (async () => "/_serverFn/abc"),
      start,
    });
    return { response, start };
  };
  const raw = query(ABOUT_ASK);

  it("refuses a probe that does not prove it knows the token, without entering Start", async () => {
    const signed = await signedHeaders(raw);
    for (const headers of [
      { [PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER]: raw },
      { [PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER]: raw, [OLD_TOKEN_HEADER]: TOKEN },
      { ...signed, [PREVIEW_ROUTE_EVIDENCE_MAC_HEADER]: TOKEN },
      await signedHeaders(raw, `${TOKEN}-other`),
      { ...signed, [PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER]: `${NONCE}-2` },
      {
        ...signed,
        [PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER]: query([
          { path: "/secret", routeId: "/secret" },
        ]),
      },
    ] as Array<Record<string, string>>) {
      const { response, start } = await handOver(headers);
      expect(response.status, JSON.stringify(headers)).toBe(403);
      expect(await response.json()).toEqual({ v: 1, refused: true });
      expect(response.headers.get("cache-control")).toBe("no-store");
      // The Theme's middleware never sees a request that was not the probe's.
      expect(start).not.toHaveBeenCalled();
    }
  });

  it("refuses every probe when the server holds no token", async () => {
    for (const token of ["", undefined, null, "short"]) {
      const { response, start } = await handOver(
        await signedHeaders(raw, typeof token === "string" ? token : ""),
        { token },
      );
      expect(response.status).toBe(403);
      expect(start).not.toHaveBeenCalled();
    }
  });

  it("enters Start at the function's own URL with what was asked, the nonce and their MAC, and never the token", async () => {
    const signed = await signedHeaders(raw);
    const { response, start } = await handOver({
      ...signed,
      // Whatever else the caller sent stays out.
      cookie: "session=1",
      authorization: "Bearer something",
      [OLD_TOKEN_HEADER]: TOKEN,
    });
    expect(start).toHaveBeenCalledTimes(1);
    const forwarded = start.mock.calls[0]![0];
    expect(forwarded.url).toBe(`${ORIGIN}/_serverFn/abc`);
    expect(forwarded.method).toBe("GET");
    expect(Object.fromEntries(forwarded.headers)).toEqual({
      // A same-origin caller's, for Start's CSRF check of server functions.
      origin: ORIGIN,
      ...signed,
    });
    expect([...forwarded.headers].flat().join("\n")).not.toContain(TOKEN);
    // Start's answer, as it is: the probe judges whose it is.
    expect(await response.text()).toBe("from start");
  });

  it("answers that there is no evidence when the function names no URL of this origin", async () => {
    for (const target of [
      async () => undefined,
      async () => "//evil.example/_serverFn/abc",
      async () => "https://evil.example/_serverFn/abc",
      async () => {
        throw new Error("the module could not be imported");
      },
    ]) {
      const { response, start } = await handOver(await signedHeaders(raw), {
        target,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ v: 1, available: false });
      expect(start).not.toHaveBeenCalled();
    }
  });

  it("is what the Worker entry runs for a probe, with the token module's token, before the page path", () => {
    const worker = themePreviewStartWorkerSource("preview-1", "./entry.mjs", {
      pinRequestSnapshot: true,
      routeEvidence: true,
    });
    const branch = worker.slice(
      worker.indexOf(JSON.stringify(PREVIEW_ROUTE_EVIDENCE_PROBE_PATH)),
    );
    // Without the MAC's header the request is the Theme's, exactly as before.
    expect(branch).toContain(
      `request.headers.has(${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_MAC_HEADER)})`,
    );
    expect(branch).toContain(previewRouteEvidenceHandOver.toString());
    expect(branch).toContain(previewRouteEvidenceMac.toString());
    expect(branch).toContain(
      `import(${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_TOKEN_MODULE)})`,
    );
    // Through the same entry that serves pages, at the function's own URL.
    expect(branch).toContain("startEntry.fetch(");
    expect(branch).toContain("morphPreviewRouteEvidence.url");
    expect(worker).not.toContain(OLD_TOKEN_HEADER);
    expect(worker.indexOf("previewRouteEvidenceHandOver(")).toBeLessThan(
      worker.indexOf("x-morph-content-origin"),
    );
  });
});

/**
 * The pinned router's own matcher (no stand-in): what the evidence says of
 * Codex's counterexample, an unchanged tree whose `/$` loader throws
 * `notFound()` and later does not, against a tree that gained `/about`.
 */
describe("the evidence of the pinned router", () => {
  const tree = (withAbout: boolean) => {
    const root = createRootRoute();
    const index = createRoute({ getParentRoute: () => root, path: "/" });
    const splat = createRoute({
      getParentRoute: () => root,
      path: "$",
      loader: () => {
        throw notFound();
      },
    });
    const about = createRoute({
      getParentRoute: () => root,
      path: "about",
      ssr: false,
    } as never);
    return createRouter({
      routeTree: root.addChildren(
        withAbout ? [index, splat, about] : [index, splat],
      ),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
  };
  const ask = (router: unknown, items: readonly Asked[]) => {
    const answered = parsePreviewRouteEvidence(
      JSON.stringify(previewRouteEvidence(router as never, ORIGIN, items)),
      items,
    );
    expect(answered).not.toBeNull();
    return answered!;
  };
  const ABOUT = [{ path: "/about", routeId: "/about" }];

  it("does not pass an add while the old tree's splat is what matches the path", () => {
    const [item] = ask(tree(false), ABOUT);
    // The splat matches, exactly (no leftover path): only the id tells.
    expect(item).toEqual({
      path: "/about",
      routeId: "/about",
      inRouter: false,
      matchedId: "/$",
      fuzzy: false,
    });
    expect(routeEvidencePasses("added", item!)).toBe(false);
  });

  it("passes the add once the router holds /about and matches the path to it", () => {
    const [item] = ask(tree(true), ABOUT);
    expect(item).toEqual({
      path: "/about",
      routeId: "/about",
      inRouter: true,
      matchedId: "/about",
      fuzzy: false,
    });
    expect(routeEvidencePasses("added", item!)).toBe(true);
  });

  it("passes a delete only once the id is gone, whatever else then matches", () => {
    const [mounted] = ask(tree(true), ABOUT);
    expect(routeEvidencePasses("removed", mounted!)).toBe(false);
    const [gone] = ask(tree(false), ABOUT);
    // The splat serves the path now: a fallback match is fine.
    expect(gone!.matchedId).toBe("/$");
    expect(routeEvidencePasses("removed", gone!)).toBe(true);
  });

  it("does not pass an add matched with leftover path, or to another id", () => {
    const base = { path: "/about", routeId: "/about", inRouter: true };
    expect(routeEvidencePasses("added", { ...base, matchedId: "/about", fuzzy: true })).toBe(false);
    expect(routeEvidencePasses("added", { ...base, matchedId: "/$", fuzzy: false })).toBe(false);
    expect(routeEvidencePasses("added", { ...base, matchedId: null, fuzzy: false })).toBe(false);
  });
});

describe("reading the evidence the probe brought back", () => {
  const asked = [
    { path: "/about", routeId: "/about" },
    { path: "/contact", routeId: "/contact" },
  ];
  const item = (path: string, extra: Record<string, unknown> = {}) => ({
    path,
    routeId: path,
    inRouter: true,
    matchedId: path,
    fuzzy: false,
    ...extra,
  });

  it("takes an answer for exactly what was asked, in order", () => {
    expect(
      parsePreviewRouteEvidence(
        JSON.stringify({ v: 1, available: true, items: [item("/about"), item("/contact")] }),
        asked,
      ),
    ).toEqual([item("/about"), item("/contact")]);
  });

  it("takes nothing else for evidence", () => {
    for (const text of [
      null,
      "",
      "null",
      "<html>",
      JSON.stringify({ v: 1, available: false }),
      JSON.stringify({ v: 1, refused: true }),
      JSON.stringify({ v: 2, available: true, items: [item("/about"), item("/contact")] }),
      JSON.stringify({ v: 1, available: true, items: [item("/about")] }),
      JSON.stringify({ v: 1, available: true, items: [item("/contact"), item("/about")] }),
      JSON.stringify({ v: 1, available: true, items: [item("/about"), item("/contact", { routeId: "/other" })] }),
      JSON.stringify({ v: 1, available: true, items: [item("/about"), item("/contact", { inRouter: "yes" })] }),
      JSON.stringify({ v: 1, available: true, items: [item("/about"), item("/contact", { matchedId: 4 })] }),
      JSON.stringify({ v: 1, available: true, items: [item("/about"), item("/contact", { fuzzy: undefined })] }),
    ]) {
      expect(parsePreviewRouteEvidence(text, asked), String(text)).toBeNull();
    }
  });
});

/**
 * The start's own probe script, run with Node as the container runs it,
 * against a server that is whatever this test makes it: the probe holds the
 * token and trusts nothing the server says that the token does not vouch
 * for. A Theme's request middleware is such a server: it sees the request
 * and can answer in the function's place.
 */
describe("the start's probe script, against a server it does not trust", () => {
  type Seen = { url: string; headers: Record<string, string | string[] | undefined> };
  type Handler = (seen: Seen) => Promise<{
    status?: number;
    body: string;
    headers?: Record<string, string>;
  }>;
  let server: http.Server;
  let port = 0;
  let directory = "";
  let tokenPath = "";
  let handler: Handler;
  /** What a page answers with, asked each time one is requested. */
  let pageStatus: () => number = () => 200;
  /** The pages line of the latest probe. */
  let lastPages: Array<{ status: number; has: boolean }> = [];
  const seen: Seen[] = [];
  const ITEMS = [{ path: "/about", routeId: "/about" }];
  const forgedBody = JSON.stringify({
    v: 1,
    available: true,
    items: [{ ...ITEMS[0], inRouter: true, matchedId: "/about", fuzzy: false }],
  });
  const header = (entry: Seen, name: string) => String(entry.headers[name] ?? "");
  /**
   * The platform's function: answers a proven question of at most as many
   * pairs as it reads, every one mounted, signed.
   */
  const honest: Handler = async (entry) => {
    const nonce = header(entry, PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER);
    const raw = header(entry, PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER);
    if (
      header(entry, PREVIEW_ROUTE_EVIDENCE_MAC_HEADER) !==
      (await previewRouteEvidenceMac(TOKEN, "ask", nonce, raw))
    ) {
      return { status: 403, body: JSON.stringify({ v: 1, refused: true }) };
    }
    const asked = previewRouteEvidenceQuery(raw);
    if (!asked) {
      return { status: 400, body: JSON.stringify({ v: 1, refused: true }) };
    }
    const body = JSON.stringify({
      v: 1,
      available: true,
      items: asked.map((item) => ({
        ...item,
        inRouter: true,
        matchedId: item.routeId,
        fuzzy: false,
      })),
    });
    return {
      body,
      headers: {
        [PREVIEW_ROUTE_EVIDENCE_MAC_HEADER]: (await previewRouteEvidenceMac(
          TOKEN,
          "answer",
          nonce,
          body,
        ))!,
      },
    };
  };

  beforeAll(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "morph-route-probe-"));
    tokenPath = path.join(directory, "server.token");
    await fs.writeFile(tokenPath, TOKEN, { mode: 0o600 });
    server = http.createServer((request, response) => {
      const entry = { url: request.url ?? "", headers: request.headers };
      if (!entry.url.startsWith(PREVIEW_ROUTE_EVIDENCE_PROBE_PATH)) {
        response.writeHead(pageStatus(), { "content-type": "text/html" });
        response.end("<main>page</main>");
        return;
      }
      seen.push(entry);
      void handler(entry).then((answer) => {
        response.writeHead(answer.status ?? 200, {
          "content-type": "application/json",
          ...answer.headers,
        });
        response.end(answer.body);
      }, () => request.socket.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });

  const probe = async (overrides: Record<string, unknown> = {}) => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      "-e",
      ROUTE_GATE_PROBE_SCRIPT,
      Buffer.from(
        JSON.stringify({
          port,
          timeoutMs: 10_000,
          routes: [{ path: "/about", marker: "data-never" }],
          evidence: {
            tokenPath,
            probePath: PREVIEW_ROUTE_EVIDENCE_PROBE_PATH,
            queryHeader: PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER,
            nonceHeader: PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER,
            macHeader: PREVIEW_ROUTE_EVIDENCE_MAC_HEADER,
            items: ITEMS,
            ...overrides,
          },
        }),
      ).toString("base64"),
    ]);
    const [pagesLine = "", evidenceLine = ""] = stdout.split("\n");
    expect(pagesLine.startsWith("morph-route-probe [")).toBe(true);
    expect(evidenceLine.startsWith("morph-route-evidence ")).toBe(true);
    lastPages = JSON.parse(pagesLine.slice("morph-route-probe ".length));
    return evidenceLine.slice("morph-route-evidence ".length);
  };

  it("asks for the pages only once the router has answered, so their status is the tree's the answer is of", async () => {
    // The old tree's page answers 200 (a splat would); the route the router
    // then holds answers 500. A page asked beside the evidence could be
    // the old tree's.
    let answered = false;
    handler = async (entry) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const answer = await honest(entry);
      answered = true;
      return answer;
    };
    pageStatus = () => (answered ? 500 : 200);
    try {
      expect(parsePreviewRouteEvidence(await probe(), ITEMS)).not.toBeNull();
      expect(lastPages).toEqual([expect.objectContaining({ status: 500 })]);
    } finally {
      pageStatus = () => 200;
    }
  });

  it("keeps each request's question small enough for a header, however long the paths", async () => {
    handler = honest;
    seen.length = 0;
    const items = Array.from({ length: 32 }, (_, index) => ({
      path: `/${"p".repeat(400)}-${index}`,
      routeId: `/${"p".repeat(400)}-${index}`,
    }));
    const answered = parsePreviewRouteEvidence(await probe({ items }), items);
    expect(answered).toHaveLength(32);
    expect(answered!.map((item) => item.path)).toEqual(items.map((item) => item.path));
    expect(seen.length).toBeGreaterThan(1);
    for (const entry of seen) {
      expect(
        header(entry, PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER).length,
      ).toBeLessThanOrEqual(6_000);
    }
    // One pair too long to share a request still goes, alone.
    seen.length = 0;
    const long = [
      { path: `/${"q".repeat(1000)}`, routeId: `/${"q".repeat(1000)}` },
      ...ITEMS,
    ];
    expect(parsePreviewRouteEvidence(await probe({ items: long }), long)).toHaveLength(2);
  });

  it("takes an answer signed with the token for its own nonce", async () => {
    handler = honest;
    expect(parsePreviewRouteEvidence(await probe(), ITEMS)).toEqual([
      { ...ITEMS[0], inRouter: true, matchedId: "/about", fuzzy: false },
    ]);
  });

  it("proves it knows the token without ever sending it, with a nonce of its own each time", async () => {
    handler = honest;
    seen.length = 0;
    await probe();
    await probe();
    expect(seen).toHaveLength(2);
    expect(JSON.stringify(seen)).not.toContain(TOKEN);
    const nonces = seen.map((entry) =>
      header(entry, PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER),
    );
    expect(nonces[0]).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(nonces[1]).not.toBe(nonces[0]);
    for (const entry of seen) {
      expect(header(entry, PREVIEW_ROUTE_EVIDENCE_MAC_HEADER)).toBe(
        await previewRouteEvidenceMac(
          TOKEN,
          "ask",
          header(entry, PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER),
          header(entry, PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER),
        ),
      );
    }
  });

  it("takes no evidence from an answer the token does not vouch for, whatever it says", async () => {
    // An earlier, genuine answer, kept by whoever served it.
    let replay: Awaited<ReturnType<Handler>> | null = null;
    handler = async (entry) => (replay = await honest(entry));
    expect((await probe()).startsWith("{")).toBe(true);
    const kept = replay!;
    const forgers: Handler[] = [
      // Evidence of the server's own making.
      async () => ({ body: forgedBody }),
      // With the only MAC it was shown: the question's.
      async (entry) => ({
        body: forgedBody,
        headers: {
          [PREVIEW_ROUTE_EVIDENCE_MAC_HEADER]: header(
            entry,
            PREVIEW_ROUTE_EVIDENCE_MAC_HEADER,
          ),
        },
      }),
      // A genuine answer to an earlier request, replayed.
      async () => kept,
      // A genuine answer, changed after it was signed.
      async (entry) => {
        const answer = await honest(entry);
        return { ...answer, body: answer.body.replace("true", "false") };
      },
    ];
    for (const [index, forger] of forgers.entries()) {
      handler = forger;
      expect(await probe(), `forger ${index}`).toBe("bad-mac");
    }
  });

  it("says why there is no evidence, in a word", async () => {
    handler = honest;
    // No key file: nothing to ask with.
    expect(await probe({ tokenPath: `${tokenPath}.absent` })).toBe("no-key");
    // A key, and a server that refuses or fails.
    handler = async () => ({ status: 403, body: JSON.stringify({ v: 1, refused: true }) });
    expect(await probe()).toBe("refused");
    handler = async () => ({ status: 500, body: "<html>" });
    expect(await probe()).toBe("refused");
    // Signed, and not an answer.
    handler = async (entry) => {
      const body = JSON.stringify({ v: 1, available: false });
      return {
        body,
        headers: {
          [PREVIEW_ROUTE_EVIDENCE_MAC_HEADER]: (await previewRouteEvidenceMac(
            TOKEN,
            "answer",
            header(entry, PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER),
            body,
          ))!,
        },
      };
    };
    expect(await probe()).toBe("unavailable");
    // A connection that is dropped.
    handler = async () => {
      throw new Error("dropped");
    };
    expect(await probe()).toBe("request-failed");
    // Nothing to ask about.
    handler = honest;
    seen.length = 0;
    expect(await probe({ items: [] })).toBe("nothing-asked");
    expect(seen).toHaveLength(0);
  });

  it("asks about a delta of any size, as many pairs a request as the function reads", async () => {
    handler = honest;
    seen.length = 0;
    const items = Array.from({ length: 70 }, (_, index) => ({
      path: `/page-${index}`,
      routeId: `/page-${index}`,
    }));
    const answered = parsePreviewRouteEvidence(await probe({ items }), items);
    expect(answered).toHaveLength(70);
    expect(answered!.map((item) => item.path)).toEqual(items.map((item) => item.path));
    expect(answered!.every((item) => item.inRouter)).toBe(true);
    // Three requests, each with a nonce and a MAC of its own.
    expect(
      seen.map(
        (entry) =>
          previewRouteEvidenceQuery(
            header(entry, PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER),
          )!.length,
      ),
    ).toEqual([32, 32, 6]);
    expect(
      new Set(seen.map((entry) => header(entry, PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER))).size,
    ).toBe(3);

    // One part that is not vouched for spoils the whole answer.
    let requests = 0;
    handler = async (entry) =>
      (requests += 1) === 2 ? { body: forgedBody } : honest(entry);
    expect(await probe({ items })).toBe("bad-mac");
  });
});
