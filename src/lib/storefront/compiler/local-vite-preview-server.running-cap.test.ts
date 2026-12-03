// @vitest-environment node
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { STARTER_THEME_FILES } from "@/lib/storefront/starter-theme-files";
import { LocalVitePreviewServer } from "./local-vite-preview-server";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { previewContentAsCoreWrites } from "./theme-preview-content.test-support";

/**
 * The local transport never stopped a dev server it started. A full Start E2E
 * shard previews a new Theme in most specs; on 2026-12-02 one shard ended
 * with 17 Start previews running (a Vite process and a workerd each, 12.6 GB
 * together), the machine swapping, and the last spec,
 * selection-field-frame-navigated, stalling for 80 s at a time or failing to
 * start a server within 60 s (handoff/2026-12-02/flaky-b). The transport now
 * keeps at most `maxRunningPreviews`, stopping the least recently used first.
 */
const PAGE = `export default function Page() {
  return <section data-morph-preview-probe="cap"><h1>cap</h1></section>;
}
`;

const WORKSPACES_ROOT = path.join(
  process.cwd(),
  ".morph-previews-cap-test",
  `run-${randomUUID()}`,
);
const RUN = randomUUID().slice(0, 8);
const ID = (name: string) => `cap-${name}-${RUN}`;
const servers: LocalVitePreviewServer[] = [];

function newServer(maxRunningPreviews: number) {
  const server = new LocalVitePreviewServer({
    workspacesRoot: WORKSPACES_ROOT,
    toolchainRoot: process.cwd(),
    approvedDependencies: DEFAULT_APPROVED_DEPENDENCIES,
    readyTimeoutMs: 120_000,
    maxRunningPreviews,
  });
  servers.push(server);
  return server;
}

async function start(
  server: LocalVitePreviewServer,
  previewId: string,
  runtime: "client" | "start" = "client",
) {
  const started = await server.start({
    previewId,
    ...(runtime === "start"
      ? {
          files: [...STARTER_THEME_FILES] as never,
          entry: "src/routes/index.tsx",
          previewRuntime: "start" as const,
        }
      : {
          files: [{ path: "src/pages/index.tsx", content: PAGE }],
          entry: "src/pages/index.tsx",
        }),
    previewHostname: "127.0.0.1",
    platformHostEnv: {},
    previewContent: previewContentAsCoreWrites(),
  });
  if (!started.ok) {
    expect.fail(
      [`${started.stage}: ${started.errorMessage}`, ...(started.logs ?? []).slice(-20)].join(
        "\n",
      ),
    );
  }
  return started;
}

const serving = (server: LocalVitePreviewServer) =>
  [...server.servingPreviewIds()].sort();

/** The pids of `pid`'s descendants, walked depth-first. */
function descendants(pid: number): number[] {
  let children: number[] = [];
  try {
    children = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .map(Number);
  } catch {
    // pgrep exits 1 for none.
  }
  return children.flatMap((child) => [child, ...descendants(child)]);
}

function commandOf(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "args=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
  } catch {
    return "";
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The forked Start child serving `previewId`, found by its workspace root. */
function startChildOf(server: LocalVitePreviewServer, previewId: string): number {
  const root = server.workspaceRootFor(previewId);
  const pids = execFileSync("pgrep", ["-f", `local-vite-preview-child.mjs ${root}`], {
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean)
    .map(Number);
  expect(pids, `the Start child for ${previewId}`).toHaveLength(1);
  return pids[0]!;
}

afterAll(async () => {
  for (const server of servers) {
    for (const previewId of server.servingPreviewIds()) {
      await server.stop(previewId).catch(() => undefined);
    }
  }
  await fs
    .rm(WORKSPACES_ROOT, { recursive: true, force: true })
    .catch(() => {});
}, 120_000);

describe("the local transport's running dev servers", { timeout: 240_000 }, () => {
  const server = newServer(2);

  it("stops the least recently used one to start another past the limit", async () => {
    await start(server, ID("a"));
    await start(server, ID("b"));
    expect(serving(server)).toEqual([ID("a"), ID("b")].sort());

    const third = await start(server, ID("c"));
    expect(serving(server)).toEqual([ID("b"), ID("c")].sort());
    expect(third.logs.join("\n")).toContain(
      `PREVIEW_STOPPED_LEAST_RECENTLY_USED: stopped preview ${ID("a")}`,
    );
    expect(
      await server.isServing({ previewId: ID("a"), previewHostname: "127.0.0.1" }),
    ).toBe(false);
  });

  it("counts an editor asking about its preview as using it", async () => {
    // b is older than c, but its editor is still asking about it.
    expect(
      await server.isServing({ previewId: ID("b"), previewHostname: "127.0.0.1" }),
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await start(server, ID("a"));
    expect(serving(server)).toEqual([ID("a"), ID("b")].sort());
  });

  it("reuses a running server without stopping another", async () => {
    const again = await start(server, ID("b"));
    expect(again.readyMs).toBe(0);
    expect(serving(server)).toEqual([ID("a"), ID("b")].sort());
  });

  // Codex review of a2baa30, P1: a slot is taken when a start is accepted,
  // not when its server is ready, so two starts at once cannot both find
  // room that only one of them has.
  it("keeps the limit with two starts of other previews at once", async () => {
    let most = 0;
    const watch = setInterval(() => {
      most = Math.max(most, server.servingPreviewIds().length);
    }, 5);
    try {
      await Promise.all([start(server, ID("d")), start(server, ID("e"))]);
    } finally {
      clearInterval(watch);
    }
    most = Math.max(most, server.servingPreviewIds().length);
    expect(serving(server)).toEqual([ID("d"), ID("e")].sort());
    expect(most).toBeLessThanOrEqual(2);
  });

  // Codex review of a2baa30, P2: an eviction never closes a server under an
  // operation of its own preview: it waits its turn in that preview's queue.
  it("does not stop a server while an operation of its preview is running", async () => {
    await start(server, ID("e")); // d is now the least recently used.
    const queued = (
      server as unknown as {
        serialised<T>(previewId: string, operation: () => Promise<T>): Promise<T>;
      }
    ).serialised.bind(server);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let servingDuringOperation: boolean | null = null;
    const operation = queued(ID("d"), async () => {
      await gate;
      servingDuringOperation = await server.isServing({
        previewId: ID("d"),
        previewHostname: "127.0.0.1",
      });
    });
    const third = start(server, ID("f"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    release();
    await Promise.all([operation, third]);
    expect(servingDuringOperation).toBe(true);
    expect(server.servingPreviewIds().length).toBeLessThanOrEqual(2);
    expect(serving(server)).toContain(ID("f"));
  });
});

describe(
  "the local transport's running Start previews",
  { timeout: 300_000 },
  () => {
    const server = newServer(1);

    // Codex review of a2baa30, P2: a Start preview is a forked Vite and the
    // workerd it runs. Stopping one to make room returns only once both
    // have exited, so the next start never runs beside them.
    it("has stopped the evicted preview's Vite and workerd before the next start returns", async () => {
      await start(server, ID("start-a"), "start");
      const child = startChildOf(server, ID("start-a"));
      const family = [child, ...descendants(child)];
      expect(
        family.slice(1).map(commandOf).some((command) => /workerd/.test(command)),
        family.map(commandOf).join("\n"),
      ).toBe(true);

      await start(server, ID("start-b"), "start");
      expect(serving(server)).toEqual([ID("start-b")]);
      expect(family.filter(alive), "still running after the eviction").toEqual([]);

      const next = startChildOf(server, ID("start-b"));
      const nextFamily = [next, ...descendants(next)];
      await server.stop(ID("start-b"));
      expect(nextFamily.filter(alive), "still running after stop").toEqual([]);
    });
  },
);
