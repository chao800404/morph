// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { CanonicalThemeBuildManifest } from "../../compiler/theme-build-artifact-store.types";
import { sandboxFileSink } from "../../compiler/sandbox-file-sink.test-support";
import {
  THEME_BUILD_ARTIFACT_MAX_BYTES,
  THEME_BUILD_OUTPUT_LIMITS,
} from "../../compiler/sandbox-vite-theme-build-runner.types";
import {
  StorageMeter,
  meteredBucket,
  meteredFile,
  patternBytes,
  type MeteredFile,
} from "../../compiler/stored-artifact-object.test-support";
import {
  BuildPreviewArtifactReadError,
  readBuildPreviewArtifact,
  type BuildPreviewArtifact,
  type BuildPreviewBuildRecord,
} from "./build-preview-artifact";
import type { BuildPreviewPullList } from "./build-preview-pull";
import { openBuildPreviewStaticFile } from "./build-preview-static";
import {
  decodeBuildPreviewStart,
  encodeBuildPreviewStart,
} from "./build-preview-wire";
import {
  BUILD_PREVIEW_CONTAINER_COMMAND,
  CloudflareSandboxBuildPreviewServer,
} from "./cloudflare-sandbox-build-preview-server";

/**
 * A Build Preview of the largest build there can be: 5000 files, one of them
 * 25 MiB. Core hydrates the preview from storage inside a 128 MB isolate, so
 * at no point may it hold the build, and the largest file may not be held
 * several times over on its way into the container.
 */

const MIB = 1024 * 1024;
const LARGEST = THEME_BUILD_OUTPUT_LIMITS.maxFileBytes;
const SMALL_FILES = THEME_BUILD_OUTPUT_LIMITS.maxFiles - 2;
const PREFIX = "storefronts/sf-1/themes/th-1/builds/build-1";
const WORKER = "export default { fetch() { return new Response('ok'); } };";
const WORKER_CONFIG = JSON.stringify({
  main: "index.js",
  compatibility_date: "2025-09-02",
  assets: { directory: "../client" },
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function largestBuild(
  overrides: { large?: Partial<MeteredFile>; small?: Partial<MeteredFile> } = {},
) {
  const meter = new StorageMeter();
  const assets = new Map<string, MeteredFile>();
  for (let index = 0; index < SMALL_FILES; index += 1) {
    assets.set(
      `runtime/client/a/${index}.bin`,
      meteredFile(index, 512, index === 0 ? overrides.small : {}),
    );
  }
  assets.set(
    "runtime/client/scene.glb",
    meteredFile(9, LARGEST, overrides.large),
  );
  const workerBytes = new TextEncoder().encode(WORKER);
  const worker: MeteredFile = {
    size: workerBytes.byteLength,
    seed: -1,
    sha256: sha(WORKER),
  };
  const manifest: CanonicalThemeBuildManifest = {
    buildId: "build-1",
    storefrontId: "sf-1",
    themeId: "th-1",
    sourceRevisionId: "rev-1",
    revisionNumber: 1,
    inputHash: "hash",
    compilerId: "test",
    compilerVersion: "1",
    sourceEntry: "src/routes/index.tsx",
    artifactEntry: "runtime/server/index.js",
    runtime: {
      kind: "cloudflare-worker",
      workerEntry: "runtime/server/index.js",
      clientAssetsDirectory: "runtime/client",
    },
    filesCount: assets.size + 2,
    totalSizeBytes: 0,
    files: [
      {
        path: "runtime/server/index.js",
        contentType: "application/javascript",
        sizeBytes: worker.size,
        sha256: worker.sha256,
      },
      {
        path: "runtime/server/wrangler.json",
        contentType: "application/json",
        sizeBytes: WORKER_CONFIG.length,
        sha256: sha(WORKER_CONFIG),
      },
      ...[...assets].map(([path, file]) => ({
        path,
        contentType: "application/octet-stream",
        sizeBytes: file.size,
        sha256: file.sha256,
      })),
    ],
    cssChunks: [],
    jsChunks: [],
    createdAt: "2026-12-15T00:00:00.000Z",
  };
  const stored = meteredBucket(
    meter,
    new Map<string, MeteredFile | string>([
      [`${PREFIX}/runtime/server/wrangler.json`, WORKER_CONFIG],
      ...[...assets].map(
        ([path, file]) => [`${PREFIX}/${path}`, file] as [string, MeteredFile],
      ),
    ]),
  );
  // The Worker module is real text, so its stream is made here.
  const get = stored.bucket.get.bind(stored.bucket);
  const head = stored.bucket.head.bind(stored.bucket);
  const workerKey = `${PREFIX}/runtime/server/index.js`;
  const checksums = { sha256: Buffer.from(worker.sha256, "hex").buffer };
  stored.bucket.get = (async (key: string) =>
    key === workerKey
      ? {
          size: worker.size,
          checksums,
          body: new Response(workerBytes).body,
          arrayBuffer: async () => workerBytes.buffer.slice(0),
          text: async () => WORKER,
        }
      : get(key)) as typeof stored.bucket.get;
  stored.bucket.head = (async (key: string) =>
    key === workerKey
      ? { size: worker.size, checksums }
      : head(key)) as typeof stored.bucket.head;
  // And it is listed with the rest of the build, on the listing's last page.
  const list = stored.bucket.list!.bind(stored.bucket);
  stored.bucket.list = (async (options) => {
    const page = await list(options);
    if (!page.truncated) {
      page.objects.push({ key: workerKey, size: worker.size, checksums });
    }
    return page;
  }) as NonNullable<typeof stored.bucket.list>;

  const build: BuildPreviewBuildRecord = {
    id: "build-1",
    storefrontId: "sf-1",
    themeId: "th-1",
    status: "succeeded",
    artifactPrefix: PREFIX,
    manifestJson: manifest,
  };
  return { meter, build, assets, ...stored };
}

async function artifactOf(source: ReturnType<typeof largestBuild>) {
  const result = await readBuildPreviewArtifact({
    build: source.build,
    r2Bucket: source.bucket,
  });
  if (!result.ok) throw new Error(`${result.reason}: ${result.message}`);
  return result.artifact;
}

describe("reading the largest build for a Build Preview", () => {
  it("describes 5000 files without reading one of them", async () => {
    const source = largestBuild();
    const artifact = await artifactOf(source);

    expect(artifact.modules.map((file) => file.path)).toEqual(["index.js"]);
    expect(artifact.assets).toHaveLength(SMALL_FILES + 1);
    expect(artifact.assets.at(-1)).toMatchObject({
      path: "/scene.glb",
      sizeBytes: LARGEST,
      sha256: source.assets.get("runtime/client/scene.glb")!.sha256,
    });
    // Only the Worker's config, which is small text Core has to parse.
    expect(source.calls.get).toEqual([`${PREFIX}/runtime/server/wrangler.json`]);
    expect(source.meter.pulled).toBe(0);
    expect(source.meter.readWhole).toEqual([]);
  });

  // A Worker invocation makes at most 10,000 requests by default, calls to
  // storage among them, and opening the 5000 files afterwards is 5000 of
  // them. Asking for each file's record as well would be the whole budget.
  it("describes 5000 files by listing the build, not by asking for each file", async () => {
    const source = largestBuild();
    await artifactOf(source);

    expect(source.calls.head).toEqual([]);
    // 4999 files and the Worker's config, 900 to a run and a page to each.
    expect(source.calls.list).toHaveLength(6);
    expect(
      source.calls.head.length +
        source.calls.get.length +
        source.calls.list.length,
    ).toBeLessThanOrEqual(10);
  });

  it("describes a build from a listing that carries only the SHA-256 the store wrote beside each file", async () => {
    const source = largestBuild();
    const list = source.bucket.list!.bind(source.bucket);
    source.bucket.list = (async (options) => {
      const page = await list(options);
      return {
        ...page,
        objects: page.objects.map(({ checksums: _dropped, ...object }) =>
          object.customMetadata
            ? object
            : // The Worker module of this fixture, stored like the rest.
              {
                ...object,
                customMetadata: {
                  sha256: sha(WORKER),
                },
              },
        ),
      };
    }) as NonNullable<typeof source.bucket.list>;

    const artifact = await artifactOf(source);
    expect(artifact.assets).toHaveLength(SMALL_FILES + 1);
    expect(source.calls.head).toEqual([]);
    expect(source.meter.pulled).toBe(0);
  });

  it("refuses a build whose listing names another SHA-256 beside a file", async () => {
    const source = largestBuild({
      small: { recordedSha256: null, metadataSha256: "56".repeat(32) },
    });
    expect(
      await readBuildPreviewArtifact({
        build: source.build,
        r2Bucket: source.bucket,
      }),
    ).toMatchObject({ ok: false, reason: "ARTIFACT_INTEGRITY" });
    expect(source.meter.pulled).toBe(0);
  });

  it("refuses a build missing a file, from the listing", async () => {
    const source = largestBuild();
    const list = source.bucket.list!.bind(source.bucket);
    source.bucket.list = (async (options) => {
      const page = await list(options);
      return {
        ...page,
        objects: page.objects.filter(
          (object) => !object.key.endsWith("/a/1234.bin"),
        ),
      };
    }) as NonNullable<typeof source.bucket.list>;
    expect(
      await readBuildPreviewArtifact({
        build: source.build,
        r2Bucket: source.bucket,
      }),
    ).toMatchObject({ ok: false, reason: "ARTIFACT_UNREADABLE" });
  });

  it("refuses a build holding a file the storage recorded another SHA-256 for, before anything starts", async () => {
    const source = largestBuild({ large: { recordedSha256: "12".repeat(32) } });
    expect(
      await readBuildPreviewArtifact({
        build: source.build,
        r2Bucket: source.bucket,
      }),
    ).toMatchObject({ ok: false, reason: "ARTIFACT_INTEGRITY" });
    expect(source.meter.pulled).toBe(0);
  });

  it("gives a file's bytes only when it is opened, checked again as it is", async () => {
    const source = largestBuild();
    const artifact = await artifactOf(source);
    const first = artifact.assets[0]!;
    const body = await first.open();
    expect(new Uint8Array(await new Response(body as BodyInit).arrayBuffer())).toEqual(
      patternBytes(0, 0, 512),
    );

    // Replaced in storage after the build was described: refused on opening.
    const replaced = largestBuild();
    const described = await artifactOf(replaced);
    const key = `${PREFIX}/runtime/client/a/1.bin`;
    const original = replaced.bucket.get.bind(replaced.bucket);
    replaced.bucket.get = (async (requested: string) => {
      const object = await original(requested);
      return requested === key && object
        ? {
            ...object,
            checksums: { sha256: new Uint8Array(32).fill(1).buffer },
          }
        : object;
    }) as typeof replaced.bucket.get;
    const failure = described.assets[1]!.open();
    await expect(failure).rejects.toBeInstanceOf(BuildPreviewArtifactReadError);
    await expect(failure).rejects.toMatchObject({
      reason: "ARTIFACT_INTEGRITY",
    });
  });
});

/**
 * The container, fetching its static files as `build-preview-pull.ts` does:
 * each asked of the outbound policy's source, hashed as it arrives.
 */
function containerSession(
  source: ReturnType<typeof largestBuild>,
  arrive: (path: string, sha256: string) => string = (_path, sha256) => sha256,
) {
  const { meter } = source;
  const sink = sandboxFileSink(meter);
  let running = false;
  let list: BuildPreviewPullList | null = null;
  const pull = async () => {
    for (const file of list!.files) {
      const opened = await openBuildPreviewStaticFile({
        buildId: source.build.id,
        path: file.path,
        readBuild: async () => source.build,
        r2Bucket: source.bucket,
      });
      if (!opened.ok) throw new Error(`${opened.reason}: ${file.path}`);
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of opened.body as unknown as AsyncIterable<Uint8Array>) {
        hash.update(chunk);
        size += chunk.byteLength;
        meter.sink(chunk.byteLength);
      }
      const sha256 = arrive(file.path, hash.digest("hex"));
      if (sha256 !== file.sha256) {
        throw new Error(`ARTIFACT_INTEGRITY: ${file.path}`);
      }
      sink.files.set(`${list!.root}${file.path}`, { size, sha256 });
    }
  };
  const session = {
    // A restore is staged beside the served tree and moved to it by one
    // command once every file is checked; the sink is told of the move.
    async exec(command: string) {
      const result = await sink.exec(command);
      if (command.startsWith("node ")) {
        try {
          await pull();
        } catch (error) {
          return { ...result, success: false, stderr: (error as Error).message };
        }
      }
      const stage =
        /mv -T '([^']+)' \/workspace\/build-preview(?=[\s;]|$)/.exec(
          command,
        )?.[1];
      if (stage) {
        for (const [path, file] of [...sink.files]) {
          if (!path.startsWith(`${stage}/`)) continue;
          sink.files.delete(path);
          sink.files.set(
            `/workspace/build-preview${path.slice(stage.length)}`,
            file,
          );
        }
      }
      return result;
    },
    async writeFile(
      path: string,
      content: string,
      options?: { encoding?: string },
    ) {
      if (path.endsWith("/files.json")) {
        list = JSON.parse(Buffer.from(content, "base64").toString("utf8"));
      }
      return sink.writeFile(path, content, options);
    },
    async startProcess(command: string) {
      sink.commands.push(command);
      return {
        id: "p1",
        async waitForPort() {
          running = true;
        },
      };
    },
    async listProcesses() {
      return running
        ? [{ id: "p1", command: BUILD_PREVIEW_CONTAINER_COMMAND, status: "running" }]
        : [];
    },
    async containerFetch() {
      return new Response("from-container");
    },
    async destroy() {},
  };
  return { sink, session };
}

describe("hydrating a Build Preview container from the largest build", () => {
  it("holds about one piece of one file, and lands every file whole", async () => {
    const source = largestBuild();
    const artifact = await artifactOf(source);
    const { sink, session } = containerSession(source);
    const server = new CloudflareSandboxBuildPreviewServer({
      provider: { getSandbox: async () => session },
      readyTimeoutMs: 5_000,
    });

    await server.start({
      instanceId: "cap-1",
      artifact,
      contentOrigin: "https://bp-x.preview.example.test",
    });

    // Every file arrived, each the size and SHA-256 the manifest records.
    const root = "/workspace/build-preview";
    expect(sink.files.get(`${root}/server/index.js`)).toEqual({
      size: WORKER.length,
      sha256: sha(WORKER),
    });
    for (const [path, file] of source.assets) {
      expect(
        sink.files.get(`${root}/client/${path.slice("runtime/client/".length)}`),
        path,
      ).toEqual({ size: file.size, sha256: file.sha256 });
    }
    expect(sink.files.has(`${root}/server/wrangler.json`)).toBe(true);
    expect(sink.files.has(`${root}/client/_headers`)).toBe(true);
    // No part is left behind.
    expect(sink.parts.size).toBe(0);

    // The measure. Nothing was read whole; the most Core ever held between
    // storage and the container is one piece of the 25 MiB file; and no
    // single call to the SDK carried a file.
    expect(source.meter.readWhole).toEqual([]);
    expect(source.meter.maxInFlight).toBeLessThanOrEqual(3 * MIB + 64 * 1024);
    expect(sink.state.maxWriteChars).toBeLessThanOrEqual(4 * MIB + 16);
    expect(source.meter.maxInFlight).toBeLessThan(LARGEST / 4);

    // The invocation that starts the container makes a handful of calls to
    // it, however many files the build has: the container asks for those
    // itself, each request of its own. No file's record is asked for.
    expect(source.calls.head).toEqual([]);
    expect(source.calls.list.length).toBeLessThanOrEqual(10);
    expect(sink.state.writes + sink.state.execs).toBeLessThanOrEqual(20);
  }, 60_000);

  it("refuses to run a file that did not arrive as the manifest's", async () => {
    const source = largestBuild();
    const artifact = await artifactOf(source);
    const { sink, session } = containerSession(source, (path, sha256) =>
      path === "/scene.glb" ? "0".repeat(64) : sha256,
    );
    const server = new CloudflareSandboxBuildPreviewServer({
      provider: { getSandbox: async () => session },
      readyTimeoutMs: 5_000,
    });
    await expect(
      server.start({
        instanceId: "cap-1",
        artifact,
        contentOrigin: "https://bp-x.preview.example.test",
      }),
    ).rejects.toThrow("ARTIFACT_INTEGRITY: /scene.glb");
    expect(sink.commands).not.toContain(BUILD_PREVIEW_CONTAINER_COMMAND);
  }, 60_000);
});

async function consume(
  artifact: BuildPreviewArtifact,
  meter: StorageMeter,
): Promise<Map<string, { size: number; sha256: string }>> {
  const seen = new Map<string, { size: number; sha256: string }>();
  for (const [kind, files] of [
    ["module", artifact.modules],
    ["asset", artifact.assets],
  ] as const) {
    for (const file of files) {
      const hash = createHash("sha256");
      let size = 0;
      const body = await file.open();
      const stream =
        body instanceof Uint8Array ? new Response(body as BodyInit).body! : body;
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        hash.update(value);
        size += value.byteLength;
        meter.sink(value.byteLength);
      }
      seen.set(`${kind}:${file.path}`, { size, sha256: hash.digest("hex") });
    }
  }
  return seen;
}

describe("a Build Preview start on its way to the local helper process", () => {
  it("carries the largest build as one stream, holding a piece of it at either end", async () => {
    const source = largestBuild();
    const artifact = await artifactOf(source);
    const encoded = encodeBuildPreviewStart({
      instanceId: "cap-1",
      artifact,
      contentOrigin: "https://bp-x.preview.localhost",
      contentUpstream: "http://127.0.0.1:3000",
    });
    const decoded = await decodeBuildPreviewStart(encoded.body);

    expect(decoded.start).toMatchObject({
      instanceId: "cap-1",
      contentOrigin: "https://bp-x.preview.localhost",
      contentUpstream: "http://127.0.0.1:3000",
    });
    expect(decoded.start.artifact.workerConfig).toEqual(artifact.workerConfig);
    expect(decoded.start.artifact.plan).toEqual(artifact.plan);
    expect(decoded.start.artifact.headersFile).toBe(artifact.headersFile);

    const seen = await consume(decoded.start.artifact, source.meter);
    await decoded.finish();
    expect(encoded.failure()).toBeUndefined();

    expect(seen.get("module:index.js")).toEqual({
      size: WORKER.length,
      sha256: sha(WORKER),
    });
    for (const [path, file] of source.assets) {
      expect(
        seen.get(`asset:/${path.slice("runtime/client/".length)}`),
        path,
      ).toEqual({ size: file.size, sha256: file.sha256 });
    }
    expect(source.meter.readWhole).toEqual([]);
    expect(source.meter.maxInFlight).toBeLessThanOrEqual(MIB);
  }, 60_000);

  it("refuses files opened out of the order they travel in", async () => {
    const source = largestBuild();
    const decoded = await decodeBuildPreviewStart(
      encodeBuildPreviewStart({
        instanceId: "cap-1",
        artifact: await artifactOf(source),
        contentOrigin: "https://bp-x.preview.localhost",
      }).body,
    );
    await expect(decoded.start.artifact.assets[0]!.open()).rejects.toThrow(
      /BUILD_PREVIEW_WIRE_ORDER/,
    );
  });

  it("reports the storage's refusal rather than a broken stream", async () => {
    const source = largestBuild();
    const artifact = await artifactOf(source);
    const refusal = new BuildPreviewArtifactReadError(
      "ARTIFACT_UNREADABLE",
      '"runtime/client/a/0.bin" is missing from the immutable artifact.',
    );
    const encoded = encodeBuildPreviewStart({
      instanceId: "cap-1",
      artifact: {
        ...artifact,
        assets: [
          {
            ...artifact.assets[0]!,
            open: async () => {
              throw refusal;
            },
          },
        ],
      },
      contentOrigin: "https://bp-x.preview.localhost",
    });
    const decoded = await decodeBuildPreviewStart(encoded.body);
    await expect(consume(decoded.start.artifact, source.meter)).rejects.toThrow();
    expect(encoded.failure()).toBe(refusal);
  });

  it("refuses a stream that ends before its files do", async () => {
    const source = largestBuild();
    const encoded = encodeBuildPreviewStart({
      instanceId: "cap-1",
      artifact: await artifactOf(source),
      contentOrigin: "https://bp-x.preview.localhost",
    });
    // The header, then nothing.
    const reader = encoded.body.getReader();
    const first = await reader.read();
    await reader.cancel();
    const cut = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(first.value!);
        controller.close();
      },
    });
    const decoded = await decodeBuildPreviewStart(cut);
    await expect(consume(decoded.start.artifact, source.meter)).rejects.toThrow(
      /BUILD_PREVIEW_WIRE_TRUNCATED/,
    );
  });

  it.each([
    [
      "a file over the per-file limit",
      { sizeBytes: THEME_BUILD_OUTPUT_LIMITS.maxFileBytes + 1 },
      1,
    ],
    ["more files than a build may hold", {}, THEME_BUILD_OUTPUT_LIMITS.maxFiles + 1],
    [
      "more bytes than a build may hold",
      { sizeBytes: THEME_BUILD_OUTPUT_LIMITS.maxFileBytes },
      // One file more than the output and a copy of every binary input.
      Math.floor(
        THEME_BUILD_ARTIFACT_MAX_BYTES / THEME_BUILD_OUTPUT_LIMITS.maxFileBytes,
      ) + 1,
    ],
  ])("refuses a start that declares %s, before reading a file", async (_label, shape, count) => {
    const source = largestBuild();
    const artifact = await artifactOf(source);
    const encoded = encodeBuildPreviewStart({
      instanceId: "cap-1",
      artifact: {
        ...artifact,
        modules: [],
        assets: Array.from({ length: count }, (_, index) => ({
          path: `/f/${index}`,
          sizeBytes: 1,
          sha256: "0".repeat(64),
          open: async () => new Uint8Array(1),
          ...shape,
        })),
      },
      contentOrigin: "https://bp-x.preview.localhost",
    });
    await expect(decodeBuildPreviewStart(encoded.body)).rejects.toThrow(
      /BUILD_PREVIEW_WIRE_LIMIT/,
    );
  });
});
