// @vitest-environment node
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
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

const server = new LocalVitePreviewServer({
  workspacesRoot: WORKSPACES_ROOT,
  toolchainRoot: process.cwd(),
  approvedDependencies: DEFAULT_APPROVED_DEPENDENCIES,
  readyTimeoutMs: 60_000,
  maxRunningPreviews: 2,
});

async function start(previewId: string) {
  const started = await server.start({
    previewId,
    files: [{ path: "src/pages/index.tsx", content: PAGE }],
    entry: "src/pages/index.tsx",
    previewHostname: "127.0.0.1",
    platformHostEnv: {},
    previewContent: previewContentAsCoreWrites(),
  });
  if (!started.ok) {
    expect.fail(`${started.stage}: ${started.errorMessage}`);
  }
  return started;
}

afterAll(async () => {
  for (const previewId of server.servingPreviewIds()) {
    await server.stop(previewId).catch(() => undefined);
  }
  await fs
    .rm(WORKSPACES_ROOT, { recursive: true, force: true })
    .catch(() => {});
}, 60_000);

describe("the local transport's running dev servers", { timeout: 180_000 }, () => {
  it("stops the least recently used one to start another past the limit", async () => {
    await start(ID("a"));
    await start(ID("b"));
    expect([...server.servingPreviewIds()].sort()).toEqual(
      [ID("a"), ID("b")].sort(),
    );

    const third = await start(ID("c"));
    expect([...server.servingPreviewIds()].sort()).toEqual(
      [ID("b"), ID("c")].sort(),
    );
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
    await start(ID("a"));
    expect([...server.servingPreviewIds()].sort()).toEqual(
      [ID("a"), ID("b")].sort(),
    );
  });

  it("reuses a running server without stopping another", async () => {
    const again = await start(ID("b"));
    expect(again.readyMs).toBe(0);
    expect([...server.servingPreviewIds()].sort()).toEqual(
      [ID("a"), ID("b")].sort(),
    );
  });
});
