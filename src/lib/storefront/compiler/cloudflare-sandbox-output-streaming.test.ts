// @vitest-environment node
// Node, not jsdom: jsdom's TextEncoder makes a Uint8Array of another realm,
// which the runner's byte reader (`instanceof Uint8Array`) does not take.
import { createHash } from "node:crypto";
import {
  countedSandbox,
  sandboxPackAware,
} from "./sandbox-file-sink.test-support";
import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ env: {} }));

import type {
  StorefrontThemeBuildDTO,
  StorefrontThemeBuildInput,
} from "@/lib/storefront/dto/storefront-theme-build.dto";
import { NATIVE_PROOF_VERSION } from "../theme-framework/native-start-proof";
import { nativeStartProofRecordsForTest } from "../theme-framework/native-start-proof.test-support";
import {
  CloudflareSandboxViteThemeBuildRunner,
  type CloudflareSandboxSession,
} from "./cloudflare-sandbox-vite-theme-build-runner";
import { FakeThemeBuildArtifactStore } from "./fake-theme-build-artifact-store";
import {
  START_TOOLCHAIN,
  answerToolchainCommand,
} from "./sandbox-toolchain.test-support";
import { THEME_BUILD_OUTPUT_LIMITS } from "./sandbox-vite-theme-build-runner.types";
import { TAILWIND_VERSION } from "./tailwind-builtin-stylesheets";
import { NATIVE_START_COMPILER_ID } from "./theme-build-materializer";
import { sandboxListingAnswerForTest } from "./theme-build-outputs.test-support";
import type {
  ThemeBuildRunnerInput,
  ThemeBuildRunnerResult,
} from "./theme-build-runner.types";
import {
  withThemeManagedStartBuildIdentity,
  withThemeStartBuildIdentity,
} from "./theme-morph-sdk";
import { THEME_START_TOOLCHAIN } from "./theme-start-toolchain";

/**
 * The Sandbox runner never holds a build's outputs: it lists them in the
 * container (size and sha256 taken there), holds the limits from the listing,
 * and hands back files that are read one at a time when they are stored. The
 * container stays until the result is released.
 *
 * Measured here against a stand-in container that counts what Core has read
 * from it: nothing of the artifact during `run`, and, while the artifact is
 * stored, never more than the largest file at once.
 */
const LARGEST = 512 * 1024;
const FILES = 5000;

const bytesOf = (index: number, size: number) => {
  const bytes = new Uint8Array(size);
  bytes.fill(index % 251);
  new DataView(bytes.buffer).setUint32(0, index);
  return bytes;
};
const sizeOf = (index: number) =>
  index === 4000 ? LARGEST : 256 + (index % 64);

const storeBuild = {
  id: "build-1",
  storefrontId: "store-1",
  themeId: "theme-1",
  sourceRevisionId: "rev-1",
  status: "building",
  inputHash: "hash-1",
  compilerId: "tailwind-v4-build",
  compilerVersion: "4.1.17",
  artifactPrefix: null,
  startedAt: "2026-12-15T00:00:00.000Z",
  createdAt: "2026-12-15T00:00:00.000Z",
} as StorefrontThemeBuildDTO;

const storeInput: StorefrontThemeBuildInput = {
  buildId: "build-1",
  storefrontId: "store-1",
  themeId: "theme-1",
  sourceRevisionId: "rev-1",
  revisionNumber: 1,
  files: [
    { path: "src/index.tsx", content: "export default 1;", isEntry: true },
  ],
  entry: "src/index.tsx",
  inputHash: "hash-1",
  compilerId: "tailwind-v4-build",
  compilerVersion: "4.1.17",
};

const platformInput = (): ThemeBuildRunnerInput =>
  ({
    buildId: "sandbox-stream",
    storefrontId: "storefront-1",
    themeId: "theme-1",
    sourceRevisionId: "rev-1",
    revisionNumber: 1,
    entry: "src/pages/index.tsx",
    inputHash: "a".repeat(64),
    compilerId: "tailwind-v4-build",
    compilerVersion: withThemeManagedStartBuildIdentity(TAILWIND_VERSION),
    toolchainId: START_TOOLCHAIN.id,
    files: [
      { path: "src/styles/global.css", content: '@import "tailwindcss";' },
      {
        path: "src/pages/index.tsx",
        content: "export default () => <h1>Home</h1>;",
        isEntry: true,
      },
    ],
  }) as unknown as ThemeBuildRunnerInput;

/** What Core read from the stand-in container, and when. */
type Reads = {
  /** Every path read, in order. */
  paths: string[];
  /** Bytes handed to Core, in all. */
  bytes: number;
  /** The largest single read. */
  largest: number;
};

/**
 * A container holding `dist` (a platform build's output): it answers the
 * listing command with the files' real sizes and hashes, and `readFile`
 * with their bytes.
 */
function platformContainer(
  dist: ReadonlyMap<string, Uint8Array>,
  options: {
    /** The listing the container answers with, instead of the true one. */
    listing?: string;
    /** The bytes `readFile` hands back for a path, instead of the file's. */
    tamper?: (path: string, bytes: Uint8Array) => Uint8Array;
    /** The listing command throws. */
    listingThrows?: boolean;
  } = {},
) {
  const reads: Reads = { paths: [], bytes: 0, largest: 0 };
  const destroy = vi.fn(async () => {});
  const session: CloudflareSandboxSession = {
    writeFile: vi.fn(async () => {}),
    mkdir: vi.fn(async () => {}),
    readFile: vi.fn(async (path: string) => {
      const file = dist.get(path) ?? new Uint8Array();
      const bytes = options.tamper?.(path, file) ?? file;
      reads.paths.push(path);
      reads.bytes += bytes.byteLength;
      reads.largest = Math.max(reads.largest, bytes.byteLength);
      return { content: bytes };
    }) as never,
    exec: vi.fn(async (command: string) => {
      const toolchain = answerToolchainCommand(command);
      if (toolchain) return toolchain;
      if (command.startsWith("find /workspace/dist")) {
        if (options.listingThrows) throw new Error("the container went away");
        return {
          exitCode: 0,
          success: true,
          stdout: options.listing ?? sandboxListingAnswerForTest(dist),
          stderr: "",
        };
      }
      return { exitCode: 0, success: true, stdout: "", stderr: "" };
    }) as never,
    destroy,
  };
  // Counted above the packs: what a container would be asked. The stand-in
  // below still records one read and one write per file.
  const counted = countedSandbox(sandboxPackAware(session, { text: true }));
  const runner = new CloudflareSandboxViteThemeBuildRunner({
    sandboxProvider: { getSandbox: async () => counted.session },
  });
  const distReads = () =>
    reads.paths.filter((path) => path.startsWith("/workspace/dist/"));
  return { runner, session, reads, destroy, distReads, calls: counted };
}

function manyFiles(): Map<string, Uint8Array> {
  const dist = new Map<string, Uint8Array>();
  dist.set(
    "/workspace/dist/index.html",
    new TextEncoder().encode("<!DOCTYPE html><html><body></body></html>"),
  );
  for (let index = 1; index < FILES; index += 1) {
    dist.set(
      `/workspace/dist/assets/file-${index}.bin`,
      bytesOf(index, sizeOf(index)),
    );
  }
  return dist;
}

const unread = (size: number, path: string) =>
  `${size} ${"a".repeat(64)} ${path}`;

const succeeded = (result: ThemeBuildRunnerResult) => {
  if (!result.success) {
    throw new Error(`${result.diagnosticsJson?.stage}: ${result.errorMessage}`);
  }
  return result;
};

describe("the Sandbox runner's platform build output", () => {
  it("runs a 5000-file build reading none of it, then stores it one file at a time", async () => {
    const dist = manyFiles();
    const total = [...dist.values()].reduce(
      (sum, bytes) => sum + bytes.byteLength,
      0,
    );
    const container = platformContainer(dist);

    const result = succeeded(await container.runner.run(platformInput()));

    // The run described every file and read none.
    expect(result.artifacts).toHaveLength(FILES);
    expect(result.manifestJson.bundleFiles).toHaveLength(FILES);
    expect(container.distReads()).toEqual([]);
    expect(
      result.artifacts.reduce((sum, artifact) => sum + artifact.size, 0),
    ).toBe(total);
    // The container is still there for the files to be read from.
    expect(container.destroy).not.toHaveBeenCalled();
    expect(typeof result.release).toBe("function");

    const store = new FakeThemeBuildArtifactStore();
    const { manifest } = await store.persistBuildArtifacts({
      build: storeBuild,
      buildInput: storeInput,
      artifacts: result.artifacts,
      runnerManifest: result.manifestJson,
    });

    expect(manifest.filesCount).toBe(FILES);
    expect(manifest.totalSizeBytes).toBe(total);
    expect(container.distReads()).toHaveLength(FILES);
    expect(container.reads.largest).toBe(LARGEST);
    // Peak bytes held: the largest file, not the build.
    expect(total).toBeGreaterThan(3 * LARGEST);
    expect(store.maxHeldBytes).toBe(LARGEST);

    await result.release?.();
    await result.release?.();
    expect(container.destroy).toHaveBeenCalledTimes(1);
  });

  it("asks the container a few hundred times for 5000 binary files in and 5000 files out, not ten thousand", async () => {
    // Every call to the container is a request of the invocation, which may
    // make 10,000 in all; 5000 fetches of the binary files and 5000 puts of
    // the outputs are already that many, so the container's share must be
    // small. (design: one build invocation, see sandbox-packed-reader.ts.)
    const dist = manyFiles();
    const container = platformContainer(dist);
    const images = Array.from({ length: 5000 }, (_, index) => {
      const bytes = bytesOf(index, 300);
      return {
        bytes,
        digest: createHash("sha256").update(bytes).digest("hex"),
      };
    });
    const byDigest = new Map(images.map((image) => [image.digest, image.bytes]));
    let loads = 0;

    const result = succeeded(
      await container.runner.run({
        ...platformInput(),
        binaryFiles: images.map((image, index) => ({
          path: `public/images/d-${index % 400}/i-${index}.png`,
          digest: image.digest,
          sizeBytes: image.bytes.byteLength,
          mimeType: "image/png",
        })),
        readBinaryFile: async (digest) => {
          loads += 1;
          return byDigest.get(digest)!;
        },
      }),
    );
    const duringRun = container.calls.total();
    expect(loads).toBe(5000);
    expect(duringRun).toBeLessThan(400);

    const store = new FakeThemeBuildArtifactStore();
    const { manifest } = await store.persistBuildArtifacts({
      build: storeBuild,
      buildInput: storeInput,
      artifacts: result.artifacts,
      runnerManifest: result.manifestJson,
    });
    expect(manifest.filesCount).toBe(FILES);
    // Each file was still read, and held to the listing, exactly once.
    expect(container.distReads()).toHaveLength(FILES);
    expect(container.calls.total() - duringRun).toBeLessThan(200);
    await result.release?.();
  });

  it("defaults to 5000 files, 300 MB in all and 25 MiB a file", () => {
    expect(THEME_BUILD_OUTPUT_LIMITS).toEqual({
      maxFiles: 5000,
      maxTotalBytes: 300 * 1024 * 1024,
      maxFileBytes: 25 * 1024 * 1024,
    });
  });

  it.each([
    [
      "too many files",
      Array.from({ length: 5001 }, (_, index) =>
        unread(10, `/workspace/dist/f-${index}.bin`),
      ).join("\n"),
      "LIMIT_EXCEEDED: Theme dist output file count (5001) exceeds limit of 5000",
    ],
    [
      "one file over 25 MiB",
      [
        unread(10, "/workspace/dist/index.html"),
        unread(25 * 1024 * 1024 + 1, "/workspace/dist/assets/model.glb"),
      ].join("\n"),
      `LIMIT_EXCEEDED: Theme dist output file assets/model.glb (${25 * 1024 * 1024 + 1} bytes) exceeds limit of ${25 * 1024 * 1024} bytes for one file`,
    ],
    [
      "over 300 MB in all",
      Array.from({ length: 13 }, (_, index) =>
        unread(24 * 1024 * 1024, `/workspace/dist/f-${index}.bin`),
      ).join("\n"),
      `LIMIT_EXCEEDED: Theme dist output (${13 * 24 * 1024 * 1024} bytes) exceeds limit of ${300 * 1024 * 1024} bytes`,
    ],
  ])(
    "refuses %s from the listing, reading nothing, and lets the container go",
    async (_name, listing, message) => {
      const container = platformContainer(new Map(), { listing });
      const result = await container.runner.run(platformInput());
      expect(result).toMatchObject({
        success: false,
        errorMessage: message,
        diagnosticsJson: { stage: "output-limits" },
      });
      expect(container.distReads()).toEqual([]);
      expect("release" in result).toBe(false);
      expect(container.destroy).toHaveBeenCalledTimes(1);
    },
  );

  it("accepts a build at the limits exactly", async () => {
    const listing = [
      unread(10, "/workspace/dist/index.html"),
      unread(25 * 1024 * 1024, "/workspace/dist/assets/model.glb"),
    ].join("\n");
    const container = platformContainer(new Map(), { listing });
    const result = succeeded(await container.runner.run(platformInput()));
    expect(result.artifacts.map((artifact) => artifact.size)).toEqual([
      10,
      25 * 1024 * 1024,
    ]);
    await result.release?.();
    expect(container.destroy).toHaveBeenCalledTimes(1);
  });

  it("refuses to store a file that changed between the listing and the read", async () => {
    const dist = new Map<string, Uint8Array>([
      ["/workspace/dist/index.html", new TextEncoder().encode("<html>")],
      ["/workspace/dist/assets/a.bin", bytesOf(1, 300)],
      ["/workspace/dist/assets/b.bin", bytesOf(2, 300)],
    ]);
    const container = platformContainer(dist, {
      // Same length, other bytes: only the hash can tell.
      tamper: (path, bytes) =>
        path.endsWith("/b.bin") ? bytesOf(9, bytes.byteLength) : bytes,
    });
    const result = succeeded(await container.runner.run(platformInput()));

    const store = new FakeThemeBuildArtifactStore();
    await expect(
      store.persistBuildArtifacts({
        build: storeBuild,
        buildInput: storeInput,
        artifacts: result.artifacts,
        runnerManifest: result.manifestJson,
      }),
    ).rejects.toThrow(/ARTIFACT_HASH_MISMATCH: Artifact "assets\/b\.bin"/);
    const keys = [...store.storedObjects.keys()];
    expect(keys.some((key) => key.endsWith("assets/b.bin"))).toBe(false);
    expect(keys.some((key) => key.endsWith("manifest.json"))).toBe(false);

    await result.release?.();
    expect(container.destroy).toHaveBeenCalledTimes(1);
  });

  it("refuses a file that grew after the listing", async () => {
    const dist = new Map<string, Uint8Array>([
      ["/workspace/dist/index.html", new TextEncoder().encode("<html>")],
    ]);
    const container = platformContainer(dist, {
      tamper: (_path, bytes) => new Uint8Array(bytes.byteLength + 1),
    });
    const result = succeeded(await container.runner.run(platformInput()));
    await expect(result.artifacts[0]!.read()).resolves.toHaveLength(7);
    const store = new FakeThemeBuildArtifactStore();
    await expect(
      store.persistBuildArtifacts({
        build: storeBuild,
        buildInput: storeInput,
        artifacts: result.artifacts,
      }),
    ).rejects.toThrow(/ARTIFACT_SIZE_MISMATCH/);
    expect(store.storedObjects.size).toBe(0);
    await result.release?.();
  });

  it("refuses a listing it cannot read whole, and lets the container go", async () => {
    const container = platformContainer(new Map(), {
      listing: `${unread(10, "/workspace/dist/index.html")}\nsha256sum: /workspace/dist/a.js: Permission denied`,
    });
    const result = await container.runner.run(platformInput());
    expect(result).toMatchObject({
      success: false,
      errorMessage: expect.stringMatching(/^DIST_SCAN_FAILED: /),
      diagnosticsJson: { stage: "output-collection" },
    });
    expect(container.distReads()).toEqual([]);
    expect(container.destroy).toHaveBeenCalledTimes(1);
  });

  it("lets the container go when listing the outputs throws", async () => {
    const container = platformContainer(new Map(), { listingThrows: true });
    const result = await container.runner.run(platformInput());
    expect(result).toMatchObject({
      success: false,
      diagnosticsJson: { stage: "sandbox-runtime" },
    });
    expect("release" in result).toBe(false);
    expect(container.destroy).toHaveBeenCalledTimes(1);
  });
});

/** What the Cloudflare plugin leaves after a native build, by workspace path. */
const BUILT: Record<string, string> = {
  ".wrangler/deploy/config.json": JSON.stringify({
    configPath: "../../dist/server/wrangler.json",
  }),
  "dist/server/wrangler.json": JSON.stringify({
    name: "native",
    main: "index.js",
    compatibility_date: "2025-09-02",
    assets: { directory: "../client" },
  }),
  "dist/server/index.js":
    "export default { fetch() { return new Response('ok'); } };",
  "dist/client/assets/app.css": "body{}",
};

const nativeInput = (): ThemeBuildRunnerInput =>
  ({
    buildId: "native-stream",
    storefrontId: "store",
    themeId: "theme",
    sourceRevisionId: "source",
    revisionNumber: 1,
    entry: "src/index.tsx",
    inputHash: "c".repeat(64),
    compilerId: NATIVE_START_COMPILER_ID,
    compilerVersion: `${withThemeStartBuildIdentity(
      THEME_START_TOOLCHAIN.reactStart,
    )}.${NATIVE_PROOF_VERSION}`,
    toolchainId: START_TOOLCHAIN.id,
    buildMode: "native",
    files: [
      { path: "src/index.tsx", content: "export default () => null;\n" },
      {
        path: "vite.config.ts",
        content: `import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
export default defineConfig({ plugins: [cloudflare({ viteEnvironment: { name: "ssr" } })] });
`,
      },
      {
        path: "wrangler.jsonc",
        content: `{ "name": "native", "compatibility_date": "2025-09-02", "main": "@tanstack/react-start/server-entry" }`,
      },
    ],
  }) as ThemeBuildRunnerInput;

/**
 * A container that builds a native Start project: the build leaves `BUILT`,
 * Morph's proof records, and `extra` (more files of the browser output).
 */
function nativeContainer(
  extra: ReadonlyMap<string, Uint8Array> = new Map(),
  options: {
    listedSize?: (path: string, size: number) => number;
    tamper?: (path: string, bytes: Uint8Array) => Uint8Array;
    buildThrows?: boolean;
    limits?: { maxSourceFiles?: number; maxOutputFiles?: number };
  } = {},
) {
  const files = new Map<string, Uint8Array>();
  const reads: Reads = { paths: [], bytes: 0, largest: 0 };
  const destroy = vi.fn(async () => {});
  const encode = (text: string) => new TextEncoder().encode(text);
  const session: CloudflareSandboxSession = {
    writeFile: vi.fn(async (path: string, content: string) => {
      files.set(path, encode(content));
    }),
    mkdir: vi.fn(async () => {}),
    readFile: vi.fn(async (path: string) => {
      const file = files.get(path) ?? new Uint8Array();
      const bytes = options.tamper?.(path, file) ?? file;
      reads.paths.push(path);
      reads.bytes += bytes.byteLength;
      reads.largest = Math.max(reads.largest, bytes.byteLength);
      return { content: bytes };
    }) as never,
    exec: vi.fn(async (command: string) => {
      const toolchain = answerToolchainCommand(command);
      if (toolchain) return toolchain;
      if (command.includes("vite") && command.includes(" build")) {
        if (options.buildThrows) throw new Error("the container went away");
        for (const [path, content] of Object.entries(BUILT)) {
          files.set(`/workspace/${path}`, encode(content));
        }
        for (const [path, content] of Object.entries(
          nativeStartProofRecordsForTest(
            new TextDecoder().decode(
              files.get("/workspace/.morph/vite.config.ts") ?? new Uint8Array(),
            ),
            BUILT,
          ),
        )) {
          files.set(`/workspace/${path}`, encode(content));
        }
        for (const [path, content] of extra) {
          files.set(`/workspace/${path}`, content);
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (command.startsWith("find /workspace")) {
        return {
          exitCode: 0,
          stdout: sandboxListingAnswerForTest(files, {
            size: options.listedSize,
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }) as never,
    destroy,
  };
  const counted = countedSandbox(sandboxPackAware(session, { text: true }));
  const runner = new CloudflareSandboxViteThemeBuildRunner({
    sandboxProvider: { getSandbox: async () => counted.session },
    ...options.limits,
  });
  return { runner, files, reads, destroy, calls: counted };
}

describe("the Sandbox runner's native build output", () => {
  it("runs a 5000-file build reading only what its checks scan, then stores it one file at a time", async () => {
    // With the Worker, its config and the stylesheet: 5000 files exactly.
    const assets = new Map<string, Uint8Array>();
    for (let index = 0; index < FILES - 3; index += 1) {
      assets.set(
        `dist/client/assets/file-${index}.bin`,
        bytesOf(index, sizeOf(index)),
      );
    }
    const assetBytes = [...assets.values()].reduce(
      (sum, bytes) => sum + bytes.byteLength,
      0,
    );
    const container = nativeContainer(assets);

    const result = succeeded(await container.runner.run(nativeInput()));

    // Every asset is in the artifact, and none was read to put it there: the
    // run read the configs, Morph's records and the scripts it proves.
    expect(result.artifacts).toHaveLength(FILES);
    expect(
      container.reads.paths.filter((path) => path.endsWith(".bin")),
    ).toEqual([]);
    expect(container.reads.bytes).toBeLessThan(64 * 1024);
    expect(container.destroy).not.toHaveBeenCalled();

    const readDuringRun = container.reads.bytes;
    const store = new FakeThemeBuildArtifactStore();
    const { manifest } = await store.persistBuildArtifacts({
      build: storeBuild,
      buildInput: storeInput,
      artifacts: result.artifacts,
      runnerManifest: result.manifestJson,
    });

    expect(manifest.filesCount).toBe(result.artifacts.length);
    // A few hundred calls to the container in all, not one per file.
    expect(container.calls.total()).toBeLessThan(600);
    expect(container.reads.bytes - readDuringRun).toBeGreaterThanOrEqual(
      assetBytes,
    );
    expect(assetBytes).toBeGreaterThan(3 * LARGEST);
    expect(store.maxHeldBytes).toBe(LARGEST);
    expect(container.reads.largest).toBe(LARGEST);

    await result.release?.();
    await result.release?.();
    expect(container.destroy).toHaveBeenCalledTimes(1);
  });

  it("refuses a workspace file over 25 MiB from the listing, reading nothing", async () => {
    const container = nativeContainer(
      new Map([["dist/client/assets/model.glb", new Uint8Array(8)]]),
      {
        listedSize: (path, size) =>
          path.endsWith("model.glb") ? 25 * 1024 * 1024 + 1 : size,
      },
    );
    const result = await container.runner.run(nativeInput());
    expect(result).toMatchObject({
      success: false,
      errorMessage: expect.stringMatching(
        /^LIMIT_EXCEEDED: The native build left dist\/client\/assets\/model\.glb \(26214401 bytes\)/,
      ),
      diagnosticsJson: { stage: "output-limits" },
    });
    expect(container.reads.paths).toEqual([]);
    expect(container.destroy).toHaveBeenCalledTimes(1);
  });

  it("refuses a workspace over its file budget from the listing, reading nothing", async () => {
    const assets = new Map<string, Uint8Array>();
    for (let index = 0; index < 60; index += 1) {
      assets.set(`dist/client/assets/file-${index}.bin`, new Uint8Array(4));
    }
    const container = nativeContainer(assets, {
      limits: { maxSourceFiles: 10, maxOutputFiles: 20 },
    });
    const result = await container.runner.run(nativeInput());
    expect(result).toMatchObject({
      success: false,
      errorMessage: expect.stringMatching(
        /^LIMIT_EXCEEDED: The native build left \d+ files \(\d+ bytes\) in the workspace\.$/,
      ),
      diagnosticsJson: { stage: "output-limits" },
    });
    expect(container.reads.paths).toEqual([]);
    expect(container.destroy).toHaveBeenCalledTimes(1);
  });

  it("holds the artifact to the output limits by the listing's sizes", async () => {
    const assets = new Map<string, Uint8Array>();
    for (let index = 0; index < 30; index += 1) {
      assets.set(`dist/client/assets/file-${index}.bin`, new Uint8Array(4));
    }
    const container = nativeContainer(assets, {
      limits: { maxOutputFiles: 20 },
    });
    const result = await container.runner.run(nativeInput());
    expect(result).toMatchObject({
      success: false,
      errorMessage: expect.stringMatching(
        /^LIMIT_EXCEEDED: Theme dist output file count \(\d+\) exceeds limit of 20$/,
      ),
      diagnosticsJson: { stage: "output-limits" },
    });
    // No asset was read to count it.
    expect(
      container.reads.paths.filter((path) => path.endsWith(".bin")),
    ).toEqual([]);
    expect(container.destroy).toHaveBeenCalledTimes(1);
  });

  it("refuses a script that changed between the listing and the check that reads it", async () => {
    const container = nativeContainer(new Map(), {
      tamper: (path, bytes) =>
        path === "/workspace/dist/server/index.js"
          ? new TextEncoder().encode(
              "export default { fetch() { return new Response('no'); } };",
            )
          : bytes,
    });
    const result = await container.runner.run(nativeInput());
    expect(result).toMatchObject({
      success: false,
      errorMessage: expect.stringMatching(
        /^ARTIFACT_HASH_MISMATCH: Artifact "dist\/server\/index\.js"/,
      ),
      diagnosticsJson: { stage: "output-collection" },
    });
    expect(container.destroy).toHaveBeenCalledTimes(1);
  });

  it("refuses to store an asset that changed after the build was checked", async () => {
    let checked = false;
    const container = nativeContainer(
      new Map([["dist/client/assets/photo.bin", bytesOf(1, 400)]]),
      {
        tamper: (path, bytes) =>
          checked && path.endsWith("photo.bin")
            ? bytesOf(2, bytes.byteLength)
            : bytes,
      },
    );
    const result = succeeded(await container.runner.run(nativeInput()));
    checked = true;
    const store = new FakeThemeBuildArtifactStore();
    await expect(
      store.persistBuildArtifacts({
        build: storeBuild,
        buildInput: storeInput,
        artifacts: result.artifacts,
        runnerManifest: result.manifestJson,
      }),
    ).rejects.toThrow(/ARTIFACT_HASH_MISMATCH/);
    expect(
      [...store.storedObjects.keys()].some((key) =>
        key.endsWith("manifest.json"),
      ),
    ).toBe(false);
    await result.release?.();
    expect(container.destroy).toHaveBeenCalledTimes(1);
  });

  it("lets the container go when the build throws", async () => {
    const container = nativeContainer(new Map(), { buildThrows: true });
    const result = await container.runner.run(nativeInput());
    expect(result.success).toBe(false);
    expect("release" in result).toBe(false);
    expect(container.destroy).toHaveBeenCalledTimes(1);
  });
});
