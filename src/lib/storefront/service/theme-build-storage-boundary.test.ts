import type { StorefrontThemeBuildDTO } from "@/lib/storefront/dto/storefront-theme-build.dto";
import type { StorefrontThemeRevisionDTO } from "@/lib/storefront/dto/storefront-theme-file.dto";
import type { ThemeRevisionStore } from "@/lib/storefront/storage/theme-storage.types";
import { describe, expect, it, vi } from "vitest";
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
  const { themeToolchainForFramework } = await import("../theme-framework/theme-toolchains");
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
