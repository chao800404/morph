import { describe, expect, it, vi } from "vitest";
import type {
  StorefrontThemeBuildDTO,
  StorefrontThemeBuildInput,
  ThemeBuildContentSnapshot,
} from "../dto/storefront-theme-build.dto";
import { buildFromPublicFiles } from "./theme-build-public-files";
import { ThemeBuildService } from "./theme-build.service";

const scope = { storefrontId: "store-1", themeId: "theme-1" };
const sha = (letter: string) => letter.repeat(64);
const bytes = (text: string) => new TextEncoder().encode(text);

const content = (
  publicationId: string,
  title = "same",
): ThemeBuildContentSnapshot =>
  ({
    ...scope,
    publicationId,
    documents: [
      {
        item: {
          itemType: "page",
          contentId: "home",
          revisionId: "r",
          metadata: null,
        },
        document: { title },
      },
    ],
    collections: {},
  }) as unknown as ThemeBuildContentSnapshot;

const hashOf = (
  files: StorefrontThemeBuildInput["files"],
  binaryFiles: StorefrontThemeBuildInput["binaryFiles"],
  snapshot: ThemeBuildContentSnapshot | undefined,
) =>
  JSON.stringify([
    files,
    binaryFiles?.map((f) => [f.path, f.digest, f.sizeBytes]),
    snapshot ?? null,
  ]);

const page = { path: "src/pages/index.astro", content: "<h1>Hi</h1>" };
const image = (digest: string, sizeBytes = 3) => ({
  path: "public/a.png",
  digest,
  sizeBytes,
  mimeType: "image/png",
});
const logo = {
  path: "public/logo.png",
  digest: sha("c"),
  sizeBytes: 5,
  mimeType: "image/png",
};

function makePrevious(
  changes: Partial<StorefrontThemeBuildDTO> = {},
): StorefrontThemeBuildDTO {
  const inputHash = hashOf(
    [page],
    [image(sha("a")), logo],
    content("old-seal"),
  );
  return {
    id: "build-old",
    ...scope,
    sourceRevisionId: "rev-old",
    status: "succeeded",
    framework: "astro",
    inputHashFormat: 2,
    inputHash,
    compilerId: "astro-native",
    compilerVersion: "1",
    contentPublicationId: "old-seal",
    contentDependency: "independent",
    routeManifestJson: '{"routes":[]}',
    routeManifestDigest: "digest",
    diagnosticsJson: { warnings: [{ severity: "warning", message: "w" }] },
    manifestJson: {
      buildId: "build-old",
      ...scope,
      inputHash,
      compilerId: "astro-native",
      artifactEntry: "runtime/server/entry.mjs",
      runtime: {
        kind: "cloudflare-worker",
        workerEntry: "runtime/server/entry.mjs",
        clientAssetsDirectory: "runtime/client",
      },
      siteBindings: { bindings: [], secrets: ["KEY"] },
      files: [
        {
          path: "runtime/server/entry.mjs",
          contentType: "application/javascript",
          sizeBytes: 9,
          sha256: sha("e"),
        },
        {
          path: "runtime/client/a.png",
          contentType: "image/png",
          sizeBytes: 3,
          sha256: sha("a"),
          publicCopy: true,
        },
        {
          path: "runtime/client/logo.png",
          contentType: "image/png",
          sizeBytes: 5,
          sha256: sha("c"),
        },
      ],
    },
    ...changes,
  } as unknown as StorefrontThemeBuildDTO;
}

const makeInput = (
  changes: Partial<StorefrontThemeBuildInput> = {},
): StorefrontThemeBuildInput => ({
  ...scope,
  buildId: "build-new",
  sourceRevisionId: "rev-new",
  revisionNumber: 2,
  files: [page],
  binaryFiles: [image(sha("b"), 4), logo],
  contentSnapshot: content("new-seal"),
  entry: "src/pages/index.astro",
  inputHash: "new-hash",
  inputHashFormat: 2,
  compilerId: "astro-native",
  compilerVersion: "1",
  framework: "astro",
  ...changes,
});

const run = (
  input = makeInput(),
  previous: StorefrontThemeBuildDTO | null = makePrevious(),
  snapshots: Record<string, ThemeBuildContentSnapshot> = {
    "old-seal": content("old-seal"),
  },
) =>
  buildFromPublicFiles({
    input,
    previous,
    readContentSnapshot: async (id) => snapshots[id],
    inputHashWith: (binaryFiles, snapshot) =>
      hashOf(input.files, binaryFiles, snapshot),
    artifactStore: {
      getArtifact: async ({ buildId, path }) => ({
        path,
        mimeType: "",
        size: 0,
        sha256: "",
        read: async () => bytes(`${buildId}:${path}`),
      }),
    },
    readBinaryFile: async (digest) => bytes(digest.slice(0, 1)),
  });

describe("a build whose only change is a public file the last build merely copied", () => {
  it("is the last build's artifact with that copy replaced", async () => {
    const result = (await run())!;
    expect(
      result.artifacts.map(({ path, size, sha256, publicCopy }) => [
        path,
        size,
        sha256,
        publicCopy,
      ]),
    ).toEqual([
      ["runtime/server/entry.mjs", 9, sha("e"), undefined],
      ["runtime/client/a.png", 4, sha("b"), true],
      ["runtime/client/logo.png", 5, sha("c"), undefined],
    ]);
    const read = async (index: number) =>
      new TextDecoder().decode(await result.artifacts[index]!.read());
    expect(await read(1)).toBe("b");
    expect(await read(0)).toBe("build-old:runtime/server/entry.mjs");
    expect(result.manifestJson).toMatchObject({
      artifactEntry: "runtime/server/entry.mjs",
      inputHash: "new-hash",
      metadata: {
        framework: "astro",
        runtime: "cloudflare-worker",
        workerEntry: "runtime/server/entry.mjs",
        clientAssetsDirectory: "runtime/client",
        siteBindings: { secrets: ["KEY"] },
      },
    });
    expect(result).toMatchObject({
      contentDependency: "independent",
      routeManifest: { json: '{"routes":[]}', digest: "digest" },
      diagnosticsJson: {
        warnings: [{ message: "w" }],
        publicFilesOnly: { from: "build-old", files: ["public/a.png"] },
      },
    });
  });

  const manifest = (change: (value: any) => void) => {
    const previous = makePrevious();
    change(previous.manifestJson);
    return previous;
  };
  it.each<[string, StorefrontThemeBuildInput, StorefrontThemeBuildDTO | null]>([
    ["there is no last build", makeInput(), null],
    [
      "no file changed",
      makeInput({ binaryFiles: [image(sha("a")), logo] }),
      makePrevious(),
    ],
    [
      "the source changed too",
      makeInput({ files: [{ ...page, content: "<h1>Bye</h1>" }] }),
      makePrevious(),
    ],
    [
      "a file was added",
      makeInput({
        binaryFiles: [
          image(sha("b")),
          logo,
          { ...logo, path: "public/new.png" },
        ],
      }),
      makePrevious(),
    ],
    [
      "a file was removed",
      makeInput({ binaryFiles: [image(sha("b"))] }),
      makePrevious(),
    ],
    [
      "the changed file was read by the build",
      makeInput({
        binaryFiles: [image(sha("a")), { ...logo, digest: sha("d") }],
      }),
      makePrevious(),
    ],
    [
      "one of two changed files was read by the build",
      makeInput({
        binaryFiles: [image(sha("b")), { ...logo, digest: sha("d") }],
      }),
      makePrevious(),
    ],
    [
      "the compiler changed",
      makeInput({ compilerVersion: "2" }),
      makePrevious(),
    ],
    [
      "the last build is another compiler's",
      makeInput({ compilerId: "vite" }),
      makePrevious(),
    ],
    [
      "the last build did not succeed",
      makeInput(),
      makePrevious({ status: "failed" }),
    ],
    [
      "the last build is another Theme's",
      makeInput(),
      makePrevious({ themeId: "theme-2" }),
    ],
    [
      "the manifest is another build's",
      makeInput(),
      manifest((value) => {
        value.buildId = "x";
      }),
    ],
    [
      "the new file is larger than an asset may be",
      makeInput({ binaryFiles: [image(sha("b"), 26 * 1024 * 1024), logo] }),
      makePrevious(),
    ],
  ])("runs in full when %s", async (_label, input, previous) => {
    expect(await run(input, previous)).toBeNull();
  });

  it("replaces every copy the last build made of the file", async () => {
    const previous = makePrevious();
    const manifest = previous.manifestJson as {
      files: unknown[];
      runtime: { previewEntry?: string };
    };
    manifest.runtime.previewEntry = "preview/index.html";
    manifest.files.push({
      path: "preview/a.png",
      contentType: "image/png",
      sizeBytes: 3,
      sha256: sha("a"),
      publicCopy: true,
    });
    const result = (await run(makeInput(), previous))!;
    expect(
      result.artifacts.flatMap((file) =>
        file.sha256 === sha("b") ? [file.path] : [],
      ),
    ).toEqual(["runtime/client/a.png", "preview/a.png"]);
    expect(result.diagnosticsJson?.publicFilesOnly).toEqual({
      from: "build-old",
      files: ["public/a.png"],
    });
  });

  it("holds an artifact that carries content to the same content", async () => {
    const dependent = makePrevious({ contentDependency: "dependent" });
    expect(await run(makeInput(), dependent)).not.toBeNull();
    expect(
      await run(
        makeInput({ contentSnapshot: content("new-seal", "other") }),
        dependent,
      ),
    ).toBeNull();
    expect(
      await run(makeInput({ contentSnapshot: undefined }), dependent),
    ).toBeNull();
    expect(
      await run(makeInput({ contentSnapshot: content("new-seal", "other") })),
    ).not.toBeNull();
    expect(await run(makeInput(), makePrevious(), {})).toBeNull();
  });
});

describe("ThemeBuildService with only a static file changed", () => {
  const setup = (sources: { page: string; digest: string }) => {
    const row = {
      id: "build-new",
      ...scope,
      sourceRevisionId: "rev-new",
      status: "queued",
      framework: "astro",
      contentPublicationId: "new-seal",
      // Recorded already, as on a build that is taken up again.
      inputHash: hashOf(
        [{ ...page, content: sources.page }],
        [image(sources.digest, sources.digest === sha("a") ? 3 : 4), logo],
        content("new-seal"),
      ),
      createdAt: new Date().toISOString(),
      dependencies: null,
    };
    const dal = {
      getBuild: vi.fn(async () => row),
      listBuilds: vi.fn(async () => [makePrevious()]),
      readBuildContentSnapshot: vi.fn(async ({ contentPublicationId }) =>
        content(contentPublicationId),
      ),
      markBuildStarted: vi.fn(async () => ({ ...row, status: "building" })),
      markBuildSucceeded: vi.fn(async (_s, _t, _b, options) => ({
        ...row,
        status: "succeeded",
        ...options,
      })),
      markBuildFailed: vi.fn(async (_s, _t, _b, options) => ({
        ...row,
        status: "failed",
        ...options,
      })),
    };
    const revision = {
      id: "rev-new",
      revisionNumber: 2,
      sourceGeneration: 1,
      snapshot: [
        { ...page, content: sources.page },
        {
          path: "public/a.png",
          encoding: "binary",
          blobDigest: sources.digest,
          sizeBytes: sources.digest === sha("a") ? 3 : 4,
          mimeType: "image/png",
        },
        {
          path: "public/logo.png",
          encoding: "binary",
          blobDigest: sha("c"),
          sizeBytes: 5,
          mimeType: "image/png",
        },
      ],
    };
    const materializer = vi.fn(({ build, revision: from, contentSnapshot }) => {
      // As the real one refuses content of another seal than the build's.
      if (build.contentPublicationId !== contentSnapshot?.publicationId) {
        throw new Error("BUILD_CONTENT_SNAPSHOT_MISMATCH");
      }
      const files = from.snapshot
        .filter((f: any) => !f.encoding)
        .map(({ path, content: text }: any) => ({ path, content: text }));
      const binaryFiles = from.snapshot
        .filter((f: any) => f.encoding)
        .map((f: any) => ({
          path: f.path,
          digest: f.blobDigest,
          sizeBytes: f.sizeBytes,
          mimeType: f.mimeType,
        }));
      const inputHash = hashOf(files, binaryFiles, contentSnapshot);
      if (build.inputHash && build.inputHash !== inputHash) {
        throw new Error("INPUT_HASH_MISMATCH");
      }
      return makeInput({ files, binaryFiles, contentSnapshot, inputHash });
    });
    const runner = {
      id: "container",
      version: "1",
      isolation: "sandbox-container",
      run: vi.fn(async () => ({ success: false, errorMessage: "ran" })),
    };
    const store = {
      id: "store",
      getArtifact: vi.fn(),
      persistBuildArtifacts: vi.fn(async (params: any) => ({
        artifactPrefix: "p",
        manifest: {
          files: params.artifacts.map((a: any) => ({ path: a.path })),
        },
      })),
    };
    const planner = vi.fn(async () => ({
      ok: true as const,
      guarded: new Map<string, string>(),
    }));
    const service = new ThemeBuildService(
      dal as any,
      runner as any,
      materializer as any,
      store as any,
      { materializeRevision: async () => revision } as any,
      undefined,
      async () => bytes("new"),
      planner as any,
    );
    const build = () =>
      service.executeBuildOrchestration({
        ...scope,
        buildId: "build-new",
        runner: runner as any,
      });
    return { build, runner, store, planner, dal };
  };

  it("stores the artifact without starting a container or planning a compile", async () => {
    const { build, runner, store, planner, dal } = setup({
      page: page.content,
      digest: sha("b"),
    });
    expect(await build()).toMatchObject({
      status: "succeeded",
    });
    expect(runner.run).not.toHaveBeenCalled();
    expect(planner).not.toHaveBeenCalled();
    expect(
      store.persistBuildArtifacts.mock.calls[0]![0].artifacts.map(
        (a: any) => a.sha256,
      ),
    ).toEqual([sha("e"), sha("b"), sha("c")]);
    expect(dal.markBuildSucceeded.mock.calls[0]![3]).toMatchObject({
      contentDependency: "independent",
    });
  });

  it("runs the compiler for any other change, and when the last build cannot be read", async () => {
    const other = setup({ page: "<h1>Bye</h1>", digest: sha("b") });
    expect((await other.build()).status).toBe("failed");
    expect(other.runner.run).toHaveBeenCalledTimes(1);
    const broken = setup({ page: page.content, digest: sha("b") });
    broken.dal.listBuilds.mockRejectedValue(new Error("D1"));
    await broken.build();
    expect(broken.runner.run).toHaveBeenCalledTimes(1);
  });
});
