// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  LOCAL_PREVIEW_HOST,
  LocalVitePreviewServer,
  isLoopbackPreviewHostname,
  clearStartWorkspaceModules,
  ensureStartToolchainParent,
  linkToolchainModules,
  previewIdProblem,
  removeLegacyStartWorkspace,
  startWorkspacesParent,
} from "./local-vite-preview-server";
import { planThemeSandboxWorkspace } from "./theme-sandbox-workspace";
import { ASTRO_PREVIEW_CONFIG_PATH } from "../theme-framework/astro-preview-workspace";
import {
  NATIVE_PREVIEW_CONFIG_PATH,
  planStartThemeWorkspace,
} from "../theme-framework/tanstack-start-native-preview";
import { nativeOfficialThemeFiles } from "../compat/native-official-theme";
import {
  localPreviewViteCacheDir,
  localThemeToolchainModules,
} from "./local-theme-toolchain";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { THEME_PREVIEW_SERVER_BASE_PATH } from "./theme-preview-dev-server";
import { previewContentAsCoreWrites } from "./theme-preview-content.test-support";
import { previewContentDigest } from "./theme-preview-content";
import {
  PREVIEW_ADDRESS_PROBE_BODY,
  PREVIEW_ADDRESS_PROBE_PATH,
  START_PREVIEW_ID_HEADER,
} from "../service/preview-address-probe";

/**
 * The local transport, against a real Vite dev server.
 *
 * Nothing here is mocked. The point of a second implementation is that the
 * editor can be exercised against something that really serves a Theme, so a
 * test that stubbed Vite would only prove the bookkeeping around a stub.
 *
 * The generated config imports the pinned toolchain. The transport lays each
 * Start workspace out in a parent whose `node_modules` links to the Start
 * toolchain installed under its checkout (sandbox/toolchains/,
 * `pnpm toolchain:start`; startWorkspacesParent), never to the Morph
 * app's own packages; a checkout without that install is refused with
 * `LOCAL_PREVIEW_TOOLCHAIN_MISSING` rather than failing later.
 */

const PAGE = `export default function Page() {
  return (
    <section data-morph-preview-probe="hero">
      <h1>Hello from the local preview</h1>
    </section>
  );
}
`;

/** One workspace directory for the file, not one per test. */
const WORKSPACES_ROOT = path.join(process.cwd(), ".morph-previews-test");
let workspacesRoot = "";
const servers: LocalVitePreviewServer[] = [];
/** Temporary roots outside the checkout, removed after each test. */
const outsideRoots: string[] = [];

/**
 * Removes a tree, patiently.
 *
 * A preview that has been stopped can still have Vite's dependency optimizer
 * finishing a write into its cache directory, and a removal that loses that
 * race fails with the directory no longer empty — repeatedly, for as long as
 * the writer keeps recreating what was just deleted. Giving up after one
 * attempt leaves a workspace behind on every run, so the retries are linear
 * and bounded by a few seconds rather than by a fixed count.
 */
async function removeTree(target: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      await fs.rm(target, { recursive: true, force: true });
      return;
    } catch {
      if (Date.now() > deadline) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

beforeAll(async () => {
  // A fixed path rather than a fresh mkdtemp: the directory is reused between
  // runs and reconciled by the materializer, so a run that loses the cleanup
  // race leaves one directory behind instead of a new one each time.
  workspacesRoot = WORKSPACES_ROOT;
  await fs.mkdir(workspacesRoot, { recursive: true });
});

function newServer(options: {
  workspacesRoot: string;
  port?: number;
  toolchainRoot?: string;
}) {
  const server = new LocalVitePreviewServer({
    workspacesRoot: options.workspacesRoot,
    toolchainRoot: options.toolchainRoot ?? process.cwd(),
    approvedDependencies: DEFAULT_APPROVED_DEPENDENCIES,
    readyTimeoutMs: 60_000,
    ...(options.port === undefined ? {} : { port: options.port }),
  });
  servers.push(server);
  return server;
}

const start = (
  server: LocalVitePreviewServer,
  overrides: Partial<Parameters<LocalVitePreviewServer["start"]>[0]> = {},
) =>
  server.start({
    previewId: "theme-a-user-1",
    files: [{ path: "src/pages/index.tsx", content: PAGE }],
    entry: "src/pages/index.tsx",
    previewHostname: "127.0.0.1",
    platformHostEnv: {},
    previewContent: previewContentAsCoreWrites(),
    ...overrides,
  });

afterEach(async () => {
  for (const server of servers.splice(0)) {
    for (const previewId of server.servingPreviewIds()) {
      await server.stop(previewId).catch(() => undefined);
    }
  }
  for (const root of outsideRoots.splice(0)) await removeTree(root);
});

afterAll(async () => {
  await removeTree(workspacesRoot);
});

/**
 * Asserts a start succeeded, and says why when it did not.
 *
 * `expect(started.ok).toBe(true)` fails with "expected false to be true",
 * which is the one thing the reader already knew. The transport puts the
 * reason in `errorMessage`, so this reads it: removing the watcher override,
 * for instance, fails here naming `LOCAL_PREVIEW_POLLING_WATCHER` rather than
 * sending someone to a debugger to find out what went wrong.
 *
 * It narrows too, which retires the `if (!started.ok) return;` that followed
 * every one of these. That line was harmless only because the assertion above
 * it had already failed — on its own it is the shape that lets the rest of a
 * test quietly not run.
 */
function expectStarted(
  result: Awaited<ReturnType<LocalVitePreviewServer["start"]>>,
): asserts result is Extract<
  Awaited<ReturnType<LocalVitePreviewServer["start"]>>,
  { ok: true }
> {
  if (!result.ok)
    expect.fail(`the preview failed to start: ${result.errorMessage}`);
}

/** The base the editor would frame, and one path under it. */
const under = (url: string, suffix: string) =>
  new URL(suffix, url.endsWith("/") ? url : `${url}/`).toString();

describe("the local Live Preview transport", () => {
  it("serves a real Theme on loopback, off the editor's own origin", async () => {
    const server = newServer({ workspacesRoot });
    const started = await start(server);

    expectStarted(started);
    const url = new URL(started.url);
    expect(url.hostname).toBe(LOCAL_PREVIEW_HOST);
    expect(url.pathname).toBe(THEME_PREVIEW_SERVER_BASE_PATH);
    // The whole reason the editor refuses a user-code preview on its own
    // origin: this one has to be a different one.
    expect(url.origin).not.toBe("http://localhost:3000");

    // The preview document is the generated one, not something Vite invented.
    const document = await fetch(started.url);
    expect(document.status).toBe(200);
    const html = await document.text();
    expect(html).toContain('data-storefront-preview-root="true"');

    // And the Theme's own source is compiled and served, with the editor
    // identity the preview workspace adds to it.
    const module = await fetch(under(started.url, "src/pages/index.tsx"));
    expect(module.status).toBe(200);
    const source = await module.text();
    expect(source).toContain("Hello from the local preview");
    expect(source).toContain("data-morph-loc");

    // The preview content plugin answered on the same origin, which is how a
    // draft slot reaches the page without a Morph credential in the preview.
    // The endpoint is at the origin root, not under the preview's base path:
    // that is the address the Theme's own bridge asks.
    const content = await fetch(new URL("/_morph/content?path=/", started.url));
    expect(content.status).toBe(200);
    expect(await content.json()).toMatchObject({ slots: {} });

    for (const method of ["GET", "HEAD", "POST"]) {
      const health = await fetch(
        new URL(PREVIEW_ADDRESS_PROBE_PATH, started.url),
        { method },
      );
      // A body on GET, never an empty 204: a bodiless first response on a
      // fresh container-port tunnel gets the next request closed
      // (cloudflare/workerd#7597).
      expect(health.status).toBe(method === "POST" ? 405 : 200);
      expect(health.headers.get("cache-control")).toBe("no-store");
      expect(health.headers.get(START_PREVIEW_ID_HEADER)).toBe(
        method === "POST" ? null : "theme-a-user-1",
      );
      expect(await health.text()).toBe(
        method === "GET" ? PREVIEW_ADDRESS_PROBE_BODY : "",
      );
    }

    expect(started.hoistedContentFields).toEqual([]);
    expect(started.processId).toBeUndefined();
  }, 120_000);

  it("answers a route file that cannot be read as a refused start, not a thrown one", async () => {
    const server = newServer({ workspacesRoot });
    const started = await start(server, {
      previewRuntime: "start",
      entry: "src/router.tsx",
      files: [
        {
          path: "morph.theme.json",
          content: JSON.stringify({ router: { framework: "tanstack-start" } }),
        },
        { path: "src/router.tsx", content: "export const getRouter = () => null;\n" },
        {
          path: "src/routes/__root.tsx",
          content:
            'import { createRootRoute } from "@tanstack/react-router";\nexport const Route = createRootRoute({});\n',
        },
        { path: "src/routes/index.tsx", content: "const" },
      ],
    });

    expect(started.ok).toBe(false);
    if (started.ok) return;
    expect(started.errorMessage).toMatch(
      /^INVALID_THEME_ROUTES: src\/routes\/index\.tsx: /,
    );
    expect(server.servingPreviewIds()).toEqual([]);
  });

  it("refuses a preview host that is not this machine", async () => {
    const server = newServer({ workspacesRoot });
    const started = await start(server, {
      previewHostname: "preview.example.com",
    });

    expect(started.ok).toBe(false);
    if (started.ok) return;
    expect(started.stage).toBe("preview-origin");
    expect(started.errorMessage).toContain("LOCAL_PREVIEW_NOT_LOOPBACK");
    expect(server.servingPreviewIds()).toEqual([]);
  });

  it("keeps the dependency enforcer the build uses, over the real filesystem", async () => {
    const server = newServer({ workspacesRoot });
    const started = await start(server, {
      files: [
        {
          path: "src/pages/index.tsx",
          content: `import unapproved from "left-pad";\nexport default () => <p>{unapproved}</p>;\n`,
        },
      ],
    });
    expectStarted(started);

    // The generated config's containment and allowlist are what answer, not a
    // second copy written for the local transport.
    const module = await fetch(under(started.url, "src/pages/index.tsx"));
    expect(module.status).toBeGreaterThanOrEqual(500);
    expect(await module.text()).toContain("UNAPPROVED_DEPENDENCY");
  }, 120_000);

  it("reuses a matching server and replaces a changed one", async () => {
    const server = newServer({ workspacesRoot });
    const first = await start(server);
    expectStarted(first);
    expect(first.timings.reusedProcess).toBe(false);

    const again = await start(server);
    expect(again.ok && again.url).toBe(first.url);
    expect(again.ok && again.timings.reusedProcess).toBe(true);
    expect(again.ok && again.readyMs).toBe(0);

    const changed = await start(server, {
      files: [
        {
          path: "src/pages/index.tsx",
          content: PAGE.replace("Hello", "Goodbye"),
        },
      ],
    });
    expectStarted(changed);
    expect(changed.timings.reusedProcess).toBe(false);
    const source = await (
      await fetch(under(changed.url, "src/pages/index.tsx"))
    ).text();
    expect(source).toContain("Goodbye from the local preview");
  }, 180_000);

  // A frame whose server another start replaced is reloaded in place, at the
  // address it was loaded from (preview-instance-watch.ts): the new server
  // has to be on that address. Vite 7 read `port: 0` as its default port and
  // so came back to the same one; Vite 8 binds an ephemeral port for 0, a new
  // one per server, so the transport states the port itself.
  it.each([
    ["in this process", "client"],
    ["in a Start child", "start"],
  ] as const)(
    "serves a replaced server %s on the address the replaced one had",
    async (_where, previewRuntime) => {
      const server = newServer({ workspacesRoot });
      const first = await start(server, { previewRuntime });
      expectStarted(first);

      const changed = await start(server, {
        previewRuntime,
        files: [
          {
            path: "src/pages/index.tsx",
            content: PAGE.replace("Hello", "Replaced"),
          },
        ],
      });
      expectStarted(changed);
      expect(changed.timings.reusedProcess).toBe(false);
      expect(changed.url).toBe(first.url);
    },
    240_000,
  );

  it("does not reuse a server started for another runtime, though the files match", async () => {
    // A Theme without Start routes plans the same files for either runtime,
    // so the fingerprint matches; a Theme can now record its runtime, and
    // change it, so the server must be the one for the runtime asked for.
    const server = newServer({ workspacesRoot });
    const client = await start(server);
    expectStarted(client);

    // Unset and `client` are one runtime.
    const unchanged = await start(server, { previewRuntime: "client" });
    expectStarted(unchanged);
    expect(unchanged.timings.reusedProcess).toBe(true);

    const asStart = await start(server, { previewRuntime: "start" });
    expectStarted(asStart);
    expect(asStart.timings.reusedProcess).toBe(false);
    expect(asStart.url).not.toBe(client.url);

    const startAgain = await start(server, { previewRuntime: "start" });
    expectStarted(startAgain);
    expect(startAgain.timings.reusedProcess).toBe(true);
    expect(startAgain.url).toBe(asStart.url);

    const back = await start(server);
    expectStarted(back);
    expect(back.timings.reusedProcess).toBe(false);
    expect(new URL(back.url).pathname).toBe(new URL(client.url).pathname);
  }, 240_000);

  it("applies an edit to the files a running server is watching", async () => {
    const server = newServer({ workspacesRoot });
    const started = await start(server);
    expectStarted(started);

    const source = await (
      await fetch(under(started.url, "src/pages/index.tsx"))
    ).text();
    expect(source).toContain("Hello from the local preview");

    const edited = PAGE.replace("Hello", "Edited");
    const applied = await server.writeFiles("theme-a-user-1", [
      { path: "src/pages/index.tsx", content: edited },
    ]);
    expect(applied.changed).toEqual(["src/pages/index.tsx"]);
    expect(applied.unchanged).toEqual([]);

    // Written, and then *served* — two different facts. The workspace watcher
    // polls, so an edit arrives a moment after the write returns; asserting it
    // immediately would be asserting the poll interval rather than the
    // behaviour. What is asserted is what the editor depends on: the served
    // module updates.
    await expect
      .poll(
        async () =>
          await (await fetch(under(started.url, "src/pages/index.tsx"))).text(),
        { timeout: 10_000, interval: 200 },
      )
      .toContain("Edited from the local preview");

    // Vite rebuilds on every write, even one that changes nothing, and a
    // rebuild the author did not ask for costs them the state on screen.
    const nothing = await server.writeFiles("theme-a-user-1", [
      { path: "src/pages/index.tsx", content: edited },
    ]);
    expect(nothing.changed).toEqual([]);
    expect(nothing.unchanged).toEqual(["src/pages/index.tsx"]);

    // An editor may write Theme source. The generated config, the platform's
    // own marker and anything inside node_modules are not that, and the rule
    // that refuses them is the one already used on the sandbox path.
    for (const path of [
      "vite.config.ts",
      "package.json",
      ".morph-preview-workspace.sha256",
      "node_modules/react/index.js",
      "../../etc/passwd",
    ]) {
      await expect(
        server.writeFiles("theme-a-user-1", [{ path, content: "x" }]),
      ).rejects.toThrow();
    }
  }, 180_000);

  it("sends an SVG isolated, from the generated config's own middleware", async () => {
    // The real Vite server, started from the generated config: an SVG the
    // Theme's source holds leaves with the platform's isolation headers,
    // and a module the page needs does not, or the preview would stop.
    const server = newServer({ workspacesRoot });
    const started = await start(server);
    expectStarted(started);
    await server.writeFiles("theme-a-user-1", [
      {
        path: "src/assets/logo.svg",
        content:
          '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
      },
    ]);

    const svg = await fetch(under(started.url, "src/assets/logo.svg"));
    expect(svg.headers.get("content-type")).toMatch(/^image\/svg\+xml/);
    expect(svg.headers.get("content-security-policy")).toBe(
      "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
    );
    expect(svg.headers.get("x-content-type-options")).toBe("nosniff");

    const module = await fetch(under(started.url, "src/pages/index.tsx"));
    expect(module.status).toBe(200);
    expect(module.headers.get("content-security-policy")).toBeNull();
  }, 180_000);

  it("tells an already-loaded page about an edit, over the channel the preview uses", async () => {
    // The requirement a Live Preview actually has to meet is not "a later fetch
    // returns new bytes" — that is Vite reading the disk. It is "the page that is
    // already on screen is told to update". The preview moves that payload over
    // HTTP rather than a WebSocket, because the isolated preview origin cannot
    // carry Vite's HMR socket; `morph-preview-http-hmr` in the generated config
    // records every payload Vite computes and serves them from `/_morph/hmr`.
    //
    // So this asks that endpoint, which is exactly what the loaded page asks.
    // Without it the update path could break — the plugin's `hot.send` patch, the
    // endpoint, the payload shape — and every other test in this file would still
    // pass. Removing the write is the mutation that proves it is not vacuous.
    //
    // What it does *not* do is protect the file watcher, and that is worth
    // recording rather than implying. Disabling the watcher outright
    // (`server.watch: null`, which Vite treats as "no chokidar") leaves this test
    // and the fetch-based one above both green: no shape tried here — new fetch,
    // cached fetch, or this payload channel — could be made to depend on it. So
    // the watcher is a serving decision this transport takes from the generated
    // config and shares with the sandbox, and no test in this repo discriminates
    // it. If it ever needs protecting, that measurement has to come first.
    const server = newServer({ workspacesRoot });
    const started = await start(server);
    expectStarted(started);

    // Load what a page loads: the document, the generated entry, and the Theme
    // module itself. An update can only be computed for a module the graph has
    // seen — asking about a file nobody imported is asking about nothing.
    await (await fetch(started.url)).text();
    await (await fetch(under(started.url, "__entry.tsx"))).text();
    await (await fetch(under(started.url, "src/pages/index.tsx"))).text();

    const hmrUrl = new URL("/_morph/hmr?after=0&cursor=1", started.url);
    await server.writeFiles("theme-a-user-1", [
      {
        path: "src/pages/index.tsx",
        content: PAGE.replace("Hello", "Updated"),
      },
    ]);

    await expect
      .poll(
        async () => {
          const payloads = (await (await fetch(hmrUrl)).json()) as {
            entries: { payload?: { updates?: { path?: string }[] } }[];
          };
          return payloads.entries
            .flatMap((entry) => entry.payload?.updates ?? [])
            .map((update) => update.path ?? "")
            .join(",");
        },
        { timeout: 10_000, interval: 200 },
      )
      .toContain("index.tsx");
  }, 120_000);

  it("answers whether the address the editor framed is still served", async () => {
    const server = newServer({ workspacesRoot });
    const started = await start(server);
    expectStarted(started);
    const origin = new URL(started.url).origin;

    await expect(
      server.isServing({
        previewId: "theme-a-user-1",
        previewHostname: "127.0.0.1",
        expectedOrigin: origin,
      }),
    ).resolves.toBe(true);
    // A different address is a different question, and the answer is no.
    await expect(
      server.isServing({
        previewId: "theme-a-user-1",
        previewHostname: "127.0.0.1",
        expectedOrigin: "http://127.0.0.1:1",
      }),
    ).resolves.toBe(false);
    await expect(
      server.isServing({
        previewId: "another-theme",
        previewHostname: "127.0.0.1",
        expectedOrigin: origin,
      }),
    ).resolves.toBe(false);

    await server.stop("theme-a-user-1");
    await expect(
      server.isServing({
        previewId: "theme-a-user-1",
        previewHostname: "127.0.0.1",
        expectedOrigin: origin,
      }),
    ).resolves.toBe(false);
    // Stopping something that is not running is the outcome asked for.
    await expect(server.stop("theme-a-user-1")).resolves.toBeUndefined();

    // The port is really released, which is what lets the next start bind it.
    const restarted = await start(server, { previewId: "theme-a-user-1" });
    expectStarted(restarted);
  }, 180_000);

  it("keeps its workspace where a toolchain can be resolved from it", async () => {
    const server = newServer({ workspacesRoot });
    const started = await start(server);
    expectStarted(started);

    const workspace = server.workspaceRootFor("theme-a-user-1");
    expect(workspace.startsWith(workspacesRoot)).toBe(true);
    const config = await fs.readFile(
      path.join(workspace, "vite.config.ts"),
      "utf8",
    );
    // The config names the real root, because the toolchain that reads it
    // resolves paths against the real filesystem.
    const configWorkspace = workspace.split(path.sep).join("/");
    expect(config).toContain(`root: ${JSON.stringify(configWorkspace)}`);
    expect(config).toContain(`allow: [${JSON.stringify(configWorkspace)}`);
    expect(config).not.toContain('root: "/workspace"');
    // The platform marker the materializer reconciles around, in the same
    // place the sandbox keeps it.
    await expect(
      fs.readFile(
        path.join(workspace, ".morph-preview-workspace.sha256"),
        "utf8",
      ),
    ).resolves.toMatch(/^[0-9a-f]{64}$/);
  }, 120_000);

  it("keeps each preview's Vite cache in its own workspace, so two previews never write the same optimized chunks", async () => {
    // Both workspaces resolve one toolchain install. Vite's default cache
    // under the `node_modules` it finds would be one directory for both: the
    // second start would replace chunks the first is serving.
    const shared = path.join(
      localThemeToolchainModules("tanstack-start"),
      ".vite",
      "deps",
      "_metadata.json",
    );
    const sharedBefore = await fs.stat(shared).then(
      (stat) => stat.mtimeMs,
      () => null,
    );
    const server = newServer({ workspacesRoot });
    const first = await start(server);
    expectStarted(first);
    const second = await start(server, { previewId: "theme-b-user-1" });
    expectStarted(second);
    for (const started of [first, second]) {
      expect((await fetch(started.url)).status).toBe(200);
    }

    const caches = ["theme-a-user-1", "theme-b-user-1"].map((previewId) =>
      localPreviewViteCacheDir(server.workspaceRootFor(previewId)),
    );
    expect(caches[0]).not.toBe(caches[1]);
    for (const cache of caches) {
      await expect
        .poll(
          () =>
            fs.stat(path.join(cache, "deps", "_metadata.json")).then(
              () => true,
              () => false,
            ),
          { timeout: 30_000, interval: 200 },
        )
        .toBe(true);
    }
    // Nothing was written where both would have met.
    expect(
      await fs.stat(shared).then(
        (stat) => stat.mtimeMs,
        () => null,
      ),
    ).toBe(sharedBefore);
  }, 180_000);

  it("starts in a workspace whose node_modules is the real directory an earlier Vite left its cache in", async () => {
    // Before workspaces were linked to the Start toolchain, a workspace had
    // no node_modules of its own and Vite made one for its cache
    // (`node_modules/.vite`, and `.vite-temp` while it loads a config). Such
    // a workspace is still on disk under the same preview id after an
    // upgrade; it must start, not be refused for good.
    const server = newServer({ workspacesRoot });
    const previewId = "theme-legacy-user-1";
    // The root is a fixed path: a run that was stopped leaves its own here.
    await removeTree(server.workspaceRootFor(previewId));
    const modules = path.join(server.workspaceRootFor(previewId), "node_modules");
    await fs.mkdir(path.join(modules, ".vite", "deps"), { recursive: true });
    await fs.writeFile(path.join(modules, ".vite", "deps", "_metadata.json"), "{}");
    await fs.mkdir(path.join(modules, ".vite-temp"), { recursive: true });

    const started = await start(server, { previewId });
    expectStarted(started);
    // A Start workspace has no node_modules of its own: the toolchain is
    // linked in the private parent the workspace lives in
    // (ensureStartToolchainParent), keyed by that toolchain.
    const toolchain = localThemeToolchainModules("tanstack-start");
    const parent = path.dirname(server.workspaceRootFor(previewId));
    expect(parent).toBe(startWorkspacesParent(workspacesRoot, toolchain));
    expect(await fs.lstat(modules).catch(() => null)).toBeNull();
    expect(await fs.readlink(path.join(parent, "node_modules"))).toBe(toolchain);
    // Nothing a sibling workspace (Astro's, directly under the root) finds
    // by walking up.
    expect(
      await fs.lstat(path.join(workspacesRoot, "node_modules")).catch(() => null),
    ).toBeNull();
    expect((await fetch(started.url)).status).toBe(200);
    // Moved aside, not deleted, and kept by the start's stale-file cleanup.
    const aside = await legacyAside(server.workspaceRootFor(previewId));
    expect(aside).toHaveLength(1);
    expect(
      await fs.readFile(
        path.join(aside[0]!, ".vite", "deps", "_metadata.json"),
        "utf8",
      ),
    ).toBe("{}");
  }, 120_000);

  it("refuses a workspace whose node_modules holds anything that is not Vite's own, and leaves it as it is", async () => {
    const server = newServer({ workspacesRoot });
    const previewId = "theme-foreign-user-1";
    const modules = path.join(server.workspaceRootFor(previewId), "node_modules");
    const foreign = path.join(modules, "left-pad", "package.json");
    await fs.mkdir(path.dirname(foreign), { recursive: true });
    await fs.writeFile(foreign, "{}");
    await fs.mkdir(path.join(modules, ".vite"), { recursive: true });

    const started = await start(server, { previewId });
    expect(started.ok).toBe(false);
    if (started.ok) return;
    expect(started.errorMessage).toContain("LOCAL_PREVIEW_WORKSPACE_MODULES");
    expect(started.errorMessage).toContain("left-pad");
    // Nothing of it was removed.
    expect(await fs.readFile(foreign, "utf8")).toBe("{}");
    expect((await fs.lstat(modules)).isDirectory()).toBe(true);
  }, 120_000);

  it("refuses to serve when its checkout has no Start toolchain installed, saying how to install it", async () => {
    // The transport links every workspace to the toolchain under its own
    // checkout (sandbox/toolchains/, `pnpm toolchain:start`), never to the
    // Morph app's packages; a checkout without that install serves nothing.
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "morph-preview-"));
    outsideRoots.push(outside);
    const server = newServer({
      workspacesRoot: path.join(outside, "workspaces"),
      toolchainRoot: outside,
    });
    const started = await start(server);

    expect(started.ok).toBe(false);
    if (started.ok) return;
    expect(started.stage).toBe("preview-toolchain");
    expect(started.errorMessage).toMatch(
      /^LOCAL_PREVIEW_TOOLCHAIN_MISSING: .*pnpm toolchain:start/,
    );
  });
});

describe("which hosts a local preview may claim", () => {
  it("accepts the names that are this machine by definition", () => {
    for (const hostname of [
      "127.0.0.1",
      "localhost",
      "LOCALHOST",
      "::1",
      "preview.localhost",
      "a.b.localhost.",
    ]) {
      expect(isLoopbackPreviewHostname(hostname)).toBe(true);
    }
  });

  it("refuses every name that is not", () => {
    for (const hostname of [
      "",
      "0.0.0.0",
      "example.com",
      "morph.yuho0298.workers.dev",
      "notreally.localhost.example.com",
      "127.0.0.1.example.com",
    ]) {
      expect(isLoopbackPreviewHostname(hostname)).toBe(false);
    }
  });
});

/**
 * The sidecar orders its starts by the same source generation as the
 * container: a start read before a save that a sync has laid out is refused,
 * and only a start that has laid its files out raises the ledger.
 */
describe("the local preview's generation watermark", () => {
  const PREVIEW = "theme-a-user-1";
  const NEW = "src/components/New.tsx";
  const onDisk = (server: LocalVitePreviewServer, file: string) =>
    fs.readFile(path.join(server.workspaceRootFor(PREVIEW), file), "utf8");

  it("refuses an older start that would remove a file a newer save created", async () => {
    const server = newServer({ workspacesRoot });
    expectStarted(
      await start(server, {
        fileVersions: { "src/pages/index.tsx": 1 },
        sourceGeneration: 4,
      }),
    );
    // A newer save (generation 5) created a file; its sync laid it out.
    await server.writeFiles(
      PREVIEW,
      [{ path: NEW, content: "export default () => null;\n", fence: 1 }],
      5,
    );

    // Read before that save, with a changed page so it would lay out again.
    const older = await start(server, {
      files: [{ path: "src/pages/index.tsx", content: `// older\n${PAGE}` }],
      fileVersions: { "src/pages/index.tsx": 1 },
      sourceGeneration: 4,
    });

    expect(older).toMatchObject({
      ok: false,
      stage: "preview-start-stale",
      errorMessage: expect.stringContaining("source generation 5"),
    });
    await expect(onDisk(server, NEW)).resolves.toBe(
      "export default () => null;\n",
    );
  });

  // Found in a local E2E run (`content-fields-sidecar.spec.ts`): a file
  // deleted and made again starts over at version 1, and with version 2
  // already laid out every later start was refused as stale — the editor
  // never showed the restored file's fields until the sidecar restarted.
  it("lays out a file deleted and made again at a lower version, once read after it", async () => {
    const server = newServer({ workspacesRoot });
    expectStarted(
      await start(server, {
        fileVersions: { "src/pages/index.tsx": 1 },
        sourceGeneration: 4,
      }),
    );
    // Saved twice: version 2, laid out by its sync at generation 5.
    await server.writeFiles(
      PREVIEW,
      [{ path: NEW, content: "export default () => 'v2';\n", fence: 2 }],
      5,
    );

    // Deleted (generation 6), then made again (generation 7) as version 1.
    const again = await start(server, {
      files: [
        { path: "src/pages/index.tsx", content: PAGE },
        { path: NEW, content: "export default () => 'again';\n" },
      ],
      fileVersions: { "src/pages/index.tsx": 1, [NEW]: 1 },
      sourceGeneration: 7,
    });

    expectStarted(again);
    await expect(onDisk(server, NEW)).resolves.toBe(
      "export default () => 'again';\n",
    );
    // ...and its next edit syncs.
    await expect(
      server.writeFiles(
        PREVIEW,
        [{ path: NEW, content: "export default () => 'edited';\n", fence: 1 }],
        7,
      ),
    ).resolves.toMatchObject({ refused: [], changed: [NEW] });
  });

  it("syncs a file made again at a lower version, though another sync already reached its generation", async () => {
    const server = newServer({ workspacesRoot });
    expectStarted(
      await start(server, {
        fileVersions: { "src/pages/index.tsx": 1 },
        sourceGeneration: 4,
      }),
    );
    await server.writeFiles(
      PREVIEW,
      [{ path: NEW, content: "export default () => 'v2';\n", fence: 2 }],
      5,
    );
    // Deleted (6), made again as version 1 (7); the page was then saved (8)
    // and its sync landed first.
    await server.writeFiles(
      PREVIEW,
      [{ path: "src/pages/index.tsx", content: `// v2\n${PAGE}`, fence: 2 }],
      8,
    );

    await expect(
      server.writeFiles(
        PREVIEW,
        [{ path: NEW, content: "export default () => 'again';\n", fence: 1 }],
        8,
      ),
    ).resolves.toMatchObject({ refused: [], changed: [NEW] });
  });

  it("raises nothing for a start that fails to lay its files out", async () => {
    const server = newServer({ workspacesRoot });
    expectStarted(await start(server, { sourceGeneration: 4 }));

    // A directory where the page must be written: the next lay-out fails.
    const blocked = path.join(
      server.workspaceRootFor(PREVIEW),
      "src/pages/other.tsx",
    );
    await fs.mkdir(blocked, { recursive: true });
    const failed = await start(server, {
      files: [
        { path: "src/pages/index.tsx", content: PAGE },
        { path: "src/pages/other.tsx", content: PAGE },
      ],
      sourceGeneration: 9,
    });
    expect(failed).toMatchObject({ ok: false, stage: "preview-workspace" });
    await removeTree(blocked);

    // Had the failed start raised the ledger to 9, this would be refused.
    expectStarted(
      await start(server, {
        files: [{ path: "src/pages/index.tsx", content: `// again\n${PAGE}` }],
        sourceGeneration: 5,
      }),
    );
  });
});

/** The legacy `node_modules` directories a workspace holds, moved aside. */
async function legacyAside(root: string): Promise<string[]> {
  const dir = path.join(root, ".morph", "vite-cache");
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  return names
    .filter((name) => /^node_modules\.legacy-\d+-[0-9a-f]{8}$/.test(name))
    .map((name) => path.join(dir, name));
}

describe("linking a workspace's node_modules to the toolchain", () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  const workspace = async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "morph-link-"));
    roots.push(root);
    const toolchain = path.join(root, "toolchain-modules");
    await fs.mkdir(toolchain);
    return { root, toolchain, modules: path.join(root, "node_modules") };
  };

  it("moves a legacy directory of Vite's own entries aside, whole, and links in its place", async () => {
    const { root, toolchain, modules } = await workspace();
    await fs.mkdir(path.join(modules, ".vite", "deps"), { recursive: true });
    // A file someone kept inside one of Vite's entries: never deleted.
    await fs.writeFile(path.join(modules, ".vite", "deps", "keep.txt"), "mine");
    await fs.mkdir(path.join(modules, ".vite-temp"));

    await linkToolchainModules(root, toolchain);

    expect(await fs.readlink(modules)).toBe(toolchain);
    const aside = await legacyAside(root);
    expect(aside).toHaveLength(1);
    expect(
      await fs.readFile(path.join(aside[0]!, ".vite", "deps", "keep.txt"), "utf8"),
    ).toBe("mine");
    expect((await fs.stat(path.join(aside[0]!, ".vite-temp"))).isDirectory()).toBe(true);
  });

  it("reads the entries again right before the move, and refuses what appeared meanwhile", async () => {
    const { root, toolchain, modules } = await workspace();
    await fs.mkdir(path.join(modules, ".vite"), { recursive: true });
    const late = path.join(modules, "left-pad", "package.json");

    await expect(
      linkToolchainModules(root, toolchain, {
        afterCheck: async () => {
          await fs.mkdir(path.dirname(late), { recursive: true });
          await fs.writeFile(late, "{}");
        },
      }),
    ).rejects.toThrow(/LOCAL_PREVIEW_WORKSPACE_MODULES: .*"left-pad"/);

    // Nothing moved, nothing removed.
    expect((await fs.lstat(modules)).isDirectory()).toBe(true);
    expect(await fs.readFile(late, "utf8")).toBe("{}");
    expect(await legacyAside(root)).toEqual([]);
  });

  it("refuses a file in the link's place, and leaves it", async () => {
    const { root, toolchain, modules } = await workspace();
    await fs.writeFile(modules, "not a directory");
    await expect(linkToolchainModules(root, toolchain)).rejects.toThrow(
      /LOCAL_PREVIEW_WORKSPACE_MODULES/,
    );
    expect(await fs.readFile(modules, "utf8")).toBe("not a directory");
  });

  it("keeps a link that is already right, and replaces one to elsewhere", async () => {
    const { root, toolchain, modules } = await workspace();
    await fs.symlink(toolchain, modules, "dir");
    await linkToolchainModules(root, toolchain);
    expect(await fs.readlink(modules)).toBe(toolchain);

    const other = path.join(root, "other-modules");
    await fs.mkdir(other);
    await linkToolchainModules(root, other);
    expect(await fs.readlink(modules)).toBe(other);
    expect(await legacyAside(root)).toEqual([]);
  });
});

describe("a Start workspace's private toolchain parent", () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  const layout = async () => {
    const workspaces = await fs.mkdtemp(path.join(os.tmpdir(), "morph-start-link-"));
    roots.push(workspaces);
    const toolchain = path.join(workspaces, "..", path.basename(workspaces) + "-toolchain");
    roots.push(toolchain);
    await fs.mkdir(toolchain);
    const parent = startWorkspacesParent(workspaces, toolchain);
    const root = path.join(parent, "theme-a");
    return {
      workspaces,
      toolchain,
      parent,
      root,
      link: path.join(parent, "node_modules"),
      own: path.join(root, "node_modules"),
    };
  };
  const entries = async (dir: string) => (await fs.readdir(dir)).sort();

  it("is named for the framework and the toolchain, so two installs never share one", async () => {
    const { workspaces, toolchain, parent } = await layout();
    expect(path.dirname(parent)).toBe(workspaces);
    // Dot-first: no preview id can name it (previewIdProblem).
    expect(path.basename(parent)).toMatch(/^\.start-[0-9a-f]{16}$/);
    expect(startWorkspacesParent(workspaces, toolchain)).toBe(parent);
    expect(
      startWorkspacesParent(workspaces, path.join(toolchain, "..", "other")),
    ).not.toBe(parent);
  });

  it("links the toolchain once in the parent, never in the workspace or the workspaces root", async () => {
    // Tailwind scans the whole workspace and follows a node_modules link
    // into the toolchain install; nothing of the toolchain may be in it. A
    // sibling Astro workspace walks up through the workspaces root, so
    // nothing may be there either.
    const { workspaces, toolchain, parent, root, link, own } = await layout();
    await ensureStartToolchainParent(parent, toolchain);
    expect(await fs.readlink(link)).toBe(toolchain);
    expect(await entries(parent)).toEqual(["node_modules"]);
    expect(await entries(workspaces)).toEqual([path.basename(parent)]);

    await fs.mkdir(root);
    await clearStartWorkspaceModules(root);
    expect(await fs.lstat(own).catch(() => null)).toBeNull();

    // Asked again, the link already there is kept as it is.
    const before = await fs.lstat(link);
    await ensureStartToolchainParent(parent, toolchain);
    const after = await fs.lstat(link);
    expect(after.ino).toBe(before.ino);
    expect(await entries(parent)).toEqual(["node_modules", "theme-a"]);
  });

  it("refuses, and never retargets, a link in the parent to another install", async () => {
    // A running preview's later lookups go through this link: replacing it
    // would move that preview onto packages it was not started with.
    const { workspaces, toolchain, parent, link } = await layout();
    const other = path.join(workspaces, "other-modules");
    await fs.mkdir(other);
    await fs.mkdir(parent);
    await fs.symlink(other, link, "dir");
    await expect(ensureStartToolchainParent(parent, toolchain)).rejects.toThrow(
      /LOCAL_PREVIEW_TOOLCHAIN_PARENT: /,
    );
    expect(await fs.readlink(link)).toBe(other);
  });

  it("refuses a real directory in the link's place, and leaves it", async () => {
    const { toolchain, parent, link } = await layout();
    await fs.mkdir(path.join(link, "left-pad"), { recursive: true });
    await expect(ensureStartToolchainParent(parent, toolchain)).rejects.toThrow(
      /LOCAL_PREVIEW_TOOLCHAIN_PARENT: /,
    );
    expect((await fs.lstat(link)).isDirectory()).toBe(true);
    expect(await entries(link)).toEqual(["left-pad"]);
  });

  it("refuses a parent that is a symbolic link, and writes nothing through it", async () => {
    const { workspaces, toolchain, parent } = await layout();
    const elsewhere = path.join(workspaces, "elsewhere");
    await fs.mkdir(elsewhere);
    await fs.symlink(elsewhere, parent, "dir");
    await expect(ensureStartToolchainParent(parent, toolchain)).rejects.toThrow(
      /LOCAL_PREVIEW_TOOLCHAIN_PARENT: /,
    );
    expect(await entries(elsewhere)).toEqual([]);
  });

  it("removes a link an earlier start wrote in the workspace, and leaves its target", async () => {
    const { toolchain, parent, root, own } = await layout();
    await ensureStartToolchainParent(parent, toolchain);
    await fs.mkdir(root);
    await fs.symlink(toolchain, own, "dir");
    await clearStartWorkspaceModules(root);
    expect(await fs.lstat(own).catch(() => null)).toBeNull();
    expect((await fs.stat(toolchain)).isDirectory()).toBe(true);
  });

  it("moves a legacy directory of Vite's own entries aside, and refuses anything else", async () => {
    const { root, own } = await layout();
    await fs.mkdir(path.join(own, ".vite", "deps"), { recursive: true });
    await fs.writeFile(path.join(own, ".vite", "deps", "keep.txt"), "mine");
    await clearStartWorkspaceModules(root);
    expect(await fs.lstat(own).catch(() => null)).toBeNull();
    const aside = await legacyAside(root);
    expect(aside).toHaveLength(1);
    expect(
      await fs.readFile(path.join(aside[0]!, ".vite", "deps", "keep.txt"), "utf8"),
    ).toBe("mine");

    const foreign = path.join(own, "left-pad", "package.json");
    await fs.mkdir(path.dirname(foreign), { recursive: true });
    await fs.writeFile(foreign, "{}");
    await expect(clearStartWorkspaceModules(root)).rejects.toThrow(
      /LOCAL_PREVIEW_WORKSPACE_MODULES: .*"left-pad"/,
    );
    expect(await fs.readFile(foreign, "utf8")).toBe("{}");
  });
});

describe("the preview ids a local workspace may be named by", () => {
  it("accepts the ids Morph derives and the plain names tests use", () => {
    for (const id of [
      "0123456789abcdef0123456789abcdef",
      "theme-a-user-1",
      "astro-local-preview",
      "preview_1",
      "a.b",
    ]) {
      expect(previewIdProblem(id)).toBeNull();
    }
  });

  it("refuses a reserved name, a dot-name, and anything that would have to be rewritten", () => {
    for (const id of [
      "node_modules",
      "Node_Modules",
      ".start-0123456789abcdef",
      ".binary-staging",
      ".hidden",
      ".",
      "..",
      "../x",
      "a/b",
      "a\\b",
      "a b",
      "",
      "x".repeat(121),
    ]) {
      expect(previewIdProblem(id), JSON.stringify(id)).not.toBeNull();
    }
  });

  it("refuses such an id before anything is on disk, and names no workspace for it", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "morph-preview-id-"));
    outsideRoots.push(outside);
    const root = path.join(outside, "workspaces");
    const server = newServer({ workspacesRoot: root });
    for (const previewId of ["node_modules", ".start-x", "../escape", "a/b"]) {
      const started = await start(server, { previewId });
      expect(started).toMatchObject({ ok: false, stage: "preview-id" });
      if (started.ok) return;
      expect(started.errorMessage).toMatch(/^LOCAL_PREVIEW_ID_REFUSED: /);
      expect(() => server.workspaceRootFor(previewId)).toThrow(
        /LOCAL_PREVIEW_ID_REFUSED/,
      );
      await expect(
        server.stageBinary({
          previewId,
          digest: "0".repeat(64),
          sizeBytes: 0,
          bytes: new Uint8Array(),
        }),
      ).rejects.toThrow(/BINARY_STAGE_REFUSED/);
    }
    expect(await fs.readdir(outside)).toEqual([]);
  });
});

describe("a Start workspace left directly under the workspaces root by an earlier version", () => {
  /**
   * Lays out, at `dir`, the files a Start plan generates for a workspace at
   * `hostRoot` (`dir` unless a test links to it), as an earlier version did
   * at `<workspacesRoot>/<previewId>`.
   */
  const layLegacyStart = async (dir: string, hostRoot = dir) => {
    const plan = planThemeSandboxWorkspace({
      files: [{ path: "src/pages/index.tsx", content: PAGE }],
      entry: "src/pages/index.tsx",
      buildId: path.basename(hostRoot),
      approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
      mode: "preview-server",
      previewContent: previewContentAsCoreWrites(),
      hostWorkspaceRoot: hostRoot.split(path.sep).join("/"),
    });
    if (!plan.ok) expect.fail(plan.errorMessage);
    for (const file of plan.workspaceFiles) {
      if (!("content" in file) || typeof file.content !== "string") continue;
      const target = path.join(dir, file.path.slice("/workspace/".length));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, file.content);
    }
    await fs.writeFile(path.join(dir, ".morph-preview-workspace.sha256"), "x");
    expect(await fs.readFile(path.join(dir, "vite.config.ts"), "utf8")).toContain(
      "@tanstack/react-start/plugin/vite",
    );
  };
  const outside = async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morph-legacy-start-"));
    outsideRoots.push(dir);
    return dir;
  };
  const exists = (target: string) =>
    fs.lstat(target).then(
      () => true,
      () => false,
    );
  const notInUse = { inUse: () => false };

  it("removes one of the same id when that preview starts, and leaves its links' targets and other ids", async () => {
    const dir = await outside();
    const workspaces = path.join(dir, "workspaces");
    const legacy = path.join(workspaces, "theme-a-user-1");
    const other = path.join(workspaces, "theme-b-user-1");
    await layLegacyStart(legacy);
    await layLegacyStart(other);
    // 437f6e5 linked the toolchain in the workspace: removed as a link.
    const target = path.join(dir, "modules");
    await fs.mkdir(path.join(target, "left-pad"), { recursive: true });
    await fs.symlink(target, path.join(legacy, "node_modules"), "dir");

    const server = newServer({ workspacesRoot: workspaces });
    const started = await start(server);
    expectStarted(started);
    expect(await exists(legacy)).toBe(false);
    expect(started.logs.join("\n")).toMatch(/LOCAL_PREVIEW_LEGACY_WORKSPACE: removed/);
    expect(await fs.readdir(target)).toEqual(["left-pad"]);
    expect(await exists(path.join(other, "vite.config.ts"))).toBe(true);
    expect(server.workspaceRootFor("theme-a-user-1")).not.toBe(legacy);
  });

  it("starts though the removal fails, and says so", async () => {
    const dir = await outside();
    const workspaces = path.join(dir, "workspaces");
    const legacy = path.join(workspaces, "theme-a-user-1");
    await layLegacyStart(legacy);
    const locked = path.join(legacy, "locked");
    await fs.mkdir(locked);
    await fs.writeFile(path.join(locked, "file"), "x");
    await fs.chmod(locked, 0o500);
    try {
      const started = await start(newServer({ workspacesRoot: workspaces }));
      expectStarted(started);
      // Root removes through the mode: then it is simply removed.
      if (process.getuid?.() === 0) {
        expect(await exists(legacy)).toBe(false);
      } else {
        expect(started.logs.join("\n")).toMatch(
          /LOCAL_PREVIEW_LEGACY_WORKSPACE: failed/,
        );
        expect(await exists(path.join(locked, "file"))).toBe(true);
      }
    } finally {
      await fs.chmod(locked, 0o700).catch(() => undefined);
    }
  });

  it("never fails on a removal error, it answers it", async () => {
    const legacy = path.join(await outside(), "theme-a-user-1");
    await layLegacyStart(legacy);
    const answer = await removeLegacyStartWorkspace(
      path.dirname(legacy),
      "theme-a-user-1",
      {
        inUse: () => false,
        remove: async () => {
          throw new Error("EBUSY: in use");
        },
      },
    );
    expect(answer).toEqual({ outcome: "failed", reason: "EBUSY: in use" });
    expect(await exists(path.join(legacy, "vite.config.ts"))).toBe(true);
  });

  it("leaves an Astro workspace at that path, even one laid over an old Start workspace", async () => {
    const legacy = path.join(await outside(), "theme-a-user-1");
    await layLegacyStart(legacy);
    await fs.mkdir(path.join(legacy, ".morph"), { recursive: true });
    await fs.writeFile(
      path.join(legacy, ASTRO_PREVIEW_CONFIG_PATH),
      "export default {};",
    );
    expect(
      await removeLegacyStartWorkspace(path.dirname(legacy), "theme-a-user-1", notInUse),
    ).toMatchObject({ outcome: "kept" });
    expect(await exists(path.join(legacy, "vite.config.ts"))).toBe(true);
  });

  it("leaves an own-config Start workspace an earlier version laid out there: its vite.config.ts is the Theme's", async () => {
    // An own-config (`vite-dev`) preview writes the Theme's vite.config.ts as
    // written, and the generated config beside it under .morph/. Laid out as
    // a start before the move did, at <workspacesRoot>/<previewId>.
    const workspaces = await outside();
    const legacy = path.join(workspaces, "own-config-legacy");
    const plan = planStartThemeWorkspace({
      files: nativeOfficialThemeFiles() as never,
      entry: "src/routes/index.tsx",
      buildId: "own-config-legacy",
      approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
      mode: "preview-server",
      previewContent: previewContentAsCoreWrites(),
      hostWorkspaceRoot: legacy.split(path.sep).join("/"),
      toolchainRoot: process.cwd().split(path.sep).join("/"),
      nativeStartBuild: true,
    });
    if (!plan.ok) expect.fail(plan.errorMessage);
    expect(plan.devServer?.kind).toBe("vite-dev");
    for (const file of plan.workspaceFiles) {
      if (!("content" in file) || typeof file.content !== "string") continue;
      const target = path.join(legacy, file.path.slice("/workspace/".length));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, file.content);
    }
    // The generated config names this path; the Theme's config does not.
    const outDir = JSON.stringify(`${legacy.split(path.sep).join("/")}/dist`);
    expect(
      await fs.readFile(path.join(legacy, NATIVE_PREVIEW_CONFIG_PATH), "utf8"),
    ).toContain(legacy.split(path.sep).join("/"));
    const themeConfig = path.join(legacy, "vite.config.ts");
    expect(await fs.readFile(themeConfig, "utf8")).not.toContain(outDir);

    expect(
      await removeLegacyStartWorkspace(workspaces, "own-config-legacy", notInUse),
    ).toMatchObject({ outcome: "kept" });
    // Kept even when the Theme imports the plugin with the exact marker.
    await fs.writeFile(
      themeConfig,
      (await fs.readFile(themeConfig, "utf8")).replace(
        "from '@tanstack/react-start/plugin/vite'",
        'from "@tanstack/react-start/plugin/vite"',
      ),
    );
    expect(await fs.readFile(themeConfig, "utf8")).toContain(
      'from "@tanstack/react-start/plugin/vite"',
    );
    expect(
      await removeLegacyStartWorkspace(workspaces, "own-config-legacy", notInUse),
    ).toMatchObject({ outcome: "kept" });
    expect(await exists(themeConfig)).toBe(true);
  });

  it("leaves a directory it cannot tell is a Start workspace laid out there", async () => {
    const workspaces = await outside();
    // A Theme's own config, and a Start config generated for another path.
    const own = path.join(workspaces, "own-config");
    await fs.mkdir(own);
    await fs.writeFile(
      path.join(own, "vite.config.ts"),
      'import { tanstackStart } from "@tanstack/react-start/plugin/vite";\nexport default {};\n',
    );
    const moved = path.join(workspaces, "moved");
    await layLegacyStart(moved, path.join(workspaces, "elsewhere"));
    const empty = path.join(workspaces, "empty");
    await fs.mkdir(empty);
    const file = path.join(workspaces, "a-file");
    await fs.writeFile(file, "x");
    for (const id of ["own-config", "moved", "empty", "a-file"]) {
      expect(
        await removeLegacyStartWorkspace(workspaces, id, notInUse),
        id,
      ).toMatchObject({ outcome: "kept" });
    }
    expect((await fs.readdir(workspaces)).sort()).toEqual(
      ["a-file", "empty", "moved", "own-config"],
    );
  });

  it("never follows a symbolic link, and leaves what it names", async () => {
    const dir = await outside();
    const workspaces = path.join(dir, "workspaces");
    await fs.mkdir(workspaces);
    const legacy = path.join(workspaces, "theme-a-user-1");
    const real = path.join(dir, "real");
    // Otherwise exactly what a Start plan generates for the link's path.
    await layLegacyStart(real, legacy);
    await fs.symlink(real, legacy, "dir");
    expect(
      await removeLegacyStartWorkspace(workspaces, "theme-a-user-1", notInUse),
    ).toMatchObject({ outcome: "kept" });
    expect((await fs.lstat(legacy)).isSymbolicLink()).toBe(true);
    expect(await exists(path.join(real, "vite.config.ts"))).toBe(true);
  });

  it("leaves one a server of this process is serving from", async () => {
    const legacy = path.join(await outside(), "theme-a-user-1");
    await layLegacyStart(legacy);
    expect(
      await removeLegacyStartWorkspace(path.dirname(legacy), "theme-a-user-1", {
        inUse: (root) => root === legacy,
      }),
    ).toMatchObject({ outcome: "kept" });
    expect(await exists(path.join(legacy, "vite.config.ts"))).toBe(true);
  });
});

describe("a running server is bound to the build configuration it was started for (Codex A-1 review P1)", () => {
  // A config save whose restart has not landed, or was refused, leaves the
  // server an older config planned. It takes no sync naming another one.
  it("writes a sync only into a server started for the config identity the sync names", async () => {
    const server = newServer({ workspacesRoot });
    const started = await start(server, { previewConfig: "managed:a" });
    expectStarted(started);

    const edited = PAGE.replace("Hello", "Stale");
    await expect(
      server.writeFiles(
        "theme-a-user-1",
        [{ path: "src/pages/index.tsx", content: edited }],
        null,
        "managed:b",
      ),
    ).rejects.toThrow(/^PREVIEW_CONFIG_STALE: /);
    // Nothing of it was written.
    const source = await (
      await fetch(under(started.url, "src/pages/index.tsx"))
    ).text();
    expect(source).not.toContain("Stale");
    const content = await server.writeContent(
      "theme-a-user-1",
      await (async () => {
        const snapshot = previewContentAsCoreWrites();
        return JSON.stringify({
          ...snapshot,
          contentTicket: 7,
          contentHash: await previewContentDigest(JSON.stringify(snapshot)),
        });
      })(),
      { config: "managed:b" },
    );
    expect(content).toEqual({
      applied: false,
      reason: "PREVIEW_CONFIG_STALE",
      ticket: 0,
    });

    // The same identity, and a caller naming none, are written.
    const same = await server.writeFiles(
      "theme-a-user-1",
      [{ path: "src/pages/index.tsx", content: edited }],
      null,
      "managed:a",
    );
    expect(same.changed).toEqual(["src/pages/index.tsx"]);
    const unnamed = await server.writeFiles("theme-a-user-1", [
      { path: "src/pages/index.tsx", content: PAGE },
    ]);
    expect(unnamed.changed).toEqual(["src/pages/index.tsx"]);
  }, 180_000);

  it("retires the running server when a newer start is refused at planning, but not for an older one", async () => {
    const server = newServer({ workspacesRoot });
    const refusedFiles = [
      { path: "src/pages/index.tsx", content: PAGE },
      // The Theme's own config, while the native build is off: refused.
      {
        path: "vite.config.ts",
        content: 'import { defineConfig } from "vite";\nexport default defineConfig({});\n',
      },
    ];
    const started = await start(server, { sourceGeneration: 5 });
    expectStarted(started);

    // Read before the running start: it retires nothing.
    const older = await start(server, {
      files: refusedFiles,
      previewRuntime: "start",
      nativeStartBuild: false,
      sourceGeneration: 4,
    });
    expect(older.ok).toBe(false);
    expect(server.servingPreviewIds()).toContain("theme-a-user-1");

    const newer = await start(server, {
      files: refusedFiles,
      previewRuntime: "start",
      nativeStartBuild: false,
      sourceGeneration: 6,
    });
    expect(newer.ok).toBe(false);
    if (newer.ok) return;
    expect(newer.logs.join("\n")).toContain("Retired the running Live Preview");
    expect(server.servingPreviewIds()).not.toContain("theme-a-user-1");
    await expect(
      server.writeFiles("theme-a-user-1", [
        { path: "src/pages/index.tsx", content: PAGE },
      ]),
    ).rejects.toThrow(/LOCAL_PREVIEW_NOT_RUNNING/);
  }, 180_000);
});
