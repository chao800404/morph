// @vitest-environment node
/**
 * The Astro producer through Astro itself (design-route-manifest.md section
 * 1, "Astro"; corrections C2 and C4): a real `astro build` on the pinned
 * Astro toolchain (sandbox/toolchains/astro-7.4), through Morph's build
 * integration, whose `astro:routes:resolved` hook records the manifest. The
 * Live Preview's integration runs the same runtime from the same hook under
 * `astro dev` (local-vite-preview-server.astro.test.ts).
 */
import { describe, expect, it } from "vitest";
import { astroConfig, astroThemeFiles } from "./astro-native-prerender.fixtures";
import {
  ASTRO_75_TOOLCHAIN_NODE_MODULES,
  ASTRO_TOOLCHAIN_NODE_MODULES,
  astro75ToolchainInstalled,
  astroToolchainInstalled,
  runAstroPrerenderBuild,
  text,
} from "./astro-native-prerender.test-support";
import {
  judgeRouteRecordRead,
  ROUTE_MANIFEST_RECORD_PATH,
} from "./route-manifest-container";
import {
  pageAt,
  readRouteManifest,
  type AstroRouteManifest,
} from "./route-manifest";

const missingToolchain = !astroToolchainInstalled || !astro75ToolchainInstalled;
if (missingToolchain && process.env.CI) {
  throw new Error(
    "The Astro toolchain is not installed; CI installs it with pnpm toolchain:astro.",
  );
}
if (missingToolchain) {
  console.warn(
    "Skipping the Astro route manifest build tests: run pnpm toolchain:astro to install the Astro toolchain.",
  );
}

const BUILD = { timeout: 300_000 };

/** Where the test's own integration writes the routes as Astro handed them over. */
const ORDER = ".morph/test-astro-routes.json";

/**
 * The project's own config with an integration of its own: it injects a
 * route from outside `src/pages/`, and records the routes Astro passes the
 * same hook, in the order Astro passes them.
 */
const CONFIG = `import fs from "node:fs";
${astroConfig(`integrations: [{
    name: "test-routes",
    hooks: {
      "astro:config:setup": ({ injectRoute }) => {
        injectRoute({ pattern: "/injected", entrypoint: "./integration/injected.astro" });
      },
      "astro:routes:resolved": ({ routes }) => {
        fs.mkdirSync(".morph", { recursive: true });
        fs.writeFileSync(${JSON.stringify(ORDER)}, JSON.stringify(routes.map((route) => ({
          pattern: route.pattern,
          entrypoint: route.entrypoint,
          type: route.type,
          origin: route.origin,
        }))));
      },
    },
  }],`)}`;

const PLAIN = (marker: string) => `---
export const prerender = true;
---
<html><body><p>${marker}</p></body></html>
`;

/**
 * Each registered Astro toolchain, with the Cloudflare config its adapter
 * reads: the fixture's wrangler.jsonc, or a cloudflare.config.ts in its
 * place (which is also what chooses the Astro 7.5 toolchain for the files).
 */
const TOOLCHAINS = [
  { astro: "7.4.4", modules: ASTRO_TOOLCHAIN_NODE_MODULES },
  { astro: "7.5.2", modules: ASTRO_75_TOOLCHAIN_NODE_MODULES },
] as const;
type Toolchain = (typeof TOOLCHAINS)[number];

const forToolchain = (
  toolchain: Toolchain,
  source: ReturnType<typeof astroThemeFiles>,
) =>
  toolchain.astro === "7.4.4"
    ? source
    : [
        ...source.filter((file) => file.path !== "wrangler.jsonc"),
        {
          path: "cloudflare.config.ts",
          content:
            'import { defineConfig } from "cf/config";\nexport default defineConfig({ worker: { name: "morph-route-manifest", compatibilityDate: "2026-11-01", compatibilityFlags: ["nodejs_compat"] } });\n',
        },
      ];

const files = (home = "HOME-V1") =>
  astroThemeFiles({
    config: CONFIG,
    pages: [],
    plain: true,
    extra: [
      { path: "src/pages/index.astro", content: PLAIN(home) },
      {
        path: "src/pages/[slug].astro",
        content: `---
export const prerender = false;
const { slug } = Astro.params;
---
<html><body><p>{slug}</p></body></html>
`,
      },
      {
        path: "src/pages/feed.xml.ts",
        content: `export const prerender = false;
export const GET = () => new Response("<rss/>", { headers: { "content-type": "application/xml" } });
`,
      },
      {
        path: "integration/injected.astro",
        content: `---
export const prerender = false;
---
<html><body><p>injected</p></body></html>
`,
      },
    ],
  });

type Seen = { pattern: string; entrypoint: string; type: string; origin: string };

async function build(toolchain: Toolchain, home?: string) {
  const source = forToolchain(toolchain, files(home));
  const run = await runAstroPrerenderBuild({
    files: source,
    toolchainModules: toolchain.modules,
  });
  if (run.exitCode !== 0) throw new Error(run.output);
  const record = text(run.outputs.get(ROUTE_MANIFEST_RECORD_PATH));
  const seen = JSON.parse(text(run.outputs.get(ORDER)) ?? "[]") as Seen[];
  return { source, record, seen, output: run.output };
}

const withoutDigest = (manifest: AstroRouteManifest) => {
  const { inputDigest: _digest, ...rest } = manifest;
  return rest;
};

describe.skipIf(missingToolchain).each(TOOLCHAINS)(
  "the route manifest an Astro $astro build records from astro:routes:resolved",
  (toolchain) => {
    it(
      "binds pages through their entrypoint in Astro's own priority order, injected routes not editable, endpoints no page; Core accepts it with its own version; editing only contents changes nothing but the digest",
      BUILD,
      async () => {
        const first = await build(toolchain);
        expect(first.record, first.output).toBeTruthy();
        const manifest = JSON.parse(first.record!) as AstroRouteManifest;
        const node = (id: string) =>
          manifest.nodes.find((candidate) => candidate.id === id);

        // Astro's order, route for route: every page and endpoint it passed
        // the hook, and nothing else.
        expect(manifest.nodes.map((entry) => entry.id)).toEqual(
          first.seen
            .filter((route) => route.type === "page" || route.type === "endpoint")
            .map((route) => route.pattern),
        );
        const ids = manifest.nodes.map((entry) => entry.id);
        expect(ids.indexOf("/plain")).toBeLessThan(ids.indexOf("/[slug]"));

        // An index page and a [slug] page, each bound through its entrypoint.
        expect(node("/")).toEqual({
          id: "/",
          fullPath: "/",
          filePath: "src/pages/index.astro",
          parentId: null,
          kind: "page",
          editable: true,
          isPrerendered: true,
        });
        expect(node("/[slug]")).toEqual({
          id: "/[slug]",
          fullPath: "/[slug]",
          filePath: "src/pages/[slug].astro",
          parentId: null,
          kind: "page",
          editable: true,
          isPrerendered: false,
        });

        // The integration's route, and Astro's own, are kept and not editable.
        expect(node("/injected")).toMatchObject({ kind: "page", editable: false });
        for (const route of first.seen.filter((seen) => seen.origin !== "project")) {
          expect(node(route.pattern), route.pattern).toMatchObject({
            editable: false,
          });
        }

        // An endpoint is a node, never a page; a dynamic route is no page.
        expect(node("/feed.xml")).toMatchObject({
          kind: "endpoint",
          filePath: "src/pages/feed.xml.ts",
          editable: true,
        });
        expect(manifest.pages).toEqual(
          first.seen
            .filter(
              (route) =>
                route.type === "page" && !route.pattern.includes("["),
            )
            .map((route) => ({
              path: route.pattern,
              routeId: route.pattern,
              dynamic: false,
            })),
        );
        expect(manifest.pages.map((page) => page.path)).not.toContain(
          "/feed.xml",
        );

        // Core judges it with its own version and the files it laid out.
        const judged = judgeRouteRecordRead(
          { kind: "text", text: first.record! },
          first.source,
          "astro",
        );
        expect(judged).toMatchObject({
          status: "ok",
          framework: "astro",
          generatorVersion: toolchain.astro,
          // "/404" is Astro's own default 404 page (origin "internal").
          pages: ["/", "/404", "/injected", "/plain", "/ssr"],
        });
        expect(node("/404")).toMatchObject({ kind: "page", editable: false });
        if (judged.status !== "ok") return;
        const read = readRouteManifest(first.record!, {
          framework: "astro",
          generatorVersion: toolchain.astro,
          inputDigest: judged.inputDigest,
          config: null,
          sourcePaths: new Set(first.source.map((file) => file.path)),
        });
        if (!read.ok) throw new Error(`${read.code}: ${read.reason}`);
        expect(pageAt(read.manifest, "/")).toMatchObject({
          kind: "page",
          node: { filePath: "src/pages/index.astro" },
        });
        for (const injected of ["/injected", "/404"]) {
          expect(pageAt(read.manifest, injected), injected).toMatchObject({
            kind: "not-editable",
          });
        }
        expect(pageAt(read.manifest, "/feed.xml")).toEqual({ kind: "none" });

        // Only the contents of a page changed: the same routes and pages, a
        // new digest, and the old record is stale for the new files.
        const second = await build(toolchain, "HOME-V2");
        const next = JSON.parse(second.record!) as AstroRouteManifest;
        expect(withoutDigest(next)).toEqual(withoutDigest(manifest));
        expect(next.inputDigest).not.toBe(manifest.inputDigest);
        expect(
          judgeRouteRecordRead(
            { kind: "text", text: first.record! },
            second.source,
            "astro",
          ),
        ).toMatchObject({ status: "refused", code: "ROUTE_MANIFEST_STALE" });

        // Only the Astro config changed (C2): the same pages, and the record
        // of the old config is not the new source's.
        const reconfigured = first.source.map((file) =>
          file.path === "astro.config.mjs"
            ? { ...file, content: `${file.content}\n// another config\n` }
            : file,
        );
        expect(
          judgeRouteRecordRead(
            { kind: "text", text: first.record! },
            reconfigured,
            "astro",
          ),
        ).toMatchObject({ status: "refused", code: "ROUTE_MANIFEST_STALE" });
      },
    );
  },
);
