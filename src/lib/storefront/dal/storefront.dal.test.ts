import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultStorefrontHomeDocument,
  STOREFRONT_STARTER_TEMPLATE_VERSION,
} from "../default-storefront-document";
import {
  LEGACY_STARTER_THEME_CONTENT_MODULE_V14_SOURCE,
  LEGACY_STARTER_THEME_INDEX_SOURCE,
  STARTER_THEME_CONTENT_MODULE_SOURCE,
} from "../starter-theme-v3-files";
import { starterThemeWorkspaceFiles } from "../starter-theme-files";
import { reviewStarterThemeUpgrade } from "../starter-theme-upgrade-review";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  listFiles: vi.fn(),
  initStarterTheme: vi.fn(),
  getSourceGeneration: vi.fn(),
  /** The source store's save: the one the upgrade writes through. */
  saveFilesBatch: vi.fn(),
  /** The DAL's own save, which records a revision with no manifest. */
  dalSaveFilesBatch: vi.fn(),
  /** SQL handed to D1 directly: the upgrade record's conditional write. */
  prepare: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  env: { DATABASE: { prepare: mocks.prepare } },
}));

vi.mock("@/db", () => ({ getDb: mocks.getDb }));
vi.mock("./storefront-theme-file.dal", () => ({
  storefrontThemeFileDal: {
    listFiles: mocks.listFiles,
    initStarterTheme: mocks.initStarterTheme,
    getSourceGeneration: mocks.getSourceGeneration,
    saveFilesBatch: mocks.dalSaveFilesBatch,
  },
}));
// No products in the channel: the catalog part has nothing to offer here.
vi.mock("./store-context.dal", () => ({
  storeContextDal: { resolveForTheme: vi.fn(async () => null) },
}));
vi.mock("./store-catalog.dal", () => ({
  storeCatalogDal: { hasChannelProducts: vi.fn(async () => false) },
}));
vi.mock("../storage/theme-storage.server", () => ({
  themeSourceStore: {
    saveFilesBatch: mocks.saveFilesBatch,
    listFiles: mocks.listFiles,
    getSourceGeneration: mocks.getSourceGeneration,
  },
}));

import { storefrontDal } from "./storefront.dal";

/**
 * The author applies the review of exactly these files. The digest is the
 * review's own, so this is the plan the author was shown.
 */
function applyReviewed(
  files: Parameters<typeof reviewStarterThemeUpgrade>[0],
  expectedSourceGeneration: number,
  // The version the test's database records, as the DAL reads it.
  storedVersion = 27,
) {
  return storefrontDal.applyReviewedStarterUpgrade({
    storefrontId: "storefront-a",
    themeId: "theme-a",
    createdBy: "user-a",
    expectedSourceGeneration,
    starterDigest: reviewStarterThemeUpgrade(files, { storedVersion }).digest,
  });
}

/** Rows every `db.insert(...).values(...)` in one test was given. */
function insertedRows(db: { insert: unknown }): unknown[] {
  return (db.insert as ReturnType<typeof vi.fn>).mock.results.flatMap(
    (result) =>
      (
        result.value as { values: ReturnType<typeof vi.fn> }
      ).values.mock.calls.flatMap((call) => call[0]),
  );
}

function createExistingStorefrontDb(options?: { layoutTemplate?: boolean }) {
  const results = [
    [{ id: "storefront-a", activeThemeId: "theme-a" }],
    [
      {
        metadata: {
          starterTemplateVersion: STOREFRONT_STARTER_TEMPLATE_VERSION,
        },
      },
    ],
    [{ id: "home-template", document: createDefaultStorefrontHomeDocument() }],
    [{ id: "product-template" }],
    ...(options?.layoutTemplate === false ? [[]] : [[{ id: "layout-template" }]]),
  ];
  const db = {
    select: vi.fn(() => {
      const chain = {
        from: vi.fn(() => chain),
        leftJoin: vi.fn(() => chain),
        where: vi.fn(() => chain),
        limit: vi.fn(async () => results.shift() ?? []),
        // A read with no limit (the Starter content migration reads every
        // template): these Themes have no Document for it to move.
        then: (resolve: (rows: unknown[]) => unknown) => resolve([]),
      };
      return chain;
    }),
    insert: vi.fn(() => ({
      values: vi.fn(async () => ({ meta: { changes: 1 } })),
    })),
  };
  return db;
}

function createLegacyStarterDb(
  starterTemplateVersion = 2,
  options: { startOnlyWrite?: boolean } = {},
) {
  // The Theme records `start`, as an author who switched to the full Start
  // preview has: from Starter 32 every upgrade these tests apply writes the
  // Start-only content module, which a Theme on any other runtime is refused
  // (storefront-starter-upgrade-record.dal.test.ts pins that rule). An apply
  // that writes such a file reads the Theme once more right before its batch
  // (`startOnlyWrite`).
  const theme = { metadata: { starterTemplateVersion }, previewRuntime: "start" };
  const results = [
    [theme],
    ...(options.startOnlyWrite ? [[theme]] : []),
    [theme],
    [{ id: "home-template", document: createDefaultStorefrontHomeDocument() }],
    [{ id: "product-template" }],
    [{ id: "layout-template" }],
  ];
  const db = {
    select: vi.fn(() => {
      const chain = {
        from: vi.fn(() => chain),
        leftJoin: vi.fn(() => chain),
        where: vi.fn(() => chain),
        limit: vi.fn(async () => results.shift() ?? []),
        // A read with no limit (the Starter content migration reads every
        // template): these Themes have no Document for it to move.
        then: (resolve: (rows: unknown[]) => unknown) => resolve([]),
      };
      return chain;
    }),
    insert: vi.fn(() => ({
      values: vi.fn(async () => ({ meta: { changes: 1 } })),
    })),
    update: vi.fn(() => {
      const chain = {
        set: vi.fn(() => chain),
        where: vi.fn(async () => ({ meta: { changes: 1 } })),
      };
      return chain;
    }),
  };
  return db;
}

/** A sales channel with no storefront yet: `ensureDefault` creates one. */
function createNewStorefrontDb() {
  const results = [
    // No storefront for the channel.
    [],
    // ensureStarterHomeDocument: the theme just created, then its templates.
    [{ metadata: {} }],
    [{ id: "home-template", document: createDefaultStorefrontHomeDocument() }],
    [{ id: "product-template" }],
    [{ id: "layout-template" }],
  ];
  const db = {
    select: vi.fn(() => {
      const chain = {
        from: vi.fn(() => chain),
        leftJoin: vi.fn(() => chain),
        where: vi.fn(() => chain),
        limit: vi.fn(async () => results.shift() ?? []),
        // A read with no limit (the Starter content migration reads every
        // template): these Themes have no Document for it to move.
        then: (resolve: (rows: unknown[]) => unknown) => resolve([]),
      };
      return chain;
    }),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        onConflictDoNothing: vi.fn(async () => ({ meta: { changes: 1 } })),
      })),
    })),
    update: vi.fn(() => {
      const chain = {
        set: vi.fn(() => chain),
        where: vi.fn(async () => ({ meta: { changes: 1 } })),
      };
      return chain;
    }),
  };
  return db;
}

/** Every value any `db.update(...).set(...)` in one test was given. */
function updateSets(db: { update: unknown }): Record<string, unknown>[] {
  return (db.update as ReturnType<typeof vi.fn>).mock.results.flatMap(
    (result) =>
      (result.value as { set: ReturnType<typeof vi.fn> }).set.mock.calls.map(
        (call) => call[0] as Record<string, unknown>,
      ),
  );
}

/** The storefront_themes rows an `ensureDefault` inserted. */
function insertedThemeRows(db: { insert: unknown }) {
  return insertedRows(db).filter(
    (row) =>
      typeof row === "object" &&
      row !== null &&
      "storefrontId" in row &&
      "status" in row &&
      !("type" in row),
  );
}

describe("the Live Preview runtime a Starter Theme records", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.initStarterTheme.mockResolvedValue([]);
    mocks.getSourceGeneration.mockResolvedValue(4);
    mocks.saveFilesBatch.mockResolvedValue([]);
    // The upgrade record is written as SQL handed to D1 directly (#260).
    mocks.prepare.mockImplementation(() => ({
      bind: () => ({
        run: async () => ({ meta: { changes: 1 } }),
        first: async () => null,
      }),
    }));
  });

  /** Every statement the code handed to D1 directly in one test. */
  const preparedSql = () =>
    mocks.prepare.mock.calls.map((call) => String(call[0]));

  it(`records start for a Theme created from Starter ${STOREFRONT_STARTER_TEMPLATE_VERSION}`, async () => {
    // 32 today, the first Starter that records `start`: its content module
    // reads through the hosted SDK on the server (31 and earlier recorded
    // none; storefront.dal.v32-preview-runtime.test.ts).
    expect(STOREFRONT_STARTER_TEMPLATE_VERSION).toBe(35);
    const db = createNewStorefrontDb();
    mocks.getDb.mockResolvedValue(db);
    mocks.listFiles.mockResolvedValue([]);

    await storefrontDal.ensureDefault("sales-channel-new");

    expect(insertedThemeRows(db)).toEqual([
      expect.objectContaining({ name: "Default", previewRuntime: "start" }),
    ]);
  });

  it("never records one while upgrading an existing Theme's Starter", async () => {
    const db = createLegacyStarterDb(27, { startOnlyWrite: true });
    mocks.getDb.mockResolvedValue(db);
    const files = starterThemeWorkspaceFiles().map((file, index) => ({
      id: `file-${index}`,
      path: file.path,
      content:
        file.path === "src/morph/content.ts"
          ? LEGACY_STARTER_THEME_CONTENT_MODULE_V14_SOURCE
          : file.content,
      version: 3,
    }));
    mocks.listFiles.mockResolvedValue(files);

    await expect(applyReviewed(files, 4)).resolves.toMatchObject({
      status: "applied",
      filesSaved: true,
    });

    // The upgrade did write: the files, then the Theme's Starter version —
    // since #260 as a json_set on metadata handed to D1 directly.
    expect(mocks.saveFilesBatch).toHaveBeenCalledTimes(1);
    const statements = preparedSql();
    expect(
      statements.some(
        (statement) =>
          /UPDATE storefront_themes/.test(statement) &&
          /'\$\.starterTemplateVersion'/.test(statement),
      ),
    ).toBe(true);
    for (const statement of statements)
      expect(statement).not.toMatch(/preview_runtime/);
    for (const set of updateSets(db))
      expect(set).not.toHaveProperty("previewRuntime");
    expect(insertedRows(db)).toEqual([]);
  });

  it("never records one on the existing storefront's path either", async () => {
    // ensureDefault for a channel that already has its Theme: the upgrade
    // runs there too, and creates nothing.
    const db = createExistingStorefrontDb();
    (db as { update?: unknown }).update = vi.fn(() => {
      const chain = {
        set: vi.fn(() => chain),
        where: vi.fn(async () => ({ meta: { changes: 1 } })),
      };
      return chain;
    });
    mocks.getDb.mockResolvedValue(db);
    mocks.listFiles.mockResolvedValue([{ path: "src/routes/index.tsx" }]);

    await storefrontDal.ensureDefault("sales-channel-a");

    expect(insertedThemeRows(db)).toEqual([]);
    for (const set of updateSets(db as never))
      expect(set).not.toHaveProperty("previewRuntime");
    for (const statement of preparedSql())
      expect(statement).not.toMatch(/preview_runtime/);
  });
});

describe("storefrontDal starter workspace provisioning", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getDb.mockResolvedValue(createExistingStorefrontDb());
    mocks.initStarterTheme.mockResolvedValue([]);
    mocks.getSourceGeneration.mockResolvedValue(4);
    mocks.saveFilesBatch.mockResolvedValue([]);
    mocks.prepare.mockImplementation(() => ({
      bind: () => ({
        run: async () => ({ meta: { changes: 1 } }),
        first: async () => null,
      }),
    }));
  });

  it("creates the shell template for a theme that predates it", async () => {
    // No shell row comes back, which is every theme provisioned before header
    // and footer content had a document of its own to live in.
    const db = createExistingStorefrontDb({ layoutTemplate: false });
    mocks.getDb.mockResolvedValue(db);
    mocks.listFiles.mockResolvedValue([{ path: "src/routes/index.tsx" }]);

    await storefrontDal.ensureDefault("sales-channel-a");

    expect(insertedRows(db)).toContainEqual(
      expect.objectContaining({ type: "layout" }),
    );
  });

  it("initializes an existing Default theme when its source workspace is empty", async () => {
    mocks.listFiles.mockResolvedValue([]);

    await storefrontDal.ensureDefault("sales-channel-a");

    expect(mocks.listFiles).toHaveBeenCalledWith("storefront-a", "theme-a");
    expect(mocks.initStarterTheme).toHaveBeenCalledWith(
      "storefront-a",
      "theme-a",
    );
  });

  it("writes no Start file or Document into an existing Theme of another framework", async () => {
    const db = createExistingStorefrontDb();
    // The first row is the storefront joined to its active Theme.
    mocks.getDb.mockResolvedValue(db);
    mocks.listFiles.mockResolvedValue([]);
    const select = db.select as ReturnType<typeof vi.fn>;
    const first = select.getMockImplementation()!;
    let calls = 0;
    select.mockImplementation(() => {
      const chain = first() as { limit: ReturnType<typeof vi.fn> };
      if (calls++ === 0) {
        const limit = chain.limit;
        chain.limit = vi.fn(async () => {
          await limit();
          return [
            {
              id: "storefront-a",
              activeThemeId: "theme-a",
              framework: "astro",
            },
          ];
        });
      }
      return chain;
    });

    await storefrontDal.ensureDefault("sales-channel-a");

    expect(mocks.initStarterTheme).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(select).toHaveBeenCalledTimes(1);
  });

  it.each([null, "tanstack-start"])(
    "still initializes an empty workspace recorded as %s",
    async (framework) => {
      const db = createExistingStorefrontDb();
      mocks.getDb.mockResolvedValue(db);
      mocks.listFiles.mockResolvedValue([]);
      const select = db.select as ReturnType<typeof vi.fn>;
      const first = select.getMockImplementation()!;
      let calls = 0;
      select.mockImplementation(() => {
        const chain = first() as { limit: ReturnType<typeof vi.fn> };
        if (calls++ === 0) {
          const limit = chain.limit;
          chain.limit = vi.fn(async () => {
            await limit();
            return [
              { id: "storefront-a", activeThemeId: "theme-a", framework },
            ];
          });
        }
        return chain;
      });

      await storefrontDal.ensureDefault("sales-channel-a");

      expect(mocks.initStarterTheme).toHaveBeenCalledWith(
        "storefront-a",
        "theme-a",
      );
    },
  );

  it("preserves an existing authored workspace", async () => {
    mocks.listFiles.mockResolvedValue([{ path: "src/components/Custom.tsx" }]);

    await storefrontDal.ensureDefault("sales-channel-a");

    expect(mocks.initStarterTheme).not.toHaveBeenCalled();
  });

  it("atomically upgrades the Starter route workspace and removes its obsolete page, once its author applies it", async () => {
    mocks.getDb.mockResolvedValue(
      createLegacyStarterDb(2, { startOnlyWrite: true }),
    );
    const files = [
      {
        id: "index-file",
        path: "src/pages/index.tsx",
        content: LEGACY_STARTER_THEME_INDEX_SOURCE,
        version: 1,
      },
      {
        id: "manifest-file",
        path: "morph.theme.json",
        content: JSON.stringify({
          components: {},
          sections: {},
          entry: "src/pages/index.tsx",
        }),
        version: 3,
      },
    ];
    mocks.listFiles.mockResolvedValue(files);
    mocks.getSourceGeneration.mockResolvedValue(12);

    await expect(applyReviewed(files, 12, 2)).resolves.toMatchObject({
      status: "applied",
    });

    expect(mocks.saveFilesBatch).toHaveBeenCalledWith(
      "storefront-a",
      "theme-a",
      expect.arrayContaining([
        expect.objectContaining({
          path: "src/components/EditorialIntro.tsx",
          expectMissing: true,
        }),
        expect.objectContaining({ path: "morph.theme.json" }),
      ]),
      expect.objectContaining({
        expectedSourceGeneration: 12,
        deletions: [
          {
            path: "src/pages/index.tsx",
            expectedFileId: "index-file",
            expectedVersion: 1,
          },
        ],
        createRevision: true,
        createdBy: "user-a",
      }),
    );
  });

  describe("a source-first Theme on Starter version 27", () => {
    // The files a store is created with: no morph.theme.json, section
    // components under `sections/`.
    const workspace = (content: string) =>
      starterThemeWorkspaceFiles().map((file, index) => ({
        id: `file-${index}`,
        path: file.path,
        content: file.path === "src/morph/content.ts" ? content : file.content,
        version: 3,
      }));
    const saved = () =>
      mocks.saveFilesBatch.mock.calls[0]?.[2] as
        | { path: string; content?: string; expectedFileId?: string }[]
        | undefined;

    it("writes nothing on editor load", async () => {
      const db = createLegacyStarterDb(27);
      mocks.getDb.mockResolvedValue(db);
      mocks.listFiles.mockResolvedValue(
        workspace(LEGACY_STARTER_THEME_CONTENT_MODULE_V14_SOURCE),
      );

      await expect(
        storefrontDal.ensureStoredStarterPreview({
          storefrontId: "storefront-a",
          themeId: "theme-a",
          createdBy: "user-a",
        }),
      ).resolves.toBe(false);

      expect(mocks.saveFilesBatch).not.toHaveBeenCalled();
      expect(mocks.initStarterTheme).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(mocks.prepare).not.toHaveBeenCalled();
    });

    it("writes exactly the untouched content module when its author applies the upgrade", async () => {
      mocks.getDb.mockResolvedValue(
        createLegacyStarterDb(27, { startOnlyWrite: true }),
      );
      const files = workspace(LEGACY_STARTER_THEME_CONTENT_MODULE_V14_SOURCE);
      mocks.listFiles.mockResolvedValue(files);

      await expect(applyReviewed(files, 4)).resolves.toMatchObject({
        status: "applied",
      });

      expect(saved()).toEqual([
        expect.objectContaining({
          path: "src/morph/content.ts",
          content: STARTER_THEME_CONTENT_MODULE_SOURCE,
          expectedFileId: files.find(
            (file) => file.path === "src/morph/content.ts",
          )!.id,
          expectedVersion: 3,
        }),
      ]);
    });

    it("writes through the source store, never the DAL's own save", async () => {
      // The DAL's save records the revision without a manifest and refuses
      // that for a workspace holding a binary file, which failed the editor
      // load for every Theme with an uploaded image. The source store builds
      // the manifest.
      mocks.getDb.mockResolvedValue(
        createLegacyStarterDb(27, { startOnlyWrite: true }),
      );
      const files = workspace(LEGACY_STARTER_THEME_CONTENT_MODULE_V14_SOURCE);
      mocks.listFiles.mockResolvedValue(files);

      await applyReviewed(files, 4);

      expect(mocks.saveFilesBatch).toHaveBeenCalledTimes(1);
      expect(mocks.saveFilesBatch.mock.calls[0]?.[3]).toMatchObject({
        createRevision: true,
        createdBy: "user-a",
      });
      expect(mocks.dalSaveFilesBatch).not.toHaveBeenCalled();
    });

    it("writes nothing when the content module was edited", async () => {
      mocks.getDb.mockResolvedValue(createLegacyStarterDb(27));
      const files = workspace(
        LEGACY_STARTER_THEME_CONTENT_MODULE_V14_SOURCE + "\n// mine",
      );
      mocks.listFiles.mockResolvedValue(files);

      await applyReviewed(files, 4);

      expect(mocks.saveFilesBatch).not.toHaveBeenCalled();
    });

    it("does nothing on the next load, once the Theme is on the current version", async () => {
      const db = createLegacyStarterDb(STOREFRONT_STARTER_TEMPLATE_VERSION);
      mocks.getDb.mockResolvedValue(db);
      mocks.listFiles.mockResolvedValue(
        workspace(LEGACY_STARTER_THEME_CONTENT_MODULE_V14_SOURCE),
      );

      await expect(
        storefrontDal.ensureStoredStarterPreview({
          storefrontId: "storefront-a",
          themeId: "theme-a",
          createdBy: "user-a",
        }),
      ).resolves.toBe(false);

      expect(mocks.listFiles).not.toHaveBeenCalled();
      expect(mocks.saveFilesBatch).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(mocks.prepare).not.toHaveBeenCalled();
    });

    it("keeps the Theme on 27 when the write is refused, and says the review is stale", async () => {
      const db = createLegacyStarterDb(27, { startOnlyWrite: true });
      mocks.getDb.mockResolvedValue(db);
      const files = workspace(LEGACY_STARTER_THEME_CONTENT_MODULE_V14_SOURCE);
      mocks.listFiles.mockResolvedValue(files);
      mocks.saveFilesBatch.mockRejectedValueOnce(
        new Error("CONFLICT_VERSION_MISMATCH"),
      );

      await expect(applyReviewed(files, 4)).resolves.toEqual({
        status: "stale",
        sourceGeneration: 4,
      });
      // The version is written only after the files; it was not.
      expect(db.update).not.toHaveBeenCalled();
      expect(mocks.prepare).not.toHaveBeenCalled();
    });
  });

  it("does not mutate a theme outside the requested storefront", async () => {
    const db = {
      select: vi.fn(() => {
        const chain = {
          from: vi.fn(() => chain),
        leftJoin: vi.fn(() => chain),
          where: vi.fn(() => chain),
          limit: vi.fn(async () => []),
        };
        return chain;
      }),
    };
    mocks.getDb.mockResolvedValue(db);

    await expect(
      storefrontDal.ensureStoredStarterPreview({
        storefrontId: "storefront-a",
        themeId: "theme-from-another-storefront",
        createdBy: "user-a",
      }),
    ).resolves.toBe(false);
    expect(mocks.listFiles).not.toHaveBeenCalled();
    expect(mocks.saveFilesBatch).not.toHaveBeenCalled();
  });

  describe("readEditorStarterContext", () => {
    const workspace = (content: string) =>
      starterThemeWorkspaceFiles().map((file, index) => ({
        id: `file-${index}`,
        path: file.path,
        content: file.path === "src/morph/content.ts" ? content : file.content,
        version: 3,
      }));
    function makeStoredDb(row: {
      metadata?: Record<string, unknown> | null;
      framework?: string | null;
      previewRuntime?: string | null;
    }) {
      return {
        select: vi.fn(() => {
          const chain = {
            from: vi.fn(() => chain),
            where: vi.fn(() => chain),
            limit: vi.fn(async () => [
              {
                metadata: row.metadata ?? null,
                framework: row.framework ?? null,
                previewRuntime: row.previewRuntime ?? "start",
              },
            ]),
          };
          return chain;
        }),
      };
    }

    it("skips file and catalog reads entirely on Astro themes", async () => {
      mocks.getDb.mockResolvedValue(
        makeStoredDb({ framework: "astro", previewRuntime: null }),
      );
      const res = await storefrontDal.readEditorStarterContext({
        storefrontId: "storefront-a",
        themeId: "theme-a",
        createdBy: "user-a",
        allowProvision: true,
      });
      expect(res).toEqual({ starterUpgrade: null });
      expect(mocks.listFiles).not.toHaveBeenCalled();
      expect(mocks.initStarterTheme).not.toHaveBeenCalled();
    });

    it("reads source files once and returns them for reuse on initialized Start themes", async () => {
      mocks.getDb.mockResolvedValue(
        makeStoredDb({
          metadata: { starterTemplateVersion: STOREFRONT_STARTER_TEMPLATE_VERSION },
          framework: "tanstack-start",
          previewRuntime: "start",
        }),
      );
      const files = workspace(STARTER_THEME_CONTENT_MODULE_SOURCE);
      mocks.listFiles.mockResolvedValue(files);

      const res = await storefrontDal.readEditorStarterContext({
        storefrontId: "storefront-a",
        themeId: "theme-a",
        createdBy: "user-a",
        allowProvision: true,
      });
      expect(mocks.listFiles).toHaveBeenCalledTimes(1);
      expect(mocks.initStarterTheme).not.toHaveBeenCalled();
      expect(res.sourceFiles).toBe(files);
      expect(res.starterUpgrade?.versionState).toBe("current");
    });

    it("never provisions an empty uninitialized Starter when allowProvision is false", async () => {
      mocks.getDb.mockResolvedValue(
        makeStoredDb({
          metadata: { starterTemplateVersion: 1 },
          framework: null,
          previewRuntime: "start",
        }),
      );
      mocks.listFiles.mockResolvedValue([]);

      const res = await storefrontDal.readEditorStarterContext({
        storefrontId: "storefront-a",
        themeId: "theme-a",
        createdBy: "user-a",
        allowProvision: false,
      });
      expect(mocks.listFiles).toHaveBeenCalledTimes(1);
      expect(mocks.initStarterTheme).not.toHaveBeenCalled();
      expect(res.sourceFiles).toEqual([]);
    });

    it("provisions an empty uninitialized Starter when allowProvision is true and returns fresh files", async () => {
      const rowState: {
        metadata: Record<string, unknown> | null;
        framework: string | null;
        previewRuntime: string | null;
      } = {
        metadata: { starterTemplateVersion: 1 },
        framework: null,
        previewRuntime: "start",
      };
      const db = {
        select: vi.fn(() => {
          const chain = {
            from: vi.fn(() => chain),
            where: vi.fn(() => chain),
            limit: vi.fn(async () => [{ ...rowState }]),
          };
          return chain;
        }),
      };
      mocks.getDb.mockResolvedValue(db);
      const created = workspace(STARTER_THEME_CONTENT_MODULE_SOURCE);
      mocks.listFiles.mockResolvedValueOnce([]);
      mocks.listFiles.mockResolvedValueOnce(created);
      const ensureSpy = vi
        .spyOn(storefrontDal, "ensureStoredStarterPreview")
        .mockImplementationOnce(async () => {
          rowState.metadata = {
            starterTemplateVersion: STOREFRONT_STARTER_TEMPLATE_VERSION,
          };
          return true;
        });
      try {
        const res = await storefrontDal.readEditorStarterContext({
          storefrontId: "storefront-a",
          themeId: "theme-a",
          createdBy: "user-a",
          allowProvision: true,
        });
        expect(ensureSpy).toHaveBeenCalledTimes(1);
        expect(res.sourceFiles).toBe(created);
        expect(res.starterUpgrade?.versionState).toBe("current");
      } finally {
        ensureSpy.mockRestore();
      }
    });
  });
});
