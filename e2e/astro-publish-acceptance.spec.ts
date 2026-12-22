import { randomUUID } from "node:crypto";

import { expect, test, type Frame, type Page } from "@playwright/test";

import { EDITOR_PATH } from "./helpers";
import {
  publicFilesOnly,
  sha256,
  storefrontBytes,
  uploadThemeFile,
} from "./helpers/theme-binary-file";
import { noisyPng } from "../src/lib/storefront/theme-image.test-support";
import { liveFrame } from "./helpers/astro-d3";
import {
  BUILDS,
  BUILD_PREVIEW,
  DOMAINS,
  RELEASES,
  THEMES,
  countPosts,
  editorContext,
  latestRelease,
  openEditor,
  openPublish,
  publishShowingRelease,
  savedField,
  serverFn,
  serverFnPaths,
  signedInPage,
  storefrontFetcher,
  storefrontHarness,
  writeDraftFieldRecordedAsStart,
  type Fetcher,
} from "./native-acceptance";
import {
  readThemeFile,
  removeThemeFiles,
  themeScopeFromEditorPath,
  writeThemeFiles,
} from "./native-compat";
import {
  ASTRO_75_PROJECT_MANIFEST,
  astro75ProjectFiles,
} from "../src/lib/storefront/compiler/theme-dependency-install.test-support";
import {
  ASTRO_PROJECT_PACKAGE_JSON,
  astroConfig,
} from "../src/lib/storefront/theme-framework/astro-native-prerender.fixtures";
import { selectThemeToolchain } from "../src/lib/storefront/theme-framework/theme-toolchain-selection";
import { themeToolchainForFramework } from "../src/lib/storefront/theme-framework/theme-toolchains";

/**
 * G0's acceptance, for an Astro site (docs/astro-theme-plan.md A5): a build
 * and the CMS content it was sealed with stay paired through Build Preview,
 * publish, a refused stale publish, a concurrent draft change and rollback.
 *
 * The site is recorded as Astro through the product's own write
 * (`setThemeFramework`), which is open here because this server runs outside
 * production with `MORPH_ASTRO_THEMES=1`, the switch the server also builds
 * Astro under. That write goes one way only, so the reset before and after
 * the run stays what it was: this run's D1, through the harness.
 * Astro has no Live Preview yet (A6), so drafts are written through the
 * editor's own draft write, the one every field edit sends, and nothing is
 * edited on the canvas.
 *
 * The project's own `astro.config.mjs`, with no Wrangler config: the
 * adapter's defaults, `session: false` (the adapter's default `SESSION`
 * binding is refused at build time). Two pages read the home page's CMS
 * content the way an Astro Theme does, from `x-morph-content-origin`:
 * - `/astro-check`, server-rendered per request, carrying the code marker;
 * - `/`, the home page itself, prerendered at build time, which makes every
 *   build of this site depend on its content. A prerendered page reads only
 *   the sealed content of a static path its own build has
 *   (`NATIVE_PRERENDER_PATH_NOT_SEALED` otherwise; docs/astro-theme-plan.md
 *   4.3), so it is the page whose content it shows.
 *
 * The second case is the same site written for Astro 7.5 the way its author
 * writes it: `astro` 7.5 and `@astrojs/cloudflare` 15 in its own package.json
 * and package-lock.json, a `cloudflare.config.ts` that names the Worker and
 * its compatibility date, and no Wrangler file. Its files choose the Astro
 * 7.5 toolchain (theme-toolchain-selection.ts); the build installs its
 * lockfile and reads the Cloudflare Build Output; Build Preview, publish and
 * the storefront serve its server-rendered and its prerendered page; and its
 * Live Preview, which installs nothing, starts on the packages that build
 * stored.
 *
 * Container transport only, and the local deployer, as in
 * native-publish-acceptance.spec.ts.
 */
const PREVIEW =
  "/src/server/storefront/storefront-theme-preview-server.serverFn.ts";

const STATE_DIR = process.env.MORPH_E2E_STATE_DIR;
const TRANSPORT = process.env.E2E_EXPECT_PREVIEW_TRANSPORT;
test.skip(
  !EDITOR_PATH || !STATE_DIR,
  "Run through scripts/run-editor-e2e.mjs: this reads the run's own D1 and R2.",
);
test.skip(
  TRANSPORT !== "cloudflare-sandbox",
  "The Astro build runs in the Sandbox container; run with MORPH_E2E_TRANSPORT=cloudflare-sandbox.",
);
test.skip(
  process.env.MORPH_ASTRO_THEMES !== "1",
  "Astro is built only where the server sets MORPH_ASTRO_THEMES=1.",
);

const scope = EDITOR_PATH ? themeScopeFromEditorPath(EDITOR_PATH) : null;
const HOST = "astro-accept.localhost";
const ROUTE = "/astro-check";
/** Prerendered, so it reads only its own path's sealed content (4.3). */
const SSG_ROUTE = "/";
const SSG_FILE = "src/pages/index.astro";
const HOME_CONTENT = "/_morph/content?path=%2F";

/** The Theme's own reader: the home page's slots, or none on any failure. */
const READER = `export async function homeSlots(request: Request): Promise<unknown> {
  const origin = request.headers.get("x-morph-content-origin");
  if (!origin) return null;
  try {
    const response = await fetch(origin + "/_morph/content?path=%2F");
    if (!response.ok) return null;
    return (await response.json())?.slots ?? null;
  } catch {
    return null;
  }
}
`;
const ssrPage = (marker: string) => `---
import { homeSlots } from "../morph/astro-acceptance";
export const prerender = false;
if (Astro.url.searchParams.get("idle") === "empty") return new Response(null, { status: 204 });
if (Astro.url.searchParams.get("idle") === "redirect") return new Response(null, {status:302,headers:{Location:"/astro-check"}});
const slots = await homeSlots(Astro.request);
---
<html><body><main data-astro-check=${JSON.stringify(marker)} data-generator={Astro.generator} data-home-content={JSON.stringify(slots)}>${marker}</main></body></html>
`;
const SSG_PAGE = `---
import { homeSlots } from "../morph/astro-acceptance";
export const prerender = true;
const slots = await homeSlots(Astro.request);
const renderedAt = String(Date.now());
---
<html><body><main data-rendered-at={renderedAt} data-home-content={JSON.stringify(slots)} /></body></html>
`;
/** Linked to by nothing the build reads. */
const IMAGE_PATH = "public/images/astro-check.png";
const IMAGE_URL = "/images/astro-check.png";
const OWN_PATHS = [
  "astro.config.mjs",
  "cloudflare.config.ts",
  "package-lock.json",
  "src/morph/astro-acceptance.ts",
  `src/pages${ROUTE}.astro`,
  SSG_FILE,
  IMAGE_PATH,
];
/**
 * The project's package.json. The site is the Starter's, recorded as Astro
 * here only, and the Starter's package.json declares the Start packages: an
 * Astro Theme that declares packages its toolchain does not hold and has no
 * package-lock.json is refused (THEME_DEPS_LOCKFILE_MISSING). So the Astro
 * project brings its own manifest, and the Starter's is put back afterwards.
 */
const PACKAGE = "package.json";
const ASTRO_PACKAGE = { path: PACKAGE, content: ASTRO_PROJECT_PACKAGE_JSON };
/** The Starter's package.json, once this run has replaced it. */
let starterPackage: string | null = null;
async function keepStarterPackage(page: Page) {
  const stored = await readThemeFile(page, scope!, PACKAGE);
  if (
    stored !== null &&
    stored !== ASTRO_PROJECT_PACKAGE_JSON &&
    stored !== ASTRO_75_PROJECT_MANIFEST
  ) {
    starterPackage = stored;
  }
}
async function restoreStarterPackage(page: Page) {
  if (starterPackage === null) return { success: true };
  return writeThemeFiles(page, scope!, [{ path: PACKAGE, content: starterPackage }]);
}
const themeFiles = (marker: string) => [
  ASTRO_PACKAGE,
  { path: "astro.config.mjs", content: astroConfig() },
  { path: "src/morph/astro-acceptance.ts", content: READER },
  { path: `src/pages${ROUTE}.astro`, content: ssrPage(marker) },
  { path: SSG_FILE, content: SSG_PAGE },
];

/**
 * The Astro 7.5 project: its own manifest, lockfile and Cloudflare config
 * (no Wrangler file), with the same pages.
 */
const astro75ThemeFiles = (marker: string) => [
  ...astro75ProjectFiles("morph-astro-75-acceptance"),
  { path: "src/morph/astro-acceptance.ts", content: READER },
  { path: `src/pages${ROUTE}.astro`, content: ssrPage(marker) },
  { path: SSG_FILE, content: SSG_PAGE },
];
const ASTRO_74 = themeToolchainForFramework("astro");
const ASTRO_75 = selectThemeToolchain("astro", astro75ThemeFiles("any"));

const renderedAt = (html: string) =>
  /data-rendered-at="(\d+)"/.exec(html)?.[1] ?? null;

/**
 * The SSR page, the static page and the content endpoint carry exactly the
 * expected code and content: `content` is present, everything in `absent` is
 * not.
 */
async function expectServed(
  get: Fetcher,
  expected: {
    code: string;
    content: string;
    absent: readonly string[];
    /** The Astro that rendered the SSR page, as `Astro.generator` begins. */
    generator?: string;
  },
) {
  const ssr = await get(ROUTE);
  const ssg = await get(SSG_ROUTE);
  const ssgAgain = await get(SSG_ROUTE);
  const content = await get(HOME_CONTENT);

  expect(ssr.status, ssr.body.slice(0, 500)).toBe(200);
  expect(ssr.body).toContain(`data-astro-check="${expected.code}"`);
  expect(ssr.body, "SSR renders the CMS content").toContain(expected.content);
  if (expected.generator) {
    expect(ssr.body).toContain(`data-generator="${expected.generator}`);
  }

  expect(ssg.status, ssg.body.slice(0, 500)).toBe(200);
  expect(ssg.body, "the static page carries the CMS content").toContain(
    expected.content,
  );
  // Static: rendered once at build time, so two requests see one render.
  expect(renderedAt(ssg.body)).not.toBeNull();
  expect(renderedAt(ssgAgain.body)).toBe(renderedAt(ssg.body));

  expect(content.status).toBe(200);
  expect(content.body).toContain(expected.content);

  for (const other of expected.absent) {
    expect(ssr.body).not.toContain(other);
    expect(ssg.body).not.toContain(other);
    expect(content.body).not.toContain(other);
  }
}

/** Fetches from inside a page on a Build Preview host. */
function previewFetcher(target: () => Page | Frame): Fetcher {
  return (path) =>
    target().evaluate(async (path) => {
      const response = await fetch(path, { cache: "no-store" });
      return { status: response.status, body: await response.text() };
    }, path);
}

/**
 * The home page's hero heading, as the draft holds it: the Starter's
 * `starter-hero` slot (`hero` in older Themes).
 */
async function heroDraft(page: Page) {
  const context = await editorContext(page, scope!);
  for (const template of context.templates) {
    const hero = template.document.sections.find(
      (section) => section.id === "hero" || section.id.endsWith("-hero"),
    );
    if (hero) return { template, sectionId: hero.id, key: "heading" };
  }
  throw new Error(
    `no template has a hero section: ${JSON.stringify(
      context.templates.map((template) =>
        template.document.sections.map((section) => section.id),
      ),
    )}`,
  );
}

/** Builds from the toolbar, in the container, and waits for it to end. */
async function buildFromToolbar(page: Page) {
  const build = page.locator("button[data-editor-build-action]");
  await expect(build).toBeEnabled({ timeout: 30_000 });
  await build.click();
  await expect(build).toHaveAttribute("data-build-pending", "true", {
    timeout: 30_000,
  });
  await expect(build).toHaveAttribute("data-build-pending", "false", {
    timeout: 9 * 60_000,
  });
}

/** The newest build, as recorded. */
async function newestBuild(page: Page) {
  const listed = (await serverFn(page, BUILDS, "listThemeBuilds", {
    ...scope!,
    limit: 1,
  })) as {
    success: boolean;
    data: Array<{
      id: string;
      status: string;
      framework: string | null;
      toolchainId?: string | null;
      errorMessage: string | null;
    }>;
  };
  expect(listed.success).toBe(true);
  return listed.data[0]!;
}

/** The isolated Build Preview the toolbar build opened, as a fetcher. */
async function isolatedBuildPreview(page: Page) {
  const frame = page.locator('iframe[data-build-preview="isolated"]');
  await expect(frame).toBeVisible({ timeout: 60_000 });
  const previewHost = new URL((await frame.getAttribute("src"))!).hostname;
  const isolated = () =>
    page.frame({ url: (url) => url.hostname === previewHost });
  await expect.poll(isolated, { timeout: 120_000 }).toBeTruthy();
  return {
    frame,
    isolated,
    close: async () => {
      await page.keyboard.press("Escape");
      await expect(frame).toBeHidden({ timeout: 30_000 });
    },
  };
}

test.describe("an Astro site, from Code to a rolled-back storefront", () => {
  test.describe.configure({ mode: "serial" });
  test.setTimeout(40 * 60_000);
  test.use({ actionTimeout: 60_000 });

  const harness = STATE_DIR
    ? storefrontHarness({ scope: scope!, stateDir: STATE_DIR })
    : null;
  let domainId: string | null = null;
  /** The storefront's local hostname, created once for the cases here. */
  async function ensureDomain(page: Page) {
    if (domainId) return;
    const domain = (await serverFn(page, DOMAINS, "createStorefrontDomain", {
      storefrontId: scope!.storefrontId,
      hostname: HOST,
    })) as { success: boolean; message?: string; data?: { id: string } };
    expect(domain.success, domain.message).toBe(true);
    domainId = domain.data!.id;
  }
  /**
   * The Live Preview runtime the site recorded before this run, which
   * recording it as Astro clears; undefined until that was read.
   */
  let previewRuntimeBefore: string | null | undefined;

  test.afterAll(async ({ browser }) => {
    // The site goes back to recording nothing, for the specs after this one.
    // Harness seeding: the product has no way back from a recorded framework.
    await harness?.writeD1(
      "UPDATE storefront_themes SET framework = NULL WHERE id = ?1 AND storefront_id = ?2",
      scope!.themeId,
      scope!.storefrontId,
    );
    // And to the runtime it recorded, which the product write cleared.
    if (typeof previewRuntimeBefore === "string") {
      await harness?.writeD1(
        "UPDATE storefront_themes SET preview_runtime = ?3 WHERE id = ?1 AND storefront_id = ?2",
        scope!.themeId,
        scope!.storefrontId,
        previewRuntimeBefore,
      );
    }
    await harness?.dispose();
    const page = await signedInPage(browser);
    await page.goto("/", { waitUntil: "domcontentloaded" });
    if (domainId) {
      await serverFn(page, DOMAINS, "deleteStorefrontDomains", {
        ids: [domainId],
      });
    }
    const removed = await removeThemeFiles(page, scope!, OWN_PATHS);
    expect(removed.success, JSON.stringify(removed)).toBe(true);
    const restored = await restoreStarterPackage(page);
    expect(restored.success, JSON.stringify(restored)).toBe(true);
    await page.context().close();
  });

  test("keeps each Astro build paired with its sealed content through publish, a stale publish, a concurrent edit and rollback", async ({
    page,
    browser,
  }) => {
    const v1 = `astro-v1-${randomUUID()}`;
    const v2 = `astro-v2-${randomUUID()}`;
    const contentA = `astro-content-a-${randomUUID()}`;
    const contentB = `astro-content-b-${randomUUID()}`;
    const contentC = `astro-content-c-${randomUUID()}`;
    const contentD = `astro-content-d-${randomUUID()}`;
    const origin = `http://${HOST}:${new URL(test.info().project.use.baseURL!).port}`;
    const storefront = storefrontFetcher(origin);
    const { serveActiveRelease, publishedState, releaseBuild, writeD1 } =
      harness!;

    await page.goto("/", { waitUntil: "domcontentloaded" });
    const paths = await serverFnPaths(page);
    const posts = countPosts(page, paths);

    // 0. The site is recorded as Astro through the product's own write.
    //    It starts from recording nothing, whatever an interrupted run left
    //    (harness seeding), since the write only goes from none to Astro.
    expect(
      await writeD1(
        "UPDATE storefront_themes SET framework = NULL WHERE id = ?1 AND storefront_id = ?2",
        scope!.themeId,
        scope!.storefrontId,
      ),
    ).toBe(1);
    const before = (await editorContext(page, scope!)) as unknown as {
      theme: { framework: string | null; previewRuntime: string | null };
      astroThemesAvailable?: boolean;
    };
    expect(before.theme.framework).toBeNull();
    // The editor is told the write is offered on this server.
    expect(before.astroThemesAvailable).toBe(true);
    previewRuntimeBefore = before.theme.previewRuntime;
    const recordAstro = () =>
      serverFn(page, PREVIEW, "setThemeFramework", {
        ...scope!,
        framework: "astro",
        expectedFramework: null,
      });
    expect(await recordAstro()).toMatchObject({
      success: true,
      data: { framework: "astro", previewRuntime: null },
    });
    expect((await editorContext(page, scope!)) as unknown).toMatchObject({
      theme: { framework: "astro", previewRuntime: null },
    });
    // Recorded once: a second write is a conflict, and there is no way back.
    expect(await recordAstro()).toMatchObject({
      success: false,
      error: "THEME_FRAMEWORK_CONFLICT",
      framework: "astro",
    });
    expect(
      await serverFn(page, PREVIEW, "setThemeFramework", {
        ...scope!,
        framework: null,
        expectedFramework: "astro",
      }),
    ).toMatchObject({ success: false, error: "INVALID_INPUT" });
    expect((await editorContext(page, scope!)) as unknown).toMatchObject({
      theme: { framework: "astro" },
    });

    // 1. The project, saved through Code; draft A.
    const cleared = await removeThemeFiles(page, scope!, OWN_PATHS);
    expect(cleared.success, JSON.stringify(cleared)).toBe(true);
    await keepStarterPackage(page);
    const saved = await writeThemeFiles(page, scope!, themeFiles(v1));
    expect(saved.success, JSON.stringify(saved)).toBe(true);
    await writeDraftFieldRecordedAsStart(
      page,
      scope!,
      await heroDraft(page),
      contentA,
      harness!,
      "astro",
    );
    await savedField(page, scope!, contentA);
    await openEditor(page);

    // 2. Built from the toolbar in the container, sealing draft A; the
    //    isolated Build Preview runs that build and shows A.
    await buildFromToolbar(page);
    expect(posts.build).toBe(1);
    // The build it made, as recorded: built as Astro, and why not if not.
    // A project that names no version stays on the baseline toolchain.
    const listed = await newestBuild(page);
    expect(listed, JSON.stringify(listed)).toMatchObject({
      status: "succeeded",
      framework: "astro",
      toolchainId: ASTRO_74.id,
    });
    const { isolated, close: closeBuildPreview } =
      await isolatedBuildPreview(page);
    await expectServed(
      previewFetcher(() => isolated()!),
      {
        code: v1,
        content: contentA,
        absent: [],
        generator: "Astro v7.4.",
      },
    );
    // workerd #7597: let the container tunnel expire before the first
    // response, then immediately reuse the connection for a normal read.
    for (const first of ["head", "redirect", "empty"] as const) {
      const result = await isolated()!.evaluate(
        async ({ route, first }) => {
          await new Promise((resolve) => setTimeout(resolve, 6000));
          const probe = await fetch(route + "?idle=" + first, {
            method: first === "head" ? "HEAD" : "GET",
            cache: "no-store",
            redirect: "manual",
          });
          const bytes = (await probe.arrayBuffer()).byteLength;
          const next = await fetch(route, { cache: "no-store" });
          return {
            status: probe.status,
            type: probe.type,
            bytes,
            nextStatus: next.status,
            body: await next.text(),
          };
        },
        { route: ROUTE, first },
      );
      if (first === "redirect") expect(result.type).toBe("opaqueredirect");
      else expect(result.status).toBe(first === "empty" ? 204 : 200);
      expect(result.bytes).toBe(0);
      expect(result.nextStatus, first).toBe(200);
      expect(result.body).toContain(v1);
    }
    await closeBuildPreview();

    // 3. Published, reusing that build: the release it shows carries v1
    //    and A, and the storefront serves it.
    const shown1 = await publishShowingRelease(page);
    expect(posts.build, "publish reuses the previewed build").toBe(1);
    await expectServed(shown1.fetch, { code: v1, content: contentA, absent: [] });
    await shown1.close();
    const release1 = await latestRelease(page, scope!);
    expect((await releaseBuild(release1)).dependency).toBe("dependent");
    await ensureDomain(page);

    const published1 = await serveActiveRelease(contentA, release1, origin);
    const built1 = (await serverFn(page, BUILDS, "getThemeBuild", {
      ...scope!,
      buildId: published1.buildId,
    })) as {
      success: boolean;
      data: {
        framework: string | null;
        compilerId: string;
        manifestJson: {
          artifactEntry: string;
          runtime?: { kind: string; workerEntry?: string; previewEntry?: string };
        };
      };
    };
    // Recorded and built as Astro: Astro's own Worker entry, no preview page.
    expect(built1.success).toBe(true);
    expect(built1.data.framework).toBe("astro");
    expect(built1.data.compilerId).toBe("astro-native");
    expect(built1.data.manifestJson.artifactEntry).toBe(
      "runtime/server/entry.mjs",
    );
    expect(built1.data.manifestJson.runtime).toMatchObject({
      kind: "cloudflare-worker",
      workerEntry: "runtime/server/entry.mjs",
    });
    expect(built1.data.manifestJson.runtime?.previewEntry).toBeUndefined();

    await expectServed(storefront, { code: v1, content: contentA, absent: [] });
    expect((await storefront(`/no-such-page-${randomUUID()}`)).status).toBe(
      404,
    );

    // 4. Draft B, not built. Build A's preview, opened again, still shows
    //    A: a stale build's preview does not read the newer draft.
    await writeDraftFieldRecordedAsStart(
      page,
      scope!,
      await savedField(page, scope!, contentA),
      contentB,
      harness!,
      "astro",
    );
    const reopened = (await serverFn(page, BUILD_PREVIEW, "openBuildPreview", {
      ...scope!,
      buildId: published1.buildId,
    })) as { success: boolean; message?: string; data: { url: string } };
    expect(reopened.success, reopened.message).toBe(true);
    const previewA = await signedInPage(browser);
    await previewA.goto(reopened.data.url, { waitUntil: "domcontentloaded" });
    await expectServed(previewFetcher(() => previewA), {
      code: v1,
      content: contentA,
      absent: [contentB],
    });
    await previewA.context().close();

    // 5. Draft B, and a publish that names build A: refused by the content
    //    check, before anything is written.
    const beforeStale = await publishedState();
    expect(beforeStale.active).toBe(release1);
    const fieldB = await savedField(page, scope!, contentB);
    const draftB = await editorContext(page, scope!);
    const stale = (await serverFn(
      page,
      THEMES,
      "publishStorefrontThemeTemplate",
      {
        ...scope!,
        templateId: fieldB.template.id,
        sourceRevisionId: published1.sourceRevisionId,
        themeBuildId: published1.buildId,
        expectedDraftRevisionId: fieldB.template.draftRevisionId,
        expectedDraftGeneration: fieldB.template.draftGeneration,
        expectedReleaseGeneration: draftB.theme.releaseGeneration,
      },
    )) as { success: boolean; error?: string };
    expect(stale).toMatchObject({
      success: false,
      error: "PUBLISH_BUILD_CONTENT_MISMATCH",
    });
    expect(await publishedState()).toEqual(beforeStale);

    // 6. Code v2, then the toolbar publish of draft B: build A is not
    //    reused; B is built and published, and nothing mixes in A.
    const saved2 = await writeThemeFiles(page, scope!, [
      { path: `src/pages${ROUTE}.astro`, content: ssrPage(v2) },
    ]);
    expect(saved2.success, JSON.stringify(saved2)).toBe(true);
    await openEditor(page);
    const buildsBeforeB = posts.build;
    const shown2 = await publishShowingRelease(page);
    expect(posts.build, "draft B is built, not published on build A").toBe(
      buildsBeforeB + 1,
    );
    await expectServed(shown2.fetch, {
      code: v2,
      content: contentB,
      absent: [contentA],
    });
    await shown2.close();
    const release2 = await latestRelease(page, scope!);
    expect(release2).not.toBe(release1);
    expect((await releaseBuild(release2)).dependency).toBe("dependent");
    await serveActiveRelease(contentB, release2, origin);
    await expectServed(storefront, {
      code: v2,
      content: contentB,
      absent: [contentA],
    });

    // 7. Draft C after a reload, so the editor holds no build: the publish
    //    builds anew. Before that publish request reaches Core, another
    //    writer changes the draft to D; the final draft check (OCC on the
    //    draft generation) refuses it, and nothing is written.
    await writeDraftFieldRecordedAsStart(
      page,
      scope!,
      await savedField(page, scope!, contentB),
      contentC,
      harness!,
      "astro",
    );
    await openEditor(page);
    const writer = await signedInPage(browser);
    await writer.goto("/", { waitUntil: "domcontentloaded" });
    const beforeConcurrent = await publishedState();
    expect(beforeConcurrent.active).toBe(release2);
    let intercepted = 0;
    const isPublish = (url: URL) => url.pathname === paths.publish;
    await page.route(isPublish, async (route) => {
      if (route.request().method() === "POST" && intercepted === 0) {
        intercepted += 1;
        await writeDraftFieldRecordedAsStart(
          writer,
          scope!,
          await savedField(writer, scope!, contentC),
          contentD,
          harness!,
          "astro",
        );
      }
      await route.continue();
    });
    const buildsBeforeC = posts.build;
    const publishesBeforeC = posts.publish;
    const refused = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === paths.publish &&
        response.request().method() === "POST",
      { timeout: 9 * 60_000 },
    );
    await openPublish(page);
    expect(await (await refused).text()).toContain("TEMPLATE_DRAFT_CONFLICT");
    expect(intercepted).toBe(1);
    // No retry loop: one build of C, one publish attempt, and nothing more
    // while the editor settles.
    await page.waitForTimeout(20_000);
    expect(posts.build).toBe(buildsBeforeC + 1);
    expect(posts.publish).toBe(publishesBeforeC + 1);
    await expect(page.locator("[data-editor-save-status]")).not.toHaveAttribute(
      "aria-label",
      "Published",
    );
    await page.unroute(isPublish);
    expect(await publishedState()).toEqual(beforeConcurrent);
    await expectServed(storefront, {
      code: v2,
      content: contentB,
      absent: [contentC, contentD],
    });
    await savedField(writer, scope!, contentD);
    await writer.context().close();

    // 8. Rolled back to the first release: code and CMS content are A again.
    const rolledBack = (await serverFn(
      page,
      RELEASES,
      "activateStorefrontRelease",
      {
        storefrontId: scope!.storefrontId,
        releaseId: release1,
        expectedActiveReleaseId: release2,
      },
    )) as { success: boolean; message?: string };
    expect(rolledBack.success, rolledBack.message).toBe(true);
    const restored = await serveActiveRelease(contentA, release1, origin);
    expect(restored.buildId).toBe(published1.buildId);
    expect(restored.contentPublicationId).toBe(published1.contentPublicationId);
    await expectServed(storefront, {
      code: v1,
      content: contentA,
      absent: [v2, contentB, contentC, contentD],
    });
  });

  test("builds, publishes and previews an Astro 7.5 site configured by cloudflare.config.ts", async ({
    page,
  }) => {
    const code = `astro75-${randomUUID()}`;
    const content = `astro75-content-${randomUUID()}`;
    const draft = `astro75-draft-${randomUUID()}`;
    const origin = `http://${HOST}:${new URL(test.info().project.use.baseURL!).port}`;
    const storefront = storefrontFetcher(origin);
    const { serveActiveRelease, releaseBuild, writeD1 } = harness!;
    const generator = "Astro v7.5.";

    // The project's own files choose the Astro 7.5 toolchain, not the
    // baseline one the case above was built on.
    expect(ASTRO_75.directDependencies.astro).toMatch(/^7\.5\./);
    expect(ASTRO_75.id).not.toBe(ASTRO_74.id);

    await page.goto("/", { waitUntil: "domcontentloaded" });
    const paths = await serverFnPaths(page);
    const posts = countPosts(page, paths);

    // 0. Recorded as Astro through the product's own write, from recording
    //    nothing (harness seeding), whatever the case above left.
    expect(
      await writeD1(
        "UPDATE storefront_themes SET framework = NULL WHERE id = ?1 AND storefront_id = ?2",
        scope!.themeId,
        scope!.storefrontId,
      ),
    ).toBe(1);
    const before = (await editorContext(page, scope!)) as unknown as {
      theme: { previewRuntime: string | null };
    };
    if (previewRuntimeBefore === undefined) {
      previewRuntimeBefore = before.theme.previewRuntime;
    }
    expect(
      await serverFn(page, PREVIEW, "setThemeFramework", {
        ...scope!,
        framework: "astro",
        expectedFramework: null,
      }),
    ).toMatchObject({ success: true, data: { framework: "astro" } });

    // 1. The project, saved through Code: package.json and package-lock.json
    //    for Astro 7.5, cloudflare.config.ts, and no Wrangler file.
    const cleared = await removeThemeFiles(page, scope!, OWN_PATHS);
    expect(cleared.success, JSON.stringify(cleared)).toBe(true);
    await keepStarterPackage(page);
    const files = astro75ThemeFiles(code);
    expect(files.some((file) => /^wrangler\./.test(file.path))).toBe(false);
    const saved = await writeThemeFiles(page, scope!, files);
    expect(saved.success, JSON.stringify(saved)).toBe(true);
    for (const wrangler of ["wrangler.jsonc", "wrangler.json", "wrangler.toml"]) {
      expect(await readThemeFile(page, scope!, wrangler), wrangler).toBeNull();
    }
    const image = [noisyPng(64, 48), noisyPng(72, 40)] as const;
    const stored = await uploadThemeFile(page, scope!, IMAGE_PATH, image[0], null);
    await writeDraftFieldRecordedAsStart(
      page,
      scope!,
      await heroDraft(page),
      content,
      harness!,
      "astro",
    );
    await savedField(page, scope!, content);
    await openEditor(page);

    // 2. Built from the toolbar on the Astro 7.5 toolchain, which installs
    //    the lockfile and reads the Cloudflare Build Output; the isolated
    //    Build Preview serves the SSR page and the prerendered page.
    await buildFromToolbar(page);
    expect(posts.build).toBe(1);
    const listed = await newestBuild(page);
    expect(listed, JSON.stringify(listed)).toMatchObject({
      status: "succeeded",
      framework: "astro",
      toolchainId: ASTRO_75.id,
    });
    const { isolated, close: closeBuildPreview } =
      await isolatedBuildPreview(page);
    await expectServed(
      previewFetcher(() => isolated()!),
      { code, content, absent: [], generator },
    );
    await closeBuildPreview();

    // 3. Published, reusing that build; the storefront serves both pages
    //    from the Worker the platform's own Wrangler runs.
    const shown = await publishShowingRelease(page);
    expect(posts.build, "publish reuses the previewed build").toBe(1);
    await expectServed(shown.fetch, { code, content, absent: [], generator });
    await shown.close();
    const release = await latestRelease(page, scope!);
    expect((await releaseBuild(release)).dependency).toBe("dependent");
    await ensureDomain(page);
    const published = await serveActiveRelease(content, release, origin);
    expect(published.buildId).toBe(listed.id);
    const built = (await serverFn(page, BUILDS, "getThemeBuild", {
      ...scope!,
      buildId: published.buildId,
    })) as {
      success: boolean;
      data: {
        framework: string | null;
        compilerId: string;
        toolchainId?: string | null;
        manifestJson: {
          artifactEntry: string;
          runtime?: { kind: string; workerEntry?: string };
        };
      };
    };
    expect(built.success).toBe(true);
    expect(built.data).toMatchObject({
      framework: "astro",
      compilerId: "astro-native",
      toolchainId: ASTRO_75.id,
    });
    // The Cloudflare Build Output, read into the layout every release has.
    expect(built.data.manifestJson.artifactEntry).toBe(
      "runtime/server/entry.mjs",
    );
    expect(built.data.manifestJson.runtime).toMatchObject({
      kind: "cloudflare-worker",
      workerEntry: "runtime/server/entry.mjs",
    });
    await expectServed(storefront, { code, content, absent: [], generator });
    expect((await storefront(`/no-such-page-${randomUUID()}`)).status).toBe(
      404,
    );

    expect(await storefrontBytes(origin, IMAGE_URL)).toEqual({ status: 200, sha256: sha256(image[0]) });

    // 3b. Only the image replaced: published as that same build with one
    //     file's bytes, compiled by nothing. The prerendered page is the very
    //     one that was built.
    const prerendered = renderedAt((await storefront(SSG_ROUTE)).body);
    await uploadThemeFile(page, scope!, IMAGE_PATH, image[1], stored);
    await openEditor(page);
    await (await publishShowingRelease(page)).close();
    const replaced = await serveActiveRelease(content, await latestRelease(page, scope!), origin);
    expect(await publicFilesOnly(page, scope!, replaced.buildId)).toEqual({
      from: listed.id,
      files: [`public${IMAGE_URL}`],
    });
    expect(await storefrontBytes(origin, IMAGE_URL)).toEqual({ status: 200, sha256: sha256(image[1]) });
    await expectServed(storefront, { code, content, absent: [], generator });
    expect(renderedAt((await storefront(SSG_ROUTE)).body)).toBe(prerendered);

    // 4. The Live Preview: astro dev of Astro 7.5 in the container, on the
    //    packages that build installed and stored (a preview container
    //    installs nothing), serving a draft newer than the release.
    await writeDraftFieldRecordedAsStart(
      page,
      scope!,
      await savedField(page, scope!, content),
      draft,
      harness!,
      "astro",
    );
    await openEditor(page);
    let live = { status: 0, body: "" };
    await expect
      .poll(
        async () => {
          const frame = await liveFrame(page);
          // The frame's first document is replaced by the preview's own
          // page, which ends a fetch made from it: asked again then.
          live = await frame
            .evaluate(async (route) => {
              const response = await fetch(route, { cache: "no-store" });
              return { status: response.status, body: await response.text() };
            }, ROUTE)
            .catch((error: unknown) => ({ status: 0, body: String(error) }));
          return live.body;
        },
        { timeout: 6 * 60_000, intervals: [2_000] },
      )
      .toContain(draft);
    expect(live.status, live.body.slice(0, 500)).toBe(200);
    expect(live.body).toContain(`data-astro-check="${code}"`);
    expect(live.body).toContain(`data-generator="${generator}`);
    expect(live.body).not.toContain(content);
    // The release is untouched by the draft and by the preview.
    await expectServed(storefront, {
      code,
      content,
      absent: [draft],
      generator,
    });
  });
});
