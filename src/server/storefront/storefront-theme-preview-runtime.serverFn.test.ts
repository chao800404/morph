// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { classifyAuthFailure } from "@/lib/auth/auth-failure";

/**
 * The Live Preview runtime a Theme records (R-0, R1), through the real
 * server function handlers and the real `commerceAdminMiddleware`:
 * `createServerFn` is replaced with a stand-in that runs the validator, then
 * each middleware the function declares, then the handler. Only the session
 * lookup and what lies beyond the DAL / preview transport are stubbed.
 */

const state = vi.hoisted(() => ({
  session: null as { user: { id: string; role: string } } | null,
  env: {} as Record<string, unknown>,
}));

const source = vi.hoisted(() => ({ generation: 7 }));

const dal = vi.hoisted(() => ({
  setPreviewRuntime: vi.fn(),
  setFramework: vi.fn(),
  findEditorContext: vi.fn(),
  verifyThemeOwnership: vi.fn(),
  nextTicket: vi.fn(),
  start: vi.fn(),
  applyFiles: vi.fn(),
  listSavedFiles: vi.fn(),
  readOwnedFramework: vi.fn(),
}));

// Draft collections are read beside the Documents; these tests mock the
// DAL that read goes through, and are not about collections.
vi.mock("@/lib/storefront/service/storefront-collection-preview", () => ({
  readDraftCollections: vi.fn(async () => null),
}));
vi.mock("@/lib/storefront/dal/storefront-theme-file.dal", () => ({
  storefrontThemeFileDal: {
    listSavedFiles: dal.listSavedFiles,
    readOwnedFramework: dal.readOwnedFramework,
  },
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
  storefrontThemeDal: {
    setPreviewRuntime: dal.setPreviewRuntime,
    setFramework: dal.setFramework,
    findEditorContext: dal.findEditorContext,
  },
}));
vi.mock("@/lib/storefront/dal/storefront-theme-build.dal", () => ({
  storefrontThemeBuildDal: { verifyThemeOwnership: dal.verifyThemeOwnership },
}));
vi.mock("@/lib/storefront/dal/storefront-preview-content-ticket.dal", () => ({
  storefrontPreviewContentTicketDal: {
    next: dal.nextTicket,
    readDraftVersions: async () => "versions",
  },
}));
vi.mock("@/lib/storefront/dal/storefront-page.dal", () => ({
  storefrontPageDal: { listDraftDocuments: async () => [] },
}));
vi.mock("@/lib/storefront/compiler/theme-preview-content", () => ({
  createThemePreviewContentSnapshot: async () => ({}),
  previewContentDigest: async () => "digest",
}));
vi.mock("./preview-media-urls", () => ({
  withSignedPreviewMedia: async (content: unknown) => content,
}));
vi.mock("@/lib/storefront/storage/theme-storage.server", () => ({
  themeSourceStore: {
    getSourceGeneration: async () => source.generation,
    getWorkspaceSnapshot: async () => [
      { path: "src/routes/index.tsx", content: "", version: 1 },
    ],
    readBinaryFile: async () => new Uint8Array(),
  },
}));
vi.mock("@/lib/storefront/service/theme-preview-workspace-files", () => ({
  themePreviewWorkspaceInput: () => ({
    files: [],
    entry: "src/routes/index.tsx",
    fileVersions: {},
    loadBinary: async () => new Uint8Array(),
  }),
  themePreviewEntry: (entry: string) => ({ ok: true, entry }),
}));
vi.mock("@/lib/storefront/service/theme-build-service.factory", async () => {
  // The real gate, read from the stubbed bindings (cleared before each test,
  // so it is off unless a test opens it); only the factory around it is not
  // loaded.
  const { astroThemesEnabled } = await vi.importActual<
    typeof import("@/lib/storefront/service/astro-themes-enabled")
  >("@/lib/storefront/service/astro-themes-enabled");
  return { astroThemesEnabled, nativeStartBuildEnabled: () => false };
});
vi.mock("@/lib/storefront/service/theme-preview-server.factory", () => ({
  createServerThemePreviewServer: () => ({
    enabled: true,
    kind: "local-sidecar",
    previewHostname: "127.0.0.1",
    server: { start: dal.start, stop: vi.fn() },
    applyFiles: dal.applyFiles,
    admitAddress: ({ url }: { url: string }) => ({
      ok: true,
      url,
      origin: new URL(url).origin,
    }),
  }),
}));

const {
  applyThemePreviewFiles,
  setThemeFramework,
  setThemePreviewRuntime,
  startThemePreviewServer,
} = await import("./storefront-theme-preview-server.serverFn");

const STOREFRONT = "11111111-1111-4111-8111-111111111111";
const THEME = "22222222-2222-4222-8222-222222222222";

type Result = {
  success: boolean;
  error?: string;
  message: string;
  data?: Record<string, unknown>;
};
const call = (fn: unknown, data: unknown) =>
  (fn as (args: { data: unknown }) => Promise<Result>)({ data });

/** The auth refusal a call ended in, or null when it reached its handler. */
async function refusalOf(fn: unknown, data: unknown) {
  try {
    await call(fn, data);
    return null;
  } catch (error) {
    return classifyAuthFailure(error);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  state.session = { user: { id: "admin-1", role: "admin" } };
  for (const key of Object.keys(state.env)) delete state.env[key];
  dal.verifyThemeOwnership.mockResolvedValue(true);
  dal.nextTicket.mockResolvedValue(1);
  dal.start.mockResolvedValue({
    ok: true,
    url: "http://127.0.0.1:5173/",
    attemptId: "attempt",
    readyMs: 0,
    timings: {},
    hoistedContentFields: [],
  });
});

describe("setThemeFramework", () => {
  const input = {
    storefrontId: STOREFRONT,
    themeId: THEME,
    framework: "astro",
    expectedFramework: null,
  };
  const FLAG = { MORPH_ASTRO_THEMES: "1" };
  const open = (bindings: Record<string, unknown> = FLAG) =>
    Object.assign(state.env, bindings);

  it("records Astro for the storefront and Theme asked for, while the gate is on", async () => {
    open();
    dal.setFramework.mockResolvedValue({ ok: true, framework: "astro" });
    const result = await call(setThemeFramework, input);
    expect(result).toMatchObject({
      success: true,
      data: { framework: "astro", previewRuntime: null },
    });
    expect(dal.setFramework).toHaveBeenCalledTimes(1);
    expect(dal.setFramework).toHaveBeenCalledWith({
      storefrontId: STOREFRONT,
      themeId: THEME,
      framework: "astro",
      expectedFramework: null,
    });
  });

  it("is open on a deployment that says it is staging, with both keys", async () => {
    open({ ...FLAG, ENVIRONMENT: "production", MORPH_DEPLOY_STAGE: "staging" });
    dal.setFramework.mockResolvedValue({ ok: true, framework: "astro" });
    expect(await call(setThemeFramework, input)).toMatchObject({
      success: true,
    });
  });

  it.each([
    ["nothing is set", {}],
    ["production has the flag and no stage", { ...FLAG, ENVIRONMENT: "production" }],
    [
      "production has the flag and another stage",
      { ...FLAG, ENVIRONMENT: "production", MORPH_DEPLOY_STAGE: "production" },
    ],
    [
      "staging has no flag",
      { ENVIRONMENT: "production", MORPH_DEPLOY_STAGE: "staging" },
    ],
  ])("is refused as unavailable when %s, and the DAL is not called", async (_label, bindings) => {
    open(bindings);
    const result = await call(setThemeFramework, input);
    expect(result).toMatchObject({
      success: false,
      error: "THEME_FRAMEWORK_UNAVAILABLE",
    });
    expect(dal.setFramework).not.toHaveBeenCalled();
  });

  it("answers unavailable before it says anything about the input, while the gate is off", async () => {
    const result = await call(setThemeFramework, { framework: "vue" });
    expect(result).toMatchObject({
      success: false,
      error: "THEME_FRAMEWORK_UNAVAILABLE",
    });
    expect(dal.setFramework).not.toHaveBeenCalled();
  });

  it("refuses a caller who is not signed in, before the gate or the DAL", async () => {
    open();
    state.session = null;
    expect(await refusalOf(setThemeFramework, input)).toBe("AUTH_REQUIRED");
    expect(dal.setFramework).not.toHaveBeenCalled();
  });

  it("refuses a signed-in account that is not an administrator", async () => {
    open();
    state.session = { user: { id: "user-1", role: "user" } };
    expect(await refusalOf(setThemeFramework, input)).toBe("ACCESS_DENIED");
    expect(dal.setFramework).not.toHaveBeenCalled();
  });

  it.each([[null], ["tanstack-start"], ["Astro"], [""], [undefined]])(
    "refuses %j as the framework without writing: the only direction is to astro",
    async (framework) => {
      open();
      const result = await call(setThemeFramework, { ...input, framework });
      expect(result).toMatchObject({ success: false, error: "INVALID_INPUT" });
      expect(dal.setFramework).not.toHaveBeenCalled();
    },
  );

  it.each([["astro"], ["tanstack-start"], [""], [undefined]])(
    "refuses %j as the expected framework without writing: only a Theme recording none is switched",
    async (expectedFramework) => {
      open();
      const { expectedFramework: _omitted, ...rest } = input;
      const result = await call(
        setThemeFramework,
        expectedFramework === undefined ? rest : { ...rest, expectedFramework },
      );
      expect(result).toMatchObject({ success: false, error: "INVALID_INPUT" });
      expect(dal.setFramework).not.toHaveBeenCalled();
    },
  );

  it("answers a Theme that already records a framework as a conflict, with what it records", async () => {
    open();
    dal.setFramework.mockResolvedValue({
      ok: false,
      error: "THEME_FRAMEWORK_CONFLICT",
      framework: "astro",
    });
    const result = await call(setThemeFramework, input);
    expect(result).toMatchObject({
      success: false,
      error: "THEME_FRAMEWORK_CONFLICT",
      framework: "astro",
    });
  });

  it("answers not found for a Theme this storefront does not have", async () => {
    open();
    dal.setFramework.mockResolvedValue(null);
    expect(await call(setThemeFramework, input)).toMatchObject({
      success: false,
      error: "NOT_FOUND",
    });
  });

  it("passes on the DAL's own refusal of anything but astro", async () => {
    open();
    dal.setFramework.mockResolvedValue({
      ok: false,
      error: "THEME_FRAMEWORK_UNSUPPORTED",
    });
    expect(await call(setThemeFramework, input)).toMatchObject({
      success: false,
      error: "THEME_FRAMEWORK_UNSUPPORTED",
    });
  });
});

describe("setThemePreviewRuntime", () => {
  const input = {
    storefrontId: STOREFRONT,
    themeId: THEME,
    previewRuntime: "start",
    expectedPreviewRuntime: null,
  };

  it("clears the record back to inherited, under the same compare-and-set", async () => {
    dal.setPreviewRuntime.mockResolvedValue({ ok: true, previewRuntime: null });
    const result = await call(setThemePreviewRuntime, {
      ...input,
      previewRuntime: null,
      expectedPreviewRuntime: "start",
    });
    expect(result).toMatchObject({
      success: true,
      data: { previewRuntime: null },
    });
    expect(dal.setPreviewRuntime).toHaveBeenCalledWith({
      storefrontId: STOREFRONT,
      themeId: THEME,
      previewRuntime: null,
      expectedPreviewRuntime: "start",
    });
  });

  it("answers a stale expected value as a conflict, with the value recorded now", async () => {
    dal.setPreviewRuntime.mockResolvedValue({
      ok: false,
      error: "PREVIEW_RUNTIME_CONFLICT",
      previewRuntime: "client",
    });
    const result = await call(setThemePreviewRuntime, input);
    expect(result).toMatchObject({
      success: false,
      error: "PREVIEW_RUNTIME_CONFLICT",
      previewRuntime: "client",
    });
  });

  it("refuses a write that does not say what it expected", async () => {
    const { expectedPreviewRuntime: _omitted, ...blind } = input;
    const result = await call(setThemePreviewRuntime, blind);
    expect(result).toMatchObject({ success: false, error: "INVALID_INPUT" });
    expect(dal.setPreviewRuntime).not.toHaveBeenCalled();
  });

  it("records the runtime for the storefront and Theme asked for", async () => {
    dal.setPreviewRuntime.mockResolvedValue({
      ok: true,
      previewRuntime: "start",
    });
    const result = await call(setThemePreviewRuntime, input);
    expect(result).toMatchObject({
      success: true,
      data: { previewRuntime: "start" },
    });
    expect(dal.setPreviewRuntime).toHaveBeenCalledWith({
      storefrontId: STOREFRONT,
      themeId: THEME,
      previewRuntime: "start",
      expectedPreviewRuntime: null,
    });
  });

  it("refuses a caller who is not signed in, before anything is read", async () => {
    state.session = null;
    expect(await refusalOf(setThemePreviewRuntime, input)).toBe(
      "AUTH_REQUIRED",
    );
    expect(dal.setPreviewRuntime).not.toHaveBeenCalled();
  });

  it("refuses a signed-in account that is not an administrator", async () => {
    state.session = { user: { id: "user-1", role: "user" } };
    expect(await refusalOf(setThemePreviewRuntime, input)).toBe(
      "ACCESS_DENIED",
    );
    expect(dal.setPreviewRuntime).not.toHaveBeenCalled();
  });

  it("answers not found for a Theme this storefront does not have", async () => {
    // The DAL scopes its read and its write by both ids (see its tests).
    dal.setPreviewRuntime.mockResolvedValue(null);
    const result = await call(setThemePreviewRuntime, input);
    expect(result).toMatchObject({ success: false, error: "NOT_FOUND" });
  });

  it.each([["server"], [""], [undefined], ["START"]])(
    "refuses %j as a runtime without writing",
    async (previewRuntime) => {
      const result = await call(setThemePreviewRuntime, {
        ...input,
        previewRuntime,
      });
      expect(result).toMatchObject({ success: false, error: "INVALID_INPUT" });
      expect(dal.setPreviewRuntime).not.toHaveBeenCalled();
    },
  );

  it.each([["server"], [""], ["START"]])(
    "refuses %j as the expected runtime without writing",
    async (expectedPreviewRuntime) => {
      const result = await call(setThemePreviewRuntime, {
        ...input,
        expectedPreviewRuntime,
      });
      expect(result).toMatchObject({ success: false, error: "INVALID_INPUT" });
      expect(dal.setPreviewRuntime).not.toHaveBeenCalled();
    },
  );

  it("refuses ids that are not ids without writing", async () => {
    const result = await call(setThemePreviewRuntime, {
      ...input,
      themeId: "theme-a",
    });
    expect(result).toMatchObject({ success: false, error: "INVALID_INPUT" });
    expect(dal.setPreviewRuntime).not.toHaveBeenCalled();
  });

  it("refuses start for an Astro Theme", async () => {
    dal.setPreviewRuntime.mockResolvedValue({
      ok: false,
      error: "PREVIEW_RUNTIME_UNSUPPORTED",
    });
    const result = await call(setThemePreviewRuntime, input);
    expect(result).toMatchObject({
      success: false,
      error: "PREVIEW_RUNTIME_UNSUPPORTED",
    });
  });

  // Option B: leaving start is refused while the Theme holds a module only
  // the full Start preview can run, and a switch whose check was overtaken by
  // a source change says so. Expected, read from the code (not run): RED
  // today (no paths, no generation, and the Astro message for both).
  it("answers a switch away from start refused for a Start-only module with its own code and the paths", async () => {
    dal.setPreviewRuntime.mockResolvedValue({
      ok: false,
      error: "PREVIEW_RUNTIME_START_REQUIRED",
      paths: ["src/morph/content.ts"],
    });
    const result = await call(setThemePreviewRuntime, {
      ...input,
      previewRuntime: "client",
      expectedPreviewRuntime: "start",
    });
    expect(result).toMatchObject({
      success: false,
      error: "PREVIEW_RUNTIME_START_REQUIRED",
      paths: ["src/morph/content.ts"],
    });
    expect(result.message).toContain("src/morph/content.ts");
    expect(result.message).not.toContain("Only a TanStack Start Theme");
  });

  it("answers a switch overtaken by a source change as that conflict, with the generation now", async () => {
    dal.setPreviewRuntime.mockResolvedValue({
      ok: false,
      error: "PREVIEW_RUNTIME_SOURCE_CHANGED",
      sourceGeneration: 9,
    });
    const result = await call(setThemePreviewRuntime, {
      ...input,
      previewRuntime: "client",
      expectedPreviewRuntime: "start",
    });
    expect(result).toMatchObject({
      success: false,
      error: "PREVIEW_RUNTIME_SOURCE_CHANGED",
      sourceGeneration: 9,
    });
    expect(result.message).not.toContain("Only a TanStack Start Theme");
  });
});

describe("the runtime startThemePreviewServer starts the preview with", () => {
  const editorContext = (previewRuntime: "client" | "start" | null) => ({
    storefront: { id: STOREFRONT },
    theme: { id: THEME, framework: null, previewRuntime },
    templates: [],
  });

  // recorded × MORPH_THEME_PREVIEW_RUNTIME → what the transport is given
  // (`client` is passed as nothing, as before) and the refresh it implies.
  it.each([
    ["start", "start", "start", "router"],
    ["start", undefined, "start", "router"],
    ["client", "start", undefined, null],
    ["client", undefined, undefined, null],
    [null, "start", "start", "router"],
    [null, undefined, undefined, null],
  ] as const)(
    "recorded %s, deployment %s: starts with %s",
    async (recorded, deployment, expected, contentRefresh) => {
      if (deployment) state.env.MORPH_THEME_PREVIEW_RUNTIME = deployment;
      dal.findEditorContext.mockResolvedValue(editorContext(recorded));

      const result = await call(startThemePreviewServer, {
        storefrontId: STOREFRONT,
        themeId: THEME,
      });

      expect(result).toMatchObject({ success: true });
      expect(result.data?.contentRefresh).toBe(contentRefresh);
      expect(dal.start).toHaveBeenCalledTimes(1);
      const startInput = dal.start.mock.calls[0]![0] as Record<string, unknown>;
      if (expected) expect(startInput.previewRuntime).toBe(expected);
      else expect(startInput).not.toHaveProperty("previewRuntime");
    },
  );

  it("tells the author which route file stopped the preview from starting", async () => {
    dal.findEditorContext.mockResolvedValue(editorContext("start"));
    dal.start.mockResolvedValue({
      ok: false,
      stage: "preview-server-start",
      errorMessage:
        "INVALID_THEME_ROUTES: src/routes/index.tsx: Unexpected token (3:5)",
      logs: [],
      attemptId: "attempt",
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await call(startThemePreviewServer, {
        storefrontId: STOREFRONT,
        themeId: THEME,
      });
      expect(result).toMatchObject({
        success: false,
        error: "INVALID_THEME_ROUTES",
      });
      expect(result.message).toMatch(
        /^Live Preview cannot start: src\/routes\/index\.tsx: Unexpected token \(3:5\)\. .* \(reference [0-9a-f]{8}\)$/,
      );
    } finally {
      logged.mockRestore();
    }
  });

  it("reports a recorded Start preview that fails to start, and never falls back to client", async () => {
    // Recorded start, deployment unset: nothing would select Start but the
    // record, so a fallback would be indistinguishable from success.
    dal.findEditorContext.mockResolvedValue(editorContext("start"));
    dal.start.mockResolvedValue({
      ok: false,
      stage: "preview-server-start",
      errorMessage:
        "PREVIEW_SERVER_EXITED: Vite exited before it was ready to serve.",
      logs: ["boom"],
      attemptId: "attempt",
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await call(startThemePreviewServer, {
        storefrontId: STOREFRONT,
        themeId: THEME,
      });

      // The existing failure path: the stage as the error, a reference to
      // the logged cause in the message.
      expect(result).toMatchObject({
        success: false,
        error: "preview-server-start",
      });
      expect(result.message).toMatch(
        /^Could not start the Live Preview server\. \(reference [0-9a-f]{8}\)$/,
      );
      expect(dal.start).toHaveBeenCalledTimes(1);
      expect(
        (dal.start.mock.calls[0]![0] as Record<string, unknown>).previewRuntime,
      ).toBe("start");
      // The record is the author's; a failed start does not touch it.
      expect(dal.setPreviewRuntime).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  // A refusal about the Theme's own packages is the author's to read, and
  // its code is what the editor shows a next step for (a Theme whose lockfile
  // no build has installed yet: one button that builds, then the preview
  // starts by itself).
  it.each([
    [
      "THEME_DEPS_NOT_INSTALLED",
      "THEME_DEPS_NOT_INSTALLED: This Theme's packages (0123456789ab) have not been installed yet, and this container installs nothing from the network. Start a Build Preview: the build installs them once, and every preview after it uses that set.",
    ],
    [
      "UNSUPPORTED_THEME_TOOLCHAIN",
      "UNSUPPORTED_THEME_TOOLCHAIN: package-lock.json installs astro 7.3.5, and Morph builds and proves astro Themes with astro 7.4.4.",
    ],
  ])("answers a %s refusal of the Theme's packages in its own words, with its code", async (code, errorMessage) => {
    dal.findEditorContext.mockResolvedValue(editorContext(null));
    dal.start.mockResolvedValue({
      ok: false,
      stage: "preview-dependencies",
      errorMessage,
      logs: [],
      attemptId: "attempt",
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await call(startThemePreviewServer, {
        storefrontId: STOREFRONT,
        themeId: THEME,
      });
      expect(result).toMatchObject({ success: false, error: code });
      expect(result.message).toContain(errorMessage);
      expect(result.message).toMatch(/ \(reference [0-9a-f]{8}\)$/);
    } finally {
      logged.mockRestore();
    }
  });

  it("reads the record only behind the session and the storefront check", async () => {
    state.session = null;
    expect(
      await refusalOf(startThemePreviewServer, {
        storefrontId: STOREFRONT,
        themeId: THEME,
      }),
    ).toBe("AUTH_REQUIRED");
    expect(dal.findEditorContext).not.toHaveBeenCalled();

    state.session = { user: { id: "admin-1", role: "admin" } };
    dal.verifyThemeOwnership.mockResolvedValue(false);
    const result = await call(startThemePreviewServer, {
      storefrontId: STOREFRONT,
      themeId: THEME,
    });
    expect(result).toMatchObject({ success: false, error: "NOT_FOUND" });
    expect(dal.findEditorContext).not.toHaveBeenCalled();
    expect(dal.start).not.toHaveBeenCalled();
  });

  // The capabilities a start reports are the transport's report of the bridge
  // it laid out, passed on as received. They are never filled in from this
  // Worker's own constants: the bridge a page loads is the one the transport
  // wrote, which an older or newer transport may not share with this Core.
  // (This replaces a test that pinned the constant fill-in.)
  const SERVING_WITHOUT_ACK = {
    bridge: {
      buildId: "b".repeat(64),
      capabilities: ["selection-field-section", "code-default-selection"],
    },
    instance: { session: "5e1f0c3a-6b9d-4c1e-9f00-0123456789ab", serial: 2 },
  };
  const startedWith = (extra: Record<string, unknown>) => ({
    ok: true,
    url: "https://preview.example",
    processId: "proc-1",
    attemptId: "attempt-1",
    readyMs: 10,
    timings: {},
    hoistedContentFields: {},
    ...extra,
  });

  it("passes the transport's serving report on as received", async () => {
    dal.findEditorContext.mockResolvedValue(editorContext("start"));
    dal.start.mockResolvedValueOnce(
      startedWith({ serving: SERVING_WITHOUT_ACK }),
    );
    const result = await call(startThemePreviewServer, {
      storefrontId: STOREFRONT,
      themeId: THEME,
    });
    expect(result).toMatchObject({
      success: true,
      data: {
        workspaceFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
        servingBridge: SERVING_WITHOUT_ACK,
        bridgeCapabilities: SERVING_WITHOUT_ACK.bridge.capabilities,
      },
    });
  });

  it.each([
    ["a transport that reports no serving", {}],
    ["a null serving", { serving: null }],
    [
      "a malformed serving",
      { serving: { bridge: { buildId: "nope", capabilities: [] } } },
    ],
    [
      "a serving with an unknown capability",
      {
        serving: {
          bridge: { buildId: "c".repeat(64), capabilities: ["future-capability"] },
          instance: null,
        },
      },
    ],
  ])("reports the bridge as unknown for %s", async (_label, extra) => {
    dal.findEditorContext.mockResolvedValue(editorContext("start"));
    dal.start.mockResolvedValueOnce(startedWith(extra));
    const result = (await call(startThemePreviewServer, {
      storefrontId: STOREFRONT,
      themeId: THEME,
    })) as { success: boolean; data?: Record<string, unknown> };
    expect(result.success).toBe(true);
    expect(result.data?.servingBridge).toBeNull();
    // Unknown is not "supports": no capability is filled in for it.
    expect(result.data?.bridgeCapabilities).toBeUndefined();
  });

  it("keeps the bridge identity when only the Theme's source generation changed", async () => {
    dal.findEditorContext.mockResolvedValue(editorContext("start"));
    source.generation = 7;
    dal.start.mockResolvedValueOnce(
      startedWith({ serving: SERVING_WITHOUT_ACK }),
    );
    const first = (await call(startThemePreviewServer, {
      storefrontId: STOREFRONT,
      themeId: THEME,
    })) as { data?: Record<string, any> };
    source.generation = 8;
    dal.start.mockResolvedValueOnce(
      startedWith({ serving: SERVING_WITHOUT_ACK }),
    );
    const second = (await call(startThemePreviewServer, {
      storefrontId: STOREFRONT,
      themeId: THEME,
    })) as { data?: Record<string, any> };
    source.generation = 7;
    // The workspace fingerprint follows the saved source; the bridge does not.
    expect(second.data?.workspaceFingerprint).not.toBe(
      first.data?.workspaceFingerprint,
    );
    expect(second.data?.servingBridge?.bridge.buildId).toBe(
      first.data?.servingBridge?.bridge.buildId,
    );
  });
});

describe("applyThemePreviewFiles and the Theme's framework (Codex D2 diff review)", () => {
  const HIDE_PLAN = ".morph-astro-hide-guards.json";
  const css = {
    storefrontId: STOREFRONT,
    themeId: THEME,
    files: [{ path: "src/styles.css", content: "a{}", baseVersion: 1 }],
  };
  const page = {
    storefrontId: STOREFRONT,
    themeId: THEME,
    files: [
      { path: "src/pages/index.astro", content: "<p>x</p>\n", baseVersion: 1 },
    ],
  };
  const written = () =>
    (dal.applyFiles.mock.calls[0]![0] as { files: { path: string }[] }).files.map(
      (file) => file.path,
    );

  beforeEach(() => {
    dal.listSavedFiles.mockImplementation(
      async (_storefrontId: string, _themeId: string, paths: string[]) =>
        new Map(paths.map((path) => [path, { version: 1, content: "" }])),
    );
    dal.applyFiles.mockImplementation(
      async ({ files }: { files: { path: string }[] }) => ({
        changed: files.map((file) => file.path),
        unchanged: [],
        refused: [],
      }),
    );
  });

  it("syncs a Start Theme's file by its owned framework record, whatever its draft Documents", async () => {
    dal.readOwnedFramework.mockResolvedValue("tanstack-start");
    // A legacy draft that no longer parses: the editor context cannot load.
    // (The route-manifest record after the answer still asks it; that work
    // never fails the sync.)
    dal.findEditorContext.mockRejectedValue(new Error("legacy draft does not parse"));
    const result = await call(applyThemePreviewFiles, css);
    expect(result).toMatchObject({ success: true });
    expect(dal.readOwnedFramework).toHaveBeenCalledWith(STOREFRONT, THEME);
    expect(written()).toContain("src/styles.css");
    expect(written()).not.toContain(HIDE_PLAN);
  });

  it("derives no Hide plan for a Start Theme", async () => {
    dal.readOwnedFramework.mockResolvedValue("tanstack-start");
    const result = await call(applyThemePreviewFiles, {
      ...css,
      files: [{ path: "src/lib/x.ts", content: "export {};\n", baseVersion: 1 }],
    });
    expect(result).toMatchObject({ success: true });
    expect(written()).not.toContain(HIDE_PLAN);
  });

  it("writes an Astro Theme's Hide plan with the sync", async () => {
    dal.readOwnedFramework.mockResolvedValue("astro");
    const result = await call(applyThemePreviewFiles, page);
    expect(result).toMatchObject({ success: true });
    expect(written()).toContain(HIDE_PLAN);
  });

  it("fails the sync when the framework record cannot be read, writing nothing", async () => {
    dal.readOwnedFramework.mockRejectedValue(new Error("D1 unavailable"));
    const result = await call(applyThemePreviewFiles, page);
    expect(result).toMatchObject({ success: false });
    expect(dal.applyFiles).not.toHaveBeenCalled();
  });
});
