// @vitest-environment node
import { createHash } from "node:crypto";
import nodeFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  StorefrontThemeBuildDTO,
  StorefrontThemeBuildInput,
} from "@/lib/storefront/dto/storefront-theme-build.dto";
import { FakeThemeBuildArtifactStore } from "./fake-theme-build-artifact-store";
import { LocalViteThemeBuildRunner } from "./local-vite-theme-build-runner";
import { describeLocalFile, listLocalFiles } from "./local-workspace-listing";
import { START_TOOLCHAIN } from "./sandbox-toolchain.test-support";
import type {
  ThemeBuildRunnerInput,
  ThemeBuildRunnerResult,
} from "./theme-build-runner.types";

/**
 * The local runner never holds a build's outputs either: it lists them on
 * the disk (size and sha256 taken there, a bounded buffer at a time), holds
 * the limits from the listing, and hands back files read one at a time when
 * they are stored. The workspace stays until the result is released.
 */
const LARGEST = 512 * 1024;
const FILES = 5000;
const BUILD_BUDGET_MS = 180_000;

const bytesOf = (index: number, size: number) => {
  const bytes = new Uint8Array(size);
  bytes.fill(index % 251);
  new DataView(bytes.buffer).setUint32(0, index);
  return bytes;
};
const sizeOf = (index: number) =>
  index === 4000 ? LARGEST : 256 + (index % 64);
const digestOf = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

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

const temporary: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of temporary.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("a local workspace as a listing", () => {
  it("lists 5000 files without reading one whole, then gives each on demand", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "local-listing-"));
    temporary.push(root);
    await fs.mkdir(path.join(root, "assets"), { recursive: true });
    await fs.mkdir(path.join(root, "node_modules/pkg"), { recursive: true });
    await fs.writeFile(path.join(root, "node_modules/pkg/index.js"), "x");
    let total = 0;
    for (let index = 0; index < FILES; index += 1) {
      const bytes = bytesOf(index, sizeOf(index));
      total += bytes.byteLength;
      await fs.writeFile(path.join(root, `assets/file-${index}.bin`), bytes);
    }

    const readFile = vi.spyOn(fs, "readFile");
    const listed = await listLocalFiles(root, {
      skipDirectories: ["node_modules"],
    });
    // Hashed from the disk in bounded chunks: no file was read whole.
    expect(readFile).not.toHaveBeenCalled();
    expect(listed).toHaveLength(FILES);
    const largest = listed.find(
      (file) => file.path === "assets/file-4000.bin",
    )!;
    expect(largest.size).toBe(LARGEST);
    expect(largest.sha256).toBe(digestOf(bytesOf(4000, LARGEST)));

    const store = new FakeThemeBuildArtifactStore();
    const { manifest } = await store.persistBuildArtifacts({
      build: storeBuild,
      buildInput: storeInput,
      artifacts: listed.map((file) => ({
        ...file,
        mimeType: "application/octet-stream",
      })),
    });
    expect(manifest.filesCount).toBe(FILES);
    expect(manifest.totalSizeBytes).toBe(total);
    expect(readFile).toHaveBeenCalledTimes(FILES);
    expect(total).toBeGreaterThan(3 * LARGEST);
    expect(store.maxHeldBytes).toBe(LARGEST);
  });

  it("hashes a file a bounded buffer at a time", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "local-listing-"));
    temporary.push(root);
    const bytes = bytesOf(7, 3 * 1024 * 1024);
    await fs.writeFile(path.join(root, "big.bin"), bytes);
    const chunks: number[] = [];
    const createReadStream = nodeFs.createReadStream;
    vi.spyOn(nodeFs, "createReadStream").mockImplementation(((
      ...args: Parameters<typeof createReadStream>
    ) => {
      const stream = createReadStream(...args);
      stream.on("data", (chunk) => chunks.push(chunk.length));
      return stream;
    }) as typeof createReadStream);
    expect(await describeLocalFile(path.join(root, "big.bin"))).toEqual({
      size: bytes.byteLength,
      sha256: digestOf(bytes),
    });
    expect(chunks.length).toBeGreaterThan(1);
    expect(Math.max(...chunks)).toBeLessThanOrEqual(1024 * 1024);
  });

  it("leaves links out, as the container's listing does", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "local-listing-"));
    temporary.push(root);
    await fs.writeFile(path.join(root, "real.txt"), "real");
    await fs.symlink(path.join(root, "real.txt"), path.join(root, "link.txt"));
    expect((await listLocalFiles(root)).map((file) => file.path)).toEqual([
      "real.txt",
    ]);
  });

  it("refuses a file replaced after the listing", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "local-listing-"));
    temporary.push(root);
    await fs.writeFile(path.join(root, "a.bin"), bytesOf(1, 300));
    await fs.writeFile(path.join(root, "b.bin"), bytesOf(2, 300));
    const listed = await listLocalFiles(root);
    // Same length, other bytes.
    await fs.writeFile(path.join(root, "b.bin"), bytesOf(9, 300));
    const store = new FakeThemeBuildArtifactStore();
    await expect(
      store.persistBuildArtifacts({
        build: storeBuild,
        buildInput: storeInput,
        artifacts: listed.map((file) => ({
          ...file,
          mimeType: "application/octet-stream",
        })),
      }),
    ).rejects.toThrow(/ARTIFACT_HASH_MISMATCH: Artifact "b\.bin"/);
    const keys = [...store.storedObjects.keys()];
    expect(keys.some((key) => key.endsWith("b.bin"))).toBe(false);
    expect(keys.some((key) => key.endsWith("manifest.json"))).toBe(false);
  });
});

const WORK_DIR = ".morph-builds/output-streaming-test";

const buildInput = (
  runner: LocalViteThemeBuildRunner,
  buildId: string,
  binaries: ReadonlyMap<string, Uint8Array>,
): ThemeBuildRunnerInput =>
  ({
    buildId,
    storefrontId: "storefront-1",
    themeId: "theme-1",
    sourceRevisionId: "rev-1",
    revisionNumber: 1,
    entry: "src/pages/index.tsx",
    inputHash: "a".repeat(64),
    compilerId: runner.compilerId,
    compilerVersion: runner.compilerVersion,
    toolchainId: START_TOOLCHAIN.id,
    files: [
      { path: "src/styles/global.css", content: '@import "tailwindcss";' },
      {
        path: "src/pages/index.tsx",
        content: "export default () => <h1>Home</h1>;",
        isEntry: true,
      },
    ],
    binaryFiles: [...binaries].map(([filePath, bytes]) => ({
      path: filePath,
      digest: digestOf(bytes),
      sizeBytes: bytes.byteLength,
      mimeType: "application/octet-stream",
    })),
    readBinaryFile: async (digest: string) => {
      for (const bytes of binaries.values()) {
        if (digestOf(bytes) === digest) return bytes;
      }
      throw new Error(`no binary ${digest}`);
    },
  }) as unknown as ThemeBuildRunnerInput;

/** The build workspaces this test's runner has on disk right now. */
const workspaces = async (buildId: string) => {
  const base = path.resolve(process.cwd(), WORK_DIR);
  const entries = await fs.readdir(base).catch(() => [] as string[]);
  return entries.filter((entry) => entry.startsWith(`${buildId}-`));
};

const succeeded = (result: ThemeBuildRunnerResult) => {
  if (!result.success) {
    throw new Error(`${result.diagnosticsJson?.stage}: ${result.errorMessage}`);
  }
  return result;
};

describe("the local runner's build output", { timeout: 240_000 }, () => {
  it("runs a 5000-file build reading none of its outputs, stores it one file at a time, and keeps its workspace until released", async () => {
    const binaries = new Map<string, Uint8Array>();
    for (let index = 0; index < FILES; index += 1) {
      binaries.set(
        `public/files/file-${index}.bin`,
        bytesOf(index, sizeOf(index)),
      );
    }
    const total = [...binaries.values()].reduce(
      (sum, bytes) => sum + bytes.byteLength,
      0,
    );
    const runner = new LocalViteThemeBuildRunner({
      maxDurationMs: BUILD_BUDGET_MS,
      workDirPrefix: WORK_DIR,
      // The build's own files come on top of the 5000.
      maxOutputFiles: FILES + 100,
    });
    const buildId = "stream-5000";

    const readFile = vi.spyOn(fs, "readFile");
    const result = succeeded(
      await runner.run(buildInput(runner, buildId, binaries)),
    );
    const outputReadsDuringRun = readFile.mock.calls.filter(([file]) =>
      String(file).includes(`${path.sep}dist${path.sep}`),
    );
    expect(outputReadsDuringRun).toEqual([]);

    expect(result.artifacts.length).toBeGreaterThanOrEqual(FILES);
    const copied = result.artifacts.find((artifact) =>
      artifact.path.endsWith("files/file-4000.bin"),
    )!;
    expect(copied.size).toBe(LARGEST);
    expect(copied.sha256).toBe(digestOf(bytesOf(4000, LARGEST)));
    // The workspace is still there for the files to be read from.
    expect(await workspaces(buildId)).toHaveLength(1);

    const store = new FakeThemeBuildArtifactStore();
    const { manifest } = await store.persistBuildArtifacts({
      build: storeBuild,
      buildInput: storeInput,
      artifacts: result.artifacts,
      runnerManifest: result.manifestJson,
    });
    expect(manifest.filesCount).toBe(result.artifacts.length);
    expect(manifest.totalSizeBytes).toBeGreaterThanOrEqual(total);
    expect(total).toBeGreaterThan(3 * LARGEST);
    // Peak bytes held: the largest file, not the build.
    expect(store.maxHeldBytes).toBe(LARGEST);

    await result.release?.();
    await result.release?.();
    expect(await workspaces(buildId)).toEqual([]);
    await expect(copied.read()).rejects.toThrow();
  });

  it.each([
    [
      "too many files",
      { maxOutputFiles: 1 },
      /file count \(\d+\) exceeds limit of 1$/,
    ],
    [
      "one file too large",
      { maxOutputFileBytes: 16 },
      /bytes\) exceeds limit of 16 bytes for one file$/,
    ],
    [
      "too many bytes in all",
      { maxOutputSizeBytes: 10 },
      /bytes\) exceeds limit of 10 bytes$/,
    ],
  ])(
    "refuses %s from the listing, reading no output, and deletes its workspace",
    async (name, limits, message) => {
      const runner = new LocalViteThemeBuildRunner({
        maxDurationMs: BUILD_BUDGET_MS,
        workDirPrefix: WORK_DIR,
        ...limits,
      });
      const buildId = `stream-limit-${name.replace(/\W+/g, "-")}`;
      const readFile = vi.spyOn(fs, "readFile");
      const result = await runner.run(buildInput(runner, buildId, new Map()));
      expect(result).toMatchObject({
        success: false,
        errorMessage: expect.stringMatching(message),
        diagnosticsJson: { stage: "output-limits" },
      });
      expect(result.success ? "" : result.errorMessage).toMatch(
        /^LIMIT_EXCEEDED: /,
      );
      expect(
        readFile.mock.calls.filter(([file]) =>
          String(file).includes(`${path.sep}dist${path.sep}`),
        ),
      ).toEqual([]);
      expect("release" in result).toBe(false);
      expect(await workspaces(buildId)).toEqual([]);
    },
  );

  it("deletes its workspace when the build throws", async () => {
    const runner = new LocalViteThemeBuildRunner({
      maxDurationMs: BUILD_BUDGET_MS,
      workDirPrefix: WORK_DIR,
    });
    const buildId = "stream-throws";
    const input = buildInput(runner, buildId, new Map());
    const result = await runner.run({
      ...input,
      files: [
        ...input.files.slice(0, 1),
        {
          path: "src/pages/index.tsx",
          content: 'import "./missing";\nexport default () => null;',
          isEntry: true,
        },
      ],
    } as ThemeBuildRunnerInput);
    expect(result.success).toBe(false);
    expect("release" in result).toBe(false);
    expect(await workspaces(buildId)).toEqual([]);
  });
});
