import { promises as fsp } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConfirmPolicy } from "./sync-confirm";
import { createLocalSyncFolder } from "./sync-local-fs";
import { createSyncSession, type CyclePlanSummary, type SyncState } from "./sync-session";
import {
  createFakeWorkspace,
  createHarnessClient,
  createMemoryFolder,
} from "./sync-test-harness";

vi.mock("cloudflare:workers", () => ({ env: {} }));

const emptyState = (): SyncState => ({
  protocol: 1,
  origin: "http://morph.test",
  storefrontId: "store-a",
  themeId: "theme-a",
  sourceGeneration: null,
  files: {},
});

function setup(options: {
  morph?: Record<string, string>;
  local?: Record<string, string>;
  confirm?: (summary: CyclePlanSummary, why: string) => boolean;
  beforeRequest?: (url: URL, init: RequestInit) => void;
  afterResponse?: (url: URL) => void;
  now?: () => Date;
}) {
  const workspace = createFakeWorkspace(options.morph);
  const local = createMemoryFolder(options.local);
  const confirm = vi.fn(async (summary: CyclePlanSummary, why: string) =>
    options.confirm ? options.confirm(summary, why) : true,
  );
  const saved: SyncState[] = [];
  const client = createHarnessClient(workspace, {
    beforeRequest: options.beforeRequest,
    afterResponse: options.afterResponse,
  });
  const open = (state: SyncState) =>
    createSyncSession({
      client,
      folder: local.folder,
      state,
      saveState: async (current) => {
        saved.push(structuredClone(current));
      },
      confirm,
      now: options.now,
    });
  const session = open(emptyState());
  /** The same folder after the CLI was stopped and started again. */
  const restart = () => open(structuredClone(saved.at(-1)!));
  return { workspace, local, session, confirm, saved, restart };
}

const morphText = (workspace: ReturnType<typeof createFakeWorkspace>, path: string) =>
  workspace.files.get(path)?.content;

describe("a local folder linked to a Theme", () => {
  it("is filled from the workspace on first link, after asking", async () => {
    const { local, session, confirm } = setup({
      morph: { "src/routes/index.tsx": "home", "package.json": "{}" },
    });
    const result = await session.runCycle();
    expect(result.status).toBe("applied");
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ downloads: ["package.json", "src/routes/index.tsx"] }),
      "startup",
    );
    expect(Object.fromEntries(local.files)).toEqual({
      "src/routes/index.tsx": "home",
      "package.json": "{}",
    });
  });

  it("sends a local edit to Morph against the version it was based on, once", async () => {
    const { workspace, local, session } = setup({ morph: { "a.tsx": "v1" } });
    await session.runCycle();
    local.files.set("a.tsx", "v2 from my editor");
    await session.runCycle();
    expect(morphText(workspace, "a.tsx")).toBe("v2 from my editor");
    expect(workspace.deps.saveFilesBatch).toHaveBeenLastCalledWith(
      "store-a",
      "theme-a",
      [
        {
          path: "a.tsx",
          content: "v2 from my editor",
          expectedFileId: workspace.files.get("a.tsx")!.id,
          expectedVersion: 1,
        },
      ],
      expect.objectContaining({ expectedSourceGeneration: 1, deletions: [], createdBy: "admin-1" }),
    );
    // The store decides whether this save is a revision, as for the editor.
    expect(workspace.deps.saveFilesBatch.mock.calls[0]![3]).not.toHaveProperty("createRevision");

    const writes = workspace.saves.length;
    const again = await session.runCycle();
    expect(again.status).toBe("applied");
    expect(workspace.saves.length).toBe(writes);
  });

  it("brings a Design edit in Morph down to the local file", async () => {
    const { workspace, local, session } = setup({ morph: { "a.tsx": '<div className="p-4" />' } });
    await session.runCycle();
    workspace.editInMorph("a.tsx", '<div className="p-4 pd-5" />');
    await session.runCycle();
    expect(local.files.get("a.tsx")).toBe('<div className="p-4 pd-5" />');
  });

  it("keeps a CRLF file CRLF and does not send it back", async () => {
    const { workspace, local, session } = setup({
      morph: { "a.tsx": "one\ntwo\n" },
      local: { "a.tsx": "one\r\ntwo\r\n" },
    });
    // Same text in both line endings: adopted, not a conflict.
    const first = await session.runCycle();
    expect(first.status === "applied" && first.summary.conflicts).toEqual([]);
    workspace.editInMorph("a.tsx", "one\ntwo\nthree\n");
    await session.runCycle();
    expect(local.files.get("a.tsx")).toBe("one\r\ntwo\r\nthree\r\n");
    const writes = workspace.saves.length;
    await session.runCycle();
    await session.runCycle();
    expect(workspace.saves.length).toBe(writes);
  });

  it("keeps both copies when both sides changed, and settles as told", async () => {
    const { workspace, local, session } = setup({ morph: { "a.tsx": "base" } });
    await session.runCycle();
    local.files.set("a.tsx", "mine");
    workspace.editInMorph("a.tsx", "theirs");

    const result = await session.runCycle();
    expect(result.summary.conflicts).toEqual([{ path: "a.tsx", reason: "both-changed" }]);
    expect(local.files.get("a.tsx")).toBe("mine");
    expect(morphText(workspace, "a.tsx")).toBe("theirs");
    expect(local.conflictCopies.get("a.tsx")).toBe("theirs");

    await session.resolve("a.tsx", "local");
    await session.runCycle();
    expect(morphText(workspace, "a.tsx")).toBe("mine");
    expect(local.conflictCopies.has("a.tsx")).toBe(false);
  });

  it("can settle a conflict in Morph's favour", async () => {
    const { workspace, local, session } = setup({ morph: { "a.tsx": "base" } });
    await session.runCycle();
    local.files.set("a.tsx", "mine");
    workspace.editInMorph("a.tsx", "theirs");
    await session.runCycle();
    await session.resolve("a.tsx", "remote");
    await session.runCycle();
    expect(local.files.get("a.tsx")).toBe("theirs");
    expect(morphText(workspace, "a.tsx")).toBe("theirs");
  });

  it("writes nothing when Morph changes between reading and saving, then catches up", async () => {
    let raced = false;
    const { workspace, local, session } = setup({
      morph: { "a.tsx": "v1", "b.tsx": "b1" },
      beforeRequest: (url) => {
        if (url.pathname.endsWith("files/save") && !raced) {
          raced = true;
          workspace.editInMorph("b.tsx", "b2 from Morph");
        }
      },
    });
    await session.runCycle();
    local.files.set("a.tsx", "v2");
    const result = await session.runCycle();
    expect(result.status).toBe("retry");
    expect(morphText(workspace, "a.tsx")).toBe("v1");

    const next = await session.runCycle();
    expect(next.status).toBe("applied");
    expect(morphText(workspace, "a.tsx")).toBe("v2");
    expect(local.files.get("b.tsx")).toBe("b2 from Morph");
  });

  it("deletes in Morph a file deleted locally, at its version", async () => {
    const { workspace, local, session } = setup({ morph: { "a.tsx": "x", "b.tsx": "y" } });
    await session.runCycle();
    local.files.delete("b.tsx");
    await session.runCycle();
    expect(workspace.files.has("b.tsx")).toBe(false);
    expect(workspace.files.has("a.tsx")).toBe(true);
  });

  it("moves a file Morph deleted into the trash rather than erasing it", async () => {
    const { workspace, local, session } = setup({ morph: { "a.tsx": "x", "b.tsx": "y" } });
    await session.runCycle();
    workspace.editInMorph("b.tsx", null);
    await session.runCycle();
    expect(local.files.has("b.tsx")).toBe(false);
    expect(local.trash).toEqual(["b.tsx"]);
  });

  it("does not empty Morph when the local folder is emptied", async () => {
    const morph = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [`src/f${index}.ts`, `f${index}`]),
    );
    const { workspace, local, session, confirm } = setup({
      morph,
      confirm: (_summary, why) => why === "startup",
    });
    await session.runCycle();
    local.files.clear();
    const result = await session.runCycle();
    expect(result.status).toBe("declined");
    expect(confirm).toHaveBeenLastCalledWith(
      expect.objectContaining({ massDeletion: expect.stringMatching(/local folder/) }),
      "mass-deletion",
    );
    expect(workspace.files.size).toBe(30);
  });

  describe("deleting a little at a time", () => {
    const morph = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [`src/f${String(index).padStart(2, "0")}.ts`, `f${index}`]),
    );
    const deleteLocally = (local: ReturnType<typeof createMemoryFolder>, from: number, count: number) => {
      for (let index = from; index < from + count; index += 1) {
        local.files.delete(`src/f${String(index).padStart(2, "0")}.ts`);
      }
    };

    function clocked(confirmMass = false) {
      let clock = new Date("2026-10-09T10:00:00.000Z").getTime();
      const yes = { mass: confirmMass };
      // Save requests can be made to fail before or after the server.
      const net = { failBefore: false, failAfter: false };
      const isSave = (url: URL) => url.pathname.endsWith("files/save");
      const harness = setup({
        morph,
        confirm: (_summary, why) => why === "startup" || yes.mass,
        now: () => new Date(clock),
        beforeRequest: (url) => {
          if (isSave(url) && net.failBefore) throw new TypeError("fetch failed: never sent");
        },
        afterResponse: (url) => {
          if (isSave(url) && net.failAfter) throw new TypeError("fetch failed: answer lost");
        },
      });
      return { ...harness, yes, net, advance: (ms: number) => (clock += ms) };
    }

    /** 12 deleted and sent; 4 more refused and held; the log then expires. */
    async function heldFour() {
      const harness = clocked();
      await harness.session.runCycle();
      deleteLocally(harness.local, 0, 12);
      await harness.session.runCycle();
      deleteLocally(harness.local, 12, 4);
      expect((await harness.session.runCycle()).status).toBe("declined");
      harness.advance(20 * 60_000);
      return harness;
    }

    it("keeps the hold when an approved deletion never reached Morph", async () => {
      const { workspace, session, yes, net, saved } = await heldFour();
      yes.mass = true;
      net.failBefore = true;
      await expect(session.runCycle()).rejects.toThrow("never sent");
      expect(workspace.files.size).toBe(48);
      expect(saved.at(-1)!.deletionHold).toBeDefined();

      // The yes was for that attempt. Four deletions alone are under the
      // threshold, but they are still held: nothing is sent without asking.
      yes.mass = false;
      net.failBefore = false;
      expect((await session.runCycle()).status).toBe("declined");
      expect(workspace.files.size).toBe(48);
    });

    // This one and the next held before the hold moved to the end of the
    // cycle too: they pin existing behaviour (no client retry; one approval
    // per run) rather than show the fix.
    it("reads Morph back after an answer is lost, and does not send the deletion again", async () => {
      const { workspace, session, yes, net, saved } = await heldFour();
      yes.mass = true;
      net.failAfter = true;
      await expect(session.runCycle()).rejects.toThrow("answer lost");
      // It did land: the four are gone from Morph.
      expect(workspace.files.size).toBe(44);
      const savesAfterLoss = workspace.saves.length;

      yes.mass = false;
      net.failAfter = false;
      const next = await session.runCycle();
      // Read back: nothing left to delete, so nothing is sent or asked.
      expect(next.status).toBe("applied");
      expect(next.summary.remoteDeletions).toEqual([]);
      expect(workspace.saves.length).toBe(savesAfterLoss);
      expect(saved.at(-1)!.deletionHold).toBeUndefined();
    });

    it("never lets --allow-mass-delete approve the plan made after one was dropped", async () => {
      const workspace = createFakeWorkspace(morph);
      const local = createMemoryFolder();
      const policy = createConfirmPolicy({ yes: true, allowMassDelete: true, interactive: false });
      let editDuringFirstAsk = true;
      const session = createSyncSession({
        client: createHarnessClient(workspace),
        folder: local.folder,
        state: emptyState(),
        saveState: async () => undefined,
        confirm: async (_summary, why) => {
          const decision = policy.decide(why) === "yes";
          if (why === "mass-deletion" && editDuringFirstAsk) {
            editDuringFirstAsk = false;
            workspace.editInMorph("src/f40.ts", "edited while asking");
          }
          return decision;
        },
      });
      await session.runCycle();
      deleteLocally(local, 0, 16);
      // The flag's one approval goes to this plan, which is then dropped.
      expect((await session.runCycle()).status).toBe("retry");
      // The new plan is a new list: the spent flag does not cover it.
      expect((await session.runCycle()).status).toBe("declined");
      expect(workspace.files.size).toBe(60);
    });

    const restoreLocally = (local: ReturnType<typeof createMemoryFolder>, from: number, count: number) => {
      for (let index = from; index < from + count; index += 1) {
        const path = `src/f${String(index).padStart(2, "0")}.ts`;
        local.files.set(path, morph[path]!);
      }
    };

    it("holds a refused deletion until an explicit yes, past the window and a restart", async () => {
      const { workspace, local, session, restart, advance, yes, confirm } = clocked();
      await session.runCycle();
      deleteLocally(local, 0, 12);
      await session.runCycle();
      deleteLocally(local, 12, 4);
      expect((await session.runCycle()).status).toBe("declined");

      // Twenty minutes later the log has expired, and sync was restarted:
      // 4 deletions alone would pass, but they are the ones that were stopped.
      advance(20 * 60_000);
      const later = restart();
      expect((await later.runCycle()).status).toBe("declined");
      expect(confirm).toHaveBeenLastCalledWith(
        expect.objectContaining({ massDeletion: expect.stringMatching(/still need a yes: this would delete 4 files/) }),
        "mass-deletion",
      );
      expect(workspace.files.size).toBe(48);

      yes.mass = true;
      expect((await later.runCycle()).status).toBe("applied");
      expect(workspace.files.size).toBe(44);
    });

    // Deletions sent to Morph carry versions, so OCC alone already refuses
    // this one; kept to show the replan that follows.
    it("applies nothing it was approved for when Morph changed while it asked", async () => {
      const { workspace, local, session, yes, confirm } = clocked();
      await session.runCycle();
      deleteLocally(local, 0, 16);
      expect((await session.runCycle()).status).toBe("declined");

      // The yes arrives after someone edited a file that was to be deleted.
      yes.mass = true;
      confirm.mockImplementationOnce(async () => {
        workspace.editInMorph("src/f00.ts", "edited in Morph meanwhile");
        return true;
      });
      const result = await session.runCycle();
      expect(result.status).toBe("retry");
      expect(workspace.files.size).toBe(60);

      // Planned again from what is there: the edited file is now a conflict,
      // not a deletion, and the other 15 are asked about again.
      yes.mass = false;
      const again = await session.runCycle();
      expect(again.status).toBe("declined");
      expect(again.summary.remoteDeletions).toHaveLength(15);
      expect(again.summary.remoteDeletions).not.toContain("src/f00.ts");
      expect(workspace.files.get("src/f00.ts")!.content).toBe("edited in Morph meanwhile");
    });

    it("does not delete a local file Morph brought back while it asked", async () => {
      const { workspace, local, session, yes, confirm } = clocked();
      await session.runCycle();
      // Morph deletes 16 files; the local copies would follow.
      for (let index = 0; index < 16; index += 1) {
        workspace.editInMorph(`src/f${String(index).padStart(2, "0")}.ts`, null);
      }
      expect((await session.runCycle()).status).toBe("declined");

      // While the prompt waits, one of them is created again in Morph.
      yes.mass = true;
      confirm.mockImplementationOnce(async () => {
        workspace.editInMorph("src/f00.ts", "brought back in Morph");
        return true;
      });
      expect((await session.runCycle()).status).toBe("retry");
      expect(local.trash).toEqual([]);
      expect(local.files.has("src/f00.ts")).toBe(true);
    });

    it("applies nothing it was approved for when the folder changed while it asked", async () => {
      const { workspace, local, session, yes, confirm } = clocked();
      await session.runCycle();
      deleteLocally(local, 0, 16);
      expect((await session.runCycle()).status).toBe("declined");

      // While the prompt waits, the developer restores one of the files.
      yes.mass = true;
      confirm.mockImplementationOnce(async () => {
        restoreLocally(local, 0, 1);
        return true;
      });
      expect((await session.runCycle()).status).toBe("retry");
      expect(workspace.files.size).toBe(60);
      expect(workspace.files.has("src/f00.ts")).toBe(true);
    });

    it("lets the stop go once the stopped files are back, deleting nothing", async () => {
      const { workspace, local, session, saved } = clocked();
      await session.runCycle();
      deleteLocally(local, 0, 12);
      await session.runCycle();
      deleteLocally(local, 12, 4);
      expect((await session.runCycle()).status).toBe("declined");
      restoreLocally(local, 12, 4);
      expect((await session.runCycle()).status).toBe("applied");
      expect(workspace.files.size).toBe(48);
      expect(saved.at(-1)!.deletionHold).toBeUndefined();
    });

    it("takes the share of the files there were when the window opened", async () => {
      const { workspace, local, session } = clocked();
      await session.runCycle();
      deleteLocally(local, 0, 12);
      await session.runCycle();
      // Forty new files would put 16 deletions under a quarter of 88.
      for (let index = 0; index < 40; index += 1) local.files.set(`src/new${index}.ts`, `n${index}`);
      expect((await session.runCycle()).status).toBe("applied");
      deleteLocally(local, 12, 4);
      expect((await session.runCycle()).status).toBe("declined");
      expect(workspace.files.size).toBe(88);
    });

    it("stops once the deletions add up, though each batch was small", async () => {
      const { workspace, local, session, confirm, advance } = clocked();
      await session.runCycle();
      // 4, 8, 12 of 60: each under a quarter.
      for (const from of [0, 4, 8]) {
        advance(60_000);
        deleteLocally(local, from, 4);
        expect((await session.runCycle()).status).toBe("applied");
      }
      expect(workspace.files.size).toBe(48);
      // 16 of 60 is over a quarter, though this batch is only 4.
      advance(60_000);
      deleteLocally(local, 12, 4);
      expect((await session.runCycle()).status).toBe("declined");
      expect(confirm).toHaveBeenLastCalledWith(
        expect.objectContaining({
          massDeletion: expect.stringMatching(/4 more files from the workspace, 16 in the last 15 minutes/),
        }),
        "mass-deletion",
      );
      expect(workspace.files.size).toBe(48);
    });

    it("keeps counting across a restart", async () => {
      const { workspace, local, session, restart } = clocked();
      await session.runCycle();
      deleteLocally(local, 0, 12);
      expect((await session.runCycle()).status).toBe("applied");
      const again = restart();
      deleteLocally(local, 12, 4);
      expect((await again.runCycle()).status).toBe("declined");
      expect(workspace.files.size).toBe(48);
    });

    it("lets deletions older than the window go", async () => {
      const { workspace, local, session, advance } = clocked();
      await session.runCycle();
      deleteLocally(local, 0, 12);
      await session.runCycle();
      advance(16 * 60_000);
      deleteLocally(local, 12, 6);
      expect((await session.runCycle()).status).toBe("applied");
      expect(workspace.files.size).toBe(42);
    });

    it("starts the count over once the developer approves", async () => {
      const { workspace, local, session } = clocked(true);
      await session.runCycle();
      deleteLocally(local, 0, 24);
      expect((await session.runCycle()).status).toBe("applied");
      expect(workspace.files.size).toBe(36);
      deleteLocally(local, 24, 3);
      expect((await session.runCycle()).status).toBe("applied");
    });
  });

  it("applies nothing at startup when the developer declines", async () => {
    const { workspace, local, session } = setup({
      morph: { "a.tsx": "morph" },
      local: { "a.tsx": "local", "new.tsx": "new" },
      confirm: () => false,
    });
    const result = await session.runCycle();
    expect(result.status).toBe("declined");
    expect(workspace.saves).toEqual([]);
    expect(local.files.get("a.tsx")).toBe("local");
  });

  it("leaves Morph's binary files and platform files out", async () => {
    const { workspace, local, session } = setup({
      morph: { "a.tsx": "x", "src/routeTree.gen.ts": "generated" },
      local: { "__entry.tsx": "platform" },
    });
    workspace.addBinary("src/assets/photo.png");
    const result = await session.runCycle();
    expect(result.summary.binarySkipped).toEqual(["src/assets/photo.png"]);
    expect(local.files.has("src/routeTree.gen.ts")).toBe(false);
    expect(workspace.files.has("__entry.tsx")).toBe(false);
  });
});

describe(".morphignore paths in a folder on disk", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "morph-sync-ignore-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  async function put(path: string, content: string) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  }

  const onDisk = (path: string) => readFile(join(root, path), "utf8").catch(() => null);

  function open(
    workspace: ReturnType<typeof createFakeWorkspace>,
    confirm: (summary: CyclePlanSummary, why: string) => Promise<boolean> = async () => true,
    state: SyncState = emptyState(),
  ) {
    return createSyncSession({
      client: createHarnessClient(workspace),
      folder: createLocalSyncFolder(root),
      state,
      saveState: async () => {},
      confirm,
    });
  }

  /** Counts reads of the rules (the scan reads the file's bytes separately). */
  function watchRuleReads(failNext?: () => boolean) {
    const read = fsp.readFile.bind(fsp);
    const count = { reads: 0 };
    vi.spyOn(fsp, "readFile").mockImplementation((async (path: unknown, ...rest: unknown[]) => {
      if (String(path).endsWith(".morphignore") && rest[0] === "utf8") {
        count.reads += 1;
        if (failNext?.()) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      }
      return (read as (...args: unknown[]) => unknown)(path, ...rest);
    }) as never);
    return count;
  }

  it("are never downloaded, and so never deleted from Morph", async () => {
    const workspace = createFakeWorkspace({ "a.tsx": "a", "notes/plan.md": "from Morph" });
    await put(".morphignore", "notes/\n");
    const session = open(workspace);

    const first = await session.runCycle();
    expect(first.summary.downloads).toEqual(["a.tsx"]);
    expect(await onDisk("notes/plan.md")).toBeNull();

    const second = await session.runCycle();
    expect(second.summary.remoteDeletions).toEqual([]);
    expect(morphText(workspace, "notes/plan.md")).toBe("from Morph");

    // Neither side's edits cross over either.
    workspace.editInMorph("notes/plan.md", "edited in Morph");
    await put("notes/plan.md", "my own notes");
    const third = await session.runCycle();
    expect(third.summary).toMatchObject({ uploads: [], downloads: [], conflicts: [] });
    expect(morphText(workspace, "notes/plan.md")).toBe("edited in Morph");
    expect(await onDisk("notes/plan.md")).toBe("my own notes");
    expect(session.state.files).not.toHaveProperty("notes/plan.md");
  });

  it("deletes nothing on either side when a synced path becomes ignored later", async () => {
    const workspace = createFakeWorkspace({
      "a.tsx": "a",
      "notes/plan.md": "plan",
      "notes/todo.md": "todo",
    });
    const session = open(workspace);
    await session.runCycle();
    expect(session.state.files).toHaveProperty("notes/plan.md");
    expect(await onDisk("notes/todo.md")).toBe("todo");

    await put(".morphignore", "notes/\n");
    // Gone locally, gone in Morph: each would be a deletion on the other side.
    await rm(join(root, "notes", "plan.md"));
    workspace.editInMorph("notes/todo.md", null);
    const after = await session.runCycle();
    expect(after.summary).toMatchObject({ remoteDeletions: [], localDeletions: [], conflicts: [] });
    expect(morphText(workspace, "notes/plan.md")).toBe("plan");
    expect(await onDisk("notes/todo.md")).toBe("todo");
    // The base entries are dropped, not kept for later.
    expect(Object.keys(session.state.files).filter((path) => path.startsWith("notes/"))).toEqual([]);

    // Synced again (an empty file clears the rules; a missing one would keep
    // the last sync's), each side's copy is new to the other: copied, not
    // deleted.
    await put(".morphignore", "");
    const resumed = await session.runCycle();
    expect(resumed.summary).toMatchObject({ remoteDeletions: [], localDeletions: [] });
    expect(await onDisk("notes/plan.md")).toBe("plan");
    expect(morphText(workspace, "notes/todo.md")).toBe("todo");
  });

  it("settles a path synced again by its text: a conflict if it differs, adopted if not", async () => {
    const workspace = createFakeWorkspace({
      "a.tsx": "a",
      "notes/plan.md": "plan",
      "notes/same.md": "same 0",
    });
    const session = open(workspace);
    await session.runCycle();
    await put(".morphignore", "notes/\n");
    await session.runCycle();

    await put("notes/plan.md", "mine");
    workspace.editInMorph("notes/plan.md", "theirs");
    await put("notes/same.md", "same");
    workspace.editInMorph("notes/same.md", "same");
    const ignored = await session.runCycle();
    expect(ignored.summary).toMatchObject({ uploads: [], downloads: [], conflicts: [] });

    // Cleared by an empty file, which goes up like any edit.
    await put(".morphignore", "");
    const resumed = await session.runCycle();
    expect(resumed.summary).toMatchObject({
      uploads: [".morphignore"],
      downloads: [],
      remoteDeletions: [],
      localDeletions: [],
      conflicts: [{ path: "notes/plan.md", reason: "both-changed" }],
    });
    expect(await onDisk("notes/plan.md")).toBe("mine");
    expect(await onDisk("notes/plan.md.morph-remote")).toBe("theirs");
    expect(morphText(workspace, "notes/plan.md")).toBe("theirs");
    expect(session.state.files["notes/same.md"]).toMatchObject({
      id: workspace.files.get("notes/same.md")!.id,
      version: workspace.files.get("notes/same.md")!.version,
    });
  });

  it("still deletes paths it does not ignore, both ways", async () => {
    const workspace = createFakeWorkspace({ "a.tsx": "a", "b.tsx": "b", "notes/x.md": "x" });
    await put(".morphignore", "notes/\n");
    const session = open(workspace);
    await session.runCycle();

    await rm(join(root, "b.tsx"));
    workspace.editInMorph("a.tsx", null);
    const result = await session.runCycle();
    expect(result.summary).toMatchObject({ remoteDeletions: ["b.tsx"], localDeletions: ["a.tsx"] });
    expect(workspace.files.has("b.tsx")).toBe(false);
    expect(await onDisk("a.tsx")).toBeNull();
    expect(morphText(workspace, "notes/x.md")).toBe("x");
  });

  it("syncs nothing when the rules cannot be read, and leaves the base as it was", async () => {
    const workspace = createFakeWorkspace({ "a.tsx": "a", "notes/plan.md": "plan" });
    const session = open(workspace);
    await session.runCycle();
    // Ignored and removed here in one go: read as no rules, it would be
    // deleted in Morph.
    await put(".morphignore", "notes/\n");
    await rm(join(root, "notes", "plan.md"));
    const base = structuredClone(session.state.files);
    const saves = workspace.saves.length;
    let fail = true;
    watchRuleReads(() => {
      const now = fail;
      fail = false;
      return now;
    });

    await expect(session.runCycle()).rejects.toThrow(/\.morphignore could not be read/);
    expect(workspace.saves.length).toBe(saves);
    expect(morphText(workspace, "notes/plan.md")).toBe("plan");
    expect(session.state.files).toEqual(base);

    const next = await session.runCycle();
    expect(next.summary.remoteDeletions).toEqual([]);
    expect(morphText(workspace, "notes/plan.md")).toBe("plan");
  });

  it("plans again when the rules change while it waits for a yes", async () => {
    const workspace = createFakeWorkspace({ "a.tsx": "a", "notes/plan.md": "plan" });
    // The rules leave themselves out, so only their content shows the change.
    await put(".morphignore", ".morphignore\n");
    let edited = false;
    const session = open(workspace, async () => {
      if (!edited) {
        edited = true;
        await put(".morphignore", ".morphignore\nnotes/\n");
      }
      return true;
    });

    const first = await session.runCycle();
    expect(first.status).toBe("retry");
    expect(await onDisk("a.tsx")).toBeNull();
    expect(await onDisk("notes/plan.md")).toBeNull();

    const second = await session.runCycle();
    expect(second.summary.downloads).toEqual(["a.tsx"]);
    expect(await onDisk("notes/plan.md")).toBeNull();
  });

  describe("when the rules cannot be read on the check after a startup yes", () => {
    /**
     * A second run of the CLI over a synced folder, with an edit in Morph to
     * ask about and a path ignored since the last run, whose base entry a
     * cycle that went through would drop. The rules read on the check after
     * the yes fails once.
     */
    async function restartWithFailingCheck() {
      const workspace = createFakeWorkspace({ "a.tsx": "a", "notes/plan.md": "plan" });
      const earlier = open(workspace);
      await earlier.runCycle();
      await put(".morphignore", "notes/\n");
      workspace.editInMorph("a.tsx", "a2");
      const asked: string[] = [];
      const session = open(
        workspace,
        async (_summary, why) => {
          asked.push(why);
          return true;
        },
        structuredClone(earlier.state),
      );
      const reads = watchRuleReads(() => reads.reads === 2);
      return { workspace, session, asked };
    }

    it("stops before applying, and leaves both sides and the base as they were", async () => {
      const { workspace, session, asked } = await restartWithFailingCheck();
      const base = structuredClone(session.state.files);
      const saves = workspace.saves.length;
      await expect(session.runCycle()).rejects.toThrow(/\.morphignore could not be read/);
      expect(asked).toEqual(["startup"]);
      expect(workspace.saves.length).toBe(saves);
      expect(await onDisk("a.tsx")).toBe("a");
      expect(session.state.files).toEqual(base);
      expect(session.state.files).toHaveProperty("notes/plan.md");
    });

    it("asks the startup question again before the next plan is applied", async () => {
      const { session, asked } = await restartWithFailingCheck();
      await expect(session.runCycle()).rejects.toThrow(/\.morphignore could not be read/);
      const next = await session.runCycle();
      expect(asked).toEqual(["startup", "startup"]);
      expect(next.status).toBe("applied");
      expect(await onDisk("a.tsx")).toBe("a2");
    });
  });

  describe("when .morphignore goes missing", () => {
    /** Synced once with `notes/` ignored and a private note on each side. */
    async function syncedWithNotesIgnored(rules = "notes/\n") {
      const workspace = createFakeWorkspace({ "a.tsx": "a", "notes/plan.md": "from Morph" });
      await put(".morphignore", rules);
      await put("notes/mine.md", "private");
      const session = open(workspace);
      await session.runCycle();
      expect(session.state.ignoreHistory).toEqual({ text: rules });
      return { workspace, session };
    }

    async function expectNotesKeptApart(
      workspace: ReturnType<typeof createFakeWorkspace>,
      summary: CyclePlanSummary,
    ) {
      expect(summary.ignoreRulesFrom).toBe("last-sync");
      expect(summary.uploads).not.toContain("notes/mine.md");
      expect(summary.downloads).not.toContain("notes/plan.md");
      expect(workspace.files.has("notes/mine.md")).toBe(false);
      expect(await onDisk("notes/plan.md")).toBeNull();
    }

    it("keeps the last sync's rules, and does not record them again", async () => {
      const { workspace, session } = await syncedWithNotesIgnored();
      await rm(join(root, ".morphignore"));
      const result = await session.runCycle();
      await expectNotesKeptApart(workspace, result.summary);
      expect(session.state.ignoreHistory).toEqual({ text: "notes/\n" });
    });

    it("keeps them across a restart", async () => {
      const { workspace, session } = await syncedWithNotesIgnored();
      await rm(join(root, ".morphignore"));
      const restarted = open(workspace, undefined, structuredClone(session.state));
      await expectNotesKeptApart(workspace, (await restarted.runCycle()).summary);
    });

    it("clears them only with an empty file", async () => {
      const { session } = await syncedWithNotesIgnored();
      await put(".morphignore", "");
      const result = await session.runCycle();
      expect(result.summary.ignoreRulesFrom).toBe("file");
      expect(result.summary.uploads).toContain("notes/mine.md");
      expect(result.summary.downloads).toContain("notes/plan.md");
      expect(session.state.ignoreHistory).toEqual({ text: "" });
    });

    it("records rules only from a cycle that went through, with no save of its own", async () => {
      const { workspace, session } = await syncedWithNotesIgnored();
      await put(".morphignore", "notes/\ndrafts/\n");
      workspace.editInMorph("a.tsx", "a2");
      // A second run that is not allowed to apply, as `status` is.
      const saves: SyncState[] = [];
      const declining = createSyncSession({
        client: createHarnessClient(workspace),
        folder: createLocalSyncFolder(root),
        state: structuredClone(session.state),
        saveState: async (state) => {
          saves.push(structuredClone(state));
        },
        confirm: async () => false,
      });
      expect((await declining.runCycle()).status).toBe("declined");
      expect(saves).toEqual([]);
      expect(declining.state.ignoreHistory).toEqual({ text: "notes/\n" });
    });

    it("plans again when the rules move between the last sync and the file, though the text is the same", async () => {
      // The rules leave themselves out, so only where they came from changes.
      const rules = ".morphignore\nnotes/\n";
      const { workspace, session } = await syncedWithNotesIgnored(rules);
      await rm(join(root, ".morphignore"));
      workspace.editInMorph("a.tsx", "a2");
      let restored = false;
      const restarted = open(
        workspace,
        async () => {
          if (!restored) {
            restored = true;
            await put(".morphignore", rules);
          }
          return true;
        },
        structuredClone(session.state),
      );
      const first = await restarted.runCycle();
      expect(first.status).toBe("retry");
      expect(first.summary.ignoreRulesFrom).toBe("last-sync");
      expect(await onDisk("a.tsx")).toBe("a");

      const second = await restarted.runCycle();
      expect(second.status).toBe("applied");
      expect(second.summary.ignoreRulesFrom).toBe("file");
      expect(await onDisk("a.tsx")).toBe("a2");
    });

    it("has nothing to fall back to in older state, which keeps no record (not covered)", async () => {
      const { workspace, session } = await syncedWithNotesIgnored();
      delete session.state.ignoreHistory;
      await rm(join(root, ".morphignore"));
      const result = await session.runCycle();
      expect(result.summary.ignoreRulesFrom).toBe("none");
      expect(workspace.files.get("notes/mine.md")?.content).toBe("private");
    });
  });

  it("reads the rules once to plan, and once more only to check a yes", async () => {
    const workspace = createFakeWorkspace({ "a.tsx": "a" });
    await put(".morphignore", "notes/\n");
    const session = open(workspace);
    const count = watchRuleReads();
    await session.runCycle(); // the first cycle asks
    expect(count.reads).toBe(2);
    count.reads = 0;
    await put("b.tsx", "b");
    await session.runCycle();
    expect(count.reads).toBe(1);
  });
});

it("keeps a memory folder's .morphignore paths out of sync too", async () => {
  const { workspace, local, session } = setup({
    morph: { "a.tsx": "a", "notes/plan.md": "from Morph" },
    local: { ".morphignore": "notes/\n" },
  });
  await session.runCycle();
  expect(local.files.has("notes/plan.md")).toBe(false);
  const again = await session.runCycle();
  expect(again.summary.remoteDeletions).toEqual([]);
  expect(morphText(workspace, "notes/plan.md")).toBe("from Morph");
});

describe("public/ files, uploaded one way as one commit", () => {
  const bytes = (n: number) => new Uint8Array(16).fill(n);
  const files = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [`public/img/${index}.png`, bytes(index + 1)]),
    );
  const binaryPaths = (workspace: ReturnType<typeof createFakeWorkspace>) =>
    [...workspace.files].filter(([, file]) => file.binary).map(([path]) => path).sort();

  /** `setup` with a folder that holds binary files. */
  function setupBinary(options: Parameters<typeof setup>[0] & { binaries: Record<string, Uint8Array> }) {
    const workspace = createFakeWorkspace(options.morph);
    const local = createMemoryFolder(options.local, options.binaries);
    const confirm = vi.fn(async () => true);
    const client = createHarnessClient(workspace, {
      beforeRequest: options.beforeRequest,
      afterResponse: options.afterResponse,
    });
    const session = createSyncSession({
      client,
      folder: local.folder,
      state: emptyState(),
      saveState: async () => undefined,
      confirm,
    });
    return { workspace, local, session, confirm };
  }

  it("uploads every file in one commit: one generation bump, one write", async () => {
    const { workspace, session, confirm } = setupBinary({ binaries: files(5) });
    const before = workspace.generation;

    const result = await session.runCycle();

    expect(result.status).toBe("applied");
    expect(binaryPaths(workspace)).toHaveLength(5);
    expect(workspace.generation).toBe(before + 1);
    const commits = workspace.saves.filter((save) => save.options.binaryFiles);
    expect(commits).toHaveLength(1);
    expect(commits[0]!.options.binaryFiles).toHaveLength(5);
    expect(workspace.stagedPaths).toHaveLength(5);
    // It is a change made while sync was not running: asked about, by name.
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ binaryUploads: Object.keys(files(5)).sort() }),
      "startup",
    );
    if (result.status === "applied") {
      expect(result.sourceGeneration).toBe(workspace.generation);
    }
  });

  it("uploads nothing on a second pass, and only what changed on a third", async () => {
    const { workspace, local, session } = setupBinary({ binaries: files(4) });
    await session.runCycle();
    const generation = workspace.generation;
    const staged = workspace.stagedPaths.length;

    await session.runCycle();
    expect(workspace.generation).toBe(generation);
    expect(workspace.stagedPaths).toHaveLength(staged);

    local.binaries.set("public/img/2.png", bytes(99));
    await session.runCycle();
    expect(workspace.stagedPaths.slice(staged)).toEqual(["public/img/2.png"]);
    expect(workspace.generation).toBe(generation + 1);
    expect(workspace.files.get("public/img/2.png")?.version).toBe(2);
    expect(workspace.files.get("public/img/1.png")?.version).toBe(1);
  });

  it("reads, hashes and stages a large set one file at a time", async () => {
    const count = 400;
    const distinct = Object.fromEntries(
      Array.from({ length: count }, (_, index) => {
        const content = new Uint8Array(16);
        content[0] = index >> 8;
        content[1] = index & 255;
        return [`public/img/${index}.png`, content];
      }),
    );
    const { workspace, local, session } = setupBinary({ binaries: distinct });
    const readBinary = local.folder.readBinary!;
    let reads = 0;
    const stagedWhenRead: number[] = [];
    local.folder.readBinary = async (path) => {
      reads += 1;
      // Everything read before this file has been sent and let go.
      stagedWhenRead.push(workspace.stagedPaths.length);
      return readBinary(path);
    };

    const result = await session.runCycle();

    expect(result.status).toBe("applied");
    expect(reads).toBe(count);
    expect(stagedWhenRead).toEqual(Array.from({ length: count }, (_, i) => i));
    expect(binaryPaths(workspace)).toHaveLength(count);
    expect(
      workspace.saves.filter((save) => save.options.binaryFiles),
    ).toHaveLength(1);
  });

  it("stages each distinct content once, however many paths hold it", async () => {
    const { workspace, session } = setupBinary({
      binaries: { "public/a.png": bytes(1), "public/b.png": bytes(1), "public/c.png": bytes(2) },
    });
    await session.runCycle();
    expect(workspace.stagedPaths).toHaveLength(2);
    expect(binaryPaths(workspace)).toEqual(["public/a.png", "public/b.png", "public/c.png"]);
  });

  it("writes nothing when Morph moves before the commit, and then skips what is staged", async () => {
    const harness: { workspace?: ReturnType<typeof createFakeWorkspace> } = {};
    let moved = false;
    const { workspace, session } = setupBinary({
      binaries: files(3),
      morph: { "a.tsx": "a" },
      beforeRequest: (url) => {
        if (!moved && url.pathname.endsWith("files/binary/commit")) {
          moved = true;
          harness.workspace!.editInMorph("a.tsx", "changed in Morph");
        }
      },
    });
    harness.workspace = workspace;

    const first = await session.runCycle();
    expect(first.status).toBe("retry");
    expect(binaryPaths(workspace)).toEqual([]);
    const staged = workspace.stagedPaths.length;
    expect(staged).toBe(3);

    const second = await session.runCycle();
    expect(second.status).toBe("applied");
    expect(binaryPaths(workspace)).toHaveLength(3);
    // The bytes were already there; nothing was sent twice.
    expect(workspace.stagedPaths).toHaveLength(staged);
  });

  it("reports a refused set, writes none of it, and leaves the text in step", async () => {
    const { workspace, local, session } = setupBinary({
      binaries: files(3),
      local: { "b.tsx": "b" },
    });
    workspace.refusedBinaryPaths.add("public/img/1.png");
    const before = workspace.generation;

    const result = await session.runCycle();

    expect(result.status).toBe("applied");
    expect(result.summary.binaryRefused).toContain("public/img/1.png");
    expect(binaryPaths(workspace)).toEqual([]);
    // The text went up in its own commit; the refused set added no bump.
    expect(morphText(workspace, "b.tsx")).toBe("b");
    expect(workspace.generation).toBe(before + 1);
    expect(local.files.get("b.tsx")).toBe("b");
  });

  it("leaves out what .morphignore keeps out, and files only Morph holds", async () => {
    const { workspace, session } = setupBinary({
      binaries: { "public/keep.png": bytes(1), "public/big/skip.png": bytes(2) },
      local: { ".morphignore": "public/big/\n" },
    });
    workspace.addBinary("public/only-in-morph.png", bytes(7));

    await session.runCycle();

    expect(binaryPaths(workspace)).toEqual(["public/keep.png", "public/only-in-morph.png"]);
    expect(workspace.files.get("public/only-in-morph.png")?.version).toBe(1);
  });

  it("plans again when a file changes under the upload", async () => {
    const { workspace, local, session } = setupBinary({
      binaries: files(2),
      beforeRequest: (url) => {
        if (url.pathname.endsWith("files/binary/stage")) {
          local.binaries.set("public/img/1.png", bytes(200));
        }
      },
    });

    const first = await session.runCycle();
    expect(first.status).toBe("retry");
    expect(binaryPaths(workspace)).toEqual([]);
  });
});
