// @vitest-environment node
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { StarterWorkspaceFixture } from "@/lib/test-utils/starter-workspace-d1";
import { LocalVitePreviewServer } from "./local-vite-preview-server";
import { localThemeToolchainModules } from "./local-theme-toolchain";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { previewContentAsCoreWrites } from "./theme-preview-content.test-support";
import { THEME_START_TOOLCHAIN } from "./theme-start-toolchain";

/**
 * The Starter 31 client Theme, previewed and edited on the Vite 8 toolchain.
 *
 * The client-runtime lane keeps its dedicated Themes on the workspace Starter
 * 31 really created (`__fixtures__/starter-workspace/v31.json`, pinned by
 * starter-workspace-v31.test.ts). That workspace's own `package.json` still
 * names the toolchain of its time (react-start 1.168.32, Vite 7.3.5). A Live
 * Preview never installs or reads those: it serves the Theme with the one
 * toolchain Morph installs, which since 2026-12-10 is react-start 1.170.0 on
 * Vite 8.3.3, taken from sandbox/toolchains/ and not from the Morph app's own
 * packages (still Vite 7).
 *
 * Nothing is mocked: a real dev server from the toolchain's Vite serves the
 * fixture's files, as the six client E2E shards have it serve them.
 */
const fixture = JSON.parse(
  readFileSync(
    path.join(
      import.meta.dirname,
      "../__fixtures__/starter-workspace/v31.json",
    ),
    "utf8",
  ),
) as StarterWorkspaceFixture;

const WORKSPACES_ROOT = path.join(process.cwd(), ".morph-previews-v31-test");
const PREVIEW_ID = "theme-v31-client";
const servers: LocalVitePreviewServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    for (const previewId of server.servingPreviewIds()) {
      await server.stop(previewId).catch(() => undefined);
    }
  }
});

afterAll(async () => {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      await fs.rm(WORKSPACES_ROOT, { recursive: true, force: true });
      return;
    } catch {
      if (Date.now() > deadline) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
});

const under = (url: string, suffix: string) =>
  new URL(suffix, url.endsWith("/") ? url : `${url}/`).toString();

describe("the Starter 31 client Theme on the Vite 8 toolchain", () => {
  it("is the fixture the client lane runs, with the pins of its own time", () => {
    expect(fixture.starterVersion).toBe(31);
    const own = JSON.parse(
      fixture.files.find((file) => file.path === "package.json")!.content,
    ) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(own.dependencies["@tanstack/react-start"]).toBe("1.168.32");
    expect(own.devDependencies.vite).toBe("7.3.5");
    expect(THEME_START_TOOLCHAIN.vite).toBe("8.3.3");
  });

  it("previews as the client runtime, compiles its routes and styles, and takes an edit", async () => {
    await fs.mkdir(WORKSPACES_ROOT, { recursive: true });
    const server = new LocalVitePreviewServer({
      workspacesRoot: WORKSPACES_ROOT,
      toolchainRoot: process.cwd(),
      approvedDependencies: DEFAULT_APPROVED_DEPENDENCIES,
      readyTimeoutMs: 60_000,
    });
    servers.push(server);
    const entry = fixture.files.find((file) => file.isEntry)!.path;
    const started = await server.start({
      previewId: PREVIEW_ID,
      files: fixture.files.map((file) => ({
        path: file.path,
        content: file.content,
      })),
      entry,
      previewHostname: "127.0.0.1",
      platformHostEnv: {},
      previewContent: previewContentAsCoreWrites(),
      previewRuntime: "client",
    });
    if (!started.ok) {
      expect.fail(`the preview failed to start: ${started.errorMessage}`);
    }

    // The workspace runs on Morph's toolchain, whatever the Theme's own
    // package.json says: the Start toolchain's install, linked one level
    // above the workspace (never inside it), with the manifest pinned to it.
    const workspace = server.workspaceRootFor(PREVIEW_ID);
    const shared = path.join(path.dirname(workspace), "node_modules");
    expect(await fs.readlink(shared)).toBe(
      localThemeToolchainModules("tanstack-start"),
    );
    expect(
      await fs.lstat(path.join(workspace, "node_modules")).catch(() => null),
    ).toBeNull();
    const served = JSON.parse(
      await fs.readFile(
        path.join(shared, "vite/package.json"),
        "utf8",
      ),
    ) as { version: string };
    expect(served.version).toBe("8.3.3");
    const manifest = JSON.parse(
      await fs.readFile(path.join(workspace, "package.json"), "utf8"),
    ) as { dependencies: Record<string, string> };
    expect(manifest.dependencies.vite).toBe("8.3.3");
    expect(manifest.dependencies["@tanstack/react-start"]).toBe("1.170.0");

    // The preview document, and the Theme's own modules compiled by Vite 8.
    const document = await fetch(started.url);
    expect(document.status).toBe(200);
    expect(await document.text()).toContain(
      'data-storefront-preview-root="true"',
    );
    const HERO = "src/components/sections/Hero.tsx";
    for (const file of [entry, "src/routes/__root.tsx", HERO]) {
      const module = await fetch(under(started.url, file));
      expect(module.status, file).toBe(200);
      const code = await module.text();
      expect(code, file).toContain("import");
      expect(code, file).not.toContain("Internal server error");
    }
    // The stylesheet goes through Tailwind 4.3.5's Vite plugin.
    const styles = await fetch(under(started.url, "src/styles/global.css"));
    expect(styles.status).toBe(200);
    expect(await styles.text()).toContain("tailwindcss v4.3.5");

    // An edit from the editor reaches the running server.
    const hero = fixture.files.find((file) => file.path === HERO)!.content;
    const edited = `${hero}\nexport const V31_CLIENT_EDIT = "edited-on-vite-8";\n`;
    const applied = await server.writeFiles(PREVIEW_ID, [
      { path: HERO, content: edited },
    ]);
    expect(applied.changed).toEqual([HERO]);
    await expect
      .poll(
        async () => await (await fetch(under(started.url, HERO))).text(),
        { timeout: 10_000, interval: 200 },
      )
      .toContain("edited-on-vite-8");
  }, 180_000);
});
