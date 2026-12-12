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
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  boundRouteRecordRead,
  judgeStartRouteManifest,
  MANAGED_START_ROUTE_CONFIG,
  ROUTE_MANIFEST_RECORD_PATH,
} from "../theme-framework/route-manifest-container";
import {
  LocalVitePreviewServer,
  readLocalRouteRecord,
} from "./local-vite-preview-server";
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

  it("refuses a record over 256 KiB by its size, and bounds the time a read may take", async () => {
    const directory = path.join(WORKSPACES_ROOT, "bounded-read");
    await fs.mkdir(directory, { recursive: true });
    const record = path.join(directory, "route-manifest.json");
    expect(await readLocalRouteRecord(record)).toEqual({ kind: "absent" });
    await fs.writeFile(record, "{}");
    expect(await readLocalRouteRecord(record)).toEqual({
      kind: "text",
      text: "{}",
    });
    await fs.writeFile(record, "x".repeat(256 * 1024 + 1));
    expect(await readLocalRouteRecord(record)).toEqual({ kind: "too-large" });
    // A directory, a FIFO or a symlink where the record should be: named as
    // what it is, and never opened for a read that could block or follow it.
    expect(await readLocalRouteRecord(directory)).toEqual({
      kind: "not-regular",
    });
    const fifo = path.join(directory, "fifo");
    execFileSync("mkfifo", [fifo]);
    expect(
      await Promise.race([
        readLocalRouteRecord(fifo),
        new Promise((resolve) => setTimeout(() => resolve("blocked"), 2_000)),
      ]),
    ).toEqual({ kind: "not-regular" });
    const link = path.join(directory, "link.json");
    await fs.writeFile(path.join(directory, "target.json"), "{}");
    await fs.symlink(path.join(directory, "target.json"), link);
    expect(await readLocalRouteRecord(link)).toEqual({ kind: "symlink" });
    // The cap holds for what is read, whatever a size said beforehand.
    await fs.writeFile(record, "é".repeat(200_000));
    expect(await readLocalRouteRecord(record)).toEqual({ kind: "too-large" });
    await fs.writeFile(record, "é".repeat(100));
    expect(await readLocalRouteRecord(record)).toEqual({
      kind: "text",
      text: "é".repeat(100),
    });
    await fs.writeFile(record, "x".repeat(256 * 1024 + 1));
    // The record path under a regular file: nothing is there.
    expect(
      await readLocalRouteRecord(path.join(record, "route-manifest.json")),
    ).toEqual({ kind: "absent" });

    // The running preview's own oversized record is refused the same way.
    // The running preview's workspace is the entry that holds a record; the
    // root may hold other entries, in no particular order.
    const holders: string[] = [];
    for (const name of await fs.readdir(WORKSPACES_ROOT)) {
      if (name === "bounded-read") continue;
      const candidate = path.join(
        WORKSPACES_ROOT,
        name,
        ROUTE_MANIFEST_RECORD_PATH,
      );
      if (
        await fs.stat(candidate).then(
          (s) => s.isFile(),
          () => false,
        )
      ) {
        holders.push(candidate);
      }
    }
    expect(holders).toHaveLength(1);
    const own = holders[0]!;
    const kept = await fs.readFile(own, "utf8");
    await fs.writeFile(own, "x".repeat(256 * 1024 + 1));
    expect(await server.readRouteManifest(PREVIEW_ID)).toBeNull();
    await fs.writeFile(own, kept);

    expect(await boundRouteRecordRead(new Promise(() => {}), 20)).toEqual({
      kind: "timeout",
    });
    expect(
      await boundRouteRecordRead(Promise.reject(new Error("io")), 20),
    ).toEqual({ kind: "failed" });
  });

  it(
    "removes the record when the same preview is started client-only: no stale record is left to read",
    { timeout: 180_000 },
    async () => {
      const root = path.join(
        WORKSPACES_ROOT,
        (await fs.readdir(WORKSPACES_ROOT)).find(
          (name) => name !== "bounded-read",
        )!,
      );
      const record = path.join(root, ROUTE_MANIFEST_RECORD_PATH);
      expect(await fs.readFile(record, "utf8")).toContain(
        "morph.route-manifest",
      );
      const started = await server.start({
        previewId: PREVIEW_ID,
        files: THEME as never,
        entry: "src/routes/index.tsx",
        previewHostname: "127.0.0.1",
        platformHostEnv: {},
        previewContent: { templates: {}, pages: {} } as never,
      });
      if (!started.ok) {
        throw new Error(`${started.stage}: ${started.errorMessage}`);
      }
      expect(started.routeManifest).toEqual({
        status: "unavailable",
        reason: "client-preview",
      });
      await expect(fs.stat(record)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await server.readRouteManifest(PREVIEW_ID)).toBeNull();
      // The instance serving is client-only, whatever is saved for the Theme
      // by now and whatever turns up at the record's path: it is not read.
      await fs.mkdir(path.dirname(record), { recursive: true });
      await fs.writeFile(record, '{"schema":"morph.route-manifest/1"}');
      expect(await server.readRouteManifest(PREVIEW_ID)).toBeNull();
    },
  );

  it("reads nothing for a preview that is not running", async () => {
    expect(await server.readRouteManifest("no-such-preview")).toBeNull();
    expect(ROUTE_MANIFEST_RECORD_PATH).toBe(
      ".morph/records/route-manifest.json",
    );
  });
});
