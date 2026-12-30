// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StorefrontThemeWorkspaceEntryDTO } from "@/lib/storefront/dto/storefront-theme-file.dto";

const state = vi.hoisted(() => ({
  session: { user: { id: "admin-1", role: "admin" } } as {
    user: { id: string; role: string };
  } | null,
  env: {} as Record<string, unknown>,
  order: [] as string[],
}));

const spies = vi.hoisted(() => ({
  verifyThemeOwnership: vi.fn(),
  nextTicket: vi.fn(),
  readDraftVersions: vi.fn(),
  findEditorContext: vi.fn(),
  listDraftDocuments: vi.fn(),
  createSnapshot: vi.fn(),
  getWorkspaceSnapshotWithGeneration: vi.fn(),
  getSourceGeneration: vi.fn(),
  getWorkspaceSnapshot: vi.fn(),
  readBinaryFile: vi.fn(),
  readCollectionDraftFingerprint: vi.fn(),
  start: vi.fn(),
}));

// Draft collections are read beside the Documents; these tests mock the
// DAL that read goes through, and are not about collections.
const { setPreviewSite } = vi.hoisted(() => ({
  setPreviewSite: vi.fn(async (_storefrontId: string) => undefined),
}));
vi.mock("@/lib/storefront/service/storefront-collection-preview", () => ({
  readDraftCollections: vi.fn(async () => null),
}));
vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-start")>();
  type Validator = (data: unknown) => unknown;
  type Middleware = {
    options: {
      server: (args: {
        next: (options?: { context?: object }) => Promise<unknown>;
        context: object;
      }) => Promise<unknown>;
    };
  };
  type Handler = (args: { data: unknown; context: object }) => unknown;
  function builder(
    validator: Validator = (data) => data,
    middlewares: readonly Middleware[] = [],
  ) {
    return {
      validator: (next: Validator) => builder(next, middlewares),
      middleware: (next: readonly Middleware[]) =>
        builder(validator, [...middlewares, ...next]),
      handler:
        (handler: Handler) =>
        async ({ data }: { data: unknown }) => {
          const validated = validator(data);
          const run = async (
            index: number,
            context: object,
          ): Promise<unknown> =>
            index === middlewares.length
              ? handler({ data: validated, context })
              : middlewares[index]!.options.server({
                  context,
                  next: (options) =>
                    run(index + 1, { ...context, ...options?.context }),
                });
          return run(0, {});
        },
    };
  }
  return { ...actual, createServerFn: () => builder() };
});
vi.mock("@tanstack/react-start/server", () => ({
  getRequest: () => new Request("http://localhost/_serverFn/x"),
}));
vi.mock("../auth/helpers", () => ({
  getAuthWithAdmin: () => ({
    api: { getSession: async () => state.session },
  }),
}));
vi.mock("cloudflare:workers", () => ({ env: state.env }));
vi.mock("@/lib/storefront/dal/storefront-theme.dal", () => ({
  storefrontThemeDal: { findEditorContext: spies.findEditorContext },
}));
vi.mock("@/lib/storefront/dal/storefront-theme-build.dal", () => ({
  storefrontThemeBuildDal: { verifyThemeOwnership: spies.verifyThemeOwnership },
}));
vi.mock("@/lib/storefront/dal/storefront-preview-content-ticket.dal", () => ({
  storefrontPreviewContentTicketDal: {
    next: spies.nextTicket,
    readDraftVersions: spies.readDraftVersions,
  },
}));
vi.mock("@/lib/storefront/dal/storefront-content-publication.dal", () => ({
  storefrontContentPublicationDal: {
    readCollectionDraftFingerprint: spies.readCollectionDraftFingerprint,
  },
}));
vi.mock("@/lib/storefront/dal/storefront-page.dal", () => ({
  storefrontPageDal: { listDraftDocuments: spies.listDraftDocuments },
}));
vi.mock("@/lib/storefront/compiler/theme-preview-content", () => ({
  createThemePreviewContentSnapshot: spies.createSnapshot,
  previewContentDigest: async () => "digest",
}));
vi.mock("./preview-media-urls", () => ({
  withSignedPreviewMedia: async (content: unknown) => content,
}));
vi.mock("@/lib/storefront/storage/theme-storage.server", () => ({
  themeSourceStore: {
    getWorkspaceSnapshotWithGeneration:
      spies.getWorkspaceSnapshotWithGeneration,
    getSourceGeneration: spies.getSourceGeneration,
    getWorkspaceSnapshot: spies.getWorkspaceSnapshot,
    readBinaryFile: spies.readBinaryFile,
  },
}));
vi.mock("@/lib/storefront/service/theme-build-service.factory", () => ({
  astroThemesEnabled: () => false,
  nativeStartBuildEnabled: () => false,
}));
vi.mock("@/lib/storefront/service/preview-session", () => ({
  previewSession: async () => ({ setSite: setPreviewSite }),
}));
vi.mock("@/lib/storefront/service/theme-preview-server.factory", () => ({
  createServerThemePreviewServer: () => ({
    enabled: true,
    kind: "cloudflare-sandbox",
    previewHostname: "pv-test.example.com",
    server: { start: spies.start, stop: vi.fn() },
    admitAddress: ({ url }: { url: string }) => ({
      ok: true,
      url,
      origin: new URL(url).origin,
    }),
  }),
}));

const { startThemePreviewServer } = await import(
  "./storefront-theme-preview-server.serverFn"
);
const { storefrontPreviewContentTicketDal } = await import(
  "@/lib/storefront/dal/storefront-preview-content-ticket.dal"
);

const STOREFRONT = "11111111-1111-4111-8111-111111111111";
const THEME = "22222222-2222-4222-8222-222222222222";
const INPUT = { storefrontId: STOREFRONT, themeId: THEME };

const TEXT_ENTRY: StorefrontThemeWorkspaceEntryDTO = {
  id: "f1",
  storefrontId: STOREFRONT,
  themeId: THEME,
  path: "src/routes/index.tsx",
  content: "export default function Home() { return null; }",
  mimeType: "text/tsx",
  isEntry: true,
  version: 2,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const BINARY_ENTRY: StorefrontThemeWorkspaceEntryDTO = {
  id: "f2",
  storefrontId: STOREFRONT,
  themeId: THEME,
  path: "public/logo.png",
  encoding: "binary",
  blobDigest: "c".repeat(64),
  sizeBytes: 42,
  mimeType: "image/png",
  isEntry: false,
  version: 3,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  state.order.length = 0;
  state.session = { user: { id: "admin-1", role: "admin" } };
  spies.verifyThemeOwnership.mockImplementation(async () => {
    state.order.push("verifyThemeOwnership");
    return true;
  });
  spies.nextTicket.mockImplementation(async () => {
    state.order.push("nextTicket");
    return 7;
  });
  spies.getWorkspaceSnapshotWithGeneration.mockImplementation(async () => {
    state.order.push("getWorkspaceSnapshotWithGeneration");
    return { sourceGeneration: 9, entries: [BINARY_ENTRY, TEXT_ENTRY] };
  });
  spies.findEditorContext.mockImplementation(async () => {
    state.order.push("findEditorContext");
    return {
      storefront: { id: STOREFRONT },
      theme: { id: THEME, framework: "tanstack-start", previewRuntime: "start" },
      templates: [],
    };
  });
  spies.listDraftDocuments.mockImplementation(async () => {
    state.order.push("listDraftDocuments");
    return [];
  });
  spies.readDraftVersions.mockImplementation(async () => {
    state.order.push("readDraftVersions");
    return "versions";
  });
  spies.readCollectionDraftFingerprint.mockImplementation(async () => {
    state.order.push("readCollectionDraftFingerprint");
    return "drafts-1";
  });
  spies.createSnapshot.mockResolvedValue({});
  spies.readBinaryFile.mockResolvedValue(new Uint8Array([1, 2, 3]));
  spies.start.mockResolvedValue({
    ok: true,
    url: "https://pv-test.example.com/",
    attemptId: "attempt-1",
    readyMs: 100,
    timings: {},
    hoistedContentFields: [],
  });
});

describe("startThemePreviewServer preflight parallelization", () => {
  it("runs getWorkspaceSnapshotWithGeneration in parallel with ticket acquisition while keeping content reads ordered after ticket, and logs preflight timings", async () => {
    let releaseTicket!: () => void;
    const ticketHeld = new Promise<void>((resolve) => {
      releaseTicket = resolve;
    });
    spies.verifyThemeOwnership.mockImplementation(async () => {
      state.order.push("verifyThemeOwnership:start");
      await ticketHeld;
      state.order.push("verifyThemeOwnership:end");
      return true;
    });

    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const pending = (
      startThemePreviewServer as unknown as (args: {
        data: typeof INPUT;
      }) => Promise<{ success: boolean }>
    )({ data: INPUT });

    // The snapshot read must start even though the ticket is still held. Wait
    // for that signal (bounded) instead of a fixed sleep, which flaked under
    // CI load. Then give the event loop a few turns so the "content reads must
    // NOT have started" assertions below can still catch an early start.
    await vi.waitFor(
      () => {
        expect(spies.getWorkspaceSnapshotWithGeneration).toHaveBeenCalled();
      },
      { timeout: 5000, interval: 5 },
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(spies.getWorkspaceSnapshotWithGeneration).toHaveBeenCalledWith(
      STOREFRONT,
      THEME,
    );
    expect(spies.findEditorContext).not.toHaveBeenCalled();
    expect(spies.listDraftDocuments).not.toHaveBeenCalled();
    expect(spies.readDraftVersions).not.toHaveBeenCalled();

    releaseTicket();
    const res = await pending;
    expect(res.success).toBe(true);

    // Content reads happen strictly after ticket issuance (`nextTicket`).
    const ticketDoneAt = state.order.indexOf("nextTicket");
    expect(ticketDoneAt).toBeGreaterThan(-1);
    expect(state.order.indexOf("listDraftDocuments")).toBeGreaterThan(
      ticketDoneAt,
    );
    expect(state.order.indexOf("readDraftVersions")).toBeGreaterThan(
      ticketDoneAt,
    );

    // Non-batched readAtSourceGeneration calls were NOT used.
    expect(spies.getSourceGeneration).not.toHaveBeenCalled();
    expect(spies.getWorkspaceSnapshot).not.toHaveBeenCalled();

    // Binary reference + versions + sourceGeneration passed to server.start.
    expect(spies.start).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceGeneration: 9,
        fileVersions: {
          "public/logo.png": 3,
          "src/routes/index.tsx": 2,
        },
        files: expect.arrayContaining([
          expect.objectContaining({ path: "src/routes/index.tsx" }),
          expect.objectContaining({
            path: "public/logo.png",
            binary: {
              digest: "c".repeat(64),
              sizeBytes: 42,
            },
          }),
        ]),
      }),
    );

    // `[preview-observe] preview-preflight` logged with breakdown.
    const preflightCall = infoSpy.mock.calls.find(
      (call) => call[0] === "[preview-observe] preview-preflight",
    );
    expect(preflightCall).toBeDefined();
    const logged = JSON.parse(String(preflightCall![1]));
    expect(logged).toMatchObject({
      batchedSnapshot: true,
      entryCount: 2,
      sourceGeneration: 9,
    });
    expect(typeof logged.ticketMs).toBe("number");
    expect(typeof logged.contentMs).toBe("number");
    expect(typeof logged.snapshotMs).toBe("number");
    expect(typeof logged.preflightMs).toBe("number");
    infoSpy.mockRestore();
  });

  it("names the collection drafts it read before the drafts themselves, and starts without them when they cannot be read", async () => {
    const start = startThemePreviewServer as unknown as (args: {
      data: typeof INPUT;
    }) => Promise<{
      success: boolean;
      data?: { collectionDrafts: string | null };
    }>;
    // Slow, so a content read that did not wait for it would come first.
    spies.readCollectionDraftFingerprint.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      state.order.push("readCollectionDraftFingerprint");
      return "drafts-1";
    });
    const named = await start({ data: INPUT });
    expect(named).toMatchObject({
      success: true,
      data: { collectionDrafts: "drafts-1" },
    });
    expect(spies.readCollectionDraftFingerprint).toHaveBeenCalledWith(
      STOREFRONT,
    );
    expect(state.order.indexOf("readCollectionDraftFingerprint")).toBeLessThan(
      state.order.indexOf("listDraftDocuments"),
    );

    spies.readCollectionDraftFingerprint.mockRejectedValueOnce(new Error("D1"));
    expect(await start({ data: INPUT })).toMatchObject({
      success: true,
      data: { collectionDrafts: null },
    });
  });

  it("does not read content drafts or start the container when ticket fails ownership", async () => {
    spies.verifyThemeOwnership.mockResolvedValue(false);

    const res = await (
      startThemePreviewServer as unknown as (args: {
        data: typeof INPUT;
      }) => Promise<{ success: boolean; error?: string }>
    )({ data: INPUT });

    expect(res).toMatchObject({ success: false, error: "NOT_FOUND" });
    expect(spies.findEditorContext).not.toHaveBeenCalled();
    expect(spies.listDraftDocuments).not.toHaveBeenCalled();
    expect(spies.readDraftVersions).not.toHaveBeenCalled();
    expect(spies.start).not.toHaveBeenCalled();
  });

  it("does not start the container when batched workspace snapshot fails ownership or is missing", async () => {
    spies.getWorkspaceSnapshotWithGeneration.mockResolvedValue(null);

    const res = await (
      startThemePreviewServer as unknown as (args: {
        data: typeof INPUT;
      }) => Promise<{ success: boolean; error?: string }>
    )({ data: INPUT });

    expect(res).toMatchObject({ success: false, error: "NOT_FOUND" });
    expect(spies.start).not.toHaveBeenCalled();
  });

  it("uses single-batch readConsistentContentSnapshot strictly after ticket issuance and logs D1/assemble/signMedia/hash breakdown", async () => {
    type ConsistentSnapshot = Awaited<
      ReturnType<
        NonNullable<
          typeof storefrontPreviewContentTicketDal.readConsistentContentSnapshot
        >
      >
    >;
    const readConsistentContentSnapshot = vi.fn<
      () => Promise<ConsistentSnapshot>
    >(async () => {
      state.order.push("readConsistentContentSnapshot");
      return {
        theme: {
          id: THEME,
          framework: "tanstack-start",
          previewRuntime: "start",
          starterVersion: undefined,
        },
        templates: [],
        pages: [],
        versions: "versions-batched",
        d1SqlMs: 2.34,
      };
    });
    const mutableTicketDal = storefrontPreviewContentTicketDal as unknown as {
      readConsistentContentSnapshot?: typeof readConsistentContentSnapshot;
    };
    mutableTicketDal.readConsistentContentSnapshot =
      readConsistentContentSnapshot;
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      const res = await (
        startThemePreviewServer as unknown as (args: {
          data: typeof INPUT;
        }) => Promise<{ success: boolean }>
      )({ data: INPUT });
      expect(res.success).toBe(true);

      const ticketIdx = state.order.indexOf("nextTicket");
      const contentIdx = state.order.indexOf("readConsistentContentSnapshot");
      expect(ticketIdx).toBeGreaterThan(-1);
      expect(contentIdx).toBeGreaterThan(ticketIdx);
      expect(spies.findEditorContext).not.toHaveBeenCalled();
      expect(spies.listDraftDocuments).not.toHaveBeenCalled();
      expect(spies.readDraftVersions).not.toHaveBeenCalled();

      const preflightCall = infoSpy.mock.calls.find(
        (call) => call[0] === "[preview-observe] preview-preflight",
      );
      expect(preflightCall).toBeDefined();
      const logged = JSON.parse(String(preflightCall![1]));
      expect(logged).toMatchObject({
        batchedSnapshot: true,
        batchedContent: true,
        contentD1SqlMs: 2.34,
      });
      expect(typeof logged.contentD1Ms).toBe("number");
      expect(typeof logged.contentAssembleMs).toBe("number");
      expect(typeof logged.contentSignMediaMs).toBe("number");
      expect(typeof logged.contentHashMs).toBe("number");

      readConsistentContentSnapshot.mockResolvedValueOnce(null);
      const missingRes = await (
        startThemePreviewServer as unknown as (args: {
          data: typeof INPUT;
        }) => Promise<{ success: boolean; error?: string }>
      )({ data: INPUT });
      expect(missingRes).toMatchObject({ success: false, error: "NOT_FOUND" });
      expect(spies.start).toHaveBeenCalledTimes(1);
    } finally {
      delete mutableTicketDal.readConsistentContentSnapshot;
      infoSpy.mockRestore();
    }
  });

  it("says whose site it is before the container starts, and starts it regardless", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const call = startThemePreviewServer as unknown as (args: {
      data: typeof INPUT;
    }) => Promise<{ success: boolean }>;
    setPreviewSite.mockClear();
    spies.start.mockClear();
    await call({ data: INPUT });
    expect(setPreviewSite).toHaveBeenCalledWith(STOREFRONT);
    expect(setPreviewSite.mock.invocationCallOrder[0]).toBeLessThan(
      spies.start.mock.invocationCallOrder[0]!,
    );
    spies.start.mockClear();
    setPreviewSite.mockRejectedValueOnce(new Error("no object"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await call({ data: INPUT });
    expect(spies.start).toHaveBeenCalledTimes(1);
  });

  it("defers empty uninitialized Start Starter before touching a container when deferIfStarterUninitialized=true", async () => {
    type ConsistentSnapshot = Awaited<
      ReturnType<
        NonNullable<
          typeof storefrontPreviewContentTicketDal.readConsistentContentSnapshot
        >
      >
    >;
    const readConsistentContentSnapshot = vi.fn<
      () => Promise<ConsistentSnapshot>
    >();
    const mutableTicketDal = storefrontPreviewContentTicketDal as unknown as {
      readConsistentContentSnapshot?: typeof readConsistentContentSnapshot;
    };
    mutableTicketDal.readConsistentContentSnapshot =
      readConsistentContentSnapshot;
    const call = startThemePreviewServer as unknown as (args: {
      data: typeof INPUT & { deferIfStarterUninitialized?: boolean };
    }) => Promise<{ success: boolean; error?: string }>;
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      spies.getWorkspaceSnapshotWithGeneration.mockResolvedValue({
        sourceGeneration: 1,
        entries: [],
      });
      // Empty Start theme with an older Starter version (state === "available")
      // awaits `ensureStoredStarterPreview`, so defer before touching a container.
      readConsistentContentSnapshot.mockResolvedValueOnce({
        theme: {
          id: THEME,
          framework: null,
          previewRuntime: "start",
          starterVersion: 1,
        },
        templates: [],
        pages: [],
        versions: "v1",
        d1SqlMs: 0.5,
      });
      expect(
        await call({ data: { ...INPUT, deferIfStarterUninitialized: true } }),
      ).toMatchObject({
        success: false,
        error: "PREVIEW_STARTER_INITIALIZING",
      });
      expect(spies.start).not.toHaveBeenCalled();

      // Empty Start theme with unset/pending starterVersion is not provisioned
      // on editor open, so return THEME_EMPTY immediately without deferring.
      readConsistentContentSnapshot.mockResolvedValueOnce({
        theme: {
          id: THEME,
          framework: null,
          previewRuntime: "start",
          starterVersion: undefined,
        },
        templates: [],
        pages: [],
        versions: "v1",
        d1SqlMs: 0.5,
      });
      expect(
        await call({ data: { ...INPUT, deferIfStarterUninitialized: true } }),
      ).toMatchObject({
        success: false,
        error: "THEME_EMPTY",
      });
      expect(spies.start).not.toHaveBeenCalled();

      // Without defer flag, returns THEME_EMPTY so caller never loops.
      readConsistentContentSnapshot.mockResolvedValueOnce({
        theme: {
          id: THEME,
          framework: null,
          previewRuntime: "start",
          starterVersion: 1,
        },
        templates: [],
        pages: [],
        versions: "v1",
        d1SqlMs: 0.5,
      });
      expect(await call({ data: INPUT })).toMatchObject({
        success: false,
        error: "THEME_EMPTY",
      });
      expect(spies.start).not.toHaveBeenCalled();

      // Empty Astro theme is never deferred as Start Starter.
      readConsistentContentSnapshot.mockResolvedValueOnce({
        theme: {
          id: THEME,
          framework: "astro",
          previewRuntime: null,
          starterVersion: undefined,
        },
        templates: [],
        pages: [],
        versions: "v1",
        d1SqlMs: 0.5,
      });
      expect(
        await call({ data: { ...INPUT, deferIfStarterUninitialized: true } }),
      ).toMatchObject({
        success: false,
        error: "THEME_EMPTY",
      });
      expect(spies.start).not.toHaveBeenCalled();

      // Non-empty older Start Starter starts immediately without deferring.
      spies.getWorkspaceSnapshotWithGeneration.mockResolvedValueOnce({
        sourceGeneration: 2,
        entries: [TEXT_ENTRY],
      });
      readConsistentContentSnapshot.mockResolvedValueOnce({
        theme: {
          id: THEME,
          framework: null,
          previewRuntime: "start",
          starterVersion: 1,
        },
        templates: [],
        pages: [],
        versions: "v2",
        d1SqlMs: 0.5,
      });
      expect(
        await call({ data: { ...INPUT, deferIfStarterUninitialized: true } }),
      ).toMatchObject({ success: true });
      expect(spies.start).toHaveBeenCalledTimes(1);
    } finally {
      delete mutableTicketDal.readConsistentContentSnapshot;
      infoSpy.mockRestore();
    }
  });
});
