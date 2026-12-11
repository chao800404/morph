import { expect, test, type Frame, type Page } from "@playwright/test";

import {
  RENDER_MODES,
  RENDER_MODE_RELEASE_PATH,
  renderModeDefault,
  renderModePath,
  renderModeRendered,
  renderModeSlot,
} from "../src/lib/storefront/compat/render-modes-theme";
import { EDITOR_PATH, enableSelection } from "./helpers";
import {
  FOOTER,
  HIDDEN_KINDS,
  RenderModesTheme,
  VISITS,
  expectNoCrash,
  expectNoHiddenSentinel,
  expectRouteDom,
  expectRouteHtml,
  expectStreamed,
  loadDocument,
  markDocument,
  navigateInSite,
  previewDocument,
  recordReads,
  releaseFromSecondTab,
  sameDocument,
  stored,
  streamedIn,
  waitForRouter,
} from "./helpers/start-render-modes";
import {
  DOMAINS,
  latestRelease,
  openEditor,
  openPublish,
  publishShowingRelease,
  serverFn,
  storefrontFetcher,
} from "./native-acceptance";
import type { ThemeScope } from "./native-compat";

/**
 * Render-mode evidence (handoff/2026-11-28/start-render-modes-audit.md,
 * "Codex review — adopted", items 1 and 2), the Build Preview and the
 * published site. Tests only: a hidden section is absent from the isolated
 * Build Preview's and the published site's output in every TanStack Start
 * render mode — the raw HTML, the serialized router state in it, the
 * content answers, every `/_serverFn` answer, and the hydrated DOM after a
 * direct load, a reload, a client navigation and Back — while the visible
 * sections (the controls) are there and nothing crashes. The Live Preview
 * and the editor are start-render-modes-hidden.spec.ts's.
 *
 * These two cases were the last two of that spec, which ran all six on one
 * Theme; they moved here so each container step stays well inside its
 * limit. The Theme, its seeding and the sentinels are in
 * helpers/start-render-modes.ts, shared with that spec. This spec seeds a
 * Theme of its own the same way, and its `beforeAll` then puts that Theme
 * where the editor cases used to leave it, without running them:
 *
 *   - each route's shown `content()` section is hidden and shown again
 *     through the write the Hide and Show controls send, so its Document
 *     says it is shown after having been hidden, as after the editor cases;
 *   - the Live Preview is started and has rendered `/rm-ssr`, so the first
 *     case opens the editor on a preview that already runs.
 *
 * Cases, serial, each building on the one before:
 *
 *   1. the isolated Build Preview (`bp-` host): each route's HTML and
 *      hydrated DOM, and the build's content answers;
 *   2. publish (every route, SSR), then the public site through Core: each
 *      route's HTML, the content answers, and a visitor's direct load,
 *      reload, client navigation and Back.
 *
 * Containers only, and the full Start preview only: publishing builds in
 * the Sandbox container, the preview and Build Preview hosts are fronted by
 * containers, and Starter 32 reads through `createServerFn`. It moves the
 * storefront's active release to this Theme's, so CI runs it last in
 * editor-e2e-container-starter-publish, in a runner invocation of its own.
 */

const STATE_DIR = process.env.MORPH_E2E_STATE_DIR;
const TRANSPORT = process.env.E2E_EXPECT_PREVIEW_TRANSPORT;
const PREVIEW_RUNTIME = process.env.MORPH_E2E_PREVIEW_RUNTIME;

test.skip(
  !EDITOR_PATH || !STATE_DIR,
  "Run through scripts/run-editor-e2e.mjs: this reads and writes the run's own D1 and R2.",
);
test.skip(
  TRANSPORT !== "cloudflare-sandbox",
  "Builds, publishes and the pv- and bp- hosts run in containers (MORPH_E2E_TRANSPORT=cloudflare-sandbox).",
);
test.skip(
  PREVIEW_RUNTIME !== "start",
  "Render modes are TanStack Start's, which only the full Start preview runs; run with MORPH_E2E_PREVIEW_RUNTIME=start.",
);

/** The storefront hostname the published case serves this Theme on; only this spec creates it. */
const HOST = "rm-start.localhost";

/**
 * cloudflare/workerd#7597 on the bp- host (handoff/2026-12-11,
 * build-preview-7597-probe.md): after more than ~5 s idle the tunnels to the
 * container are gone, and a burst of revalidations the container answered
 * with empty 304s on fresh tunnels made the next requests fail 500
 * "Container port connection closed unexpectedly" every time. Core now asks
 * the container unconditionally and answers the 304 itself. Each step idles
 * past the pool's expiry, revalidates the page's assets with their ETags,
 * then reads a module and the route's document: the browser still gets its
 * 304s, and nothing after them fails.
 */
async function expectRevalidationAfterIdle(
  frame: Frame,
  routePath: string,
): Promise<void> {
  const assets = await frame.evaluate(async () => {
    const urls = [
      ...new Set(
        performance
          .getEntriesByType("resource")
          .map((entry) => entry.name)
          .filter((name) => new URL(name).pathname.startsWith("/assets/")),
      ),
    ];
    const tagged: Array<{ url: string; etag: string }> = [];
    for (const url of urls) {
      const response = await fetch(url, { cache: "no-store" });
      await response.arrayBuffer();
      const etag = response.headers.get("etag");
      if (response.status === 200 && etag) tagged.push({ url, etag });
    }
    return tagged;
  });
  expect(assets.length, "bp-: the page's assets carry ETags").toBeGreaterThan(0);
  const burst = assets.slice(0, 5);
  for (let step = 0; step < 3; step++) {
    const answers = await frame.evaluate(
      async ({ burst, routePath }) => {
        await new Promise((resolve) => setTimeout(resolve, 6_000));
        const read = async (url: string, headers: Record<string, string> = {}) => {
          const response = await fetch(url, { cache: "no-store", headers });
          const body = await response.text();
          return { url, status: response.status, body: body.slice(0, 160) };
        };
        const revalidated = await Promise.all(
          burst.map((asset) => read(asset.url, { "If-None-Match": asset.etag })),
        );
        const next = await Promise.all([read(burst[0]!.url), read(routePath)]);
        return { revalidated, next };
      },
      { burst, routePath },
    );
    expect(
      answers.revalidated.map((each) => each.status),
      `step ${step}: the revalidations ${JSON.stringify(answers.revalidated)}`,
    ).toEqual(burst.map(() => 304));
    expect(
      answers.next.map((each) => each.status),
      `step ${step}: the reads after them ${JSON.stringify(answers.next)}`,
    ).toEqual([200, 200]);
  }
}

test.describe("Start render modes keep hidden sections out", () => {
  test.describe.configure({ mode: "serial", timeout: 30 * 60_000 });
  test.use({ actionTimeout: 60_000 });

  const theme = new RenderModesTheme();
  const { editorPathFor, queryD1 } = theme;
  let shared: Page | null = null;
  let scope: ThemeScope | null = null;
  let harness: RenderModesTheme["harness"] = null;
  const domainIds: string[] = [];
  let visitor: Page | null = null;

  const publicOrigin = () =>
    `http://${HOST}:${new URL(test.info().project.use.baseURL!).port}`;

  test.beforeAll(async ({ browser }) => {
    // The group's 30 min timeout covers the tests, not this hook, which
    // otherwise gets the project's 60 s. Seeding, the Hide/Show replay and
    // opening every route in the editor (each with its own 180 s bound)
    // need more than that on a slow runner (PR #529 attempt 1).
    test.setTimeout(15 * 60_000);
    await theme.seed(browser);
    shared = theme.shared;
    scope = theme.scope;
    harness = theme.harness;
    const page = shared!;

    // Where the editor cases of start-render-modes-hidden.spec.ts left each
    // route's shown content() section: hidden once, then shown again. The
    // writes are the ones the Hide and Show controls send.
    for (const mode of RENDER_MODES) {
      const templateId = theme.routeTemplateIds.get(mode)!;
      const shownSlot = renderModeSlot(mode, "shown");
      const routePath = renderModePath(mode);
      await theme.writeSection(page, templateId, shownSlot, { enabled: false }, routePath);
      expect(
        (await theme.storedSection(page, templateId, shownSlot))?.enabled,
        `${mode}: ${shownSlot} is hidden in its Document`,
      ).toBe(false);
      await theme.writeSection(page, templateId, shownSlot, { enabled: true }, routePath);
      expect(
        (await theme.storedSection(page, templateId, shownSlot))?.enabled,
        `${mode}: the Document shows ${shownSlot} again`,
      ).toBe(true);
    }

    // The Live Preview runs and has rendered /rm-ssr, as it had before these
    // cases when they followed the Live Preview and editor cases.
    await openEditor(page, editorPathFor("ssr"));
    const frame = await previewDocument(page);
    await expect(
      frame.getByText(stored("ssr", "shown")).first(),
      "the editor's preview shows the route's Document",
    ).toBeVisible({ timeout: 180_000 });

    // The Live Preview and editor cases had also served and hydrated every
    // other route before these cases ran. Open each one once in the editor
    // the same way, with the same wait for its Document, so the first editor
    // open of a route here does not pay its cold compile inside
    // enableSelection's bound. (/rm-defer's held value ends on its own
    // timeout if nothing releases it.)
    for (const mode of RENDER_MODES) {
      if (mode === "ssr") continue;
      await openEditor(page, editorPathFor(mode));
      await expect(
        (await previewDocument(page)).getByText(stored(mode, "shown")).first(),
        `${mode}: the editor's preview shows the route's Document`,
      ).toBeVisible({ timeout: 180_000 });
    }
  });

  test.afterAll(async () => {
    await theme.dispose({ domainIds, visitor });
  });

  // A Build Preview seals the page it is built from (and the layout): on
  // the Mac lane (run rm-evidence-7) a build made from /rm-ssr answered
  // /_morph/content for /rm-off with the layout's slots only. So each route
  // is built from its own page here; what the first build serves for another
  // route is recorded (annotation), not asserted.
  test("Build Preview: each mode's route, built from its own page, carries no hidden section in its HTML or hydrated DOM on the bp- host", async () => {
    const page = shared!;
    for (const mode of RENDER_MODES) {
      await openEditor(page, editorPathFor(mode));
      await enableSelection(page);
      const build = page.locator("button[data-editor-build-action]");
      await expect(build).toBeEnabled({ timeout: 30_000 });
      await build.click();
      await expect(build).toHaveAttribute("data-build-pending", "true", { timeout: 30_000 });
      await expect(build).toHaveAttribute("data-build-pending", "false", {
        timeout: 9 * 60_000,
      });
      const frameElement = page.locator('iframe[data-build-preview="isolated"]');
      await expect(frameElement).toBeVisible({ timeout: 60_000 });
      const address = new URL((await frameElement.getAttribute("src"))!);
      expect(address.hostname).toMatch(/^bp-[0-9a-f]{40}\./);
      const isolated = () => page.frame({ url: (url) => url.hostname === address.hostname });
      await expect.poll(isolated, { timeout: 120_000 }).toBeTruthy();
      const contentOf = (path: string) =>
        isolated()!.evaluate(async (path) => {
          const response = await fetch(`/_morph/content?path=${encodeURIComponent(path)}`, {
            cache: "no-store",
          });
          return { status: response.status, body: await response.text() };
        }, path);
      const answer = await contentOf(renderModePath(mode));
      expect(answer.status, `bp ${mode} content`).toBe(200);
      expectNoHiddenSentinel(answer.body, `bp /_morph/content ${mode}`);
      expect(answer.body, `bp ${mode}: the sealed page`).toContain(stored(mode, "shown"));
      expect(
        (JSON.parse(answer.body) as { hiddenSlots: string[] }).hiddenSlots,
        `bp ${mode}: the hidden list`,
      ).toEqual(
        expect.arrayContaining([...HIDDEN_KINDS.map((kind) => renderModeSlot(mode, kind)), FOOTER]),
      );
      if (mode === "ssr") {
        // Recorded: another route on a build made from /rm-ssr.
        const other = await contentOf(renderModePath("off"));
        const otherHtml = await isolated()!.evaluate(async (path) => {
          const response = await fetch(path, { cache: "no-store" });
          return { status: response.status, html: await response.text() };
        }, renderModePath("off"));
        test.info().annotations.push({
          type: "build-preview-other-route",
          description: JSON.stringify({
            content: { status: other.status, body: other.body.slice(0, 600) },
            html: {
              status: otherHtml.status,
              hiddenDefault: otherHtml.html.includes(renderModeDefault("off", "hidden")),
              hiddenLoaderDefault: otherHtml.html.includes(renderModeDefault("off", "loadhidden")),
              shownDefault: otherHtml.html.includes(renderModeDefault("off", "shown")),
              hiddenStored: otherHtml.html.includes(stored("off", "hidden")),
            },
          }),
        });
      }
      for (const visit of VISITS.filter((each) => each.mode === mode)) {
        const where = `Build Preview ${visit.label}`;
        if (visit.mode === "defer") {
          // Run rm-evidence-8: read chunk by chunk, /rm-defer on the bp- host
          // never streamed its fallback (so the chunk reader never released
          // it). Run rm-evidence-9, released after 3 s from a parallel
          // request: headers and the whole body arrived together, one chunk,
          // right after the release. Recorded (timings, chunks), not asserted.
          const probe = await isolated()!.evaluate(
            async ({ path, releasePath }) => {
              const started = performance.now();
              const releasing = new Promise<number>((resolve) =>
                setTimeout(async () => {
                  const answer = await fetch(releasePath, { cache: "no-store" })
                    .then((response) => response.json() as Promise<{ released: number }>)
                    .catch(() => ({ released: -1 }));
                  resolve(answer.released);
                }, 3_000),
              );
              const response = await fetch(path, { cache: "no-store" });
              const headersMs = Math.round(performance.now() - started);
              const reader = response.body!.getReader();
              const decoder = new TextDecoder();
              const chunks: Array<{ ms: number; bytes: number; text: string }> = [];
              for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                const text = decoder.decode(value, { stream: true });
                chunks.push({
                  ms: Math.round(performance.now() - started),
                  bytes: value.byteLength,
                  text,
                });
              }
              return {
                status: response.status,
                headersMs,
                doneMs: Math.round(performance.now() - started),
                released: await releasing,
                contentType: response.headers.get("content-type"),
                chunks,
              };
            },
            { path: visit.path, releasePath: RENDER_MODE_RELEASE_PATH },
          );
          const html = probe.chunks.map((chunk) => chunk.text).join("");
          test.info().annotations.push({
            type: "build-preview-deferred-stream",
            description: JSON.stringify({
              status: probe.status,
              contentType: probe.contentType,
              headersMs: probe.headersMs,
              doneMs: probe.doneMs,
              released: probe.released,
              chunks: probe.chunks.map((chunk) => ({ ms: chunk.ms, bytes: chunk.bytes })),
              bytes: html.length,
              hasShell: html.includes("rm-defer-shell"),
              hasFallback: html.includes("rm-defer-pending"),
              hasDeferredSection: html.includes(renderModeRendered("defer", "loadshown")),
              hasRouterState: html.includes("$_TSR"),
            }),
          });
          // Whatever the delivery, the document is the route's, hidden
          // sections absent.
          expectRouteHtml(html, visit, `${where} (probe)`);
        } else {
          expectStreamed(await streamedIn(isolated()!, visit.path), visit, `${where} (streamed)`);
        }
        const frame = isolated()!;
        const navigated = frame.goto(`${address.origin}${visit.path}`, { waitUntil: "commit" });
        if (visit.mode === "defer") {
          // The bp- host answers only once the whole body is ready (run
          // rm-evidence-9), so the document cannot commit while the value is
          // held: it is released from a second tab on the bp- origin.
          await releaseFromSecondTab(page, address.origin);
        }
        await navigated;
        const current = page.frame({ url: (url) => url.hostname === address.hostname })!;
        if (visit.mode === "defer") {
          // Recorded (see the probe above); the hidden rule is still asserted.
          const dom = await waitForRouter(current)
            .then(() => expectRouteDom(current, visit))
            .then(
              () => "rendered as on the Live Preview",
              (error: unknown) => String(error).slice(0, 400),
            );
          test.info().annotations.push({ type: "build-preview-deferred-dom", description: dom });
          expectNoHiddenSentinel(
            (await current.locator("body").innerText().catch(() => "")) ?? "",
            `${where} DOM text`,
          );
        } else {
          await waitForRouter(current);
          await expectRouteDom(current, visit);
        }
      }
      if (mode === "fn") {
        await expectRevalidationAfterIdle(
          page.frame({ url: (url) => url.hostname === address.hostname })!,
          renderModePath(mode),
        );
      }
      await page.keyboard.press("Escape");
      await expect(frameElement).toBeHidden({ timeout: 30_000 }).catch(() => {});
    }
  });

  test("published on SSR: each mode on the public site carries no hidden section, through load, reload, navigation and Back", async ({
    browser,
  }) => {
    const page = shared!;
    const domain = (await serverFn(page, DOMAINS, "createStorefrontDomain", {
      storefrontId: scope!.storefrontId,
      hostname: HOST,
    })) as { success: boolean; message?: string; data?: { id: string } };
    expect(domain.success, domain.message).toBe(true);
    domainIds.push(domain.data!.id);

    // Publishing is per page, with the layout: every route is published.
    let release = "";
    for (const mode of RENDER_MODES) {
      await openEditor(page, editorPathFor(mode));
      // The release preview a publish opens loads the page itself; on
      // /rm-defer its document waits on the held value (run rm-evidence-11),
      // so every held value on the release preview's origin is let go while
      // the publish shows it. Its bp- host does not always answer a second
      // tab (runs rm-evidence-14 and -15: every attempt timed out, with a
      // 45 s fixture release too), so the fixture's own 20 s release is what
      // bounds the wait there. The editor case holds for 10 s, inside it.
      let publishing = true;
      const attempts: Array<{ origin: string; status: number; body: string }> = [];
      const releasing =
        mode === "defer"
          ? (async () => {
              while (publishing) {
                const src = await page
                  .locator('iframe[data-build-preview="release"]')
                  .getAttribute("src", { timeout: 1_000 })
                  .catch(() => null);
                if (src && attempts.length < 30) {
                  const origin = new URL(src).origin;
                  const helper = await page.context().newPage();
                  try {
                    const response = await helper
                      .goto(`${origin}${RENDER_MODE_RELEASE_PATH}`, { timeout: 15_000 })
                      .catch(() => null);
                    attempts.push({
                      origin,
                      status: response?.status() ?? -1,
                      body: ((await response?.text().catch(() => "")) ?? "").slice(0, 160),
                    });
                  } finally {
                    await helper.close().catch(() => {});
                  }
                }
                await new Promise((resolve) => setTimeout(resolve, 1_000));
              }
            })()
          : Promise.resolve();
      const publishStarted = Date.now();
      try {
        if (mode === "defer") {
          // Runs rm-evidence-14 to -16: this, the tenth bp- container of the
          // run (five Build Previews, five release previews), never answered
          // within publishShowingRelease's 120 s, whatever the held value
          // did (released from a second tab or by the fixture after 120, 45
          // or 20 s); run -13 passed at 43 s. The release preview is not this
          // case's claim, so the publish itself is waited for here and the
          // release preview's state recorded; the release is checked below.
          await openPublish(page);
          await expect(page.locator("[data-editor-save-status]")).toHaveAttribute(
            "aria-label",
            "Published",
            { timeout: 9 * 60_000 },
          );
          const preview = page.locator('iframe[data-build-preview="release"]');
          await expect(preview).toBeVisible({ timeout: 60_000 });
          const host = new URL((await preview.getAttribute("src"))!).hostname;
          const answered = await expect
            .poll(() => Boolean(page.frame({ url: (url) => url.hostname === host })), {
              timeout: 60_000,
            })
            .toBe(true)
            .then(
              () => true,
              () => false,
            );
          test.info().annotations.push({
            type: "defer-release-preview",
            description: JSON.stringify({ host, answeredWithin60s: answered }),
          });
          await page.keyboard.press("Escape");
          await expect(preview).toBeHidden({ timeout: 30_000 });
        } else {
          await (await publishShowingRelease(page)).close();
        }
      } finally {
        publishing = false;
        await releasing;
        test.info().annotations.push({
          type: "publish-step",
          description: JSON.stringify({
            mode,
            ms: Date.now() - publishStarted,
            releaseFrame: await page
              .locator('iframe[data-build-preview="release"]')
              .getAttribute("src", { timeout: 1_000 })
              .catch(() => null),
            releaseAttempts: attempts.slice(0, 6),
            releaseAttemptCount: attempts.length,
          }),
        });
      }
      release = await latestRelease(page, scope!);
      const [made] = queryD1(
        "SELECT theme_id FROM storefront_releases WHERE id = ?1",
        release,
      );
      expect(made?.theme_id, `${mode}: the release is this spec's Theme's`).toBe(scope!.themeId);
    }
    await harness!.serveActiveRelease(stored("ssr", "shown"), release, publicOrigin());

    const storefront = storefrontFetcher(publicOrigin());
    for (const mode of RENDER_MODES) {
      const answer = await storefront(
        `/_morph/content?path=${encodeURIComponent(renderModePath(mode))}`,
      );
      expect(answer.status, `public ${mode} content`).toBe(200);
      expectNoHiddenSentinel(answer.body, `public /_morph/content ${mode}`);
      const parsed = JSON.parse(answer.body) as {
        slots: Record<string, unknown>;
        hiddenSlots: string[];
      };
      expect(parsed.hiddenSlots).toEqual(
        expect.arrayContaining(HIDDEN_KINDS.map((kind) => renderModeSlot(mode, kind))),
      );
      for (const kind of HIDDEN_KINDS) {
        expect(Object.keys(parsed.slots)).not.toContain(renderModeSlot(mode, kind));
      }
    }

    const context = await browser.newContext();
    visitor = await context.newPage();
    const reads = recordReads(visitor, publicOrigin);
    const landed = await visitor.goto(`${publicOrigin()}/rm-ssr`, { waitUntil: "commit" });
    expect(landed!.status()).toBe(200);
    await waitForRouter(visitor);
    for (const visit of VISITS) {
      const where = `public ${visit.label}`;
      expectStreamed(
        await streamedIn(visitor, visit.path),
        visit,
        `${where} (streamed)`,
        "recorded",
      );
      expectRouteHtml(await loadDocument(visitor, publicOrigin(), visit), visit, `${where} (load)`);
      await waitForRouter(visitor);
      await expectRouteDom(visitor, visit);
      expectRouteHtml(
        await loadDocument(visitor, publicOrigin(), visit, true),
        visit,
        `${where} (reload)`,
      );
      await waitForRouter(visitor);
      await expectRouteDom(visitor, visit);
    }

    await loadDocument(visitor, publicOrigin(), VISITS[0]!);
    await waitForRouter(visitor);
    const token = await markDocument(visitor);
    const before = reads.calls.length;
    let previous = VISITS[0]!;
    for (const visit of VISITS.slice(1)) {
      await navigateInSite(visitor, visit.path);
      if (visit.mode === "defer") {
        // Released first: whether the public navigation streams its shell
        // before the value is not this case's claim (see "deferred-delivery").
        await releaseFromSecondTab(visitor, publicOrigin());
      }
      await expectRouteDom(visitor, visit);
      expect(await sameDocument(visitor, token), `public ${visit.label}: client navigation`).toBe(
        true,
      );
      await visitor.goBack({ waitUntil: "commit" });
      if (previous.mode === "defer") await releaseFromSecondTab(visitor, publicOrigin());
      await expectRouteDom(visitor, previous);
      await visitor.goForward({ waitUntil: "commit" });
      if (visit.mode === "defer") await releaseFromSecondTab(visitor, publicOrigin());
      await expectRouteDom(visitor, visit);
      previous = visit;
    }
    const calls = reads.calls.slice(before);
    expect(calls.length, "the public navigations read through /_serverFn").toBeGreaterThan(0);
    for (const call of calls) {
      expectNoHiddenSentinel(call.body, `public /_serverFn ${call.method} ${call.url}`);
    }
    expectNoCrash(reads.errors, "public site");
  });
});
