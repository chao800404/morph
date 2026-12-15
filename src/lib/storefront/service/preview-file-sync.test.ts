// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { SavedThemeFile } from "../preview-sync-guard";
import {
  planFencedWrite,
  type FenceLedgerRecord,
} from "../compiler/preview-write-fence";
import {
  isPreviewSyncSkippedPath,
  syncPreviewFiles,
} from "./preview-file-sync";

const HERO = "src/components/Hero.tsx";

/**
 * A database and a preview disk, and `syncPreviewFiles` wired to them the way
 * the handler wires it to D1 and the sandbox: read what is saved, then write
 * through the preview's fence — `planFencedWrite` over a ledger, as the
 * container script and the sidecar do. `holdBeforeWrite` keeps one request
 * between its check and its write for as long as a test wants.
 */
function world(initial: { version: number; content: string }) {
  const database = new Map<string, SavedThemeFile>([[HERO, initial]]);
  const disk = new Map<string, string>([[HERO, initial.content]]);
  // The theme's source generation, which every save and deletion advances,
  // and what each write was stamped with.
  let generation = 10;
  let ledger: FenceLedgerRecord = {
    files: { [HERO]: initial.version },
    readAt: { [HERO]: generation },
    generation,
  };
  const stamped: Array<number | null> = [];

  const sync = (
    content: string,
    baseVersion: number,
    holdBeforeWrite?: Promise<void>,
  ) =>
    syncPreviewFiles({
      files: [{ path: HERO, content, baseVersion }],
      readSaved: async (paths) => ({
        files: new Map(
          paths.flatMap((path) => {
            const saved = database.get(path);
            return saved ? [[path, saved] as const] : [];
          }),
        ),
        generation,
        sourceFiles: paths.flatMap((path) => {
          const saved = database.get(path);
          return saved ? [{ path, content: saved.content }] : [];
        }),
      }),
      prepare: (files) => files,
      isGenerated: () => false,
      write: async (files, checkedAt) => {
        await holdBeforeWrite;
        stamped.push(checkedAt);
        // The comparison and the write are one synchronous step here, as they
        // are under the container's lock.
        const plan = planFencedWrite(
          ledger,
          files,
          Object.fromEntries(
            files.map((file) => [file.path, disk.get(file.path) ?? null]),
          ),
          checkedAt,
        );
        if (plan.refused.length > 0) {
          return { changed: [], unchanged: [], refused: plan.refused };
        }
        for (const file of plan.writes) disk.set(file.path, file.content);
        ledger = plan.ledger;
        return {
          changed: plan.writes.map((file) => file.path),
          unchanged: plan.unchanged,
        };
      },
    });

  const save = (content: string) => {
    const current = database.get(HERO)!;
    database.set(HERO, { version: current.version + 1, content });
    generation += 1;
  };

  // Deleted, then made again under the same name: a new file, at version 1.
  const remove = () => {
    database.delete(HERO);
    generation += 1;
  };
  const create = (content: string) => {
    database.set(HERO, { version: 1, content });
    generation += 1;
  };

  return { database, disk, sync, save, remove, create, stamped };
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

describe("syncPreviewFiles", () => {
  it("passes the source snapshot from the checked generation into preparation", async () => {
    const sourceFiles = [
      { path: "src/components/KeptCard.tsx", content: "export default function KeptCard() {}" },
      { path: "src/routes/error-recovery.tsx", content: "saved route" },
    ];
    let receivedSourceFiles:
      | readonly { path: string; content: string }[]
      | undefined;

    const result = await syncPreviewFiles({
      files: [{ path: "src/routes/error-recovery.tsx", content: "edited route", baseVersion: 1 }],
      readSaved: async () => ({
        files: new Map([
          ["src/routes/error-recovery.tsx", { version: 1, content: "saved route" }],
        ]),
        generation: 12,
        sourceFiles,
      }),
      prepare: (files, fullSourceFiles) => {
        receivedSourceFiles = fullSourceFiles;
        return files;
      },
      isGenerated: () => false,
      write: async (files, generation) => ({
        changed: files.map((file) => file.path),
        unchanged: [],
        ...(generation === 12 ? {} : { refused: files.map((file) => file.path) }),
      }),
    });

    expect(result).toMatchObject({ ok: true, changed: ["src/routes/error-recovery.tsx"] });
    expect(receivedSourceFiles).toEqual(sourceFiles);
  });

  it("writes the files derived from the whole snapshot, the tab's files in place, as derived files", async () => {
    let received: readonly { path: string; content: string }[] = [];
    let written: readonly { path: string; derived?: boolean; fence: number }[] = [];
    const result = await syncPreviewFiles({
      files: [{ path: "src/pages/index.astro", content: "edited", baseVersion: 1 }],
      readSaved: async () => ({
        files: new Map([["src/pages/index.astro", { version: 1, content: "edited" }]]),
        generation: 12,
        sourceFiles: [
          { path: "src/pages/index.astro", content: "saved" },
          { path: "src/components/Hero.astro", content: "hero" },
        ],
      }),
      prepare: (files) => files,
      isGenerated: () => false,
      derive: async (snapshot) => {
        received = snapshot;
        return [{ path: ".morph-astro-hide-guards.json", content: "plan" }];
      },
      write: async (files) => {
        written = files;
        return { changed: files.map((file) => file.path), unchanged: [] };
      },
    });
    expect(result).toMatchObject({ ok: true });
    expect(received).toEqual([
      { path: "src/components/Hero.astro", content: "hero" },
      { path: "src/pages/index.astro", content: "edited" },
    ]);
    expect(written).toEqual([
      { path: "src/pages/index.astro", content: "edited", fence: 1 },
      { path: ".morph-astro-hide-guards.json", content: "plan", fence: 0, derived: true },
    ]);
  });

  it("writes nothing when deriving fails", async () => {
    let writes = 0;
    await expect(
      syncPreviewFiles({
        files: [{ path: "src/pages/index.astro", content: "edited", baseVersion: 1 }],
        readSaved: async () => ({
          files: new Map([["src/pages/index.astro", { version: 1, content: "edited" }]]),
          generation: 12,
          sourceFiles: [],
        }),
        prepare: (files) => files,
        isGenerated: () => false,
        derive: async () => {
          throw new Error("theme record unreadable");
        },
        write: async () => {
          writes++;
          return { changed: [], unchanged: [] };
        },
      }),
    ).rejects.toThrow("theme record unreadable");
    expect(writes).toBe(0);
  });

  it("writes an edit of the saved version", async () => {
    const w = world({ version: 3, content: "hero v3" });
    expect(await w.sync("hero v3 + edit", 3)).toMatchObject({
      ok: true,
      changed: [HERO],
    });
    expect(w.disk.get(HERO)).toBe("hero v3 + edit");
  });

  it("refuses, and writes nothing, when a newer save landed first", async () => {
    const w = world({ version: 3, content: "hero v3" });
    w.save("hero v4 by A");
    await w.sync("hero v4 by A", 4);

    expect(await w.sync("hero v3 edited by B", 3)).toEqual({
      ok: false,
      stalePaths: [HERO],
    });
    expect(w.disk.get(HERO)).toBe("hero v4 by A");
  });

  // Found in a local E2E run: made again, the file starts over at version 1,
  // and the preview — which had laid out version 2 — refused it from then on.
  it("writes a file deleted and made again at a lower version", async () => {
    const w = world({ version: 1, content: "hero v1" });
    w.save("hero v2");
    expect(await w.sync("hero v2", 2)).toMatchObject({ ok: true });
    w.remove();
    w.create("hero again");

    expect(await w.sync("hero again + edit", 1)).toMatchObject({
      ok: true,
      changed: [HERO],
    });
    expect(w.disk.get(HERO)).toBe("hero again + edit");
  });

  // The tab still holds an edit of the deleted file's version 2. Checked
  // after the file was made again, it is not a write the fence can order: it
  // was read at the newest generation, so the fence takes it whatever its
  // number. The database refuses its save (the file id has changed); the
  // preview must refuse it too.
  it("refuses an edit of the deleted file once it is made again at a lower version", async () => {
    const w = world({ version: 1, content: "hero v1" });
    w.save("hero v2");
    expect(await w.sync("hero v2", 2)).toMatchObject({ ok: true });
    w.remove();
    w.create("hero again");
    expect(await w.sync("hero again", 1)).toMatchObject({ ok: true });

    expect(await w.sync("hero v2 + old edit", 2)).toEqual({
      ok: false,
      stalePaths: [HERO],
    });
    expect(w.disk.get(HERO)).toBe("hero again");
  });
});

/**
 * The window between the check and the write, held open.
 *
 * B's edit of v3 is checked while v3 is still what is saved, so it passes
 * the database check. Before it reaches the preview, A saves v4 and syncs it.
 * Without a fence, B's write then replaced A's newer file and the preview was
 * rewound while the database kept v4 (reproduced before the fence existed).
 * With it, the preview has already taken v4, so B's write — made from v3 — is
 * refused where it lands, whatever the timing.
 */
describe("syncPreviewFiles interleaved", () => {
  it("does not let a request checked before a newer save rewind it", async () => {
    const w = world({ version: 3, content: "hero v3" });
    const hold = gate();

    const b = w.sync("hero v3 edited by B", 3, hold.opened);
    // B has read the database and is waiting to write.
    await Promise.resolve();
    await Promise.resolve();

    w.save("hero v4 by A");
    expect(await w.sync("hero v4 by A", 4)).toMatchObject({ ok: true });

    hold.open();
    // Refused at the write, reported to B exactly as a stale check would be.
    expect(await b).toEqual({ ok: false, stalePaths: [HERO] });
    expect(w.database.get(HERO)).toEqual({
      version: 4,
      content: "hero v4 by A",
    });
    expect(w.disk.get(HERO)).toBe("hero v4 by A");
  });

  // The same window across a deletion: checked while the old file stood at
  // version 2, the request lands after the file was made again as version 1.
  // Its higher number is of a file that no longer exists.
  it("does not let a request checked before a deletion rewind the file made again", async () => {
    const w = world({ version: 2, content: "hero v2" });
    const hold = gate();

    const old = w.sync("hero v2 edited", 2, hold.opened);
    await Promise.resolve();
    await Promise.resolve();

    w.remove();
    w.create("hero again");
    expect(await w.sync("hero again", 1)).toMatchObject({ ok: true });

    hold.open();
    expect(await old).toEqual({ ok: false, stalePaths: [HERO] });
    expect(w.disk.get(HERO)).toBe("hero again");
  });

  it("still lets two edits of the same version through, the later winning", async () => {
    const w = world({ version: 4, content: "hero v4" });
    const hold = gate();

    const b = w.sync("hero v4 edited by B", 4, hold.opened);
    await Promise.resolve();
    await Promise.resolve();
    await w.sync("hero v4 edited by A", 4);

    hold.open();
    expect(await b).toMatchObject({ ok: true, changed: [HERO] });
    expect(w.disk.get(HERO)).toBe("hero v4 edited by B");
  });

  it("stamps the write with the generation its files were checked at, not a later one", async () => {
    const w = world({ version: 3, content: "hero v3" });
    const hold = gate();

    // Checked at generation 10; a save lands (generation 11) before it writes.
    const pending = w.sync("hero v3 + edit", 3, hold.opened);
    await Promise.resolve();
    w.save("hero v4");
    hold.open();
    await pending;

    // Its files are what generation 10 held: stamping them 11 would let them
    // outrank a start that has read generation 11 and is in fact current.
    expect(w.stamped).toEqual([10]);
  });
});

describe("saving a file that stays in the Theme's source only", () => {
  it("is skipped by the sync, not refused, and the rest of the save still arrives", async () => {
    const written: string[] = [];
    const result = await syncPreviewFiles({
      files: [
        { path: HERO, content: "edited", baseVersion: 1 },
        {
          path: "vite.config.ts",
          content: "export default {};",
          baseVersion: 1,
        },
        { path: "wrangler.jsonc", content: "{}", baseVersion: 1 },
        {
          path: "src/routeTree.gen.ts",
          content: "// generated",
          baseVersion: 1,
        },
      ],
      readSaved: async (paths) => ({
        files: new Map(
          paths.map(
            (path) => [path, { version: 1, content: "saved" }] as const,
          ),
        ),
        generation: 1,
        sourceFiles: paths.map((path) => ({ path, content: "saved" })),
      }),
      prepare: (files) => files,
      isGenerated: isPreviewSyncSkippedPath,
      write: async (files) => {
        written.push(...files.map((file) => file.path));
        return { changed: files.map((file) => file.path), unchanged: [] };
      },
    });

    expect(result).toEqual({
      ok: true,
      changed: [HERO],
      unchanged: [],
      skipped: ["vite.config.ts", "wrangler.jsonc", "src/routeTree.gen.ts"],
    });
    expect(written).toEqual([HERO]);
  });

  it("still skips what the transport generates, and nothing an author owns", () => {
    expect(isPreviewSyncSkippedPath("package.json")).toBe(true);
    expect(isPreviewSyncSkippedPath("vite.config.ts")).toBe(true);
    expect(isPreviewSyncSkippedPath(HERO)).toBe(false);
    expect(isPreviewSyncSkippedPath("src/routes/index.tsx")).toBe(false);
  });

  it("skips ignored project files and keeps a real .env file visible", () => {
    for (const path of [
      ".npmrc",
      "packages/app/.npmrc",
      ".env.example",
      ".env.production.example",
      ".dev.vars.sample",
    ]) {
      expect(isPreviewSyncSkippedPath(path), path).toBe(true);
    }
    expect(isPreviewSyncSkippedPath(".env.production")).toBe(false);
    expect(isPreviewSyncSkippedPath(".npmrc.md")).toBe(false);
  });

  it("skips a Theme's own file under Morph's workspace directories, records and the Vite cache", () => {
    expect(isPreviewSyncSkippedPath(".morph/records/route-manifest.json")).toBe(true);
    expect(isPreviewSyncSkippedPath(".morph/vite-cache/node_modules/.vite/deps/x.js")).toBe(true);
    expect(isPreviewSyncSkippedPath(".morph/vite-cache")).toBe(true);
    // A root `.vite` and a name that only starts like `.morph` are the Theme's.
    expect(isPreviewSyncSkippedPath(".vite/notes.md")).toBe(false);
    expect(isPreviewSyncSkippedPath(".morphology/notes.md")).toBe(false);
  });

  // Codex A-1 review P1: the native planner reserves the whole `.morph/`
  // (and `.wrangler/`) area, so a sync must too. This replaces an earlier
  // assertion that `.morph/vite-cache-notes.md` was the Theme's: under the
  // planner's rule nothing under `.morph/` is.
  it("skips every Theme file under the reserved .morph/ and .wrangler/ areas, as the native planner reserves them", () => {
    for (const path of [
      ".morph/vite.preview.config.ts",
      ".morph/wrangler.preview.json",
      ".morph/native-preview-hooks.mjs",
      ".morph/native-preview-loader.mjs",
      ".morph/section-gate.ts",
      ".morph-astro-hide-guards.json",
      ".MORPH-ASTRO-HIDE-GUARDS.JSON",
      ".morph/sdk/start/index.ts",
      ".morph/vite-cache-notes.md",
      ".MORPH/vite.preview.config.ts",
      ".wrangler/state/v3/kv.sqlite",
    ]) {
      expect(isPreviewSyncSkippedPath(path), path).toBe(true);
    }
  });

  it("never hands a saved .morph/vite.preview.config.ts to the transport write", async () => {
    const written: string[] = [];
    const result = await syncPreviewFiles({
      files: [
        { path: HERO, content: "edited", baseVersion: 1 },
        {
          path: ".morph/vite.preview.config.ts",
          content: "export default { plugins: [] };",
          baseVersion: 1,
        },
      ],
      readSaved: async (paths) => ({
        files: new Map(
          paths.map(
            (path) => [path, { version: 1, content: "saved" }] as const,
          ),
        ),
        generation: 1,
        sourceFiles: paths.map((path) => ({ path, content: "saved" })),
      }),
      prepare: (files) => files,
      isGenerated: isPreviewSyncSkippedPath,
      write: async (files) => {
        written.push(...files.map((file) => file.path));
        return { changed: files.map((file) => file.path), unchanged: [] };
      },
    });
    expect(result).toEqual({
      ok: true,
      changed: [HERO],
      unchanged: [],
      skipped: [".morph/vite.preview.config.ts"],
    });
    expect(written).toEqual([HERO]);
  });
});

// Review P1-3: a module the passes rewrite although the tab did not send it
// (its hide guard changed) is written under the same fence and generation as
// the rest of the sync, as the version the snapshot read.
describe("a module rewritten because of another's edit", () => {
  it("is written with the version the same snapshot read it at", async () => {
    const ROUTE = "src/routes/index.tsx";
    const writes: Array<{ path: string; fence: number }> = [];
    const result = await syncPreviewFiles({
      files: [{ path: HERO, content: "hero v4", baseVersion: 4 }],
      readSaved: async () => ({
        files: new Map([[HERO, { version: 4, content: "hero v4" }]]),
        generation: 12,
        sourceFiles: [
          { path: HERO, content: "hero v4", version: 4 },
          { path: ROUTE, content: "route v7", version: 7 },
        ],
      }),
      prepare: (files, sourceFiles) => [
        ...files,
        { path: ROUTE, content: `${sourceFiles.find((file) => file.path === ROUTE)!.content} gated` },
      ],
      isGenerated: () => false,
      write: async (files, generation) => {
        expect(generation).toBe(12);
        writes.push(
          ...files.map(({ path, fence, derived }) =>
            derived ? { path, fence, derived } : { path, fence },
          ),
        );
        return { changed: files.map((file) => file.path), unchanged: [] };
      },
    });
    expect(result.ok).toBe(true);
    expect(writes).toEqual([
      { path: HERO, fence: 4 },
      { path: ROUTE, fence: 7, derived: true },
    ]);
  });
});

