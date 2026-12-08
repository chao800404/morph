// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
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

describe.each([
  { mode: "native events", usePolling: false },
  { mode: "polling", usePolling: true },
])("Vite's watcher, $mode, over a file replaced by one rename", ({ usePolling }) => {
  it("reports a change to the file, never its removal or addition", async () => {
    const { root, writer } = await workspace();
    await writer.mkdir("/workspace/src/routes", { recursive: true });
    await writer.writeFile(ROUTE, "export const v = 1;\n");

    const server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true, include: [] },
      server: {
        middlewareMode: true,
        hmr: false,
        watch: { usePolling, interval: 100 },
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
    await new Promise((resolve) => setTimeout(resolve, 300));
    events.length = 0;

    await writer.writeFile(ROUTE, "export const v = 2; // a longer second version\n");
    await until(() => events.some(([, file]) => file === ROUTE_RELATIVE), 5000);
    // Past chokidar's 100 ms `atomic` window and a few polling intervals, so
    // an `unlink` held back by either would be here.
    await new Promise((resolve) => setTimeout(resolve, 600));

    const forRoute = events
      .filter(([, file]) => file === ROUTE_RELATIVE)
      .map(([event]) => event);
    expect(forRoute.length).toBeGreaterThan(0);
    expect(new Set(forRoute)).toEqual(new Set(["change"]));
    // Whatever the watcher saw of the temporary file, it was never a module
    // path: dot-first, no module extension.
    for (const [, file] of events) {
      if (file === ROUTE_RELATIVE) continue;
      expect(path.basename(file)).toMatch(/^\..*\.morph-write~$/);
    }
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
    const { Generator, getConfig } = (await import(
      "router-generator-1-167-41"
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
