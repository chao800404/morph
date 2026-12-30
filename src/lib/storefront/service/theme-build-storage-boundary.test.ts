import type { StorefrontThemeBuildDTO } from "@/lib/storefront/dto/storefront-theme-build.dto";
import type { StorefrontThemeRevisionDTO } from "@/lib/storefront/dto/storefront-theme-file.dto";
import type { ThemeRevisionStore } from "@/lib/storefront/storage/theme-storage.types";
import { describe, expect, it, vi } from "vitest";
import { selectThemeToolchain } from "../theme-framework/theme-toolchain-selection";
import {
  themeToolchainForFramework,
  themeToolchainsForFramework,
} from "../theme-framework/theme-toolchains";
import { ThemeBuildService } from "./theme-build.service";

function makeBuild(
  overrides: Partial<StorefrontThemeBuildDTO> = {},
): StorefrontThemeBuildDTO {
  const now = new Date().toISOString();
  return {
    id: "build-1",
    storefrontId: "store-1",
    themeId: "theme-1",
    sourceRevisionId: "rev-1",
    status: "queued",
    inputHash: null,
    compilerId: null,
    compilerVersion: null,
    artifactPrefix: null,
    manifestJson: null,
    diagnosticsJson: null,
    errorMessage: null,
    startedAt: null,
    completedAt: null,
    createdBy: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeRevision(): StorefrontThemeRevisionDTO {
  return {
    id: "rev-1",
    storefrontId: "store-1",
    themeId: "theme-1",
    revisionNumber: 1,
    message: "immutable",
    source: "manual",
    snapshot: [
      {
        path: "src/pages/index.tsx",
        content: "export default () => <div>R1</div>;",
        mimeType: "text/typescript",
        isEntry: true,
      },
    ],
    createdBy: null,
    createdAt: new Date().toISOString(),
  };
}

function makeRevisionStore(
  revision: StorefrontThemeRevisionDTO,
): ThemeRevisionStore {
  return {
    createRevision: vi.fn(),
    getRevision: vi.fn(async () => revision),
    materializeRevision: vi.fn(async () => revision),
    readRevisionTextFile: vi.fn(async () => "export const collections = {};"),
    listRevisions: vi.fn(async () => [revision]),
    rollbackToRevision: vi.fn(),
    getLatestPublishedRevision: vi.fn(async () => null),
  } as unknown as ThemeRevisionStore;
}

describe("ThemeBuildService storage boundary", () => {
  it("uses ThemeRevisionStore for reuse identity instead of reading revision storage from the build DAL", async () => {
    const revision = makeRevision();
    const revisionStore = makeRevisionStore(revision);
    const succeeded = makeBuild({
      id: "build-existing",
      status: "succeeded",
      inputHash: "hash-1",
      compilerId: "compiler",
      compilerVersion: "1",
      artifactPrefix: "storefronts/store-1/themes/theme-1/builds/build-existing",
      manifestJson: { files: [] },
    });

    const dal = {
      readThemeFramework: vi.fn(async () => null),
      getRevision: vi.fn(() => {
        throw new Error("build DAL revision access must not be used");
      }),
      findSucceededBuildByIdentity: vi.fn(async () => succeeded),
      createBuild: vi.fn(),
    } as any;

    const materializer = vi.fn(() => ({
      buildId: "temp",
      storefrontId: "store-1",
      themeId: "theme-1",
      sourceRevisionId: "rev-1",
      revisionNumber: 1,
      files: revision.snapshot,
      entry: "src/pages/index.tsx",
      inputHash: "hash-1",
      compilerId: "compiler",
      compilerVersion: "1",
    }));

    const service = new ThemeBuildService(
      dal,
      undefined,
      materializer as any,
      undefined,
      revisionStore,
    );

    const result = await service.requestPreviewBuild({
      storefrontId: "store-1",
      themeId: "theme-1",
      sourceRevisionId: "rev-1",
      reuseExisting: true,
      compilerIdentity: {
        compilerId: "compiler",
        compilerVersion: "1",
      },
    });

    expect(result.id).toBe("build-existing");
    expect(revisionStore.getRevision).toHaveBeenCalledWith(
      "store-1",
      "theme-1",
      "rev-1",
    );
    expect(dal.getRevision).not.toHaveBeenCalled();
    expect(dal.createBuild).not.toHaveBeenCalled();
  });

  it("reads the collections declaration for reuse identity through ThemeRevisionStore, never from the unmaterialized revision's snapshot", async () => {
    // As a revision stored as blobs is read by `getRevision`: no file.
    const revision = { ...makeRevision(), snapshot: [] };
    const revisionStore = makeRevisionStore(revision);
    const dal = {
      readThemeFramework: vi.fn(async () => null),
      readBuildContentSnapshot: vi.fn(async () => ({
        publicationId: "publication-1",
        storefrontId: "store-1",
        themeId: "theme-1",
        documents: [],
        collections: {},
      })),
      findSucceededBuildByIdentity: vi.fn(async () =>
        makeBuild({ id: "build-existing", status: "succeeded" }),
      ),
      createBuild: vi.fn(),
    } as any;
    const materializer = vi.fn(() => ({
      inputHash: "hash-1",
      compilerId: "compiler",
      compilerVersion: "1",
    }));
    const service = new ThemeBuildService(
      dal,
      undefined,
      materializer as any,
      undefined,
      revisionStore,
    );

    const result = await service.requestPreviewBuild({
      storefrontId: "store-1",
      themeId: "theme-1",
      sourceRevisionId: "rev-1",
      contentPublicationId: "publication-1",
      reuseExisting: true,
      compilerIdentity: { compilerId: "compiler", compilerVersion: "1" },
    });

    expect(result.id).toBe("build-existing");
    expect(revisionStore.readRevisionTextFile).toHaveBeenCalledWith(
      "store-1",
      "theme-1",
      "rev-1",
      "src/morph/collections.ts",
    );
    expect(dal.readBuildContentSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        collectionsDeclarationSource: "export const collections = {};",
      }),
    );
  });

  it("materializes a queued build through ThemeRevisionStore and never calls the legacy combined DAL source reader", async () => {
    const revision = makeRevision();
    const revisionStore = makeRevisionStore(revision);
    const queued = makeBuild();
    const building = makeBuild({ status: "building", inputHash: "hash-1" });
    const failed = makeBuild({
      status: "failed",
      inputHash: "hash-1",
      errorMessage: "runner failed",
    });

    const dal = {
      getBuild: vi.fn(async () => queued),
      getBuildMaterializationSource: vi.fn(() => {
        throw new Error("legacy combined source reader must not be used");
      }),
      markBuildStarted: vi.fn(async () => building),
      markBuildFailed: vi.fn(async () => failed),
    } as any;

    const materializer = vi.fn(() => ({
      buildId: "build-1",
      storefrontId: "store-1",
      themeId: "theme-1",
      sourceRevisionId: "rev-1",
      revisionNumber: 1,
      files: revision.snapshot,
      entry: "src/pages/index.tsx",
      inputHash: "hash-1",
      compilerId: "compiler",
      compilerVersion: "1",
    }));

    const runner = {
      id: "failing-runner",
      version: "1",
      run: vi.fn(async () => ({
        success: false,
        errorMessage: "runner failed",
        diagnosticsJson: { stage: "runner" },
      })),
    } as any;

    const service = new ThemeBuildService(
      dal,
      runner,
      materializer as any,
      undefined,
      revisionStore,
    );

    const result = await service.executeBuildOrchestration({
      storefrontId: "store-1",
      themeId: "theme-1",
      buildId: "build-1",
      runner,
    });

    expect(result.status).toBe("failed");
    expect(revisionStore.materializeRevision).toHaveBeenCalledWith(
      "store-1",
      "theme-1",
      "rev-1",
    );
    expect(dal.getBuildMaterializationSource).not.toHaveBeenCalled();
    expect(materializer).toHaveBeenCalledWith(
      expect.objectContaining({ build: queued, revision }),
    );
  });
});

it("reuses a verified publish across fresh seals only for the same generation and content", async () => {
  const revision = { ...makeRevision(), sourceGeneration: 7 };
  const store = makeRevisionStore(revision);
  const scope = { storefrontId: "store-1", themeId: "theme-1" };
  const { UNRECORDED_THEME_FRAMEWORK: framework } = await import("../theme-framework");
  const prior = makeBuild({
    sourceRevisionId: "old", contentPublicationId: "old-seal", status: "succeeded",
    framework, toolchainId: themeToolchainForFramework(framework).id, inputHashFormat: 2,
    inputHash: "hash", compilerId: "compiler", compilerVersion: "1",
  });
  const old = { ...revision, id: "old" };
  vi.mocked(store.getRevision).mockImplementation(async (_store, _theme, id) =>
    id === revision.id ? revision : old,
  );
  let changed = false;
  const dal = {
    readThemeFramework: async () => null,
    listBuilds: vi.fn(async () => [prior]),
    readBuildContentSnapshot: vi.fn(async ({ contentPublicationId }) => ({
      ...scope, publicationId: contentPublicationId, documents: [],
      collections: changed && contentPublicationId === "fresh" ? { posts: [] } : {},
    })),
    findSucceededBuildByIdentity: vi.fn(async () => prior),
    createBuild: vi.fn(async () => makeBuild({ id: "new" })),
  };
  const materialize = vi.fn(() => ({ inputHash: "hash", compilerId: "compiler", compilerVersion: "1" }));
  const artifacts = { verifyBuild: vi.fn(async () => true) };
  const service = new ThemeBuildService(dal as any, undefined, materialize as any, artifacts as any, store);
  const request = { ...scope, sourceRevisionId: revision.id, contentPublicationId: "fresh", publishRetry: true };
  const run = async () => (await service.requestPreviewBuild(request)).id;
  expect(await run()).toBe(prior.id);
  expect(materialize).toHaveBeenCalledWith(expect.objectContaining({
    revision, contentSnapshot: expect.objectContaining({ publicationId: "old-seal" }),
  }));
  expect(dal.findSucceededBuildByIdentity).toHaveBeenCalledWith(expect.objectContaining({
    sourceRevisionId: old.id, inputHash: "hash",
  }));
  changed = true;
  expect(await run()).toBe("new");
  // Proven to hold no content, the artifact goes with any: publish holds it
  // to the same rule. The fresh content is still read, for its own checks.
  Object.assign(prior, {
    compilerId: "astro-native", contentDependency: "independent",
    manifestJson: { compilerId: "astro-native", runtime: { kind: "cloudflare-worker" } },
  });
  // What another host answered may differ today, whatever Morph's content is.
  const { manifestJson } = prior;
  Object.assign(prior, {
    manifestJson: { ...(manifestJson as object), metadata: { externalHosts: ["https://api.example.com"] } },
  });
  expect(await run()).toBe("new");
  changed = false;
  expect(await run()).toBe("new");
  changed = true;
  Object.assign(prior, { manifestJson });
  dal.readBuildContentSnapshot.mockClear();
  expect(await run()).toBe(prior.id);
  expect(dal.readBuildContentSnapshot).toHaveBeenCalledWith(expect.objectContaining({
    contentPublicationId: "fresh", sealSourceGeneration: 7,
  }));
  expect(materialize).toHaveBeenLastCalledWith(expect.objectContaining({
    contentSnapshot: expect.objectContaining({ publicationId: "old-seal" }),
  }));
  dal.readBuildContentSnapshot.mockRejectedValueOnce(new Error("COLLECTION_SCHEMA_BREAKING"));
  expect(await run()).toBe("new");
  Object.assign(prior, { manifestJson: { compilerId: "astro-native", runtime: { kind: "static" } } });
  expect(await run()).toBe("new");
  Object.assign(prior, { compilerId: "compiler", contentDependency: null, manifestJson: null });
  changed = false;
  old.sourceGeneration++;
  vi.mocked(store.materializeRevision).mockClear();
  expect(await run()).toBe("new");
  expect(store.materializeRevision).not.toHaveBeenCalled();
  old.sourceGeneration--;
  // Matching metadata never substitutes for validating the immutable revision.
  vi.mocked(store.materializeRevision).mockResolvedValueOnce({ ...revision, sourceGeneration: 8 });
  expect(await run()).toBe("new");
  expect(store.materializeRevision).toHaveBeenCalledTimes(1);
  artifacts.verifyBuild.mockResolvedValue(false);
  expect(await run()).toBe("new");
  artifacts.verifyBuild.mockResolvedValue(true);
  expect((await service.requestPreviewBuild({ ...request, publishRetry: false })).id).toBe("new");
});

describe("the toolchain a new Astro build records", () => {
  const scope = { storefrontId: "store-1", themeId: "theme-1", sourceRevisionId: "rev-1" };
  const request = async (files: Record<string, string | Error>) => {
    const store = makeRevisionStore(makeRevision());
    vi.mocked(store.readRevisionTextFile).mockImplementation(async (_s, _t, _r, path) => {
      const content = files[path];
      if (content instanceof Error) throw content;
      return content ?? null;
    });
    const createBuild = vi.fn(async (_s: string, _t: string, input: object) =>
      makeBuild(input));
    const dal = { readThemeFramework: vi.fn(async () => "astro"), createBuild };
    await new ThemeBuildService(
      dal as never, undefined, undefined, undefined, store,
    ).requestPreviewBuild({ ...scope, deferExecution: true });
    // The revision's whole source is the build's to read, not the request's.
    expect(store.materializeRevision).not.toHaveBeenCalled();
    return {
      id: createBuild.mock.calls[0]![2] as { toolchainId?: string },
      read: vi.mocked(store.readRevisionTextFile).mock.calls.map((call) => call[3]),
    };
  };
  const lock = (version: string) =>
    JSON.stringify({ packages: { "node_modules/astro": { version } } });

  it("is chosen from the lockfiles alone when one names an Astro", async () => {
    for (const toolchain of themeToolchainsForFramework("astro")) {
      const chosen = await request({
        "package-lock.json": lock(toolchain.directDependencies.astro!),
      });
      expect(chosen.id.toolchainId).toBe(toolchain.id);
      expect(chosen.read).toEqual([
        "package-lock.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "bun.lock",
      ]);
    }
  });

  it("is chosen from the other files that decide it, as from the whole source", async () => {
    const cases: Record<string, string>[] = [
      { "package.json": JSON.stringify({ dependencies: { astro: "^7.5.0" } }) },
      { "cloudflare.config.ts": "export default {}" },
      { "wrangler.toml": "" },
      {},
    ];
    for (const files of cases) {
      expect((await request(files)).id.toolchainId).toBe(
        selectThemeToolchain(
          "astro",
          Object.entries(files).map(([path, content]) => ({ path, content })),
        ).id,
      );
    }
  });

  it("is the baseline where the revision cannot be read", async () => {
    const chosen = await request({ "package-lock.json": new Error("store down") });
    expect(chosen.id.toolchainId).toBe(themeToolchainForFramework("astro").id);
  });
});
