// @vitest-environment node
/**
 * The Start route manifest against the generator and router it describes,
 * once per exact pin Morph supports (design-route-manifest.md section 4, C1,
 * C2; "PR1: failing tests" 1 and 2).
 *
 * Each row's route files are written to a workspace. The pinned generator
 * runs on a temporary copy, the adapter turns its crawl result into a
 * manifest, and the route tree the same run wrote is mounted in a real
 * router. The manifest must name the generator's route ids, source files and
 * parents, and its page at a URL must be the route that router ends on.
 * The rows are 88332bc's table (12 pages, 3 conflicts) and the cases the
 * Codex rounds on #495 and 88332bc found.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  nodeById,
  pageAt,
  readRouteManifest,
  routeManifestInputDigest,
  START_ROOT_ROUTE_ID,
  type RouteManifestExpectation,
  type StartRouteManifestConfig,
} from "./route-manifest";
import {
  captureStartRouteManifest,
  installedPinVersion,
  removeWorkspace,
  START_GENERATOR_PINS,
  workspaceBytes,
  workspaceSource,
  writeWorkspace,
  type StartGeneratorPin,
} from "./route-manifest-start.test-support";

const workspaces: string[] = [];
afterEach(() => {
  workspaces.splice(0).forEach(removeWorkspace);
});

/** Empty route files, as 88332bc wrote them: the generator scaffolds each (in the copy). */
function routesWorkspace(
  files: readonly string[],
  extra: Readonly<Record<string, string>> = {},
): string {
  const root = writeWorkspace({
    ...Object.fromEntries(
      ["__root.tsx", ...files].map((file) => [`src/routes/${file}`, ""]),
    ),
    ...extra,
  });
  workspaces.push(root);
  return root;
}

/** What Core knows on its own when it judges a manifest for this workspace. */
function expectationFor(
  pin: StartGeneratorPin,
  root: string,
  config: StartRouteManifestConfig,
): RouteManifestExpectation {
  const source = workspaceSource(root);
  return {
    framework: "tanstack-start",
    generatorVersion: pin.version,
    inputDigest: routeManifestInputDigest({
      framework: "tanstack-start",
      generatorVersion: pin.version,
      config,
      files: source,
    }),
    config,
    sourcePaths: new Set(source.map((file) => file.path)),
  };
}

type PageRow = {
  name: string;
  files: string[];
  /** URL -> the route file TanStack ends on there. */
  pages: Record<string, string>;
  /** URLs where TanStack serves no page. */
  noPage?: string[];
};

const PAGE_ROWS: PageRow[] = [
  // 88332bc's table.
  {
    name: "a layout with an <Outlet> and its index through a pathless `_auth` directory",
    files: ["shop.tsx", "shop/_auth/index.tsx"],
    pages: { "/shop": "src/routes/shop/_auth/index.tsx" },
  },
  {
    name: "the same, with the pathless layout file present",
    files: ["shop.tsx", "shop/_auth.tsx", "shop/_auth/index.tsx"],
    pages: { "/shop": "src/routes/shop/_auth/index.tsx" },
  },
  {
    name: "a layout with an <Outlet> and its index through a `(group)` directory",
    files: ["shop.tsx", "shop/(marketing)/index.tsx"],
    pages: { "/shop": "src/routes/shop/(marketing)/index.tsx" },
  },
  {
    name: "the same on a typed path, whose Document the address selects",
    files: ["pages/about.tsx", "pages/about/(info)/index.tsx"],
    pages: { "/pages/about": "src/routes/pages/about/(info)/index.tsx" },
  },
  {
    name: "a plain `route` directory is a URL segment",
    files: ["shop/(marketing)/route/index.tsx"],
    pages: { "/shop/route": "src/routes/shop/(marketing)/route/index.tsx" },
    noPage: ["/shop"],
  },
  {
    name: "a `route` directory under a `route.tsx` layout",
    files: ["shop/route.tsx", "shop/route/index.tsx"],
    pages: { "/shop/route": "src/routes/shop/route/index.tsx" },
  },
  {
    name: "`route.tsx` with `index.tsx`",
    files: ["shop/route.tsx", "shop/index.tsx"],
    pages: { "/shop": "src/routes/shop/index.tsx" },
  },
  {
    name: "flat `shop.tsx` with `shop.index.tsx`",
    files: ["shop.tsx", "shop.index.tsx"],
    pages: { "/shop": "src/routes/shop.index.tsx" },
  },
  {
    name: "a non-nested index beside the layout at its path",
    files: ["shop.tsx", "shop_.index.tsx"],
    pages: { "/shop": "src/routes/shop_.index.tsx" },
  },
  {
    name: "round 5: an index in a `(group)` at the root",
    files: ["(marketing)/index.tsx"],
    pages: { "/": "src/routes/(marketing)/index.tsx" },
  },
  {
    name: "round 5: an index under a pathless directory, with no layout above it",
    files: ["shop/_auth/index.tsx"],
    pages: { "/shop": "src/routes/shop/_auth/index.tsx" },
  },
  {
    name: "round 4: a pathless layout beside the root index",
    files: ["_auth.tsx", "_auth/account.tsx", "index.tsx"],
    pages: {
      "/": "src/routes/index.tsx",
      "/account": "src/routes/_auth/account.tsx",
    },
  },
  // The cases the Codex rounds found (design section 0).
  {
    name: "Codex: `shop/index/route.tsx` is the page at /shop",
    files: ["shop/index/route.tsx"],
    pages: { "/shop": "src/routes/shop/index/route.tsx" },
  },
  {
    name: "Codex: `shop/[route].tsx` beside `shop/route/index.tsx`",
    files: ["shop/[route].tsx", "shop/route/index.tsx"],
    pages: { "/shop/route": "src/routes/shop/route/index.tsx" },
    noPage: ["/shop"],
  },
  {
    name: "Codex: `Shop.tsx` beside `shop/index.tsx`: the default router folds case, and the index is the page at both spellings",
    files: ["Shop.tsx", "shop/index.tsx"],
    pages: {
      "/Shop": "src/routes/shop/index.tsx",
      "/shop": "src/routes/shop/index.tsx",
    },
  },
  {
    name: "Codex: a layout with no index is the page at its path, whatever is below it",
    files: ["shop/route.tsx", "shop/products/item.tsx"],
    pages: {
      "/shop": "src/routes/shop/route.tsx",
      "/shop/products/item": "src/routes/shop/products/item.tsx",
    },
    noPage: ["/shop/products"],
  },
  {
    name: "Codex: a pathless layout with no index serves no page at its path (globalNotFound)",
    files: ["_auth.tsx", "_auth/account.tsx"],
    pages: { "/account": "src/routes/_auth/account.tsx" },
    noPage: ["/", "/missing"],
  },
  {
    // The generator gives this layout the directory's path, so the router
    // ends on it there: a pathless layout is not always pathless.
    name: "a pathless layout under a directory that is no route is the page at the directory's path",
    files: ["shop/_auth.tsx", "shop/_auth/account.tsx"],
    pages: {
      "/shop": "src/routes/shop/_auth.tsx",
      "/shop/account": "src/routes/shop/_auth/account.tsx",
    },
  },
  {
    name: "a `(group)` layout is no URL segment",
    files: ["(marketing)/route.tsx", "(marketing)/about.tsx"],
    pages: { "/about": "src/routes/(marketing)/about.tsx" },
    noPage: ["/", "/marketing"],
  },
  // Split and lazy-only routes (C1: pieces come from `acc.routePiecesByPath`).
  {
    name: "a lazy-only route is a page, and its file is the lazy file",
    files: ["about.lazy.tsx"],
    pages: { "/about": "src/routes/about.lazy.tsx" },
  },
  {
    name: "a route split into a file and a lazy file is the route file's page",
    files: ["posts.tsx", "posts.lazy.tsx"],
    pages: { "/posts": "src/routes/posts.tsx" },
  },
];

type ConflictRow = { name: string; files: string[]; url: string };

const CONFLICT_ROWS: ConflictRow[] = [
  {
    name: "two `(group)` indexes at the root",
    files: ["(a)/index.tsx", "(b)/index.tsx"],
    url: "/",
  },
  {
    name: "a directory index and a flat index at one path",
    files: ["shop/index.tsx", "shop.index.tsx"],
    url: "/shop",
  },
  {
    name: "the root index and a pathless layout's index",
    files: ["index.tsx", "_auth.tsx", "_auth/index.tsx"],
    url: "/",
  },
];

describe.each(START_GENERATOR_PINS)(
  "@tanstack/router-generator $version",
  (pin) => {
    it("is the version its alias installed", () => {
      expect(installedPinVersion(pin)).toBe(pin.version);
    });

    describe("the manifest names the generator's routes, and its page at a URL is the route the router ends on", () => {
      for (const row of PAGE_ROWS) {
        it(row.name, async () => {
          const root = routesWorkspace(row.files);
          const before = workspaceBytes(root);
          const capture = await captureStartRouteManifest({
            pin,
            workspaceRoot: root,
            loadTree: true,
          });
          // C1: the pre-pass writes nothing in the workspace. The generator
          // scaffolded every empty route file and wrote a route tree, all in
          // the copy.
          expect(workspaceBytes(root)).toEqual(before);
          // The route tree module the generator emitted, loaded and mounted.
          const oracle = capture.oracle!;
          expect(oracle).not.toBeNull();

          const read = readRouteManifest(
            capture.text,
            expectationFor(pin, root, capture.manifest.config),
          );
          if (!read.ok) throw new Error(`${read.code}: ${read.reason}`);
          const manifest = read.manifest;

          // Route ids, source files and parents are the generated tree's.
          const routes = manifest.nodes.filter(
            (node) => node.id !== START_ROOT_ROUTE_ID,
          );
          expect(routes.map((node) => node.id).sort()).toEqual(
            [...oracle.routes.keys()].sort(),
          );
          expect(
            Object.fromEntries(
              routes.map((node) => [
                node.id,
                { file: node.filePath, parentId: node.parentId },
              ]),
            ),
          ).toEqual(Object.fromEntries(oracle.routes));
          expect(nodeById(manifest, START_ROOT_ROUTE_ID)).toMatchObject({
            kind: "root",
            filePath: oracle.rootFile,
            parentId: null,
          });
          expect(oracle.rootFile).toBe("src/routes/__root.tsx");
          // The lazy file each route loads is the emitted tree's `.lazy()`.
          expect(
            Object.fromEntries(
              routes.flatMap((node) => {
                const lazy = "pieces" in node ? node.pieces?.lazy : undefined;
                return lazy ? [[node.id, lazy]] : [];
              }),
            ),
          ).toEqual(Object.fromEntries(oracle.lazyFiles));

          for (const [url, file] of Object.entries(row.pages)) {
            // The row states what the pinned router does.
            expect(oracle.match(url)?.file).toBe(file);
            const found = pageAt(manifest, url);
            expect(found, url).toMatchObject({ kind: "page" });
            if (found.kind !== "page") continue;
            expect(found.node.filePath).toBe(file);
            expect(found.page.routeId).toBe(oracle.match(url)!.routeId);
          }
          for (const url of row.noPage ?? []) {
            expect(oracle.match(url)).toBeNull();
            expect(pageAt(manifest, url)).toEqual({ kind: "none" });
          }
          // Every page the manifest lists is where the router ends, and no
          // route's own path is a page the manifest leaves out.
          for (const page of manifest.pages) {
            expect(oracle.match(page.path)?.routeId, page.path).toBe(
              page.routeId,
            );
          }
          const listed = new Set(manifest.pages.map((page) => page.path));
          for (const node of routes) {
            const own = node.fullPath.replace(/(?<=.)\/$/, "");
            if (!listed.has(own)) expect(oracle.match(own), own).toBeNull();
          }
        });
      }
    });

    it("lists a split route's lazy piece, and marks a lazy-only route virtual", async () => {
      const root = routesWorkspace([
        "about.lazy.tsx",
        "posts.tsx",
        "posts.lazy.tsx",
      ]);
      const { manifest, oracle } = await captureStartRouteManifest({
        pin,
        workspaceRoot: root,
        loadTree: true,
      });
      expect(Object.fromEntries(oracle!.lazyFiles)).toEqual({
        "/about": "src/routes/about.lazy.tsx",
        "/posts": "src/routes/posts.lazy.tsx",
      });
      expect(manifest.nodes.find((node) => node.id === "/posts")).toMatchObject(
        {
          filePath: "src/routes/posts.tsx",
          virtual: false,
          pieces: { lazy: "src/routes/posts.lazy.tsx" },
        },
      );
      expect(manifest.nodes.find((node) => node.id === "/about")).toMatchObject(
        {
          filePath: "src/routes/about.lazy.tsx",
          virtual: true,
          pieces: { lazy: "src/routes/about.lazy.tsx" },
        },
      );
    });

    it("lists a dynamic route under its pattern, as the router matches any value there", async () => {
      const files = ["products/$handle.tsx", "files/$.tsx"];
      const root = routesWorkspace(files);
      const capture = await captureStartRouteManifest({
        pin,
        workspaceRoot: root,
        loadTree: true,
      });
      const read = readRouteManifest(
        capture.text,
        expectationFor(pin, root, capture.manifest.config),
      );
      if (!read.ok) throw new Error(`${read.code}: ${read.reason}`);
      const oracle = capture.oracle!;

      expect(oracle.match("/products/red-shirt")?.routeId).toBe(
        "/products/$handle",
      );
      expect(pageAt(read.manifest, "/products/$handle")).toMatchObject({
        kind: "page",
        page: { routeId: "/products/$handle", dynamic: true },
        node: { filePath: "src/routes/products/$handle.tsx" },
      });
      expect(oracle.match("/files/a/b")?.routeId).toBe("/files/$");
      expect(pageAt(read.manifest, "/files/$")).toMatchObject({
        kind: "page",
        page: { routeId: "/files/$", dynamic: true },
      });
      // Exact lookup: a concrete URL is not a stored route path.
      expect(pageAt(read.manifest, "/products/red-shirt")).toEqual({
        kind: "none",
      });
    });

    describe("two route files the generator says serve one path are no page", () => {
      for (const row of CONFLICT_ROWS) {
        it(row.name, async () => {
          const root = routesWorkspace(row.files);
          const before = workspaceBytes(root);
          const capture = await captureStartRouteManifest({
            pin,
            workspaceRoot: root,
          });
          expect(workspaceBytes(root)).toEqual(before);

          // The generator's own error, and no page claimed from its crawl.
          expect(capture.manifest.status).toEqual({
            error: expect.stringMatching(/Conflicting configuration paths/),
          });
          expect(capture.manifest.nodes).toEqual([]);
          expect(capture.manifest.pages).toEqual([]);
          // No path of the temporary copy leaks into the record.
          expect(capture.text).not.toContain("morph-route-prepass-");
          expect(
            readRouteManifest(
              capture.text,
              expectationFor(pin, root, capture.manifest.config),
            ),
          ).toMatchObject({
            ok: false,
            code: "ROUTE_MANIFEST_GENERATOR_ERROR",
          });
        });
      }
    });

    describe("a `generatedRouteTree` that points out of the workspace writes nothing there (C1)", () => {
      const outside: string[] = [];
      afterEach(() => {
        outside
          .splice(0)
          .forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
      });
      const unique = () =>
        `morph-route-escape-${process.pid}-${Math.random().toString(36).slice(2)}`;

      it("an absolute path", async () => {
        const target = path.join(os.tmpdir(), unique());
        outside.push(target);
        const root = routesWorkspace(["shop.tsx", "shop/index.tsx"], {
          "tsr.config.json": JSON.stringify({
            generatedRouteTree: path.join(target, "routeTree.gen.ts"),
          }),
        });
        const before = workspaceBytes(root);
        const capture = await captureStartRouteManifest({
          pin,
          workspaceRoot: root,
          loadTree: true,
        });
        expect(fs.existsSync(target)).toBe(false);
        expect(workspaceBytes(root)).toEqual(before);
        // The run is the same run: only where its tree was written differs.
        expect(capture.manifest.pages.map((page) => page.path)).toEqual([
          "/shop",
        ]);
        expect(capture.oracle!.match("/shop")?.file).toBe(
          "src/routes/shop/index.tsx",
        );
      });

      it("a relative path that escapes the root, from the config file and inline", async () => {
        for (const from of ["file", "inline"] as const) {
          const name = unique();
          // `../<name>` from the workspace and from the copy are siblings of
          // each in the temp directory: the same place.
          const target = path.join(os.tmpdir(), name);
          outside.push(target);
          const escaping = {
            generatedRouteTree: `../${name}/routeTree.gen.ts`,
          };
          const root = routesWorkspace(
            ["shop.tsx", "shop/index.tsx"],
            from === "file"
              ? { "tsr.config.json": JSON.stringify(escaping) }
              : {},
          );
          expect(path.resolve(root, `../${name}`)).toBe(target);
          const before = workspaceBytes(root);
          const capture = await captureStartRouteManifest({
            pin,
            workspaceRoot: root,
            ...(from === "inline" ? { inlineConfig: escaping } : {}),
          });
          expect(fs.existsSync(target), from).toBe(false);
          expect(workspaceBytes(root)).toEqual(before);
          expect(capture.manifest.status).toBe("ok");
        }
      });
    });

    describe("a `__virtual` route config inside the routes directory is refused before the generator runs", () => {
      for (const file of ["__virtual.ts", "shop/__virtual.mjs"]) {
        it(file, async () => {
          const marker = path.join(
            os.tmpdir(),
            `morph-route-virtual-${process.pid}-${Math.random().toString(36).slice(2)}`,
          );
          const root = routesWorkspace(["shop.tsx"], {
            // The generator imports this file while it crawls.
            [`src/routes/${file}`]: [
              'import fs from "node:fs";',
              `fs.writeFileSync(${JSON.stringify(marker)}, "ran");`,
              "export default [];",
              "",
            ].join("\n"),
          });
          const before = workspaceBytes(root);
          try {
            await expect(
              captureStartRouteManifest({ pin, workspaceRoot: root }),
            ).rejects.toMatchObject({
              code: "ROUTE_MANIFEST_VIRTUAL_ROUTES",
              files: [`src/routes/${file}`],
            });
            expect(fs.existsSync(marker), "the virtual config ran").toBe(false);
            expect(workspaceBytes(root)).toEqual(before);
          } finally {
            fs.rmSync(marker, { force: true });
          }
        });
      }
    });

    it("reports a missing root route as the generator's error", async () => {
      const root = writeWorkspace({ "src/routes/index.tsx": "" });
      workspaces.push(root);
      const capture = await captureStartRouteManifest({
        pin,
        workspaceRoot: root,
      });
      expect(capture.manifest.status).toEqual({
        error: expect.stringMatching(/rootRouteNode must not be undefined/),
      });
      expect(capture.manifest.nodes).toEqual([]);
      expect(capture.manifest.pages).toEqual([]);
    });

    it("writes the same bytes for the same source, twice", async () => {
      const root = routesWorkspace([
        "shop.tsx",
        "shop/index.tsx",
        "about.lazy.tsx",
      ]);
      const first = await captureStartRouteManifest({
        pin,
        workspaceRoot: root,
      });
      const second = await captureStartRouteManifest({
        pin,
        workspaceRoot: root,
      });
      expect(second.text).toBe(first.text);
    });

    describe("the same paths, a different manifest (C2)", () => {
      const routeFile = (id: string) =>
        [
          'import { createFileRoute } from "@tanstack/react-router";',
          `export const Route = createFileRoute("${id}")({});`,
          "",
        ].join("\n");
      const ROOT = [
        'import { createRootRoute } from "@tanstack/react-router";',
        "export const Route = createRootRoute({});",
        "",
      ].join("\n");

      it("a file that stops exporting a Route leaves the tree with its path unchanged, and the old manifest is stale", async () => {
        const root = writeWorkspace({
          "src/routes/__root.tsx": ROOT,
          "src/routes/shop.tsx": routeFile("/shop"),
          "src/routes/about.tsx": routeFile("/about"),
        });
        workspaces.push(root);
        const old = await captureStartRouteManifest({
          pin,
          workspaceRoot: root,
        });
        expect(old.manifest.pages.map((page) => page.path)).toEqual([
          "/about",
          "/shop",
        ]);
        const pathsBefore = Object.keys(workspaceBytes(root));

        fs.writeFileSync(
          path.join(root, "src/routes/about.tsx"),
          "export const notARoute = 1;\n",
        );
        expect(Object.keys(workspaceBytes(root))).toEqual(pathsBefore);
        const current = await captureStartRouteManifest({
          pin,
          workspaceRoot: root,
        });
        expect(current.manifest.pages.map((page) => page.path)).toEqual([
          "/shop",
        ]);

        const expected = expectationFor(pin, root, current.manifest.config);
        expect(readRouteManifest(old.text, expected)).toMatchObject({
          ok: false,
          code: "ROUTE_MANIFEST_STALE",
        });
        expect(readRouteManifest(current.text, expected)).toMatchObject({
          ok: true,
        });
      });

      it("an ignore rule that changes outside the routes directory changes the tree, and the old manifest is stale", async () => {
        const root = writeWorkspace({
          "src/routes/__root.tsx": ROOT,
          "src/routes/shop.tsx": routeFile("/shop"),
          "src/routes/shop.draft.tsx": routeFile("/shop/draft"),
        });
        workspaces.push(root);
        const old = await captureStartRouteManifest({
          pin,
          workspaceRoot: root,
        });
        expect(old.manifest.pages.map((page) => page.path)).toEqual([
          "/shop",
          "/shop/draft",
        ]);
        const routesBefore = workspaceBytes(path.join(root, "src/routes"));

        fs.writeFileSync(
          path.join(root, "tsr.config.json"),
          JSON.stringify({ routeFileIgnorePattern: "\\.draft\\." }),
        );
        expect(workspaceBytes(path.join(root, "src/routes"))).toEqual(
          routesBefore,
        );
        const current = await captureStartRouteManifest({
          pin,
          workspaceRoot: root,
        });
        expect(current.manifest.config.routeFileIgnorePattern).toBe(
          "\\.draft\\.",
        );
        expect(current.manifest.pages.map((page) => page.path)).toEqual([
          "/shop",
        ]);

        const expected = expectationFor(pin, root, current.manifest.config);
        expect(readRouteManifest(old.text, expected)).toMatchObject({
          ok: false,
          code: "ROUTE_MANIFEST_STALE",
        });
        expect(readRouteManifest(current.text, expected)).toMatchObject({
          ok: true,
        });
      });

      it("an inline ignore prefix is part of the effective config, and of the key", async () => {
        const root = writeWorkspace({
          "src/routes/__root.tsx": ROOT,
          "src/routes/shop.tsx": routeFile("/shop"),
          "src/routes/x-about.tsx": routeFile("/x-about"),
        });
        workspaces.push(root);
        const plain = await captureStartRouteManifest({
          pin,
          workspaceRoot: root,
        });
        const ignoring = await captureStartRouteManifest({
          pin,
          workspaceRoot: root,
          inlineConfig: { routeFileIgnorePrefix: "x-" },
        });
        expect(plain.manifest.config.routeFileIgnorePrefix).toBe("-");
        expect(ignoring.manifest.config.routeFileIgnorePrefix).toBe("x-");
        expect(plain.manifest.pages.map((page) => page.path)).toEqual([
          "/shop",
          "/x-about",
        ]);
        expect(ignoring.manifest.pages.map((page) => page.path)).toEqual([
          "/shop",
        ]);
        expect(ignoring.manifest.inputDigest).not.toBe(
          plain.manifest.inputDigest,
        );
        // Each is the manifest of its own config only.
        expect(
          readRouteManifest(
            plain.text,
            expectationFor(pin, root, ignoring.manifest.config),
          ),
        ).toMatchObject({ ok: false, code: "ROUTE_MANIFEST_STALE" });
      });
    });
  },
);
