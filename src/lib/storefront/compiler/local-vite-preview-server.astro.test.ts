// @vitest-environment node
import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { astroConfig, astroThemeFiles } from "../theme-framework/astro-native-prerender.fixtures";
import { LocalVitePreviewServer } from "./local-vite-preview-server";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { THEME_PREVIEW_START_CLIENT_PATH } from "./theme-preview-start-runtime";
import { previewContentDigest } from "./theme-preview-content";
import { previewContentAsCoreWrites } from "./theme-preview-content.test-support";
import {
  judgeAstroRouteManifest,
  type RouteManifestCapture,
} from "../theme-framework/route-manifest-container";

/**
 * docs/astro-theme-plan.md A6: an Astro Live Preview on the local transport,
 * started through `LocalVitePreviewServer` with the site's framework and the
 * server's switch, as the Worker starts it. `astro dev` runs from the pinned
 * Astro toolchain (`pnpm toolchain:astro`), through Morph's wrapper config
 * and preview Worker entry.
 */
const ASTRO_TOOLCHAIN = path.join(
  process.cwd(),
  "sandbox/toolchains/astro-7.4/node_modules/astro/package.json",
);
/**
 * One directory per run. A run stopped before `afterAll` leaves its workspace
 * on disk, and `start()` keeps a content snapshot it finds there when that
 * snapshot's ticket is higher (a sync newer than the start; by design). With
 * a fixed path the next run started on that leftover state: it read the old
 * `A6B-C` page and its first write (101) was superseded by 103. Restarts
 * within this run share the directory; `afterAll` removes only this run's
 * own directory and leaves anything else under the parent alone.
 */
const WORKSPACES_ROOT = path.join(
  process.cwd(),
  ".morph-previews-astro-test",
  `run-${randomUUID()}`,
);
const PREVIEW_ID = "astro-local-preview";
const DRAFT = "A6-DRAFT-HEADLINE";

/** A page as an author may write it: a <head>, an SSR read of its content. */
const PAGE = (marker: string) => `---
import Hero from "../components/Hero.astro";
import { heroHeadline } from "../morph/content";
export const prerender = false;
const headline = await heroHeadline(Astro.request, "/");
---
<html><head><title>${marker}</title></head><body><Hero headline={headline} /><p data-marker>${marker}</p></body></html>
`;

/** ROADMAP 1.2's Astro pattern: the platform's SDK, nothing else wired. */
const SESSION_PAGE = `---
export const prerender = false;
const step = Astro.url.searchParams.get("step");
if (step) await Astro.session?.set("step", step);
---
<html><head></head><body><p>step={(await Astro.session?.get("step")) ?? "none"}</p></body></html>
`;

/** The ways a site's code reads a secret it declares. */
const SECRET_PAGE = `---
import { getSecret } from "astro:env/server";
import { env } from "cloudflare:workers";
export const prerender = false;
const read = [env.API_KEY, process.env.API_KEY, import.meta.env.API_KEY, getSecret("API_KEY")];
---
<html><head></head><body><p>read={read.join(",")}</p></body></html>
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

const files = astroThemeFiles({
  // The adapter's default: sessions on.
  config: astroConfig().replace("  session: false,\n", ""),
  extra: [
    { path: "src/pages/session.astro", content: SESSION_PAGE },
    { path: "src/pages/live.astro", content: PAGE("live-v1") },
    { path: "src/pages/sdk.astro", content: SDK_PAGE },
    { path: "src/pages/secret.astro", content: SECRET_PAGE },
  ],
}).map((file) =>
  file.path === "wrangler.jsonc"
    ? {
        ...file,
        content: JSON.stringify({
          ...JSON.parse(file.content),
          secrets: { required: ["API_KEY"] },
        }),
      }
    : // `astro dev` never runs `prebuild`: a form Morph does not run must not
  // keep the preview from opening.
  file.path === "package.json"
    ? {
        ...file,
        content: JSON.stringify({
          ...JSON.parse(file.content),
          scripts: { prebuild: "astro check" },
        }),
      }
    : file,
);
const previewContent = previewContentAsCoreWrites({
  templates: {
    index: { slots: { hero: { headline: DRAFT } }, hiddenSlots: [] },
  },
});

let server: LocalVitePreviewServer;
let origin = "";
/** The route manifest the start answered with, as the transport judged it. */
let startedRouteManifest: RouteManifestCapture | undefined;

/** A content snapshot as Core writes one: content, ticket and its hash. */
async function snapshot(headline: string, contentTicket: number) {
  const content = previewContentAsCoreWrites({
    templates: { index: { slots: { hero: { headline } }, hiddenSlots: [] } },
  });
  return JSON.stringify({
    ...content,
    contentTicket,
    contentHash: await previewContentDigest(JSON.stringify(content)),
  });
}

/**
 * The dev server instance stamped into the content file now: the one whose
 * Worker a confirmation must hear from, so the one an applied write or
 * confirmation names (option B's basis instance).
 */
async function stampedInstance() {
  const text = await fs.readFile(
    path.join(server.workspaceRootFor(PREVIEW_ID, "astro"), ".morph-preview-content.json"),
    "utf8",
  );
  const instance = (JSON.parse(text) as { previewInstance?: unknown })
    .previewInstance;
  if (typeof instance !== "string" || instance.length === 0) {
    throw new Error("the content file names no instance");
  }
  return instance;
}

/** Which A6B marker the server-rendered page shows now. */
async function shown() {
  const html = await (await fetch(`${origin}/live`)).text();
  return /A6B-[A-Z]/.exec(html)?.[0] ?? null;
}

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
    siteEnv: { API_KEY: "morph-secret-API_KEY-end" },
  });
  if (!started.ok) {
    // The dev server's own last lines say which part of it failed.
    throw new Error(
      [
        `${started.stage}: ${started.errorMessage}`,
        ...(started.logs ?? []).slice(-40),
      ].join("\n"),
    );
  }
  origin = new URL(started.url).origin;
  expect(started.url).toBe(`${origin}/`);
  startedRouteManifest = started.routeManifest;
}, 180_000);

afterAll(async () => {
  await server?.stop(PREVIEW_ID).catch(() => {});
  await fs
    .rm(WORKSPACES_ROOT, { recursive: true, force: true })
    .catch(() => {});
}, 60_000);

describe.skipIf(!available)(
  "an Astro Live Preview on the local transport",
  { timeout: 120_000 },
  () => {
    it("answers the address probe with its own id", async () => {
      const probe = await fetch(`${origin}/_morph/preview-health`);
      // A body, never an empty 204 (cloudflare/workerd#7597).
      expect(probe.status).toBe(200);
      expect(await probe.text()).toBe("ok");
      expect(probe.headers.get("x-morph-preview-id")).toBe(PREVIEW_ID);
    });

    it("renders the draft content with the editor's scripts first in <head>", async () => {
      const html = await (await fetch(`${origin}/live`)).text();
      expect(html).toContain(DRAFT);
      const head = /<head>([\s\S]*?)<\/head>/.exec(html)?.[1] ?? "";
      expect(
        head.indexOf(`/${THEME_PREVIEW_START_CLIENT_PATH}`),
      ).toBeGreaterThan(-1);
      expect(head.indexOf(`/${THEME_PREVIEW_START_CLIENT_PATH}`)).toBeLessThan(
        head.indexOf("<title>"),
      );
    });

    it("a page reading with @morph/sdk/astro renders the draft, through the platform's middleware", async () => {
      // The author wrote no middleware and no reader: the read gets the
      // draft source the preview Worker names on the request.
      expect(files.some((file) => file.path === "src/middleware.ts")).toBe(
        false,
      );
      const response = await fetch(`${origin}/sdk`);
      const html = await response.text();
      expect(response.status, html.slice(0, 500)).toBe(200);
      expect(html).toContain(DRAFT);
    });

    it("injects into a page written without a <head>, and into a prerendered one", async () => {
      // The fixture's pages have no <head>, and index.astro is prerendered.
      const html = await (await fetch(`${origin}/`)).text();
      expect(html).toContain(DRAFT);
      expect(html).toContain(`/${THEME_PREVIEW_START_CLIENT_PATH}`);
    });

    // design-route-manifest.md, Astro: morphAstroPreview()'s
    // astro:routes:resolved hook records the manifest under astro dev, and
    // records it again when a page changes.
    it("records the route manifest Core accepts for the files it laid out, and again after a page's contents change", async () => {
      expect(startedRouteManifest).toMatchObject({
        status: "ok",
        framework: "astro",
      });
      if (startedRouteManifest?.status !== "ok") return;
      expect(startedRouteManifest.pages).toEqual(
        expect.arrayContaining(["/", "/live", "/sdk"]),
      );
      const manifest = JSON.parse(startedRouteManifest.manifestJson) as {
        nodes: Array<{ id: string; filePath: string; editable: boolean }>;
      };
      expect(manifest.nodes).toContainEqual(
        expect.objectContaining({
          id: "/live",
          filePath: "src/pages/live.astro",
          editable: true,
        }),
      );

      const edited = PAGE("route-manifest-v2");
      await server.writeFiles(PREVIEW_ID, [
        { path: "src/pages/about.astro", content: edited },
      ]);
      const now = files.map((file) =>
        file.path === "src/pages/about.astro" ? { ...file, content: edited } : file,
      );
      // The record of whatever page the other cases left live.astro with.
      const live = await fs.readFile(
        path.join(server.workspaceRootFor(PREVIEW_ID, "astro"), "src/pages/live.astro"),
        "utf8",
      );
      const current = now.map((file) =>
        file.path === "src/pages/live.astro" ? { ...file, content: live } : file,
      );
      let judged: RouteManifestCapture | null = null;
      for (let attempt = 0; attempt < 40; attempt++) {
        judged = judgeAstroRouteManifest({
          text: await server.readRouteManifest(PREVIEW_ID),
          files: current,
        });
        if (judged.status === "ok") break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      expect(judged).toMatchObject({ status: "ok", framework: "astro" });
      if (judged?.status !== "ok") return;
      expect(judged.inputDigest).not.toBe(startedRouteManifest.inputDigest);
      expect(judged.pages).toEqual(startedRouteManifest.pages);
    });

    it("gives the site's code its declared secret as Morph stands in for it", async () => {
      const html = await (await fetch(`${origin}/secret`)).text();
      expect(/read=([^<]*)/.exec(html)?.[1]).toBe(
        Array(4).fill("morph-secret-API_KEY-end").join(","),
      );
    });

    it("sends a page asked for by its file's name to its address, as the published site does", async () => {
      const ask = (path: string) =>
        fetch(`${origin}${path}`, {
          redirect: "manual",
          headers: { accept: "text/html" },
        });
      const moved = await ask("/about.html?from=menu");
      expect(moved.status).toBe(307);
      expect(moved.headers.get("location")).toBe("./about?from=menu");
      const home = await ask("/index.html");
      expect(home.headers.get("location")).toBe("./");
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
      expect(
        fsSync.existsSync(
          path.join(server.workspaceRootFor(PREVIEW_ID, "astro"), ".wrangler"),
        ),
      ).toBe(false);
    });

    it("keeps its toolchain link in its own workspace, directly under the root, where no Start link is an ancestor", async () => {
      // A Start workspace's toolchain is linked in a private parent of its
      // own (`.start-<toolchain>`), never in the root an Astro workspace
      // walks up through: a package Astro's install lacks must not resolve
      // from Start's.
      const workspace = server.workspaceRootFor(PREVIEW_ID, "astro");
      expect(path.dirname(workspace)).toBe(WORKSPACES_ROOT);
      expect(await fs.readlink(path.join(workspace, "node_modules"))).toBe(
        path.join(process.cwd(), "sandbox/toolchains/astro-7.4/node_modules"),
      );
      expect(
        await fs.lstat(path.join(WORKSPACES_ROOT, "node_modules")).catch(() => null),
      ).toBeNull();
      expect(server.workspaceRootFor(PREVIEW_ID)).not.toBe(workspace);
    });

    it("refuses a read outside the workspace", async () => {
      const escaped = await fetch(`${origin}/@fs/etc/passwd`);
      expect(escaped.status).toBeGreaterThanOrEqual(400);
      expect(await escaped.text()).not.toContain("root:");
    });

    it("relays a full reload when an .astro page changes", async () => {
      const cursor = (await (
        await fetch(`${origin}/_morph/hmr?cursor=1`)
      ).json()) as { sequence: number };
      const written = await server.writeFiles(PREVIEW_ID, [
        { path: "src/pages/live.astro", content: PAGE("live-v2") },
      ]);
      expect(written.changed).toEqual(["src/pages/live.astro"]);
      let types: string[] = [];
      for (
        let attempt = 0;
        attempt < 20 && !types.includes("full-reload");
        attempt++
      ) {
        const relayed = (await (
          await fetch(`${origin}/_morph/hmr?after=${cursor.sequence}`)
        ).json()) as { entries: Array<{ payload: { type: string } }> };
        types = relayed.entries.map((entry) => entry.payload.type);
      }
      expect(types).toContain("full-reload");
      expect(await (await fetch(`${origin}/live`)).text()).toContain("live-v2");
    });

    // docs/astro-theme-plan.md 6.5: draft content reaches the server-rendered
    // page as a ticketed snapshot, confirmed through the Worker before a
    // page may reload; a late older one never replaces a newer one.
    it("keeps the newest content snapshot, whatever order they arrive in", async () => {
      // A, then C; B, taken between them, arrives last.
      expect(
        await server.writeContent(PREVIEW_ID, await snapshot("A6B-A", 101)),
      ).toEqual({
        applied: true,
        ticket: 101,
        instance: await stampedInstance(),
      });
      expect(await shown()).toBe("A6B-A");
      expect(
        await server.writeContent(PREVIEW_ID, await snapshot("A6B-C", 103)),
      ).toEqual({
        applied: true,
        ticket: 103,
        instance: await stampedInstance(),
      });
      expect(await shown()).toBe("A6B-C");
      expect(
        await server.writeContent(PREVIEW_ID, await snapshot("A6B-B", 102)),
      ).toEqual({
        applied: false,
        reason: "PREVIEW_CONTENT_SUPERSEDED",
        ticket: 103,
      });
      // Every reload after it: C, never back to A or B.
      for (let reload = 0; reload < 5; reload++) {
        expect(await shown()).toBe("A6B-C");
      }

      // A start read before C, landing after it, leaves C; one read after C
      // replaces it. The first start below changes the source too, so it is
      // laid out again and the newer snapshot on disk is kept; the second
      // differs from it in content alone, so it reuses the running dev
      // server and writes its snapshot under the same ticket rule.
      const restart = async (headline: string, contentTicket: number) => {
        const started = await server.start({
          previewId: PREVIEW_ID,
          files: astroThemeFiles({
            extra: [{ path: "src/pages/live.astro", content: PAGE("live-v2") }],
          }),
          entry: "",
          previewHostname: "127.0.0.1",
          platformHostEnv: {},
          framework: "astro",
          astroThemes: true,
          previewContent: JSON.parse(await snapshot(headline, contentTicket)),
        });
        expect(started).toMatchObject({ ok: true });
        // Laid out again, it may listen on a port of its own; reused, it
        // keeps the one it had.
        if (started.ok) origin = new URL(started.url).origin;
      };
      await restart("A6B-A", 102);
      expect(await shown()).toBe("A6B-C");
      await restart("A6B-D", 104);
      await expect.poll(shown, { timeout: 10_000 }).toBe("A6B-D");
    });

    // docs/astro-theme-plan.md 6.6: one ticket names one content, and only
    // the dev server a snapshot was written to may confirm it.
    it("confirms a resend of the same snapshot, and refuses its ticket with other content", async () => {
      // D (104) is what the preview holds after the test above.
      expect(
        await server.writeContent(PREVIEW_ID, await snapshot("A6B-D", 104)),
      ).toEqual({
        applied: true,
        ticket: 104,
        instance: await stampedInstance(),
      });
      expect(
        await server.writeContent(PREVIEW_ID, await snapshot("A6B-E", 104)),
      ).toEqual({
        applied: false,
        reason: "PREVIEW_CONTENT_TICKET_CONFLICT",
        ticket: 104,
      });
      expect(await shown()).toBe("A6B-D");
    });

    it("is confirmed only by the dev server it was written to", async () => {
      const contentFile = path.join(
        server.workspaceRootFor(PREVIEW_ID, "astro"),
        ".morph-preview-content.json",
      );
      // F (105) as another server wrote it: the Worker now reads a file that
      // names that server. A resend of F is the same write, and its report
      // is about another server, so it confirms nothing.
      const f = await snapshot("A6B-F", 105);
      await fs.writeFile(
        contentFile,
        JSON.stringify({
          ...JSON.parse(f),
          previewInstance: "an-earlier-server",
        }),
      );
      await expect.poll(shown, { timeout: 10_000 }).toBe("A6B-F");
      expect(
        await server.writeContent(PREVIEW_ID, f, { confirmTimeoutMs: 3_000 }),
      ).toMatchObject({
        applied: false,
        reason: "PREVIEW_CONTENT_NOT_CONFIRMED",
      });
      // Written by this server's transport, stamped with this server: G is
      // confirmed.
      expect(
        await server.writeContent(PREVIEW_ID, await snapshot("A6B-G", 106)),
      ).toEqual({
        applied: true,
        ticket: 106,
        instance: await stampedInstance(),
      });
      expect(await shown()).toBe("A6B-G");
    });

    it("confirms a ticket it holds without writing, and not one it does not", async () => {
      // G (106) is what the preview holds after the tests above.
      expect(await server.confirmContent(PREVIEW_ID, 106)).toEqual({
        applied: true,
        ticket: 106,
        instance: await stampedInstance(),
      });
      expect(
        await server.confirmContent(PREVIEW_ID, 999, {
          confirmTimeoutMs: 1_000,
        }),
      ).toEqual({
        applied: false,
        reason: "PREVIEW_CONTENT_NOT_CONFIRMED",
        ticket: 106,
      });
      expect(await shown()).toBe("A6B-G");
    });

    it("refuses a snapshot without a ticket, or whose hash is not its content's", async () => {
      await expect(
        server.writeContent(
          PREVIEW_ID,
          JSON.stringify({ templates: {}, pages: {} }),
        ),
      ).rejects.toThrow(/^PREVIEW_CONTENT_INVALID: /);
      const forged = JSON.parse(await snapshot("A6B-H", 107));
      forged.templates.index.slots.hero.headline = "A6B-I";
      await expect(
        server.writeContent(PREVIEW_ID, JSON.stringify(forged)),
      ).rejects.toThrow(/^PREVIEW_CONTENT_INVALID: .*hash/);
    });
  },
);

describe.skipIf(!available)("without the server's switch", () => {
  it("refuses an Astro site, never previewing it as Start", async () => {
    const refusing = new LocalVitePreviewServer({
      workspacesRoot: WORKSPACES_ROOT,
      toolchainRoot: process.cwd(),
    });
    const started = await refusing.start({
      previewId: "astro-refused",
      files,
      entry: "",
      previewHostname: "127.0.0.1",
      platformHostEnv: {},
      framework: "astro",
    });
    expect(started).toMatchObject({
      ok: false,
      stage: "preview-framework",
      errorMessage: expect.stringMatching(/^THEME_FRAMEWORK_UNAVAILABLE: /),
    });
  });
});
