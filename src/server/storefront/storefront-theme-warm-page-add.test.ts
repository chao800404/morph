// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { planNewThemePage } from "@/lib/storefront/compiler/theme-page-scaffold";
import { STARTER_THEME_FILES } from "@/lib/storefront/starter-theme-files";

const store = vi.hoisted(() => ({
  saveFile: vi.fn(),
  deleteFile: vi.fn(),
  getSourceGeneration: vi.fn(),
  listFiles: vi.fn(),
  getWorkspaceSnapshot: vi.fn(),
  getWorkspaceSnapshotWithGeneration: vi.fn(),
  readBinaryFile: vi.fn(),
}));
const revisions = vi.hoisted(() => ({ createRevision: vi.fn() }));
const recorded = vi.hoisted(() => ({
  readThemeFramework: vi.fn<() => Promise<string | null | undefined>>(),
  verifyThemeOwnership: vi.fn<() => Promise<boolean>>(),
}));
const ticketDal = vi.hoisted(() => ({
  next: vi.fn(),
  readConsistentContentSnapshot: vi.fn(),
}));
const previewServerSelection = vi.hoisted(() => ({
  createServerThemePreviewServer: vi.fn(),
}));
const startMock = vi.hoisted(() => vi.fn());

// Draft collections are read beside the Documents; these tests mock the
// DAL that read goes through, and are not about collections.
vi.mock("@/lib/storefront/service/storefront-collection-preview", () => ({
  readDraftCollections: vi.fn(async () => null),
}));
vi.mock("cloudflare:workers", () => ({
  env: { MORPH_THEME_PREVIEW_RUNTIME: "start" },
  waitUntil: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => {
  type Validator = (data: unknown) => unknown;
  type Handler = (args: {
    data: unknown;
    context: { user: { id: string } };
  }) => unknown;
  function builder(validator: Validator = (data) => data) {
    return {
      validator: (next: Validator) => builder(next),
      middleware: () => builder(validator),
      handler:
        (handler: Handler) =>
        ({ data }: { data: unknown }) =>
          handler({ data: validator(data), context: { user: { id: "u1" } } }),
    };
  }
  return {
    createServerFn: () => builder(),
    createServerOnlyFn: (fn: unknown) => fn,
  };
});

vi.mock("../middleware/auth.middleware", () => ({
  commerceAdminMiddleware: {},
}));

vi.mock("@/lib/storefront/storage/theme-storage.server", () => ({
  themeSourceStore: store,
  themeRevisionStore: revisions,
}));

vi.mock("@/lib/storefront/dal/storefront-theme-build.dal", () => ({
  storefrontThemeBuildDal: recorded,
}));

vi.mock("@/lib/storefront/dal/storefront-preview-content-ticket.dal", () => ({
  storefrontPreviewContentTicketDal: ticketDal,
}));

vi.mock("@/lib/storefront/service/theme-preview-server.factory", () => ({
  createServerThemePreviewServer:
    previewServerSelection.createServerThemePreviewServer,
}));

const { createStorefrontThemePage, syncAddedPagePreview } = await import(
  "./storefront-theme-files.serverFn"
);

type PageCreateResult = {
  success: boolean;
  error?: string;
  message: string;
  data?: {
    sourcePath: string;
    routePath: string;
    sourceGeneration?: number;
    previewSync?: {
      status: "applied" | "fallback" | "failed";
      reason?: string;
      attemptId?: string;
      sourceGeneration?: number;
      verifiedFixedPage?: {
        routePath: string;
        added: boolean;
        sourceGeneration: number;
      };
    };
  };
};

const callCreate = (data: unknown) =>
  (createStorefrontThemePage as unknown as (args: { data: unknown }) => Promise<PageCreateResult>)(
    { data },
  );

const starterEntries = STARTER_THEME_FILES.map((file) => ({
  ...file,
  id: `id-${file.path}`,
  version: 1,
}));

describe("createStorefrontThemePage with warmPreviewSync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    recorded.readThemeFramework.mockResolvedValue("tanstack-start");
    recorded.verifyThemeOwnership.mockResolvedValue(true);
    store.getWorkspaceSnapshotWithGeneration.mockResolvedValue({
      sourceGeneration: 10,
      entries: starterEntries,
    });
    const planned = planNewThemePage({
      requestedPath: "/journal",
      existingPaths: starterEntries.map((f) => f.path),
    });
    if (!planned.ok) throw new Error(planned.reason);
    store.saveFile.mockResolvedValue({
      id: "new-page-id",
      path: planned.sourcePath,
      content: planned.content,
      mimeType: "text/tsx",
      version: 1,
      sourceGeneration: 11,
    });
    ticketDal.next.mockResolvedValue(42);
    ticketDal.readConsistentContentSnapshot.mockResolvedValue({
      theme: { id: "th1", framework: "tanstack-start", previewRuntime: "start" },
      templates: [],
      pages: [],
      versions: "{}",
      d1SqlMs: 0.4,
    });
    previewServerSelection.createServerThemePreviewServer.mockReturnValue({
      enabled: true,
      kind: "cloudflare-sandbox",
      previewHostname: "showtrue.com.tw",
      server: { start: startMock },
      admitAddress: vi.fn(),
    });
  });

  it("commits the page and returns previewSync.status=applied when warm Full Start applies the route delta", async () => {
    startMock.mockResolvedValue({
      ok: true,
      attemptId: "att-warm-1",
      url: "https://pv.showtrue.com.tw",
      processId: "proc-1",
      readyMs: 120,
      timings: { totalMs: 650, reusedProcess: true },
      hoistedContentFields: [],
      warnings: [],
      logs: [],
      verifiedFixedPage: { routePath: "/journal", added: true },
    });

    const res = await callCreate({
      storefrontId: "sf1",
      themeId: "th1",
      routePath: "/journal",
      expectedSourceGeneration: 10,
      warmPreviewSync: true,
    });

    expect(res.success).toBe(true);
    expect(res.data?.sourceGeneration).toBe(11);
    expect(res.data?.routePath).toBe("/journal");
    expect(res.data?.previewSync).toMatchObject({
      status: "applied",
      attemptId: "att-warm-1",
      sourceGeneration: 11,
      verifiedFixedPage: {
        routePath: "/journal",
        added: true,
        sourceGeneration: 11,
      },
    });
    expect(startMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceGeneration: 11,
        previewRuntime: "start",
        warmRouteDeltaOnly: {
          addedSourcePath: "src/routes/journal.tsx",
          addedRoutePath: "/journal",
        },
      }),
    );
  });

  it("preserves committed page success and reports previewSync.status=failed when warm preview sync fails", async () => {
    startMock.mockResolvedValue({
      ok: false,
      attemptId: "att-fail-1",
      stage: "preview-server-start",
      errorMessage: "container busy",
      logs: [],
    });

    const res = await callCreate({
      storefrontId: "sf1",
      themeId: "th1",
      routePath: "/journal",
      expectedSourceGeneration: 10,
      warmPreviewSync: true,
    });

    expect(res.success).toBe(true);
    expect(res.data?.sourceGeneration).toBe(11);
    expect(res.data?.routePath).toBe("/journal");
    expect(res.data?.previewSync).toMatchObject({
      status: "failed",
      reason: "preview-server-start",
    });
  });

  it("returns previewSync.status=fallback without touching start when container warm fallback stage is reported", async () => {
    startMock.mockResolvedValue({
      ok: false,
      attemptId: "att-fb-1",
      stage: "preview-warm-fallback",
      errorMessage: "cold container",
      logs: [],
    });

    const res = await callCreate({
      storefrontId: "sf1",
      themeId: "th1",
      routePath: "/journal",
      expectedSourceGeneration: 10,
      warmPreviewSync: true,
    });

    expect(res.success).toBe(true);
    expect(res.data?.sourceGeneration).toBe(11);
    expect(res.data?.previewSync).toMatchObject({
      status: "fallback",
      reason: "preview-warm-fallback",
    });
  });
});

type PreviewSyncAnswer = {
  success: boolean;
  error?: string;
  message: string;
  data?: {
    opId: string;
    attempt: number;
    routePath: string;
    sourcePath: string;
    sourceGeneration: number;
    previewSync: NonNullable<NonNullable<PageCreateResult["data"]>["previewSync"]>;
  };
};

const callSync = (data: unknown) =>
  (syncAddedPagePreview as unknown as (args: { data: unknown }) => Promise<PreviewSyncAnswer>)(
    { data },
  );

describe("an added page's preview, asked for apart from the add", () => {
  const OP = "00000000-0000-4000-8000-0000000000a1";
  const planned = planNewThemePage({
    requestedPath: "/journal",
    existingPaths: starterEntries.map((f) => f.path),
  });
  if (!planned.ok) throw new Error(planned.reason);
  const journal = {
    id: "new-page-id",
    path: planned.sourcePath,
    content: planned.content,
    mimeType: "text/tsx",
    version: 1,
  };
  const asked = {
    storefrontId: "sf1",
    themeId: "th1",
    sourcePath: planned.sourcePath,
    routePath: "/journal",
    sourceGeneration: 11,
    opId: OP,
    attempt: 1,
  };
  const warmApplied = {
    ok: true,
    attemptId: "att-warm-1",
    url: "https://pv.showtrue.com.tw",
    processId: "proc-1",
    readyMs: 120,
    timings: { totalMs: 650, reusedProcess: true },
    hoistedContentFields: [],
    warnings: [],
    logs: [],
    verifiedFixedPage: { routePath: "/journal", added: true },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    recorded.readThemeFramework.mockResolvedValue("tanstack-start");
    recorded.verifyThemeOwnership.mockResolvedValue(true);
    store.getWorkspaceSnapshotWithGeneration.mockResolvedValue({
      sourceGeneration: 11,
      entries: [...starterEntries, journal],
    });
    store.saveFile.mockResolvedValue({ ...journal, sourceGeneration: 11 });
    ticketDal.next.mockResolvedValue(42);
    ticketDal.readConsistentContentSnapshot.mockResolvedValue({
      theme: { id: "th1", framework: "tanstack-start", previewRuntime: "start" },
      templates: [],
      pages: [],
      versions: "{}",
      d1SqlMs: 0.4,
    });
    previewServerSelection.createServerThemePreviewServer.mockReturnValue({
      enabled: true,
      kind: "cloudflare-sandbox",
      previewHostname: "showtrue.com.tw",
      server: { start: startMock },
      admitAddress: vi.fn(),
    });
    startMock.mockResolvedValue(warmApplied);
  });

  it("answers the add as soon as the page is committed, without starting the preview", async () => {
    store.getWorkspaceSnapshotWithGeneration.mockResolvedValue({
      sourceGeneration: 10,
      entries: starterEntries,
    });
    const res = (await callCreate({
      storefrontId: "sf1",
      themeId: "th1",
      routePath: "/journal",
      expectedSourceGeneration: 10,
      writeAttemptId: OP,
      warmPreviewSync: "separate",
    })) as PageCreateResult & { data?: { previewOpId?: string; file?: unknown } };

    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({
      sourcePath: planned.sourcePath,
      routePath: "/journal",
      sourceGeneration: 11,
      previewOpId: OP,
    });
    expect(res.data?.file).toBeTruthy();
    expect(res.data?.previewSync).toBeUndefined();
    expect(startMock).not.toHaveBeenCalled();
    expect(ticketDal.next).not.toHaveBeenCalled();
  });

  it("applies the route delta on the warm preview and names the add and attempt it answered", async () => {
    const res = await callSync(asked);

    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({
      opId: OP,
      attempt: 1,
      routePath: "/journal",
      sourcePath: planned.sourcePath,
      sourceGeneration: 11,
      previewSync: {
        status: "applied",
        attemptId: "att-warm-1",
        sourceGeneration: 11,
        verifiedFixedPage: {
          routePath: "/journal",
          added: true,
          sourceGeneration: 11,
        },
      },
    });
    expect(startMock).toHaveBeenCalledTimes(1);
    expect(startMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceGeneration: 11,
        previewRuntime: "start",
        warmRouteDeltaOnly: {
          addedSourcePath: planned.sourcePath,
          addedRoutePath: "/journal",
        },
      }),
    );
    // The page is never written again: this is the preview only.
    expect(store.saveFile).not.toHaveBeenCalled();
  });

  it.each([
    ["moved on", 12],
    ["is still behind", 10],
  ])(
    "answers superseded, and starts nothing, when the Theme's generation %s",
    async (_label, current) => {
      store.getWorkspaceSnapshotWithGeneration.mockResolvedValue({
        sourceGeneration: current,
        entries: [...starterEntries, journal],
      });

      const res = await callSync(asked);

      expect(res.success).toBe(true);
      expect(res.data).toMatchObject({
        opId: OP,
        attempt: 1,
        sourceGeneration: 11,
        previewSync: { status: "fallback", reason: "superseded" },
      });
      expect(startMock).not.toHaveBeenCalled();
      expect(ticketDal.next).not.toHaveBeenCalled();
    },
  );

  it("refuses a Theme the storefront does not have, before reading its files", async () => {
    recorded.readThemeFramework.mockResolvedValue(undefined);

    const res = await callSync(asked);

    expect(res).toMatchObject({ success: false, error: "NOT_FOUND" });
    expect(recorded.readThemeFramework).toHaveBeenCalledWith("sf1", "th1");
    expect(store.getWorkspaceSnapshotWithGeneration).not.toHaveBeenCalled();
    expect(startMock).not.toHaveBeenCalled();
  });

  it("refuses a Theme of another framework, as the add itself is refused", async () => {
    recorded.readThemeFramework.mockResolvedValue("astro");

    const res = await callSync(asked);

    expect(res).toMatchObject({
      success: false,
      error: "THEME_FRAMEWORK_UNAVAILABLE",
    });
    expect(store.getWorkspaceSnapshotWithGeneration).not.toHaveBeenCalled();
    expect(startMock).not.toHaveBeenCalled();
  });

  it("refuses a page whose file and address do not belong together", async () => {
    const res = await callSync({ ...asked, routePath: "/somewhere-else" });

    expect(res).toMatchObject({ success: false, error: "INVALID_PAGE_PATH" });
    expect(startMock).not.toHaveBeenCalled();
  });

  it("falls back, and starts nothing, when the page is no longer in the Theme", async () => {
    store.getWorkspaceSnapshotWithGeneration.mockResolvedValue({
      sourceGeneration: 11,
      entries: starterEntries,
    });

    const res = await callSync(asked);

    expect(res.success).toBe(true);
    expect(res.data?.previewSync).toMatchObject({
      status: "fallback",
      reason: "page-missing",
    });
    expect(startMock).not.toHaveBeenCalled();
  });

  it("falls back without a start when the preview is not a full Start one", async () => {
    ticketDal.readConsistentContentSnapshot.mockResolvedValue({
      theme: { id: "th1", framework: "tanstack-start", previewRuntime: "client" },
      templates: [],
      pages: [],
      versions: "{}",
      d1SqlMs: 0.4,
    });

    const res = await callSync(asked);

    expect(res.success).toBe(true);
    expect(res.data?.previewSync).toMatchObject({
      status: "fallback",
      reason: "not-full-start",
    });
    expect(startMock).not.toHaveBeenCalled();
  });

  it("reports a failed sync as its answer, the page untouched", async () => {
    startMock.mockResolvedValue({
      ok: false,
      attemptId: "att-fail-1",
      stage: "preview-server-start",
      errorMessage: "container busy",
      logs: [],
    });

    const res = await callSync(asked);

    expect(res.success).toBe(true);
    expect(res.data?.previewSync).toMatchObject({
      status: "failed",
      reason: "preview-server-start",
    });
    expect(store.saveFile).not.toHaveBeenCalled();
  });
});
