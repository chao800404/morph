// @vitest-environment node
/**
 * The local preview's in-process `createServer` path records the route
 * manifest (design-route-manifest.md correction C1). No `NODE_OPTIONS` reaches
 * this process, so the capture is installed here, on the generator module the
 * workspace's own router plugin resolves, and only for this transport's
 * workspaces.
 *
 * A real Vite dev server on the real Start plugin: what the start answers is
 * the record its generator run wrote, judged against the files this start
 * laid out.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  judgeStartRouteManifest,
  MANAGED_START_ROUTE_CONFIG,
  ROUTE_MANIFEST_RECORD_PATH,
} from "../theme-framework/route-manifest-container";
import { LocalVitePreviewServer } from "./local-vite-preview-server";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";

const route = (id: string, body: string) =>
  `import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("${id}")({ component: () => ${body} });\n`;
const THEME = [
  {
    path: "morph.theme.json",
    content: JSON.stringify({
      entry: "src/routes/index.tsx",
      router: { framework: "tanstack-start" },
    }),
  },
  {
    path: "src/router.tsx",
    content: `import { createRouter } from "@tanstack/react-router";\nimport { routeTree } from "./routeTree.gen";\nexport function getRouter() { return createRouter({ routeTree }); }\n`,
  },
  {
    path: "src/routes/__root.tsx",
    content: `import { createRootRoute, Outlet } from "@tanstack/react-router";\nexport const Route = createRootRoute({ component: () => <Outlet /> });\n`,
  },
  { path: "src/routes/index.tsx", content: route("/", "<h1>Home</h1>") },
  { path: "src/routes/shop.tsx", content: route("/shop", "<h1>Shop</h1>") },
];

const WORKSPACES_ROOT = path.join(
  process.cwd(),
  ".morph-previews-route-manifest-test",
);
const PREVIEW_ID = "route-manifest-preview";
let server: LocalVitePreviewServer;

beforeAll(async () => {
  await fs.mkdir(WORKSPACES_ROOT, { recursive: true });
  server = new LocalVitePreviewServer({
    workspacesRoot: WORKSPACES_ROOT,
    toolchainRoot: process.cwd(),
    approvedDependencies: DEFAULT_APPROVED_DEPENDENCIES,
    readyTimeoutMs: 120_000,
  });
});

afterAll(async () => {
  await server?.stop(PREVIEW_ID).catch(() => {});
  await fs
    .rm(WORKSPACES_ROOT, { recursive: true, force: true })
    .catch(() => {});
}, 60_000);

describe("the local Start preview records the route manifest", () => {
  it(
    "answers a start with the manifest its own generator run recorded, accepted against Core's config",
    { timeout: 180_000 },
    async () => {
      const started = await server.start({
        previewId: PREVIEW_ID,
        files: THEME as never,
        entry: "src/routes/index.tsx",
        previewHostname: "127.0.0.1",
        platformHostEnv: {},
        previewRuntime: "start",
        previewContent: { templates: {}, pages: {} } as never,
      });
      if (!started.ok) {
        throw new Error(`${started.stage}: ${started.errorMessage}`);
      }
      expect(started.routeManifest).toMatchObject({ status: "ok" });
      if (started.routeManifest?.status !== "ok") return;
      expect(started.routeManifest.pages).toEqual(["/", "/shop"]);
      expect(JSON.parse(started.routeManifest.manifestJson).config).toEqual(
        MANAGED_START_ROUTE_CONFIG,
      );
      // The record is the workspace's own file, and the read below is it.
      expect(await server.readRouteManifest(PREVIEW_ID)).toBe(
        started.routeManifest.manifestJson,
      );
    },
  );

  it(
    "records again after a source sync adds a route",
    { timeout: 120_000 },
    async () => {
      const about = {
        path: "src/routes/about.tsx",
        content: route("/about", "<h1>About</h1>"),
      };
      await server.writeFiles(PREVIEW_ID, [{ ...about, fence: 1 }]);
      // The dev server's watcher runs the generator; the Host reads after.
      let judged = judgeStartRouteManifest({ text: null, files: [] });
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const root = path.join(
          WORKSPACES_ROOT,
          (await fs.readdir(WORKSPACES_ROOT))[0]!,
        );
        const laidOut = await Promise.all(
          [...THEME, about]
            .filter((file) => file.path.startsWith("src/routes/"))
            .map(async (file) => ({
              path: file.path,
              content: await fs.readFile(path.join(root, file.path), "utf8"),
            })),
        );
        judged = judgeStartRouteManifest({
          text: await server.readRouteManifest(PREVIEW_ID),
          files: laidOut,
        });
        if (judged.status === "ok") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(judged).toMatchObject({ status: "ok" });
      if (judged.status === "ok") {
        expect(judged.pages).toEqual(["/", "/about", "/shop"]);
      }
    },
  );

  it("reads nothing for a preview that is not running", async () => {
    expect(await server.readRouteManifest("no-such-preview")).toBeNull();
    expect(ROUTE_MANIFEST_RECORD_PATH).toBe(
      ".morph/records/route-manifest.json",
    );
  });
});
