import { execLocalD1 } from "./helpers/editor-writes-paused";
import { createHash, randomUUID } from "node:crypto";

import { expect, test, type Frame, type Page } from "@playwright/test";

import { EDITOR_PATH, previewFrame } from "./helpers";
import {
  DOMAINS, RELEASES, latestRelease, publish, storefrontRequest, storefrontFetcher,
  BUILDS,
  BUILD_PREVIEW,
  THEMES,
  countPosts,
  editHero,
  editorContext,
  openEditor,
  openPublish,
  savedField,
  serverFn,
  serverFnPaths,
  signedInPage,
  storefrontHarness,
  type Fetcher,
} from "./native-acceptance";
import {
  removeThemeFiles,
  themeScopeFromEditorPath,
  themeSourceGeneration,
  writeThemeFiles,
} from "./native-compat";

/**
 * A native Start build that prerenders, accepted end to end on this machine
 * (docs/start-native-import-plan.md, step 1b-2 item 3): the build and the
 * CMS content it was sealed with stay paired through Build Preview and a
 * refused stale publish. Custom build options remain unverified. A literal
 * fixed-page configuration also goes through publication and rollback.
 *
 * A Theme that carries its own `vite.config.ts` and `wrangler.jsonc`, saved
 * through Code, with the native build switched on for this run
 * (`MORPH_NATIVE_START_BUILD=1` in `.dev.vars`). Two of its routes read the
 * home page's CMS content:
 * - `/native-check`, server-rendered per request, whose loader also calls a
 *   server function carrying the code marker;
 * - `/about`, prerendered by the project's own config at build time,
 *   which makes every build of this Theme depend on its content.
 * Each is read together with Core's `/_morph/content` for the home page.
 *
 * Only builds with sealed content are covered: the toolbar build and the
 * build a publish makes both seal the draft. Other build entries are not
 * part of this guarantee.
 *
 * Container transport only (the build runs in the Sandbox container), and
 * the local deployer (`MORPH_LOCAL_THEME_ORIGIN`), whose publish plans the
 * same production deployment a real one does.
 */
const STATE_DIR = process.env.MORPH_E2E_STATE_DIR;
const TRANSPORT = process.env.E2E_EXPECT_PREVIEW_TRANSPORT;
test.skip(
  !EDITOR_PATH || !STATE_DIR,
  "Run through scripts/run-editor-e2e.mjs: this reads the run's own D1 and R2.",
);
test.skip(
  TRANSPORT !== "cloudflare-sandbox",
  "The native build runs in the Sandbox container; run with MORPH_E2E_TRANSPORT=cloudflare-sandbox.",
);

const scope = EDITOR_PATH ? themeScopeFromEditorPath(EDITOR_PATH) : null;
const ROUTE = "/native-check";
const SSG_ROUTE = "/about";
const HOME_CONTENT = "/_morph/content?path=%2F";

/** The project's own build configuration; it prerenders `SSG_ROUTE`. */
const OWN_VITE_CONFIG = `import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    tailwindcss(),
    tanstackStart({
      prerender: { enabled: true, crawlLinks: false, autoStaticPathsDiscovery: false },
      pages: [{ path: ${JSON.stringify(SSG_ROUTE)} }],
    }),
    viteReact(),
  ],
});
`;
const OWN_WRANGLER = `{
  // The author's own deployment config.
  "name": "native-accept",
  "compatibility_date": "2025-09-02",
  "compatibility_flags": ["nodejs_compat"],
  "main": "@tanstack/react-start/server-entry",
}
`;
/**
 * A route whose loader calls a server function carrying `marker` and reads
 * the home page's content the way the Theme's own pages do.
 */
const nativeRoute = (
  marker: string,
) => `import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { loadContentSlots } from "../morph/content";

const readMarker = createServerFn({ method: "GET" }).handler(async () => ({
  marker: ${JSON.stringify(marker)},
  runtime: typeof navigator === "undefined" ? "unknown" : navigator.userAgent,
}));

export const Route = createFileRoute(${JSON.stringify(ROUTE)})({
  loader: async () => ({ ...(await readMarker()), home: await loadContentSlots("/") }),
  component: () => {
    const data = Route.useLoaderData();
    return (
      <main data-native-check={data.marker} data-home-content={JSON.stringify(data.home.slots)}>
        {data.marker} via {data.runtime}
      </main>
    );
  },
});
`;
/** Prerendered: the content it shows is whatever the build sealed. */
const SSG_PAGE = `import { createFileRoute } from "@tanstack/react-router";
import { loadContentSlots } from "../morph/content";

export const Route = createFileRoute(${JSON.stringify(SSG_ROUTE)})({
  loader: async () => ({ home: await loadContentSlots("/"), renderedAt: String(Date.now()) }),
  component: () => {
    const data = Route.useLoaderData();
    return <main data-rendered-at={data.renderedAt} data-home-content={JSON.stringify(data.home.slots)} />;
  },
});
`;
const OWN_PATHS = [
  "vite.config.ts",
  "wrangler.jsonc",
  `src/routes${ROUTE}.tsx`,
  `src/routes${SSG_ROUTE}.tsx`,
];
const themeFiles = (marker: string) => [
  { path: "vite.config.ts", content: OWN_VITE_CONFIG.replace("plugins: [", "build: { sourcemap: false }, plugins: [") },
  { path: "wrangler.jsonc", content: OWN_WRANGLER },
  { path: `src/routes${ROUTE}.tsx`, content: nativeRoute(marker) },
  { path: `src/routes${SSG_ROUTE}.tsx`, content: SSG_PAGE },
];

const renderedAt = (html: string) =>
  /data-rendered-at="(\d+)"/.exec(html)?.[1] ?? null;

/**
 * The SSR route, the static page and the content endpoint carry exactly the
 * expected code and content: `content` is present, everything in `absent` is
 * not.
 */
async function expectServed(
  get: Fetcher,
  expected: { code: string; content: string; absent: readonly string[] },
) {
  const ssr = await get(ROUTE);
  const ssg = await get(SSG_ROUTE);
  const ssgAgain = await get(SSG_ROUTE);
  const content = await get(HOME_CONTENT);

  expect(ssr.status).toBe(200);
  expect(ssr.body).toContain(`data-native-check="${expected.code}"`);
  expect(ssr.body, "SSR renders the CMS content").toContain(expected.content);

  expect(ssg.status).toBe(200);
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

test.describe("a native Start build that prerenders, from Code to a refused publish", () => {
  test.describe.configure({ mode: "serial" });
  test.setTimeout(40 * 60_000);
  // One stuck click fails here instead of waiting out the whole test while
  // the signed-in session idles out under every spec that runs after it.
  test.use({ actionTimeout: 60_000 });

  const harness = STATE_DIR
    ? storefrontHarness({ scope: scope!, stateDir: STATE_DIR })
    : null;

  let domainId: string | undefined;
  test.afterAll(async ({ browser }) => {
    await harness?.dispose();
    const page = await signedInPage(browser);
    await page.goto("/", { waitUntil: "domcontentloaded" });
    if (domainId) {
      execLocalD1(
        `UPDATE storefront_domains SET is_primary = 0, cloudflare_domain_id = NULL WHERE id = '${domainId}';`,
      );
      const result = await serverFn(page, DOMAINS, "deleteStorefrontDomains", {
        ids: [domainId],
      });
      expect(result).toMatchObject({ success: true });
    }
    const removed = await removeThemeFiles(page, scope!, OWN_PATHS);
    expect(removed.success, JSON.stringify(removed)).toBe(true);
    await page.context().close();
  });

  test("keeps Build Preview sealed and refuses static HTML from an uncertified custom build config", async ({
    page,
    browser,
  }) => {
    const v1 = `native-v1-${randomUUID()}`;
    const contentA = `content-a-${randomUUID()}`;
    const contentB = `content-b-${randomUUID()}`;
    const { publishedState } = harness!;

    await page.goto("/", { waitUntil: "domcontentloaded" });
    const paths = await serverFnPaths(page);
    const posts = countPosts(page, paths);

    // 1. The project's own configuration, saved through Code; draft A.
    const cleared = await removeThemeFiles(page, scope!, OWN_PATHS);
    expect(cleared.success, JSON.stringify(cleared)).toBe(true);
    const saved = await writeThemeFiles(page, scope!, themeFiles(v1));
    expect(saved.success, JSON.stringify(saved)).toBe(true);
    await openEditor(page);
    await editHero(page, contentA);

    // 2. Built from the toolbar in the container, sealing draft A; the
    //    isolated Build Preview runs that build and shows A, static page
    //    included: Build Preview serves every file the build wrote.
    const build = page.locator("button[data-editor-build-action]");
    await expect(build).toBeEnabled({ timeout: 30_000 });
    await build.click();
    await expect(build).toHaveAttribute("data-build-pending", "true", {
      timeout: 30_000,
    });
    await expect(build).toHaveAttribute("data-build-pending", "false", {
      timeout: 9 * 60_000,
    });
    expect(posts.build).toBe(1);
    const frame = page.locator('iframe[data-build-preview="isolated"]');
    await expect(frame).toBeVisible({ timeout: 60_000 });
    const previewHost = new URL((await frame.getAttribute("src"))!).hostname;
    const isolated = () =>
      page.frame({ url: (url) => url.hostname === previewHost });
    await expect.poll(isolated, { timeout: 120_000 }).toBeTruthy();
    await expectServed(
      previewFetcher(() => isolated()!),
      {
        code: v1,
        content: contentA,
        absent: [],
      },
    );
    await page.keyboard.press("Escape");
    await expect(frame).toBeHidden({ timeout: 30_000 });

    // The build's canonical manifest: a native Worker artifact with no
    // client-only preview page, carrying the SDK resolution proof and naming
    // the static page it prerendered.
    const listed = (await serverFn(page, BUILDS, "listThemeBuilds", {
      ...scope!,
      limit: 1,
    })) as {
      success: boolean;
      data: Array<{
        id: string;
        sourceRevisionId: string;
        compilerId: string;
        compilerVersion: string;
        manifestJson: {
          artifactEntry: string;
          runtime?: {
            kind: string;
            workerEntry?: string;
            previewEntry?: string;
            nativeProof?: {
              version: string;
              sdk: { environments: Array<{ output: string; specifiers: string[] }> };
              html: Array<{ path: string; source: string }>;
            };
          };
        };
      }>;
    };
    expect(listed.success).toBe(true);
    const buildA = listed.data[0]!;
    expect(buildA.compilerId).toBe("tanstack-start-native");
    expect(buildA.compilerVersion).toMatch(/\.hide-\d+\.np-2$/);
    expect(buildA.manifestJson.artifactEntry).toBe("runtime/server/index.js");
    expect(buildA.manifestJson.runtime).toMatchObject({
      kind: "cloudflare-worker",
      workerEntry: "runtime/server/index.js",
    });
    expect(buildA.manifestJson.runtime?.previewEntry).toBeUndefined();
    const proof = buildA.manifestJson.runtime?.nativeProof;
    expect(proof?.version).toBe("np-2");
    expect(
      proof?.sdk.environments.find((entry) => entry.output === "server")
        ?.specifiers,
    ).toContain("@morph/sdk/start");
    expect(proof?.html).toContainEqual({
      path: `runtime/client${SSG_ROUTE}/index.html`,
      source: "prerender",
    });

    // Custom build options outside the certified subset cannot authorize HTML.
    const beforePublish = await publishedState();
    const refusedPublish = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === paths.publish &&
        response.request().method() === "POST",
      { timeout: 9 * 60_000 },
    );
    await openPublish(page);
    const refusal = await (await refusedPublish).text();
    expect(refusal).toContain("PUBLISH_NATIVE_BUILD_REFUSED");
    expect(refusal).toContain("NATIVE_HTML_ASSET_UNAVAILABLE");
    // The response names the file and the path it would be served at.
    expect(refusal).toContain(
      `runtime/client${SSG_ROUTE}/index.html (prerendered) as ${SSG_ROUTE}/index.html`,
    );
    expect(refusal).not.toContain("RELEASE_DEPLOYMENT_FAILED");
    expect(posts.build, "publish reuses the previewed build").toBe(1);
    expect(posts.publish).toBe(1);
    await expect(page.locator("[data-editor-save-status]")).not.toHaveAttribute(
      "aria-label",
      "Published",
    );
    expect(await publishedState()).toEqual(beforePublish);

    // 4. Draft B, not built. Build A's preview, opened again, still shows
    //    A: a stale build's preview does not read the newer draft.
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await openEditor(page);
    await editHero(page, contentB);
    const reopened = (await serverFn(page, BUILD_PREVIEW, "openBuildPreview", {
      ...scope!,
      buildId: buildA.id,
    })) as { success: boolean; message?: string; data: { url: string } };
    expect(reopened.success, reopened.message).toBe(true);
    const previewA = await signedInPage(browser);
    await previewA.goto(reopened.data.url, { waitUntil: "domcontentloaded" });
    await expectServed(
      previewFetcher(() => previewA),
      { code: v1, content: contentA, absent: [contentB] },
    );
    await previewA.context().close();

    // 5. Draft B, and a publish that names build A: refused by the content
    //    check, before the deployment is even planned.
    const beforeStale = await publishedState();
    const fieldB = await savedField(page, scope!, contentB);
    const draftB = await editorContext(page, scope!);
    const stale = (await serverFn(
      page,
      THEMES,
      "publishStorefrontThemeTemplate",
      {
        ...scope!,
        templateId: fieldB.template.id,
        sourceRevisionId: buildA.sourceRevisionId,
        themeBuildId: buildA.id,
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
  });

  test("publishes sealed fixed pages, rolls back, and returns about to SSR", async ({
    page,
  }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const host = "native-ssg.localhost";
    const origin = `http://${host}:${new URL(test.info().project.use.baseURL!).port}`;
    const domain = (await serverFn(page, DOMAINS, "createStorefrontDomain", {
      storefrontId: scope!.storefrontId,
      hostname: host,
    })) as { success: boolean; message?: string; data?: { id: string } };
    expect(domain.success, domain.message).toBe(true);
    domainId = domain.data!.id;
    const changeConfig = async (content: string) => {
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const saved = await writeThemeFiles(page, scope!, [
        { path: "vite.config.ts", content },
      ]);
      expect(saved.success, JSON.stringify(saved)).toBe(true);
      await openEditor(page);
    };
    const site = storefrontFetcher(origin);
    const release = async (marker: string) => {
      await editHero(page, marker);
      await publish(page);
      const id = await latestRelease(page, scope!);
      await harness!.serveActiveRelease(marker, id, origin);
      const html = await storefrontRequest(origin, SSG_ROUTE);
      expect(html.status).toBe(200);
      const body = await html.text();
      expect(body).toContain(marker);
      expect((await site(ROUTE)).body).toContain(marker);
      return { id, body, tag: html.headers.get("etag") };
    };
    await changeConfig(OWN_VITE_CONFIG);
    const first = "fixed-a-" + randomUUID();
    const a = await release(first);
    expect(a.tag).toBeTruthy();
    expect((await storefrontRequest(origin, SSG_ROUTE, a.tag!)).status).toBe(
      304,
    );
    expect((await site("/about/index.html")).body).toBe(a.body);
    for (const cookie of [
      undefined,
      "session=member-a",
      "session=member-b",
      undefined,
    ]) {
      const response = await storefrontRequest(
        origin,
        SSG_ROUTE,
        undefined,
        cookie,
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(a.body);
      expect(response.headers.get("cache-control")).toBe(
        cookie ? "private, no-store" : "private, no-cache",
      );
      expect(response.headers.get("cdn-cache-control")).toBe("no-store");
      expect(response.headers.get("cloudflare-cdn-cache-control")).toBe(
        "no-store",
      );
      expect(response.headers.has("set-cookie")).toBe(false);
    }
    const second = "fixed-b-" + randomUUID();
    const b = await release(second);
    expect(b.tag).not.toBe(a.tag);
    expect((await storefrontRequest(origin, SSG_ROUTE, a.tag!)).status).toBe(
      200,
    );
    const rollback = await serverFn(
      page,
      RELEASES,
      "activateStorefrontRelease",
      {
        storefrontId: scope!.storefrontId,
        releaseId: a.id,
        expectedActiveReleaseId: b.id,
      },
    );
    expect(rollback).toMatchObject({ success: true });
    await harness!.serveActiveRelease(first, a.id, origin);
    expect((await site(SSG_ROUTE)).body).toBe(a.body);
    await changeConfig(
      OWN_VITE_CONFIG.replace(
        /tanstackStart\(\{[\s\S]*?\}\),/,
        "tanstackStart(),",
      ),
    );
    const ssr = await release("dynamic-" + randomUUID());
    expect(renderedAt(ssr.body)).not.toBeNull();
    expect(renderedAt((await site(SSG_ROUTE)).body)).not.toBe(
      renderedAt(ssr.body),
    );
    for (const tag of [a.tag, b.tag]) {
      expect(tag).toBeTruthy();
      const fresh = await storefrontRequest(origin, SSG_ROUTE, tag!);
      expect(fresh.status).toBe(200);
      expect(fresh.headers.get("etag")).not.toBe(tag);
    }
    const index = await site("/about/index.html");
    expect(index.body).not.toContain(first);
    expect(index.body).not.toContain(second);
  });

  function newsletterControls(page: Page) {
    const newsletter = "starter-newsletter";
    const heading = "newsletter-" + randomUUID();
    const newsletterDraft = async () => {
      const { templates } = await editorContext(page, scope!);
      const home = templates.find((t) =>
        t.document.sections.some((s) => s.id === "starter-hero"),
      );
      if (!home) throw new Error("Missing home draft");
      return {
        home,
        section: home.document.sections.find((s) => s.id === newsletter),
      };
    };
    const writeNewsletter = async (props: Record<string, unknown>) => {
      const { home } = await newsletterDraft();
      const result = await serverFn(
        page,
        THEMES,
        "updateStorefrontThemeSectionProps",
        {
          ...scope!,
          templateId: home.id,
          sectionId: newsletter,
          props,
          expectedDraftGeneration: home.draftGeneration,
          expectedSourceGeneration: await themeSourceGeneration(page, scope!),
        },
      );
      expect(result, JSON.stringify(result)).toMatchObject({ success: true });
    };

    return { heading, newsletterDraft, writeNewsletter };
  }

  test("omits a hidden newsletter from published SSG HTML and restores it on rollback", async ({
    page,
  }) => {
    const origin = `http://native-ssg.localhost:${new URL(test.info().project.use.baseURL!).port}`;
    await page.goto("/", { waitUntil: "domcontentloaded" });
    // Hide traces all content reads. Use only the Starter routes here;
    // the probes above intentionally serialize the complete slots object.
    const removed = await removeThemeFiles(
      page,
      scope!,
      OWN_PATHS.filter((path) => path.startsWith("src/routes/")),
    );
    expect(removed.success, JSON.stringify(removed)).toBe(true);
    const saved = await writeThemeFiles(page, scope!, [
      {
        path: "vite.config.ts",
        content: OWN_VITE_CONFIG.replace(
          'import tailwindcss from "@tailwindcss/vite";',
          "",
        )
          .replace("tailwindcss(),", "")
          .replace(JSON.stringify(SSG_ROUTE), '"/"'),
      },
    ]);
    expect(saved.success, JSON.stringify(saved)).toBe(true);
    const { heading, newsletterDraft, writeNewsletter } = newsletterControls(page);

    const releaseHome = async (marker: string) => {
      await openEditor(page);
      await editHero(page, marker);
      await publish(page);
      const id = await latestRelease(page, scope!);
      await harness!.serveActiveRelease(marker, id, origin);
      const index = await storefrontRequest(origin, "/index.html");
      expect(index.status).toBe(200);
      const html = await index.text();
      expect(html).toContain(marker);
      expect((await storefrontFetcher(origin)("/")).body).toBe(html);
      expect(index.headers.get("etag")).toBeTruthy();
      expect(
        (await storefrontRequest(origin, "/", index.headers.get("etag")!))
          .status,
      ).toBe(304);
      return { id, html, marker };
    };
    await writeNewsletter({ heading });
    expect((await newsletterDraft()).section?.props?.heading).toBe(heading);
    const shown = await releaseHome("shown-" + randomUUID());
    expect(shown.html).toContain(heading);
    // Keep the hydrated editor and its loaded RPC module for this write.
    await writeNewsletter({ enabled: false });
    expect((await newsletterDraft()).section?.enabled).toBe(false);
    const hidden = await releaseHome("hidden-" + randomUUID());
    for (const text of [
      heading,
      "Stay connected",
      "Join our newsletter",
      "Enter your email",
    ]) {
      expect(hidden.html).not.toContain(text);
    }
    const rollback = await serverFn(
      page,
      RELEASES,
      "activateStorefrontRelease",
      {
        storefrontId: scope!.storefrontId,
        releaseId: shown.id,
        expectedActiveReleaseId: hidden.id,
      },
    );
    expect(rollback).toMatchObject({ success: true });
    await harness!.serveActiveRelease(shown.marker, shown.id, origin);
    expect((await storefrontFetcher(origin)("/index.html")).body).toBe(
      shown.html,
    );
    await writeNewsletter({ enabled: true });
  });

  test("hydrates the published SPA on a direct visit and reload with working server functions", async ({
    page,
    browser,
  }) => {
    const origin = `http://native-ssg.localhost:${new URL(test.info().project.use.baseURL!).port}`;
    const code = "spa-code-" + randomUUID();
    const content = "spa-content-" + randomUUID();
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const { heading, newsletterDraft, writeNewsletter } = newsletterControls(page);
    await writeNewsletter({ heading });
    const saved = await writeThemeFiles(page, scope!, [
      {
        path: "vite.config.ts",
        content: OWN_VITE_CONFIG.replace(
          "tanstackStart({",
          'tanstackStart({spa:{enabled:true,prerender:{outputPath:"/app/base"}},',
        ),
      },
      { path: `src/routes${ROUTE}.tsx`, content: nativeRoute(code) },
      { path: `src/routes${SSG_ROUTE}.tsx`, content: SSG_PAGE },
    ]);
    expect(saved.success, JSON.stringify(saved)).toBe(true);
    const shell = (tag?: string) =>
      storefrontRequest(origin, "/", tag, undefined, true);
    const release = async (marker: string, previous?: string) => {
      await openEditor(page);
      await expect(
        previewFrame(page).locator("h1[data-storefront-field]").first(),
      ).toBeVisible({ timeout: 120_000 });
      await editHero(page, marker);
      await publish(page);
      const id = await latestRelease(page, scope!);
      await harness!.serveActiveRelease(marker, id, origin);
      const builds = await serverFn(page, BUILDS, "listThemeBuilds", {
        ...scope!,
        limit: 1,
      }) as {
        data: { manifestJson: { runtime: { staticPages?: { sha256: string; spaRoutes?: string[] }[] } } }[];
      };
      const pages = builds.data[0]!.manifestJson.runtime.staticPages;
      const registered = pages?.find((entry) => entry.spaRoutes?.includes("/"));
      expect(registered, JSON.stringify(pages)).toBeDefined();
      const response = await shell(previous);
      expect(response.status).toBe(200);
      const body = await response.text();
      const hash = createHash("sha256").update(body).digest("hex");
      expect(hash).toBe(registered!.sha256);
      const tag = '"ssg:' + id + ':' + hash + '"';
      expect(response.headers.get("etag")).toBe(tag);
      expect((await shell(tag)).status).toBe(304);
      expect(body).toContain(marker);
      return { marker, id, tag, body };
    };
    const a = await release(content);
    expect(a.body).toContain(heading);
    const visitor = await browser.newPage({
      storageState: { cookies: [], origins: [] },
    });
    try {
      for (const reload of [false, true]) {
        const response = reload
          ? await visitor.reload()
          : await visitor.goto(origin + ROUTE);
        expect(response?.status()).toBe(200);
        const html = await response!.text();
        expect(response!.headers().etag).toBe(a.tag);
        expect(html).not.toContain(`data-native-check="${code}"`);
        const view = visitor.locator(`main[data-native-check="${code}"]`);
        await expect(view).toHaveAttribute(
          "data-home-content",
          new RegExp(content),
          { timeout: 30000 },
        );
      }
      expect((await storefrontFetcher(origin)(SSG_ROUTE)).body).toContain(
        content,
      );
    } finally {
      await visitor.context().close();
    }

    // The probe routes serialize all slots, which deliberately rules out
    // Hide. Exercise the Starter alone, with its real root content read.
    // Keep the hydrated editor and its client RPC module for source writes.
    const removed = await removeThemeFiles(
      page, scope!, OWN_PATHS.filter((path) => path.startsWith("src/routes/")),
    );
    expect(removed.success, JSON.stringify(removed)).toBe(true);
    const config = await writeThemeFiles(page, scope!, [{
      path: "vite.config.ts",
      content: OWN_VITE_CONFIG.replace(
        'import tailwindcss from "@tailwindcss/vite";', "",
      ).replace("tailwindcss(),", "").replace(
        /tanstackStart\(\{[\s\S]*?\}\),/, "tanstackStart({ spa: {} }),",
      ),
    }]);
    expect(config.success, JSON.stringify(config)).toBe(true);
    await writeNewsletter({ enabled: false });
    expect((await newsletterDraft()).section?.enabled).toBe(false);
    const b = await release("spa-hidden-" + randomUUID(), a.tag);
    expect(b.id).not.toBe(a.id);
    for (const text of [a.marker, heading, "Stay connected", "Join our newsletter", "Enter your email"]) {
      expect(b.body).not.toContain(text);
    }
    const rollback = await serverFn(page, RELEASES, "activateStorefrontRelease", {
      storefrontId: scope!.storefrontId,
      releaseId: a.id,
      expectedActiveReleaseId: b.id,
    });
    expect(rollback).toMatchObject({ success: true });
    await harness!.serveActiveRelease(a.marker, a.id, origin);
    const restored = await shell(b.tag);
    expect(restored.status).toBe(200);
    expect(restored.headers.get("etag")).toBe(a.tag);
    expect(await restored.text()).toBe(a.body);
    expect((await shell(a.tag)).status).toBe(304);
    await writeNewsletter({ enabled: true });
  });

  test("serves a mapped page subdomain, 302s main-site paths to primary, and fails closed after rollback", async ({
    page,
  }) => {
    const port = new URL(test.info().project.use.baseURL!).port;
    const primaryHost = "native-ssg.localhost";
    const subHost = "about.native-ssg.localhost";
    const origin = `http://${primaryHost}:${port}`;
    const subOrigin = `http://${subHost}:${port}`;
    const subDomainId = `dom_sub_${randomUUID()}`;

    await page.goto("/", { waitUntil: "domcontentloaded" });
    if (!domainId) {
      const added = (await serverFn(page, DOMAINS, "createStorefrontDomain", {
        storefrontId: scope!.storefrontId,
        hostname: primaryHost,
      })) as { success: boolean; message?: string; data?: { id: string } };
      expect(added.success, added.message).toBe(true);
      domainId = added.data!.id;
    }

    const publishRelease = async (marker: string) => {
      await openEditor(page);
      await expect(
        previewFrame(page).locator("h1[data-storefront-field]").first(),
      ).toBeVisible({ timeout: 120_000 });
      await editHero(page, marker);
      await publish(page);
      return latestRelease(page, scope!);
    };

    try {
      // 1. Baseline release WITHOUT `/about`, so a rollback to it removes the mapped route.
      const cleared = await removeThemeFiles(page, scope!, OWN_PATHS);
      expect(cleared.success, JSON.stringify(cleared)).toBe(true);
      const baseCode = `sub-base-${randomUUID()}`;
      const baseContent = `sub-base-content-${randomUUID()}`;
      const savedBase = await writeThemeFiles(page, scope!, [
        {
          path: "vite.config.ts",
          content: OWN_VITE_CONFIG.replace(
            /tanstackStart\(\{[\s\S]*?\}\),/,
            "tanstackStart(),",
          ),
        },
        { path: "wrangler.jsonc", content: OWN_WRANGLER },
        { path: `src/routes${ROUTE}.tsx`, content: nativeRoute(baseCode) },
      ]);
      expect(savedBase.success, JSON.stringify(savedBase)).toBe(true);
      const releaseWithoutAbout = await publishRelease(baseContent);

      // 2. Release WITH `/about` (mapped route) and `/native-check` (main-site route).
      const mappedCode = `sub-mapped-${randomUUID()}`;
      const mappedContent = `sub-mapped-content-${randomUUID()}`;
      const savedMapped = await writeThemeFiles(page, scope!, [
        { path: "vite.config.ts", content: OWN_VITE_CONFIG },
        { path: "wrangler.jsonc", content: OWN_WRANGLER },
        { path: `src/routes${ROUTE}.tsx`, content: nativeRoute(mappedCode) },
        { path: `src/routes${SSG_ROUTE}.tsx`, content: SSG_PAGE },
      ]);
      expect(savedMapped.success, JSON.stringify(savedMapped)).toBe(true);
      const releaseWithAbout = await publishRelease(mappedContent);

      // 3. Attach the second hostname mapped to `/about` in this run's D1.
      const now = new Date().toISOString();
      await harness!.writeD1(
        `INSERT INTO storefront_domains
          (id, storefront_id, hostname, is_primary, status, route_path, route_state, created_at, updated_at)
         VALUES (?1, ?2, ?3, 0, 'active', ?4, 'ok', ?5, ?5)`,
        subDomainId,
        scope!.storefrontId,
        subHost,
        SSG_ROUTE,
        now,
      );

      await harness!.serveActiveRelease(
        mappedContent,
        releaseWithAbout,
        origin,
        [subOrigin],
      );

      // Subdomain root serves `/about`'s HTML directly.
      const subRoot = await storefrontRequest(subOrigin, "/");
      expect(subRoot.status).toBe(200);
      expect(await subRoot.text()).toContain(mappedContent);

      // Primary host 301s `/about` to the mapped subdomain.
      const mainToSub = await storefrontRequest(origin, SSG_ROUTE);
      expect(mainToSub.status).toBe(301);
      expect(mainToSub.headers.get("location")).toBe(`${subOrigin}/`);

      // Rule 7: native Start builds do not capture route_manifest_json yet, so
      // without one the subdomain falls back to Rule 5 (Theme 404). Once the
      // build carries a route manifest, main-site paths on the subdomain 302
      // to the primary host while platform paths stay unredirected.
      const { buildId } = await harness!.releaseBuild(releaseWithAbout);
      await harness!.writeD1(
        `UPDATE storefront_theme_builds SET route_manifest_json = ?1 WHERE id = ?2`,
        JSON.stringify({
          schema: "morph.route-manifest.v1",
          framework: "tanstack-start",
          status: "ok",
          pages: [
            { path: "/", routeId: "/", dynamic: false },
            { path: ROUTE, routeId: ROUTE, dynamic: false },
            { path: SSG_ROUTE, routeId: SSG_ROUTE, dynamic: false },
          ],
        }),
        buildId,
      );

      const rule7 = await storefrontRequest(subOrigin, `${ROUTE}?from=sub`);
      expect(rule7.status).toBe(302);
      expect(rule7.headers.get("location")).toBe(`${origin}${ROUTE}?from=sub`);
      expect(rule7.headers.get("cache-control")).toBe("no-store");

      // Platform paths on the subdomain are never redirected.
      const subContent = await storefrontRequest(subOrigin, HOME_CONTENT);
      expect(subContent.status).toBe(200);
      expect(subContent.headers.has("location")).toBe(false);

      // 4. Rollback to the release that lacks `/about`: route_state flips to `missing`.
      const rollback = await serverFn(page, RELEASES, "activateStorefrontRelease", {
        storefrontId: scope!.storefrontId,
        releaseId: releaseWithoutAbout,
        expectedActiveReleaseId: releaseWithAbout,
      });
      expect(rollback).toMatchObject({ success: true });
      await harness!.serveActiveRelease(
        baseContent,
        releaseWithoutAbout,
        origin,
        [subOrigin],
      );

      // Subdomain fails closed with Core 404 (no Theme 404, no redirect).
      const missingSub = await storefrontRequest(subOrigin, "/");
      expect(missingSub.status).toBe(404);
      expect(missingSub.headers.get("cache-control")).toBe("no-store");
      expect(missingSub.headers.has("location")).toBe(false);

      // Primary host stops 301-ing `/about` to the broken subdomain.
      const mainAfterRollback = await storefrontRequest(origin, SSG_ROUTE);
      expect(mainAfterRollback.status).not.toBe(301);
      expect(mainAfterRollback.headers.has("location")).toBe(false);
    } finally {
      await harness!.writeD1(
        `DELETE FROM storefront_domains WHERE id = ?1`,
        subDomainId,
      );
    }
  });
});
