// @vitest-environment node
import { describe, expect, it } from "vitest";
import { sandboxFileSink } from "../compiler/sandbox-file-sink.test-support";
import { THEME_BUILD_OUTPUT_LIMITS } from "../compiler/sandbox-vite-theme-build-runner.types";
import {
  StorageMeter,
  meteredBucket,
  meteredFile,
  type MeteredFile,
} from "../compiler/stored-artifact-object.test-support";
import { SandboxWranglerThemeWorkerDeployer } from "./sandbox-wrangler-theme-worker-deployer";
import type { ThemeWorkerDeploymentRequest } from "./theme-worker-deployer.types";

/**
 * Deploying the largest build there can be. The deployer already takes one
 * file at a time; what it must not do is hold the 25 MiB file as bytes, as
 * base64 and inside one SDK call all at once, in an isolate of 128 MB.
 */

const MIB = 1024 * 1024;
const LARGEST = THEME_BUILD_OUTPUT_LIMITS.maxFileBytes;
const SMALL_FILES = THEME_BUILD_OUTPUT_LIMITS.maxFiles - 2;
const PREFIX = "storefronts/sf_1/themes/th_1/builds/bld_1";

function largestDeployment(large: Partial<MeteredFile> = {}) {
  const meter = new StorageMeter();
  const stored = new Map<string, MeteredFile>();
  const assets: Array<ThemeWorkerDeploymentRequest["plan"]["assets"][number]> = [];
  for (let index = 0; index < SMALL_FILES; index += 1) {
    stored.set(`${PREFIX}/runtime/client/a/${index}.bin`, meteredFile(index, 512));
    assets.push({
      servedPath: `/a/${index}.bin`,
      artifactPath: `runtime/client/a/${index}.bin`,
      contentType: "application/octet-stream",
    });
  }
  stored.set(
    `${PREFIX}/runtime/client/big scene.glb`,
    meteredFile(9, LARGEST, large),
  );
  assets.push({
    // A space in a name: the path reaches a shell when parts are joined.
    servedPath: "/big scene.glb",
    artifactPath: "runtime/client/big scene.glb",
    contentType: "model/gltf-binary",
  });
  stored.set(`${PREFIX}/runtime/server/index.js`, meteredFile(1, 2048));
  const request: ThemeWorkerDeploymentRequest = {
    storefrontId: "sf_1",
    releaseId: "rel_1",
    themeBuildId: "bld_1",
    artifactPrefix: PREFIX,
    plan: {
      scriptName: "morph-theme-sf-1",
      mainModule: "index.js",
      compatibilityDate: "2025-09-02",
      compatibilityFlags: ["nodejs_compat"],
      modules: [
        {
          modulePath: "index.js",
          artifactPath: "runtime/server/index.js",
          contentType: "application/javascript",
        },
      ],
      assets,
    },
  };
  const { bucket, calls } = meteredBucket(meter, stored);
  const sink = sandboxFileSink(meter);
  const made = { mkdir: 0 };
  const session = {
    mkdir: async () => {
      made.mkdir += 1;
    },
    readFile: async () => "",
    writeFile: sink.writeFile,
    exec: async (command: string) => {
      const result = await sink.exec(command);
      if (command.includes(" secret list ")) {
        return { ...result, stdout: "[]" };
      }
      return command.includes("wrangler")
        ? { ...result, stdout: "Current Version ID: 1a2b3c4d-5e6f" }
        : result;
    },
    destroy: async () => {},
  };
  const deployer = new SandboxWranglerThemeWorkerDeployer({
    sandboxProvider: { getSandbox: async () => session as never },
    r2Bucket: bucket,
    credentials: { apiToken: "cf_token_0123456789abcdef", accountId: "acct_0123456789abcdef" },
  });
  return { meter, stored, sink, deployer, request, calls, made };
}

describe("deploying the largest build", () => {
  it("holds about one part of one file between storage and the container", async () => {
    const { meter, stored, sink, deployer, request, calls, made } =
      largestDeployment();

    const result = await deployer.deploy(request);
    expect(result).toMatchObject({ success: true });

    // The requests this one invocation made. A Worker invocation makes at
    // most 10,000 by default; 5000 files are 5000 fetches from storage, so
    // the container cannot be called once per file as well.
    const toStorage = calls.head.length + calls.get.length + calls.list.length;
    const toContainer = sink.state.writes + sink.state.execs + made.mkdir;
    expect(toStorage).toBe(5000);
    expect(toContainer).toBeLessThanOrEqual(250);
    expect(toStorage + toContainer).toBeLessThanOrEqual(6000);

    for (const asset of request.plan.assets) {
      const source = stored.get(`${PREFIX}/${asset.artifactPath}`)!;
      expect(
        sink.files.get(`/workspace/deploy/client${asset.servedPath}`),
        asset.servedPath,
      ).toEqual({ size: source.size, sha256: source.sha256 });
    }
    expect(sink.files.get("/workspace/deploy/server/index.js")).toEqual({
      size: 2048,
      sha256: stored.get(`${PREFIX}/runtime/server/index.js`)!.sha256,
    });
    expect(sink.parts.size).toBe(0);

    expect(meter.readWhole).toEqual([]);
    expect(meter.maxInFlight).toBeLessThanOrEqual(3 * MIB + 64 * 1024);
    expect(sink.state.maxWriteChars).toBeLessThanOrEqual(4 * MIB + 16);
  }, 60_000);

  it("does not deploy when the container did not join a file into what storage recorded", async () => {
    const { sink, deployer, request } = largestDeployment({
      recordedSha256: "34".repeat(32),
    });
    const result = await deployer.deploy(request);
    expect(result).toMatchObject({ success: false, reason: "DEPLOY_ERROR" });
    expect(sink.commands.some((command) => command.includes("wrangler"))).toBe(
      false,
    );
  }, 60_000);
});
