// @vitest-environment node
import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { astroConfig, astroThemeFiles } from "../theme-framework/astro-native-prerender.fixtures";
import { ASTRO_PREVIEW_WRANGLER_PATH } from "../theme-framework/astro-preview-workspace";
import { selectThemeToolchain } from "../theme-framework/theme-toolchain-selection";
import type { RouteManifestCapture } from "../theme-framework/route-manifest-container";
import { LocalVitePreviewServer } from "./local-vite-preview-server";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { THEME_PREVIEW_START_CLIENT_PATH } from "./theme-preview-start-runtime";
import { previewContentAsCoreWrites } from "./theme-preview-content.test-support";

/**
 * An Astro Live Preview on the Astro 7.5 toolchain (`@astrojs/cloudflare` 15),
 * on the local transport: the project's Cloudflare config is
 * `cloudflare.config.ts`, read by the adapter as written, and the Cloudflare
 * plugin takes no Wrangler config from Morph. The request path is still
 * Morph's preview Worker entry around Astro's own (astro-preview-workspace.ts):
 * the address probe, the draft content and the editor's scripts are what say
 * so. The Astro 7.4 preview is local-vite-preview-server.astro.test.ts's.
 */
const ASTRO_TOOLCHAIN = path.join(
  process.cwd(),
  "sandbox/toolchains/astro-7.5/node_modules/astro/package.json",
);
const WORKSPACES_ROOT = path.join(
  process.cwd(),
  ".morph-previews-astro75-test",
  `run-${randomUUID()}`,
);
const PREVIEW_ID = "astro75-local-preview";
const DRAFT = "A75-DRAFT-HEADLINE";

const PAGE = (marker: string) => `---
import Hero from "../components/Hero.astro";
import { heroHeadline } from "../morph/content";
export const prerender = false;
const headline = await heroHeadline(Astro.request, "/");
---
<html><head><title>${marker}</title></head><body><Hero headline={headline} /><p data-marker>${marker}</p></body></html>
`;

const SESSION_PAGE = `---
export const prerender = false;
const step = Astro.url.searchParams.get("step");
if (step) await Astro.session?.set("step", step);
---
<html><head></head><body><p>step={(await Astro.session?.get("step")) ?? "none"}</p></body></html>
`;

const SDK_PAGE = `---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
export const prerender = false;
const home = await morph.pages.get("/");
const { hero } = home;
---
<html><body><Hero {...hero} /></body></html>
`;

/** The fixture project on the new adapter's official setup. */
const files = [
  ...astroThemeFiles({
    // The adapter's default: sessions on.
    config: astroConfig().replace("  session: false,\n", ""),
    extra: [
      { path: "src/pages/session.astro", content: SESSION_PAGE },
      { path: "src/pages/live.astro", content: PAGE("live-v1") },
      { path: "src/pages/sdk.astro", content: SDK_PAGE },
    ],
  }).filter((file) => file.path !== "wrangler.jsonc"),
  {
    path: "cloudflare.config.ts",
    content: `import { defineConfig } from "cf/config";
export default defineConfig({
  worker: {
    name: "morph-astro-75",
    compatibilityDate: "2026-11-01",
    compatibilityFlags: ["nodejs_compat"],
  },
});
`,
  },
];
const previewContent = previewContentAsCoreWrites({
  templates: {
    index: { slots: { hero: { headline: DRAFT } }, hiddenSlots: [] },
  },
});

let server: LocalVitePreviewServer;
let origin = "";
let startedRouteManifest: RouteManifestCapture | undefined;

const available = fsSync.existsSync(ASTRO_TOOLCHAIN);

beforeAll(async () => {
  if (!available) return;
  await fs.mkdir(WORKSPACES_ROOT, { recursive: true });
  server = new LocalVitePreviewServer({
    workspacesRoot: WORKSPACES_ROOT,
    toolchainRoot: process.cwd(),
    approvedDependencies: DEFAULT_APPROVED_DEPENDENCIES,
    readyTimeoutMs: 120_000,
  });
  const started = await server.start({
    previewId: PREVIEW_ID,
    files,
    entry: "",
    previewHostname: "127.0.0.1",
    platformHostEnv: {},
    framework: "astro",
    astroThemes: true,
    previewContent: previewContent as never,
  });
  if (!started.ok) {
    throw new Error(
      [
        `${started.stage}: ${started.errorMessage}`,
        ...(started.logs ?? []).slice(-40),
      ].join("\n"),
    );
  }
  origin = new URL(started.url).origin;
  startedRouteManifest = started.routeManifest;
}, 180_000);

afterAll(async () => {
  await server?.stop(PREVIEW_ID).catch(() => {});
  await fs
    .rm(WORKSPACES_ROOT, { recursive: true, force: true })
    .catch(() => {});
}, 60_000);

describe.skipIf(!available)(
  "an Astro 7.5 Live Preview with cloudflare.config.ts on the local transport",
  { timeout: 120_000 },
  () => {
    const workspace = () => server.workspaceRootFor(PREVIEW_ID, "astro");

    it("runs on the toolchain the project's own files choose", async () => {
      expect(selectThemeToolchain("astro", files).directDependencies).toMatchObject({
        astro: "7.5.2",
        "@astrojs/cloudflare": "15.0.0",
      });
      const linked = await fs.realpath(path.join(workspace(), "node_modules"));
      expect(linked).toBe(
        await fs.realpath(path.join(process.cwd(), "sandbox/toolchains/astro-7.5/node_modules")),
      );
    });

    it("leaves cloudflare.config.ts as written and supplies no Wrangler config", async () => {
      expect(await fs.readFile(path.join(workspace(), "cloudflare.config.ts"), "utf8")).toBe(
        files.find((file) => file.path === "cloudflare.config.ts")!.content,
      );
      expect(fsSync.existsSync(path.join(workspace(), ASTRO_PREVIEW_WRANGLER_PATH))).toBe(false);
    });

    it("answers the address probe with its own id, through Morph's preview Worker entry", async () => {
      const probe = await fetch(`${origin}/_morph/preview-health`);
      expect(probe.status).toBe(200);
      expect(await probe.text()).toBe("ok");
      expect(probe.headers.get("x-morph-preview-id")).toBe(PREVIEW_ID);
    });

    it("renders the draft content with the editor's scripts first in <head>", async () => {
      const html = await (await fetch(`${origin}/live`)).text();
      expect(html).toContain(DRAFT);
      const head = /<head>([\s\S]*?)<\/head>/.exec(html)?.[1] ?? "";
      expect(head.indexOf(`/${THEME_PREVIEW_START_CLIENT_PATH}`)).toBeGreaterThan(-1);
      expect(head.indexOf(`/${THEME_PREVIEW_START_CLIENT_PATH}`)).toBeLessThan(
        head.indexOf("<title>"),
      );
    });

    it("a page reading with @morph/sdk/astro renders the draft", async () => {
      const response = await fetch(`${origin}/sdk`);
      const html = await response.text();
      expect(response.status, html.slice(0, 500)).toBe(200);
      expect(html).toContain(DRAFT);
    });

    it("injects into a prerendered page written without a <head>", async () => {
      const html = await (await fetch(`${origin}/`)).text();
      expect(html).toContain(DRAFT);
      expect(html).toContain(`/${THEME_PREVIEW_START_CLIENT_PATH}`);
    });

    it("records the route manifest Core accepts, as Astro 7.5's", () => {
      expect(startedRouteManifest).toMatchObject({
        status: "ok",
        framework: "astro",
        generatorVersion: "7.5.2",
      });
      if (startedRouteManifest?.status !== "ok") return;
      expect(startedRouteManifest.pages).toEqual(
        expect.arrayContaining(["/", "/live", "/sdk"]),
      );
    });

    it("keeps a visitor's Astro session, in a store of the preview's own", async () => {
      const set = await fetch(`${origin}/session?step=address`);
      expect(await set.text()).toContain("step=address");
      const cookie = set.headers.getSetCookie()[0]?.split(";")[0] ?? "";
      const again = await fetch(`${origin}/session`, { headers: { cookie } });
      expect(await again.text()).toContain("step=address");
      expect(await (await fetch(`${origin}/session`)).text()).toContain(
        "step=none",
      );
    });

    it("keeps Miniflare state out of the workspace", () => {
      for (const directory of [".wrangler/state", ".cloudflare/state"]) {
        expect(fsSync.existsSync(path.join(workspace(), directory)), directory).toBe(false);
      }
    });
  },
);
