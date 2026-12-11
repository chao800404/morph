// @vitest-environment node
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  AUTHOR_BADGE_TEST_ID,
  AUTHOR_BUILD_TAG,
  nativeOfficialThemeFiles,
  nativeOfficialViteConfig,
} from "../compat/native-official-theme";
import { STARTER_THEME_FILES } from "../starter-theme-files";
import { NATIVE_PREVIEW_STAGE } from "../theme-framework/tanstack-start-native-preview";

import { LocalVitePreviewServer } from "./local-vite-preview-server";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { previewContentAsCoreWrites } from "./theme-preview-content.test-support";

/**
 * Design section 2.5 (h) and section 7 steps 1-2, on the local transport:
 * the official TanStack Start + Cloudflare starter, with the author's own
 * `vite.config.ts` and `wrangler.jsonc`, served by a real Vite dev server
 * running that config. The badge is reachable only through the config's own
 * `resolve.alias` and shows its own `define`, so it renders only when the
 * author's config is the one in effect.
 */

const WORKSPACES_ROOT = path.join(
  process.cwd(),
  ".morph-previews-native-config-test",
);
const PREVIEW_ID = "native-config-preview";
let server: LocalVitePreviewServer;

const startInput = (
  files: ReadonlyArray<{ path: string; content: string }>,
  nativeStartBuild: boolean,
) => ({
  previewId: PREVIEW_ID,
  files: [...files] as never,
  entry: "src/routes/index.tsx",
  previewHostname: "127.0.0.1",
  platformHostEnv: {},
  previewRuntime: "start" as const,
  previewContent: previewContentAsCoreWrites(),
  nativeStartBuild,
});

const badgeOf = (html: string) =>
  new RegExp(`data-testid="${AUTHOR_BADGE_TEST_ID}"[^>]*>([^<]*)<`).exec(
    html,
  )?.[1];

async function workspaceFiles(): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await fs.readdir(WORKSPACES_ROOT)) {
    const directory = path.join(WORKSPACES_ROOT, entry);
    if (!(await fs.stat(directory)).isDirectory()) continue;
    found.push(...(await fs.readdir(directory)));
  }
  return found;
}

beforeAll(async () => {
  await fs.mkdir(WORKSPACES_ROOT, { recursive: true });
  server = new LocalVitePreviewServer({
    workspacesRoot: WORKSPACES_ROOT,
    toolchainRoot: process.cwd(),
    approvedDependencies: DEFAULT_APPROVED_DEPENDENCIES,
    readyTimeoutMs: 120_000,
  });
});

afterAll(async () => {
  await server?.stop(PREVIEW_ID).catch(() => {});
  await fs
    .rm(WORKSPACES_ROOT, { recursive: true, force: true })
    .catch(() => {});
}, 60_000);

describe("Live Preview runs a Start Theme's own vite.config (local transport)", () => {
  it("refuses the Theme while the native build is off, and starts nothing", async () => {
    const refused = await server.start(
      startInput(nativeOfficialThemeFiles(), false),
    );
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.stage).toBe(NATIVE_PREVIEW_STAGE);
    expect(refused.errorMessage).toMatch(/^NATIVE_START_BUILD_UNAVAILABLE/);
  });

  it(
    "renders the badge only the author's config can produce, with the starter's Worker vars, and records an accepted route manifest",
    { timeout: 240_000 },
    async () => {
      const started = await server.start(
        startInput(nativeOfficialThemeFiles(), true),
      );
      if (!started.ok) {
        throw new Error(`${started.stage}: ${started.errorMessage}`);
      }
      const response = await fetch(started.url);
      const html = await response.text();
      expect(response.status, html.slice(0, 2_000)).toBe(200);
      expect(badgeOf(html)).toBe(AUTHOR_BUILD_TAG);
      // The starter's own wrangler.jsonc vars reach `cloudflare:workers`.
      expect(html).toContain("Hello from Cloudflare");
      // Codex P1: the capture hook and the dev server's hook both loaded.
      expect(started.routeManifest).toMatchObject({ status: "ok" });
      if (started.routeManifest?.status === "ok") {
        expect(started.routeManifest.pages).toContain("/");
      }

      // Saving a changed config is a new workspace: the server is replaced
      // and the page shows the new define.
      const changed = await server.start(
        startInput(
          nativeOfficialThemeFiles({
            viteConfig: nativeOfficialViteConfig("author-config:changed"),
          }),
          true,
        ),
      );
      if (!changed.ok) {
        throw new Error(`${changed.stage}: ${changed.errorMessage}`);
      }
      expect(badgeOf(await (await fetch(changed.url)).text())).toBe(
        "author-config:changed",
      );
    },
  );

  it(
    "leaves no author config behind when the same preview switches to the Starter",
    { timeout: 240_000 },
    async () => {
      const started = await server.start(
        startInput(STARTER_THEME_FILES, true),
      );
      if (!started.ok) {
        throw new Error(`${started.stage}: ${started.errorMessage}`);
      }
      const response = await fetch(started.url);
      const html = await response.text();
      expect(response.status, html.slice(0, 2_000)).toBe(200);
      expect(badgeOf(html)).toBeUndefined();
      const files = await workspaceFiles();
      expect(files).not.toContain("wrangler.jsonc");
      expect(files).toContain("vite.config.ts");
    },
  );
});
