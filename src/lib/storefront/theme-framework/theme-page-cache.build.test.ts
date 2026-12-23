// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import { heldThemeBuildOutputFiles } from "../compiler/theme-build-artifact-file.test-support";
import { wranglerDeployConfig } from "../service/sandbox-wrangler-theme-worker-deployer";
import {
  planThemeWorkerDeployment,
  type ThemeWorkerDeploymentPlan,
} from "../service/theme-worker-deployment-plan";
import {
  THEME_PAGE_CACHE_MODULE,
  themePageCacheModuleSource,
} from "../service/theme-worker-page-cache";
import { collectNativeAstroArtifact } from "./astro-native-build";
import { astroPrerenderRecordsFailure } from "./astro-native-prerender";
import {
  ASTRO_75_TOOLCHAIN_NODE_MODULES,
  ASTRO_TOOLCHAIN_NODE_MODULES,
  astro75ToolchainInstalled,
  astroToolchainInstalled,
  runAstroPrerenderBuild,
  text,
} from "./astro-native-prerender.test-support";

/**
 * Astro's own route caching on Cloudflare (`cacheCloudflare()`, `routeRules`,
 * `Astro.cache.set`), built by the real toolchains and run as the Worker a
 * production deployment gets, Morph's cache module in front.
 *
 * What it proves is what the Worker tells its cache about each page. The cache
 * itself is Cloudflare's, measured on the network
 * (service/theme-worker-page-cache.ts).
 */
const TOOLCHAINS = [
  ["7.4", ASTRO_TOOLCHAIN_NODE_MODULES, astroToolchainInstalled],
  ["7.5", ASTRO_75_TOOLCHAIN_NODE_MODULES, astro75ToolchainInstalled],
] as const;

const files = [
  {
    path: "package.json",
    content: '{ "name": "page-cache", "type": "module", "private": true }',
  },
  {
    path: "astro.config.mjs",
    content: `import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
import { cacheCloudflare } from "@astrojs/cloudflare/cache";
export default defineConfig({
  output: "server",
  session: false,
  adapter: cloudflare({ imageService: "passthrough" }),
  cache: { provider: cacheCloudflare() },
  routeRules: { "/ruled": { maxAge: 120, swr: 600 } },
});
`,
  },
  {
    path: "src/pages/index.astro",
    content: `---
Astro.cache.set({ maxAge: 60, swr: 300, tags: ["home"] });
---
<html><body><p>CACHED-HOME</p></body></html>
`,
  },
  {
    path: "src/pages/ruled.astro",
    content: "<html><body><p>RULED</p></body></html>\n",
  },
  {
    path: "src/pages/live.astro",
    content: "<html><body><p>LIVE</p></body></html>\n",
  },
];

function productionPlan(
  held: ReadonlyMap<string, Uint8Array | string>,
  workerEntry: string,
): ThemeWorkerDeploymentPlan {
  const planned = planThemeWorkerDeployment({
    target: "production",
    storefrontId: "store",
    manifest: {
      runtime: { workerEntry, clientAssetsDirectory: "runtime/client" },
      files: [...held.keys()].map((name) => ({
        path: name,
        size: 1,
        sha256: "0".repeat(64),
      })),
    },
    workerConfig: JSON.parse(text(held.get("runtime/server/wrangler.json"))!),
  } as unknown as Parameters<typeof planThemeWorkerDeployment>[0]);
  if (!planned.success) throw new Error(JSON.stringify(planned));
  return planned.plan;
}

describe.each(TOOLCHAINS)(
  "an Astro %s project that caches its pages on Cloudflare",
  (_version, modules, installed) => {
    it.skipIf(!installed)(
      "is deployed with its Worker's cache on, and tells it what each page allows",
      { timeout: 240_000 },
      async () => {
        const run = await runAstroPrerenderBuild({
          files,
          inspectorHook: true,
          toolchainModules: modules,
        });
        expect(run.exitCode, run.output).toBe(0);
        expect(
          await astroPrerenderRecordsFailure(run.outputs, run.nonce),
        ).toBeNull();
        const artifact = await collectNativeAstroArtifact(
          run.outputs,
          run.nonce,
          files,
        );
        const held = await heldThemeBuildOutputFiles(artifact.files);
        if (!("workerEntry" in artifact) || !artifact.workerEntry)
          throw new Error("no Worker");
        const plan = productionPlan(held, artifact.workerEntry);
        const config = wranglerDeployConfig(plan);
        expect(config.cache).toEqual({ enabled: true });
        expect(config.main).toBe(THEME_PAGE_CACHE_MODULE);

        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "page-cache-"));
        let worker: Awaited<ReturnType<typeof unstable_startWorker>> | null =
          null;
        try {
          fs.mkdirSync(path.join(directory, "client"));
          for (const module of plan.modules) {
            const target = path.join(directory, "server", module.modulePath);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, held.get(module.artifactPath)!);
          }
          fs.writeFileSync(
            path.join(directory, "server", THEME_PAGE_CACHE_MODULE),
            themePageCacheModuleSource(plan.mainModule),
          );
          const file = path.join(directory, "server/wrangler.json");
          fs.writeFileSync(file, JSON.stringify(config));
          worker = await unstable_startWorker({
            config: file,
            dev: {
              server: { port: 0 },
              inspector: false,
              logLevel: "error",
            },
          });
          await worker.ready;
          const url = await worker.url;
          const page = async (name: string) => {
            const response = await fetch(new URL(name, url));
            return {
              body: await response.text(),
              edge: response.headers.get("cloudflare-cdn-cache-control"),
              shared: response.headers.get("cache-control"),
              tags: response.headers.get("cache-tag"),
            };
          };
          const home = await page("/");
          expect(home.body).toContain("CACHED-HOME");
          expect(home.edge).toMatch(/max-age=60\b/);
          expect(home.edge).toMatch(/stale-while-revalidate=300\b/);
          expect(home.tags).toContain("home");
          const ruled = await page("/ruled");
          expect(ruled.body).toContain("RULED");
          expect(ruled.edge).toMatch(/max-age=120\b/);
          // Not marked by its author: nothing keeps it.
          const live = await page("/live");
          expect(live.body).toContain("LIVE");
          expect(`${live.edge} ${live.shared}`).toContain("no-store");
        } finally {
          await worker?.dispose();
          fs.rmSync(directory, { recursive: true, force: true });
        }
      },
    );
  },
);
