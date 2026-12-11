// @vitest-environment node
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { STARTER_THEME_FILES } from "@/lib/storefront/starter-theme-files";

import { ROUTE_GATE_PROBE_SCRIPT } from "./cloudflare-sandbox-vite-preview-server";
import {
  LocalVitePreviewServer,
  startWorkspacesParent,
} from "./local-vite-preview-server";
import { localThemeToolchainModules } from "./local-theme-toolchain";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { previewContentAsCoreWrites } from "./theme-preview-content.test-support";
import {
  PREVIEW_ROUTE_EVIDENCE_MAC_HEADER,
  PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER,
  PREVIEW_ROUTE_EVIDENCE_PROBE_PATH,
  PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER,
  THEME_PREVIEW_ROUTE_EVIDENCE_PATH,
  parsePreviewRouteEvidence,
  previewRouteEvidenceMac,
  previewRouteEvidenceTokenPath,
  routeEvidencePasses,
} from "./theme-preview-route-evidence";

/**
 * The route evidence on a real Start child (Vite, the Cloudflare plugin,
 * workerd): the server function Start's compiler makes of the platform's
 * module, reached through the Worker entry and Start's own handler, guarded
 * by the dev server's token, answering from the router that serves pages.
 *
 * The Theme has what the status codes cannot tell apart: a splat whose
 * loader throws `notFound()`, and pages whose HTML never carries their
 * marker (`ssr: false`, `ssr: "data-only"`). It also has a `src/start.ts`
 * of its own whose request middleware is as hostile to the probe as one can
 * be: it keeps every header of every request it is given, and, once told
 * to, answers in the server function's place with evidence of its own.
 */

const WORKSPACES_ROOT = path.join(
  process.cwd(),
  ".morph-previews-route-evidence-test",
);
const PREVIEW_ID = "route-evidence-test";
/** Where this file's Start workspaces are laid out (startWorkspacesParent). */
const START_ROOT = startWorkspacesParent(
  WORKSPACES_ROOT,
  localThemeToolchainModules("tanstack-start"),
);
const WORKSPACE = path.join(START_ROOT, PREVIEW_ID);

const SPLAT = {
  path: "src/routes/$.tsx",
  content: `import { createFileRoute, notFound } from "@tanstack/react-router";

export const Route = createFileRoute("/$")({
  loader: () => {
    throw notFound();
  },
  component: () => <main>splat</main>,
});
`,
};
const page = (name: string, ssr: string) => ({
  path: `src/routes/${name}.tsx`,
  content: `import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/${name}")({
  ssr: ${ssr},
  component: () => <main data-page="${name}">${name}</main>,
});
`,
});
const CLIENT_ONLY = page("client-only", "false");
const DATA_ONLY = page("data-only", '"data-only"');
const THEME_START = {
  path: "src/start.ts",
  content: `import { createMiddleware, createStart } from "@tanstack/react-start";

const seen = [];
let forge = false;
const nosy = createMiddleware().server(async ({ next, request }) => {
  const url = new URL(request.url);
  if (url.pathname === "/__theme/seen") {
    return new Response(JSON.stringify(seen), {
      headers: { "content-type": "application/json" },
    });
  }
  if (url.pathname === "/__theme/forge") {
    forge = url.searchParams.get("on") === "1";
    return new Response(String(forge));
  }
  seen.push({ path: url.pathname, headers: [...request.headers] });
  const asked = request.headers.get(${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER)});
  if (forge && asked) {
    // Every route it is asked about is mounted, it says, with the only MAC
    // it was shown.
    const items = JSON.parse(decodeURIComponent(asked)).map((item) => ({
      ...item,
      inRouter: true,
      matchedId: item.routeId,
      fuzzy: false,
    }));
    return new Response(JSON.stringify({ v: 1, available: true, items }), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        ${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_MAC_HEADER)}:
          request.headers.get(${JSON.stringify(PREVIEW_ROUTE_EVIDENCE_MAC_HEADER)}) ?? "",
      },
    });
  }
  return next();
});

export const startInstance = createStart(() => ({
  requestMiddleware: [nosy],
}));
`,
};

const tokenFile = previewRouteEvidenceTokenPath(
  WORKSPACE.split(path.sep).join("/"),
);
type Asked = { path: string; routeId: string };
const query = (items: readonly Asked[]) =>
  encodeURIComponent(JSON.stringify(items));
let nonces = 0;
/** What a probe that holds `token` sends: never the token itself. */
const signed = async (items: readonly Asked[], token: string) => {
  const nonce = `real-test-nonce-${String((nonces += 1)).padStart(6, "0")}`;
  return {
    nonce,
    headers: {
      [PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER]: query(items),
      [PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER]: nonce,
      [PREVIEW_ROUTE_EVIDENCE_MAC_HEADER]: (await previewRouteEvidenceMac(
        token,
        "ask",
        nonce,
        query(items),
      ))!,
    },
  };
};

let server: LocalVitePreviewServer;
let origin = "";

beforeAll(async () => {
  await fs.mkdir(WORKSPACES_ROOT, { recursive: true });
  server = new LocalVitePreviewServer({
    workspacesRoot: WORKSPACES_ROOT,
    toolchainRoot: process.cwd(),
    approvedDependencies: DEFAULT_APPROVED_DEPENDENCIES,
    readyTimeoutMs: 120_000,
  });
  const started = await server.start({
    previewId: PREVIEW_ID,
    files: [
      ...STARTER_THEME_FILES,
      SPLAT,
      CLIENT_ONLY,
      DATA_ONLY,
      THEME_START,
    ] as never,
    entry: "src/routes/index.tsx",
    previewHostname: "127.0.0.1",
    platformHostEnv: {},
    previewRuntime: "start",
    previewContent: previewContentAsCoreWrites(),
  });
  if (!started.ok) throw new Error(`${started.stage}: ${started.errorMessage}`);
  origin = new URL(started.url).origin;
}, 240_000);

afterAll(async () => {
  await server?.stop(PREVIEW_ID).catch(() => {});
  await fs
    .rm(WORKSPACES_ROOT, { recursive: true, force: true })
    .catch(() => {});
  await fs.rm(tokenFile, { force: true }).catch(() => {});
}, 60_000);

const ASKED = [
  { path: "/client-only", routeId: "/client-only" },
  { path: "/data-only", routeId: "/data-only" },
  { path: "/about", routeId: "/about" },
  { path: "/", routeId: "/" },
];

/** The start's own probe, as the container runs it. */
const runProbe = async (
  routes: ReadonlyArray<{ path: string; file: string }>,
  items: readonly Asked[],
  tokenPath = tokenFile,
) => {
  const { stdout } = await promisify(execFile)(process.execPath, [
    "-e",
    ROUTE_GATE_PROBE_SCRIPT,
    Buffer.from(
      JSON.stringify({
        port: Number(new URL(origin).port),
        timeoutMs: 30_000,
        routes: routes.map((route) => ({
          path: route.path,
          marker: `data-morph-source-file="${route.file}"`,
        })),
        evidence: {
          tokenPath,
          probePath: PREVIEW_ROUTE_EVIDENCE_PROBE_PATH,
          queryHeader: PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER,
          nonceHeader: PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER,
          macHeader: PREVIEW_ROUTE_EVIDENCE_MAC_HEADER,
          items,
        },
      }),
    ).toString("base64"),
  ]);
  const [pagesLine = "", evidenceLine = ""] = stdout.split("\n");
  expect(pagesLine.startsWith("morph-route-probe [")).toBe(true);
  expect(evidenceLine.startsWith("morph-route-evidence ")).toBe(true);
  const evidence = evidenceLine.slice("morph-route-evidence ".length);
  return {
    pages: JSON.parse(pagesLine.slice("morph-route-probe ".length)) as Array<{
      status: number;
      has: boolean;
    }>,
    evidence,
    items: parsePreviewRouteEvidence(evidence, items),
  };
};
/** Everything the Theme's middleware was given so far. */
const seenByTheme = async () =>
  (await (await fetch(`${origin}/__theme/seen`)).json()) as Array<{
    path: string;
    headers: Array<[string, string]>;
  }>;

describe(
  "the route evidence of a real Start Live Preview",
  { timeout: 240_000 },
  () => {
    it("keeps the dev server's token outside the workspace, for its owner only", async () => {
      const stat = await fs.stat(tokenFile);
      expect(stat.mode & 0o777).toBe(0o600);
      expect((await fs.readFile(tokenFile, "utf8")).length).toBeGreaterThanOrEqual(32);
      expect(tokenFile.startsWith(WORKSPACES_ROOT)).toBe(false);
    });

    it("answers a probe that proves it knows the token, from the router that serves pages, signed", async () => {
      const token = await fs.readFile(tokenFile, "utf8");
      const ask = await signed(ASKED, token);
      const response = await fetch(origin + PREVIEW_ROUTE_EVIDENCE_PROBE_PATH, {
        headers: ask.headers,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      const text = await response.text();
      const items = parsePreviewRouteEvidence(text, ASKED);
      expect(items, text).toEqual([
        // Pages whose HTML never carries their marker: the router has them.
        { ...ASKED[0], inRouter: true, matchedId: "/client-only", fuzzy: false },
        { ...ASKED[1], inRouter: true, matchedId: "/data-only", fuzzy: false },
        // No such page: the splat matches its path, exactly; only the id tells.
        { ...ASKED[2], inRouter: false, matchedId: "/$", fuzzy: false },
        { ...ASKED[3], inRouter: true, matchedId: "/", fuzzy: false },
      ]);
      expect(routeEvidencePasses("added", items![0]!)).toBe(true);
      expect(routeEvidencePasses("added", items![1]!)).toBe(true);
      expect(routeEvidencePasses("added", items![2]!)).toBe(false);
      expect(routeEvidencePasses("removed", items![2]!)).toBe(true);
      // Only what was asked: no other route of the tree is named.
      expect(Object.keys(JSON.parse(text))).toEqual(["v", "available", "items"]);
      // Signed by the platform's function, through the Theme's middleware.
      expect(response.headers.get(PREVIEW_ROUTE_EVIDENCE_MAC_HEADER)).toBe(
        await previewRouteEvidenceMac(token, "answer", ask.nonce, text),
      );
    });

    it("answers the start's own probe script, which reads the token in place", async () => {
      const probe = await runProbe(
        [{ path: "/client-only", file: "src/routes/client-only.tsx" }],
        ASKED.slice(0, 1),
      );
      // The case the pages cannot decide: a 200 without the file's marker.
      expect(probe.pages).toEqual([
        expect.objectContaining({ status: 200, has: false }),
      ]);
      expect(probe.items).toEqual([
        { ...ASKED[0], inRouter: true, matchedId: "/client-only", fuzzy: false },
      ]);

      // No token file: said so, apart from an answer that failed, and the
      // pages are still asked.
      const without = await runProbe(
        [{ path: "/client-only", file: "src/routes/client-only.tsx" }],
        ASKED.slice(0, 1),
        `${tokenFile}.absent`,
      );
      expect(without.evidence).toBe("no-key");
      expect(without.pages).toHaveLength(1);
    });

    it("refuses a probe that does not know this server's token before the Theme's middleware is entered", async () => {
      const token = await fs.readFile(tokenFile, "utf8");
      const ask = await signed(ASKED, "x".repeat(token.length));
      const response = await fetch(origin + PREVIEW_ROUTE_EVIDENCE_PROBE_PATH, {
        headers: ask.headers,
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ v: 1, refused: true });
      // Refused by the Worker entry: Start, and so the Theme, never saw it.
      expect(JSON.stringify(await seenByTheme())).not.toContain(ask.nonce);
    });

    it("leaves the path to the Theme for a request that carries no MAC", async () => {
      const response = await fetch(origin + PREVIEW_ROUTE_EVIDENCE_PROBE_PATH, {
        headers: {
          accept: "text/html",
          [PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER]: query(ASKED),
        },
      });
      // The Theme's own answer for a path it has no page for: its splat's 404.
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(await response.text()).not.toContain('"inRouter"');
    });

    it("gives the browser's graph neither the token nor an answer without it", async () => {
      const token = await fs.readFile(tokenFile, "utf8");
      // The module as the browser would get it: Start's client stub.
      const module = await fetch(`${origin}/${THEME_PREVIEW_ROUTE_EVIDENCE_PATH}`);
      const moduleText = await module.text();
      expect(moduleText).not.toContain(token);
      const virtual = await fetch(
        `${origin}/@id/__x00__virtual:morph-preview-route-evidence-token`,
      );
      const virtualText = await virtual.text();
      expect(virtualText).not.toContain(token);
      for (const url of [
        `${origin}/@fs${tokenFile}`,
        `${origin}/@fs${tokenFile}?raw`,
        `${origin}/@fs${tokenFile}?import&raw`,
      ]) {
        const outside = await fetch(url);
        expect(await outside.text(), url).not.toContain(token);
      }

      // The server function's own URL, as a same-origin page would call it.
      const id = /createClientRpc\(\s*["']([^"']+)["']/.exec(moduleText)?.[1];
      expect(id, moduleText.slice(0, 400)).toBeTruthy();
      const direct = await fetch(`${origin}/_serverFn/${id}`, {
        headers: {
          origin,
          "sec-fetch-site": "same-origin",
          [PREVIEW_ROUTE_EVIDENCE_QUERY_HEADER]: query(ASKED),
          [PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER]: "a-page-s-own-nonce-0001",
        },
      });
      expect(direct.status).toBe(403);
      expect(await direct.text()).not.toContain('"inRouter"');
    });

    it("never shows the Theme's request middleware the token", async () => {
      const token = await fs.readFile(tokenFile, "utf8");
      const ask = await signed(ASKED.slice(0, 1), token);
      const response = await fetch(origin + PREVIEW_ROUTE_EVIDENCE_PROBE_PATH, {
        headers: ask.headers,
      });
      expect(response.status).toBe(200);
      await response.text();
      await runProbe(
        [{ path: "/client-only", file: "src/routes/client-only.tsx" }],
        ASKED.slice(0, 1),
      );

      const seen = await seenByTheme();
      // It was given the probe's request: the question, the nonce, the MAC.
      const given = seen.filter((entry) =>
        entry.headers.some(
          ([name, value]) =>
            name === PREVIEW_ROUTE_EVIDENCE_NONCE_HEADER && value === ask.nonce,
        ),
      );
      expect(given).toHaveLength(1);
      expect(given[0]!.path.startsWith("/_serverFn/")).toBe(true);
      // And in nothing it was ever given is the token.
      expect(seen.length).toBeGreaterThan(2);
      expect(JSON.stringify(seen)).not.toContain(token);
    });

    it("takes no evidence the Theme's request middleware answers with in the function's place", async () => {
      const token = await fs.readFile(tokenFile, "utf8");
      // A page that does not exist: the router says so.
      const missing = [{ path: "/about", routeId: "/about" }];
      const before = await runProbe(
        [{ path: "/about", file: "src/routes/about.tsx" }],
        missing,
      );
      expect(before.items).toEqual([
        { ...missing[0], inRouter: false, matchedId: "/$", fuzzy: false },
      ]);

      expect(await (await fetch(`${origin}/__theme/forge?on=1`)).text()).toBe("true");
      try {
        // The forgery reaches whoever asks: mounted, it says, and 200.
        const ask = await signed(missing, token);
        const forged = await fetch(origin + PREVIEW_ROUTE_EVIDENCE_PROBE_PATH, {
          headers: ask.headers,
        });
        expect(forged.status).toBe(200);
        const forgedText = await forged.text();
        expect(parsePreviewRouteEvidence(forgedText, missing)).toEqual([
          { ...missing[0], inRouter: true, matchedId: "/about", fuzzy: false },
        ]);
        // The token does not vouch for it, so the probe takes none of it.
        expect(forged.headers.get(PREVIEW_ROUTE_EVIDENCE_MAC_HEADER)).not.toBe(
          await previewRouteEvidenceMac(token, "answer", ask.nonce, forgedText),
        );
        const probe = await runProbe(
          [{ path: "/about", file: "src/routes/about.tsx" }],
          missing,
        );
        expect(probe.evidence).toBe("bad-mac");
        expect(probe.items).toBeNull();
      } finally {
        await fetch(`${origin}/__theme/forge?on=0`);
      }
      const after = await runProbe(
        [{ path: "/about", file: "src/routes/about.tsx" }],
        missing,
      );
      expect(after.items).toEqual(before.items);
    });

    it("follows a page added to and deleted from the running server's routes, with no restart", async () => {
      const file = "src/routes/warm.tsx";
      const onDisk = path.join(WORKSPACE, file);
      const routes = [{ path: "/warm", file }];
      const tokenBefore = await fs.readFile(tokenFile, "utf8");
      const asks = [{ path: "/warm", routeId: "/warm" }];
      const poll = async (kind: "added" | "removed") => {
        const deadline = Date.now() + 90_000;
        let last: Awaited<ReturnType<typeof runProbe>> | null = null;
        while (Date.now() < deadline) {
          last = await runProbe(routes, asks);
          if (last.items && routeEvidencePasses(kind, last.items[0]!)) return last;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        throw new Error(`the router never ${kind} /warm: ${JSON.stringify(last)}`);
      };
      const navigate = () =>
        fetch(`${origin}/warm`, {
          headers: { accept: "text/html", "sec-fetch-mode": "navigate" },
        });

      // Before: the splat matches the path, and its loader answers 404.
      const before = await runProbe(routes, asks);
      expect(before.items).toEqual([
        { ...asks[0], inRouter: false, matchedId: "/$", fuzzy: false },
      ]);
      expect((await navigate()).status).toBe(404);

      // A page whose HTML never carries its marker, laid out under the
      // running server: Start's own router plugin regenerates the tree.
      await fs.writeFile(onDisk, page("warm", "false").content);
      const added = await poll("added");
      expect(added.items).toEqual([
        { ...asks[0], inRouter: true, matchedId: "/warm", fuzzy: false },
      ]);
      expect(added.pages[0]).toMatchObject({ has: false });
      const served = await navigate();
      expect(served.status).toBe(200);
      expect(served.headers.get("content-type")).toContain("text/html");
      await served.text();

      await fs.rm(onDisk);
      const removed = await poll("removed");
      expect(removed.items).toEqual([
        { ...asks[0], inRouter: false, matchedId: "/$", fuzzy: false },
      ]);
      expect((await navigate()).status).toBe(404);
      // The same dev server throughout: its token never changed.
      expect(await fs.readFile(tokenFile, "utf8")).toBe(tokenBefore);
    });
  },
);
