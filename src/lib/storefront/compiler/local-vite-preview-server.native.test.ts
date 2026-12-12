// @vitest-environment node
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  AUTHOR_BADGE_TEST_ID,
  AUTHOR_BUILD_TAG,
  NATIVE_HERO_TEST_ID,
  nativeOfficialThemeFiles,
  nativeOfficialViteConfig,
} from "../compat/native-official-theme";
import { STARTER_THEME_FILES } from "../starter-theme-files";
import { NATIVE_PREVIEW_STAGE } from "../theme-framework/tanstack-start-native-preview";

import {
  LOCAL_NATIVE_PREVIEW_TRUSTED_ENV,
  LocalVitePreviewServer,
  localNativePreviewTrusted,
} from "./local-vite-preview-server";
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

/** The entries of this preview's own workspace (`workspaceRootFor`). */
async function workspaceFiles(): Promise<string[]> {
  return fs.readdir(server.workspaceRootFor(PREVIEW_ID));
}

beforeAll(async () => {
  await fs.mkdir(WORKSPACES_ROOT, { recursive: true });
  server = new LocalVitePreviewServer({
    workspacesRoot: WORKSPACES_ROOT,
    toolchainRoot: process.cwd(),
    approvedDependencies: DEFAULT_APPROVED_DEPENDENCIES,
    readyTimeoutMs: 120_000,
    // The developer's explicit opt-in (MORPH_LOCAL_NATIVE_PREVIEW_TRUSTED=1
    // on the sidecar): this test runs the author's config on purpose.
    trustNativePreview: true,
  });
});

afterAll(async () => {
  await server?.stop(PREVIEW_ID).catch(() => {});
  await fs
    .rm(WORKSPACES_ROOT, { recursive: true, force: true })
    .catch(() => {});
}, 60_000);

describe("the local transport runs a Theme's own config only when the developer opted in (Codex A-1 review P0)", () => {
  it("reads the opt-in from the sidecar's environment, and only an exact 1 turns it on", () => {
    expect(LOCAL_NATIVE_PREVIEW_TRUSTED_ENV).toBe(
      "MORPH_LOCAL_NATIVE_PREVIEW_TRUSTED",
    );
    expect(localNativePreviewTrusted({})).toBe(false);
    for (const value of ["0", "true", "yes", " 1", "", undefined]) {
      expect(
        localNativePreviewTrusted({ [LOCAL_NATIVE_PREVIEW_TRUSTED_ENV]: value }),
        String(value),
      ).toBe(false);
    }
    expect(
      localNativePreviewTrusted({ [LOCAL_NATIVE_PREVIEW_TRUSTED_ENV]: "1" }),
    ).toBe(true);
  });

  it("refuses an own-config preview by default with NATIVE_PREVIEW_LOCAL_UNTRUSTED, and lays out nothing", async () => {
    const root = path.join(WORKSPACES_ROOT, "untrusted");
    const untrusted = new LocalVitePreviewServer({
      workspacesRoot: root,
      toolchainRoot: process.cwd(),
      approvedDependencies: DEFAULT_APPROVED_DEPENDENCIES,
    });
    const refused = await untrusted.start({
      ...startInput(nativeOfficialThemeFiles(), true),
      previewId: "native-config-untrusted",
    });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.stage).toBe(NATIVE_PREVIEW_STAGE);
    expect(refused.errorMessage).toMatch(/^NATIVE_PREVIEW_LOCAL_UNTRUSTED: /);
    expect(refused.errorMessage).toContain("container");
    expect(refused.errorMessage).toContain(LOCAL_NATIVE_PREVIEW_TRUSTED_ENV);
    // Not a file of the Theme reached this machine's disk.
    expect(await fs.readdir(root).catch(() => [])).toEqual([]);
  });

  it("previews a Starter as before without the opt-in", async () => {
    // Planned only: a Theme with no config of its own is not native, so the
    // opt-in is never asked. Checked through the refusal it does not give.
    const untrusted = new LocalVitePreviewServer({
      workspacesRoot: path.join(WORKSPACES_ROOT, "untrusted-starter"),
      toolchainRoot: process.cwd(),
      approvedDependencies: DEFAULT_APPROVED_DEPENDENCIES,
      readyTimeoutMs: 120_000,
    });
    const started = await untrusted.start({
      ...startInput(STARTER_THEME_FILES, true),
      previewId: "native-config-untrusted-starter",
    });
    try {
      if (!started.ok) {
        expect(started.errorMessage).not.toMatch(/NATIVE_PREVIEW_LOCAL_UNTRUSTED/);
      }
      expect(started.ok).toBe(true);
    } finally {
      await untrusted.stop("native-config-untrusted-starter").catch(() => {});
    }
  }, 240_000);
});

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
      // A Start workspace, on the author's config too, lives in the private
      // toolchain parent and has no node_modules of its own: Tailwind's
      // scan of the workspace never reaches the toolchain install.
      expect(
        path.basename(path.dirname(server.workspaceRootFor(PREVIEW_ID))),
      ).toMatch(/^\.start-[0-9a-f]{16}$/);
      expect(await workspaceFiles()).not.toContain("node_modules");
      // The hero, read the official way (`@morph/sdk/start`) from the
      // preview's draft snapshot: rendered, not reported unavailable.
      expect(html).not.toContain('data-morph-content="unavailable"');
      expect(html).toContain(`data-testid="${NATIVE_HERO_TEST_ID}"`);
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
      // The editor reloads the frame in place, at the address it was loaded
      // from (preview-instance-watch.ts): the replacement, a Start child on
      // the author's config, comes back on the replaced server's port, as a
      // Start child on the generated config does (Vite 8 binds a new
      // ephemeral port for `port: 0`).
      expect(changed.url).toBe(started.url);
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
