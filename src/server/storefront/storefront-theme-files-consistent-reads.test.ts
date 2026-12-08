// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createStarterThemeWorkspaceBootstrapPlan,
  starterThemeWorkspaceFiles,
} from "@/lib/storefront/starter-theme-files";
import { storefrontThemeDal } from "@/lib/storefront/dal/storefront-theme.dal";

/**
 * Every handler that answers with source files and the generation they belong
 * to, or plans on files and carries the generation to a later OCC-guarded
 * write, must read both at one moment. Two separate reads can straddle a
 * write: the files from before it, the generation from after it. A plan built
 * that way is accepted by the apply it was shown for, which then writes onto
 * a workspace the author never saw; a files list labelled that way lets the
 * editor adopt a generation whose changes it does not hold.
 *
 * The real handlers run; `createServerFn` runs the validator and the handler,
 * and the stores below play a workspace that one concurrent write moves from
 * `before` to `after` right after the first read.
 */

const store = vi.hoisted(() => ({
  initStarterTheme: vi.fn(),
  listFiles: vi.fn(),
  getSourceGeneration: vi.fn(),
  getWorkspaceSnapshot: vi.fn(),
  getWorkspaceSnapshotWithGeneration: vi.fn(),
  saveFilesBatch: vi.fn(),
}));
const revisions = vi.hoisted(() => ({
  materializeRevisionByNumber: vi.fn(),
  planRouteDocumentRollback: vi.fn(),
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
  return { createServerFn: () => builder() };
});

vi.mock("../middleware/auth.middleware", () => ({
  commerceAdminMiddleware: {},
}));

vi.mock("@/lib/storefront/storage/theme-storage.server", () => ({
  themeSourceStore: store,
  themeRevisionStore: revisions,
}));

// The audit's report is reduced to what it was built from.
vi.mock("@/lib/storefront/theme-content-capability-shadow", () => ({
  buildThemeContentShadowReport: (args: {
    files: Array<{ path: string }>;
    sourceGeneration: number;
  }) => ({
    sourceGeneration: args.sourceGeneration,
    paths: args.files.map((file) => file.path),
  }),
}));

const {
  previewStorefrontThemeRollback,
  previewStarterThemeWorkspace,
  applyStarterThemeWorkspace,
  initStorefrontStarterTheme,
  auditStorefrontThemeContent,
} = await import("./storefront-theme-files.serverFn");

type Result = {
  success: boolean;
  error?: string;
  message: string;
  data?: Record<string, unknown> & { sourceGeneration: number };
};
const call = (fn: unknown, data: unknown) =>
  (fn as (args: { data: unknown }) => Promise<Result>)({ data });

const ids = { storefrontId: "sf1", themeId: "th1" };

type Entry = {
  id: string;
  storefrontId: string;
  themeId: string;
  path: string;
  content: string;
  mimeType: string;
  isEntry: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
};
const entry = (path: string, content = `// ${path}`): Entry => ({
  id: `id-${path}`,
  storefrontId: "sf1",
  themeId: "th1",
  path,
  content,
  mimeType: "text/tsx",
  isEntry: false,
  version: 1,
  createdAt: "2026-12-08T00:00:00.000Z",
  updatedAt: "2026-12-08T00:00:00.000Z",
});
const starterEntries = () =>
  starterThemeWorkspaceFiles().map((file) => ({
    ...entry(file.path, file.content),
    mimeType: file.mimeType,
  }));
const journal = entry("src/routes/journal.tsx", "export {};");

/** A workspace the bootstrap leaves as it is: the Starter, plan applied. */
function upToDateStarterEntries(): Entry[] {
  let workspace: Entry[] = starterEntries();
  for (let round = 0; round < 5; round += 1) {
    const plan = createStarterThemeWorkspaceBootstrapPlan(workspace);
    if (plan.files.length === 0 && plan.deletions.length === 0) break;
    const deleted = new Set(plan.deletions.map((file) => file.path));
    const byPath = new Map(
      workspace
        .filter((file) => !deleted.has(file.path))
        .map((file) => [file.path, file] as const),
    );
    for (const file of plan.files) {
      byPath.set(file.path, {
        ...entry(file.path, file.content),
        mimeType: file.mimeType ?? "text/plain",
      });
    }
    workspace = [...byPath.values()];
  }
  return workspace;
}

type State = { sourceGeneration: number; entries: Entry[] };

/**
 * A workspace that one write moves from `before` to `after` as soon as the
 * first of the handler's reads has run; every read sees the workspace as it
 * stands when it runs, and the one-batch read sees both halves together.
 */
function workspaceMovedByOneWrite(before: State, after: State) {
  let state = before;
  const read = <T>(pick: (current: State) => T) => {
    const seen = pick(state);
    state = after;
    return seen;
  };
  store.listFiles.mockImplementation(async () => read((s) => s.entries));
  store.getWorkspaceSnapshot.mockImplementation(async () =>
    read((s) => s.entries),
  );
  store.getSourceGeneration.mockImplementation(async () =>
    read((s) => s.sourceGeneration),
  );
  store.getWorkspaceSnapshotWithGeneration.mockImplementation(async () =>
    read((s) => ({ sourceGeneration: s.sourceGeneration, entries: s.entries })),
  );
  return {
    settle: () => {
      state = after;
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  revisions.planRouteDocumentRollback.mockResolvedValue({
    ok: true,
    documentMoves: [],
  });
});

describe("rollback plan while a write lands", () => {
  it("plans on the files of the generation it returns", async () => {
    const page = entry("src/routes/index.tsx");
    workspaceMovedByOneWrite(
      { sourceGeneration: 3, entries: [page] },
      { sourceGeneration: 4, entries: [page, journal] },
    );
    revisions.materializeRevisionByNumber.mockResolvedValue({
      sourceGeneration: 2,
      snapshot: [page],
    });

    const result = await call(previewStorefrontThemeRollback, {
      ...ids,
      revisionNumber: 2,
    });

    expect(result.success, result.message).toBe(true);
    const removed = result.data!.removed as string[];
    // The apply is accepted at this generation, and at generation 4 it
    // deletes the journal page: the plan the author agrees to must say so.
    expect(removed.includes(journal.path)).toBe(
      result.data!.sourceGeneration === 4,
    );
  });
});

describe("Starter bootstrap while a write lands", () => {
  it("previews the plan of the files of the generation it returns", async () => {
    const after = starterEntries();
    workspaceMovedByOneWrite(
      { sourceGeneration: 1, entries: [] },
      { sourceGeneration: 2, entries: after },
    );

    const result = await call(previewStarterThemeWorkspace, ids);

    expect(result.success, result.message).toBe(true);
    const planned = (result.data!.files as Array<{ path: string }>).length;
    const expected = createStarterThemeWorkspaceBootstrapPlan(
      result.data!.sourceGeneration === 2 ? after : [],
    ).files.length;
    expect(planned).toBe(expected);
  });

  it("answers an up-to-date workspace with files and generation of one moment", async () => {
    const before = upToDateStarterEntries();
    expect(createStarterThemeWorkspaceBootstrapPlan(before)).toMatchObject({
      files: [],
      deletions: [],
    });
    workspaceMovedByOneWrite(
      { sourceGeneration: 5, entries: before },
      { sourceGeneration: 6, entries: [...before, journal] },
    );

    const result = await call(applyStarterThemeWorkspace, {
      ...ids,
      expectedSourceGeneration: 5,
    });

    expect(result.success, result.message).toBe(true);
    expect(result.data!.changed).toBe(false);
    expect(store.saveFilesBatch).not.toHaveBeenCalled();
    const hasJournal = (result.data!.files as Array<{ path: string }>).some(
      (file) => file.path === journal.path,
    );
    // The editor adopts this generation and marks these files saved.
    expect(result.data!.sourceGeneration).toBe(hasJournal ? 6 : 5);
  });
});

describe("Starter init while a write lands", () => {
  it("returns files and generation of one moment", async () => {
    const initialised = starterEntries();
    const moved = workspaceMovedByOneWrite(
      { sourceGeneration: 2, entries: initialised },
      { sourceGeneration: 3, entries: [...initialised, journal] },
    );
    store.initStarterTheme.mockImplementation(async () => {
      // The init's own answer, then another tab adds a page.
      moved.settle();
      return initialised;
    });

    const result = await call(initStorefrontStarterTheme, ids);

    expect(result.success, result.message).toBe(true);
    const hasJournal = (result.data!.files as Array<{ path: string }>).some(
      (file) => file.path === journal.path,
    );
    expect(result.data!.sourceGeneration).toBe(hasJournal ? 3 : 2);
  });
});

describe("content capability audit while a write lands", () => {
  it("never labels a report with a generation its files do not belong to", async () => {
    const page = entry("src/routes/index.tsx");
    workspaceMovedByOneWrite(
      { sourceGeneration: 3, entries: [page] },
      { sourceGeneration: 4, entries: [page, journal] },
    );
    vi.spyOn(
      storefrontThemeDal,
      "listComponentRefsForCapabilityAudit",
    ).mockResolvedValue({ draftRefs: [], historicalRefs: [] } as never);

    const result = await call(auditStorefrontThemeContent, ids);

    // Refusing as stale is a correct answer; a report is correct only when
    // it describes the files of the generation it names.
    if (!result.success) {
      expect(result.error).toBe("AUDIT_STALE_SOURCE");
      return;
    }
    const report = result.data as unknown as {
      sourceGeneration: number;
      paths: string[];
    };
    expect(report.sourceGeneration).toBe(
      report.paths.includes(journal.path) ? 4 : 3,
    );
  });
});
