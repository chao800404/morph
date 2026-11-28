// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";

import { wranglerDeployConfig } from "./sandbox-wrangler-theme-worker-deployer";
import { planThemeWorkerDeployment } from "./theme-worker-deployment-plan";

/**
 * The production Theme Worker's compatibility flags in the installed workerd.
 *
 * What the production planner and config writer emit for a build is started
 * as a Worker: workerd accepts `global_fetch_strictly_public` beside the
 * build's own flags and serves with it. (The planner refuses
 * `global_fetch_private_origin`, which workerd rejects beside it; that is
 * covered in theme-worker-deployment-plan.test.ts.) Local only: this proves
 * the flag parses and runs, not what Cloudflare's front door does with the
 * fetch.
 */

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function productionFlags(buildFlags: string[]): string[] {
  const planned = planThemeWorkerDeployment({
    target: "production",
    storefrontId: "sf_workerd_flags",
    manifest: {
      artifactEntry: "runtime/server/index.js",
      runtime: {
        kind: "cloudflare-worker",
        workerEntry: "runtime/server/index.js",
        clientAssetsDirectory: "runtime/client",
      },
      files: [
        {
          path: "runtime/server/index.js",
          contentType: "application/javascript",
          sizeBytes: 1,
          sha256: "0".repeat(64),
        },
        {
          path: "runtime/client/a.js",
          contentType: "application/javascript",
          sizeBytes: 1,
          sha256: "0".repeat(64),
        },
      ],
    } as never,
    workerConfig: {
      compatibility_date: "2025-09-02",
      compatibility_flags: buildFlags,
    },
  });
  if (!planned.success) throw new Error(planned.message);
  return wranglerDeployConfig(planned.plan).compatibility_flags as string[];
}

async function start(compatibilityFlags: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "theme-worker-flags-"));
  dirs.push(dir);
  const entrypoint = join(dir, "entry.js");
  writeFileSync(
    entrypoint,
    "export default { fetch() { return new Response('ok'); } };\n",
  );
  const worker = await unstable_startWorker({
    name: "theme-worker-flags-test",
    entrypoint,
    compatibilityDate: "2025-09-02",
    compatibilityFlags,
    dev: {
      server: { port: 0 },
      inspector: false,
      logLevel: "none",
      persist: join(dir, "state"),
    },
  });
  try {
    await worker.ready;
    const response = await worker.fetch("http://shop.example.com/");
    return await response.text();
  } finally {
    await worker.dispose();
  }
}

describe("production Theme Worker flags in workerd", () => {
  it("starts with the flags the production deploy config carries", async () => {
    const flags = productionFlags(["nodejs_compat"]);
    expect(flags).toEqual(["nodejs_compat", "global_fetch_strictly_public"]);

    await expect(start(flags)).resolves.toBe("ok");
  }, 120_000);
});
