// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ViteDevServer } from "vite";
import {
  importToolchainModule,
  loadLocalStartToolchain,
  localThemeToolchainModules,
} from "./local-theme-toolchain";
import { afterEach, describe, expect, it } from "vitest";
import { ATOMIC_WRITE_TEMP_PATTERN } from "./atomic-write-temp";
import {
  LocalThemeWorkspaceWriter,
  atomicWriteTempPath,
} from "./local-theme-workspace-writer";

/**
 * What the dev server's watcher and the route generator make of a Theme file
 * replaced by one rename (`writeFileAtomically`).
 *
 * The rename has to read as the edit it is. Were chokidar to report it as
 * `unlink` + `add`, Vite would drop the module and the route generator would
 * prune the route: a reload, which is worse than the torn read the rename
 * prevents. Both of the watcher's modes are run: native events (the local
 * preview, `usePolling: false`) and polling at 100 ms (the generated config a
 * container's Vite runs with). On macOS the native run is FSEvents; on Linux
 * it is inotify with chokidar's `atomic` handling.
 */

const roots: string[] = [];
const servers: ViteDevServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(
    roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

async function workspace() {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "morph-atomic-watch-")),
  );
  roots.push(root);
  return { root, writer: new LocalThemeWorkspaceWriter({ root }) };
}

const ROUTE = "/workspace/src/routes/compat-other.tsx";
const ROUTE_RELATIVE = "src/routes/compat-other.tsx";

async function until(condition: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A dev server watching a workspace holding the route, with the watch
 * options the preview's configs give (the generated config's polling one,
 * the local transport's native one), the temporary files' ignore included.
 * Its events are collected from the moment a file written now is reported.
 */
async function watching(usePolling: boolean) {
  const { root, writer } = await workspace();
  await writer.mkdir("/workspace/src/routes", { recursive: true });
  await writer.writeFile(ROUTE, "export const v = 1;\n");

  // The Start toolchain's Vite and watcher, as the preview runs them.
  const { createServer } = (await loadLocalStartToolchain()).vite;
  const server = await createServer({
    root,
    configFile: false,
    logLevel: "silent",
    optimizeDeps: { noDiscovery: true, include: [] },
    server: {
      middlewareMode: true,
      hmr: false,
      watch: { usePolling, interval: 100, ignored: [ATOMIC_WRITE_TEMP_PATTERN] },
    },
  });
  servers.push(server);
  const events: Array<[string, string]> = [];
  server.watcher.on("all", (event, file) => {
    events.push([event, path.relative(root, file).split(path.sep).join("/")]);
  });
  // Ready once a file written now is reported. Vite's watcher ignores what
  // its first scan finds, so a probe is written until one is reported.
  const probed = () => events.some(([, file]) => file.startsWith("src/probe-"));
  for (let probe = 0; probe < 25 && !probed(); probe += 1) {
    await writer.writeFile(`/workspace/src/probe-${probe}.ts`, "export {};\n");
    await until(probed, 200);
  }
  expect(probed()).toBe(true);
  await sleep(300);
  events.length = 0;
  return { root, writer, events };
}

const forRoute = (events: ReadonlyArray<[string, string]>) =>
  events.filter(([, file]) => file === ROUTE_RELATIVE).map(([event]) => event);
const temporary = (events: ReadonlyArray<[string, string]>) =>
  events.filter(([, file]) => file.endsWith(".morph-write~"));

describe.each([
  { mode: "native events", usePolling: false },
  { mode: "polling", usePolling: true },
])("Vite's watcher, $mode, over a file replaced by one rename", ({ usePolling }) => {
  it("reports a change to the file, never its removal or addition, and nothing of the temporary file", async () => {
    const { writer, events } = await watching(usePolling);

    await writer.writeFile(ROUTE, "export const v = 2; // a longer second version\n");
    await until(() => forRoute(events).length > 0, 5000);
    // Past chokidar's 100 ms `atomic` window and a few polling intervals, so
    // an `unlink` held back by either would be here.
    await sleep(600);

    expect(forRoute(events).length).toBeGreaterThan(0);
    expect(new Set(forRoute(events))).toEqual(new Set(["change"]));
    expect(temporary(events)).toEqual([]);
    expect(events.filter(([, file]) => file !== ROUTE_RELATIVE)).toEqual([]);
  }, 20_000);

  it("reports each of several saves of the same size as a change", async () => {
    const { writer, events } = await watching(usePolling);

    // Same length every time: polling cannot tell them apart by size. Each
    // save comes past chokidar's own 50 ms `change` throttle (`_emit`), which
    // folds saves closer than that into one event however they are written:
    // in place, as before, it drops the same ones.
    for (let version = 2; version <= 6; version += 1) {
      const before = forRoute(events).length;
      await writer.writeFile(ROUTE, `export const v = ${version};\n`);
      await until(() => forRoute(events).length > before, 5000);
      expect(forRoute(events).length, `save ${version}`).toBeGreaterThan(before);
      await sleep(150);
    }
    await sleep(600);

    expect(new Set(forRoute(events))).toEqual(new Set(["change"]));
    expect(temporary(events)).toEqual([]);
  }, 40_000);

  it("reports nothing of a temporary file held across several polling ticks, nor of its removal", async () => {
    const { root, events } = await watching(usePolling);
    // A save caught between its write and its rename, or left by a crash.
    const stranded = atomicWriteTempPath(path.join(root, ROUTE_RELATIVE));
    await fs.writeFile(stranded, "export const v = 9;\n");
    await sleep(600);
    await fs.appendFile(stranded, "// more\n");
    await sleep(600);
    await fs.rm(stranded);
    await sleep(600);

    expect(events).toEqual([]);
  }, 20_000);
});

describe("TanStack's route generator beside a temporary file", () => {
  it("makes no route of it", async () => {
    const { root } = await workspace();
    const routes = path.join(root, "src/routes");
    await fs.mkdir(routes, { recursive: true });
    await fs.writeFile(
      path.join(routes, "__root.tsx"),
      `import { createRootRoute } from "@tanstack/react-router";\nexport const Route = createRootRoute();\n`,
    );
    const route = `import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("/compat-other")({ component: () => null });\n`;
    await fs.writeFile(path.join(routes, "compat-other.tsx"), route);
    // A save caught between its write and its rename.
    const temp = atomicWriteTempPath(path.join(routes, "compat-other.tsx"));
    await fs.writeFile(temp, route);

    // The managed toolchain's pinned generator (route-manifest-start.test-support).
    const { Generator, getConfig } = (await importToolchainModule(
      localThemeToolchainModules("tanstack-start"),
      "@tanstack/router-generator",
    )) as unknown as {
      getConfig: (
        inline: Record<string, unknown>,
        dir: string,
      ) => Record<string, unknown>;
      Generator: new (options: { config: never; root: string }) => {
        run: () => Promise<void>;
      };
    };
    const config = getConfig(
      {
        routesDirectory: routes,
        generatedRouteTree: path.join(root, "src/routeTree.gen.ts"),
        disableLogging: true,
      },
      root,
    );
    await new Generator({ config: config as never, root }).run();

    const tree = await fs.readFile(path.join(root, "src/routeTree.gen.ts"), "utf8");
    expect(tree).toContain("./routes/compat-other");
    expect(tree).not.toContain(path.basename(temp));
    expect(tree).not.toContain("morph-write");
  });
});
