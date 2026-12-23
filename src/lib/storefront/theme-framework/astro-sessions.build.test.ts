// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import { heldThemeBuildOutputFiles } from "../compiler/theme-build-artifact-file.test-support";
import { wranglerDeployConfig } from "../service/sandbox-wrangler-theme-worker-deployer";
import { planThemeWorkerDeployment } from "../service/theme-worker-deployment-plan";
import { previewLocalBindingsWranglerConfig } from "../site-bindings/site-binding-preview";
import type { SiteBindingDeclaration } from "../site-bindings/site-binding-types";
import { collectNativeAstroArtifact } from "./astro-native-build";
import {
  ASTRO_75_TOOLCHAIN_NODE_MODULES,
  ASTRO_TOOLCHAIN_NODE_MODULES,
  astro75ToolchainInstalled,
  astroToolchainInstalled,
  runAstroPrerenderBuild,
  text,
} from "./astro-native-prerender.test-support";

/**
 * Astro sessions as an author writes them, with the adapter's own store:
 * built by the real toolchains, declared as the site's KV, and run with a
 * local stand-in for it. With middleware that reads the session, which has
 * broken it upstream (withastro/astro 17927).
 */
const TOOLCHAINS = [
  ["7.4", ASTRO_TOOLCHAIN_NODE_MODULES, astroToolchainInstalled, "SESSION"],
  ["7.4", ASTRO_TOOLCHAIN_NODE_MODULES, astroToolchainInstalled, "VISITORS"],
  [
    "7.5",
    ASTRO_75_TOOLCHAIN_NODE_MODULES,
    astro75ToolchainInstalled,
    "SESSION",
  ],
  [
    "7.5",
    ASTRO_75_TOOLCHAIN_NODE_MODULES,
    astro75ToolchainInstalled,
    "VISITORS",
  ],
] as const;

const files = (binding: string) => [
  {
    path: "package.json",
    content: '{ "name": "sessions", "type": "module", "private": true }',
  },
  {
    path: "astro.config.mjs",
    content: `import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
export default defineConfig({
  output: "server",
  adapter: cloudflare({
    imageService: "passthrough",${
      binding === "SESSION"
        ? ""
        : `
    sessionKVBindingName: ${JSON.stringify(binding)},`
    }
  }),
});
`,
  },
  {
    path: "src/middleware.ts",
    content: `import { defineMiddleware } from "astro:middleware";
export const onRequest = defineMiddleware(async (context, next) => {
  context.locals.before = (await context.session?.get("step")) ?? "none";
  return next();
});
`,
  },
  {
    path: "src/pages/index.astro",
    content: `---
const step = Astro.url.searchParams.get("step");
if (step) await Astro.session?.set("step", step);
---
<html><body><p>before={Astro.locals.before} now={(await Astro.session?.get("step")) ?? "none"}</p></body></html>
`,
  },
];

describe.each(TOOLCHAINS)(
  "an Astro %s project that uses sessions",
  (_version, modules, installed, binding) => {
    it.skipIf(!installed)(
      `keeps each visitor's own in the site's KV (${binding})`,
      { timeout: 240_000 },
      async () => {
        const source = files(binding);
        const run = await runAstroPrerenderBuild({
          files: source,
          inspectorHook: true,
          toolchainModules: modules,
        });
        expect(run.exitCode, run.output).toBe(0);
        const artifact = await collectNativeAstroArtifact(
          run.outputs,
          run.nonce,
          source,
        );
        if (!("workerEntry" in artifact)) throw new Error("no Worker");
        const declaration = artifact.metadata
          ?.siteBindings as SiteBindingDeclaration;
        expect(declaration.bindings).toEqual([{ name: binding, type: "kv" }]);
        const held = await heldThemeBuildOutputFiles(artifact.files);
        const planned = planThemeWorkerDeployment({
          target: "build-preview",
          storefrontId: "store",
          manifest: {
            siteBindings: declaration,
            runtime: {
              workerEntry: artifact.workerEntry,
              clientAssetsDirectory: "runtime/client",
            },
            files: [...held.keys()].map((name) => ({
              path: name,
              size: 1,
              sha256: "0".repeat(64),
            })),
          },
          workerConfig: JSON.parse(
            text(held.get("runtime/server/wrangler.json"))!,
          ),
        } as unknown as Parameters<typeof planThemeWorkerDeployment>[0]);
        if (!planned.success) throw new Error(JSON.stringify(planned));

        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-"));
        let worker: Awaited<ReturnType<typeof unstable_startWorker>> | null =
          null;
        try {
          fs.mkdirSync(path.join(directory, "client"));
          for (const module of planned.plan.modules) {
            const target = path.join(directory, "server", module.modulePath);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, held.get(module.artifactPath)!);
          }
          const file = path.join(directory, "server/wrangler.json");
          fs.writeFileSync(
            file,
            JSON.stringify({
              ...wranglerDeployConfig(planned.plan),
              ...previewLocalBindingsWranglerConfig(declaration),
            }),
          );
          worker = await unstable_startWorker({
            config: file,
            dev: {
              server: { port: 0 },
              inspector: false,
              logLevel: "error",
              persist: false,
            },
          });
          await worker.ready;
          const url = await worker.url;
          const visitor = () => {
            let cookie = "";
            return async (name: string) => {
              const response = await fetch(new URL(name, url), {
                headers: cookie ? { cookie } : {},
              });
              cookie =
                response.headers.getSetCookie()[0]?.split(";")[0] ?? cookie;
              return response.text();
            };
          };
          const first = visitor();
          const second = visitor();
          expect(await first("/?step=address")).toContain(
            "before=none now=address",
          );
          expect(await second("/?step=payment")).toContain(
            "before=none now=payment",
          );
          expect(await first("/")).toContain("before=address now=address");
          expect(await second("/")).toContain("before=payment now=payment");
          expect(await visitor()("/")).toContain("before=none now=none");
        } finally {
          await worker?.dispose();
          fs.rmSync(directory, { recursive: true, force: true });
        }
      },
    );
  },
);
