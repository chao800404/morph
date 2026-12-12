import { expect, test, type Page } from "@playwright/test";

import {
  RENDER_MODES,
  renderModeDefault,
  renderModePath,
  renderModeRendered,
  renderModeSlot,
} from "../src/lib/storefront/compat/render-modes-theme";
import {
  EDITOR_PATH,
  clickExposedElement,
  enableSelection,
  isServerFunctionCall,
  previewFrame,
} from "./helpers";
import {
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
  releaseOnce,
  sameDocument,
  stored,
  streamedIn,
  waitForRouter,
} from "./helpers/start-render-modes";
import { openEditor } from "./native-acceptance";

/**
 * Render-mode evidence (handoff/2026-11-28/start-render-modes-audit.md,
 * "Codex review — adopted", items 1 and 2), the Live Preview and the editor.
 * Tests only: it records how each TanStack Start render mode behaves in
 * Morph with the hidden-section rule as its main assertion. A hidden section
 * is absent from the preview's output in every mode — the raw HTML as it
 * streams, the serialized router state in it, every `/_serverFn` answer, and
 * the hydrated DOM after a direct load, a reload, a client navigation and
 * Back — while the visible sections (the controls) are there, nothing
 * crashes and no author guard refuses the hide. The Build Preview and the
 * published site are start-render-modes-release.spec.ts's, on a Theme of its
 * own seeded the same way.
 *
 * The Theme, its seeding and the sentinels are in
 * helpers/start-render-modes.ts, shared with that spec.
 *
 * Cases, serial, each building on the one before:
 *
 *   1. the Live Preview in a tab of its own (its own preview grant): each
 *      route's direct load and reload, the HTML read as it streams;
 *   2. in the same tab, client navigation through every route and Back,
 *      every `/_serverFn` answer recorded;
 *   3. in the editor: selection, Hide and Show on each route, and on
 *      `/rm-defer` how long the bridge is unavailable while the deferred
 *      value is held (recorded as an annotation; no threshold);
 *   4. on `/rm-defer`: Show after Hide while the deferred value is held and
 *      after its release.
 *
 * Containers only, and the full Start preview only: the preview host is
 * fronted by a container, and Starter 32 reads through `createServerFn`. CI
 * runs it in editor-e2e-container-starter-publish, in a runner invocation of
 * its own, before start-render-modes-release.spec.ts.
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

test.describe("Start render modes keep hidden sections out", () => {
  test.describe.configure({ mode: "serial", timeout: 30 * 60_000 });
  test.use({ actionTimeout: 60_000 });

  const theme = new RenderModesTheme();
  const { routeTemplateIds, editorPathFor, storedSection, writeSection } = theme;
  let shared: Page | null = null;
  let previewOrigin: string | null = null;
  let tab: Page | null = null;
  let tabReads: ReturnType<typeof recordReads> | null = null;

  test.beforeAll(async ({ browser }) => {
    await theme.seed(browser);
    shared = theme.shared;
  });

  test.afterAll(async () => {
    await theme.dispose({ tab });
  });

  test("Live Preview: each mode's direct load and reload stream no hidden section, and hydrate without one", async () => {
    const page = shared!;
    await openEditor(page, editorPathFor("ssr"));
    const frame = await previewDocument(page);
    await expect(
      frame.getByText(stored("ssr", "shown")).first(),
      "the editor's preview shows the route's Document",
    ).toBeVisible({ timeout: 180_000 });
    previewOrigin = new URL(frame.url()).origin;
    const [opened] = await Promise.all([
      page.context().waitForEvent("page"),
      page.getByRole("button", { name: "Open preview in new tab" }).click(),
    ]);
    await opened.waitForURL(
      (url) =>
        url.origin === previewOrigin && !url.pathname.startsWith("/__morph/preview-auth/"),
      { timeout: 90_000 },
    );
    tab = opened;
    tabReads = recordReads(tab, () => previewOrigin);
    await waitForRouter(tab);

    for (const visit of VISITS) {
      const where = `preview ${visit.label}`;
      expectStreamed(await streamedIn(tab, visit.path), visit, `${where} (streamed)`);
      expectRouteHtml(await loadDocument(tab, previewOrigin, visit), visit, `${where} (load)`);
      await waitForRouter(tab);
      await expectRouteDom(tab, visit);
      expectRouteHtml(
        await loadDocument(tab, previewOrigin, visit, true),
        visit,
        `${where} (reload)`,
      );
      await waitForRouter(tab);
      await expectRouteDom(tab, visit);
    }
    expectNoCrash(tabReads.errors, "preview loads");
  });

  test("Live Preview: client navigation through every mode and Back reads no hidden section through /_serverFn", async () => {
    const target = tab!;
    const reads = tabReads!;
    await loadDocument(target, previewOrigin!, VISITS[0]!);
    await waitForRouter(target);
    const token = await markDocument(target);
    const before = reads.calls.length;
    let previous = VISITS[0]!;
    for (const visit of VISITS.slice(1)) {
      await navigateInSite(target, visit.path);
      if (visit.mode === "defer") {
        await expect(target.locator("[data-rm-defer-shell]")).toBeVisible({
          timeout: 60_000,
        });
        await releaseFromSecondTab(target, previewOrigin!);
      }
      await expectRouteDom(target, visit);
      expect(await sameDocument(target, token), `${visit.label}: client navigation`).toBe(true);
      // Back to the previous route, then forward again by navigation.
      await target.goBack({ waitUntil: "commit" });
      if (previous.mode === "defer") await releaseFromSecondTab(target, previewOrigin!);
      await expectRouteDom(target, previous);
      expect(await sameDocument(target, token), `Back to ${previous.label}`).toBe(true);
      await target.goForward({ waitUntil: "commit" });
      if (visit.mode === "defer") await releaseFromSecondTab(target, previewOrigin!);
      await expectRouteDom(target, visit);
      previous = visit;
    }
    const calls = reads.calls.slice(before);
    expect(calls.length, "the navigations read through /_serverFn").toBeGreaterThan(0);
    for (const call of calls) {
      expectNoHiddenSentinel(call.body, `/_serverFn ${call.method} ${call.url}`);
    }
    // The shown values came through those reads, per route.
    for (const mode of ["off", "data", "fn", "defer"] as const) {
      expect(
        calls.some((call) => call.status === 200 && call.body.includes(stored(mode, "shown"))),
        `a /_serverFn read carried /rm-${mode}'s shown value`,
      ).toBe(true);
    }
    expectNoCrash(reads.errors, "preview navigation");
  });

  test("editor: selection, Hide and Show work on the full SSR, ssr: false, data-only and ssr() routes; the bridge's wait on a held deferred value is recorded", async () => {
    const page = shared!;
    const errors = recordReads(page, () => null).errors;
    // /rm-defer has a case of its own below.
    for (const mode of RENDER_MODES.filter((each) => each !== "defer")) {
      await openEditor(page, editorPathFor(mode));
      const canvas = previewFrame(page);
      const shownSlot = renderModeSlot(mode, "shown");
      const section = canvas.locator(`[data-storefront-section-id="${shownSlot}"]`);
      await expect(section, `${mode}: the shown section in the canvas`).toHaveCount(1, {
        timeout: 180_000,
      });
      for (const kind of HIDDEN_KINDS) {
        await expect(
          canvas.locator(`[data-storefront-section-id="${renderModeSlot(mode, kind)}"]`),
        ).toHaveCount(0);
      }
      // Selection: a canvas click selects the section in the tree.
      await enableSelection(page);
      // The click has to land on an element itself (clickExposedElement):
      // the section's heading or the section, scrolled into the canvas.
      await section.scrollIntoViewIfNeeded();
      const picked = await clickExposedElement(
        page,
        canvas.locator(
          `[data-storefront-section-id="${shownSlot}"] h2, [data-storefront-section-id="${shownSlot}"]`,
        ),
      );
      expect(picked, `${mode}: the shown section could be clicked`).not.toBeNull();
      await expect(
        page.locator(
          `[data-editor-tree-node-id^="${shownSlot}:"][data-editor-tree-node-selected="true"]`,
        ),
        `${mode}: selected in the tree`,
      ).toHaveCount(1, { timeout: 20_000 });
      // Hide, then Show, from the Sections panel; no author guard.
      const node = page.locator(`[data-editor-tree-node-id^="${shownSlot}:"]`).first();
      await node.hover();
      const hide = node.getByRole("button", { name: /^Hide section / });
      // The panel names the section by its type, as the Hide control says.
      const sectionType = ((await hide.getAttribute("aria-label")) ?? "").replace(
        /^Hide section /,
        "",
      );
      expect(sectionType, `${mode}: the Hide control names the section`).not.toBe("");
      const hideAnswer = page.waitForResponse(
        (response) =>
          isServerFunctionCall(response.url(), "updateStorefrontThemeSectionProps"),
        { timeout: 30_000 },
      );
      await hide.click();
      try {
        const answer = await (await hideAnswer).text();
        expect(answer, `${mode}: Hide is not refused`).not.toContain("SECTION_HIDE_UNSUPPORTED");
        await expect(section, `${mode}: hidden in the canvas`).toHaveCount(0, {
          timeout: 20_000,
        });
        await expect(canvas.getByText(stored(mode, "shown"))).toHaveCount(0);
        await expect(canvas.getByText(renderModeDefault(mode, "shown"))).toHaveCount(0);
        expect((await storedSection(page, routeTemplateIds.get(mode)!, shownSlot))?.enabled).toBe(false);
        // Require a visible control on the reloaded route before asserting absence.
        await openEditor(page, editorPathFor(mode));
        await expect(canvas.getByText(stored(mode, "loadshown")).first()).toBeVisible({
          timeout: 180_000,
        });
        await expect(section, `${mode}: still hidden after reload`).toHaveCount(0);
        await expect(canvas.getByText(stored(mode, "shown"))).toHaveCount(0);
      } finally {
        const show = page
          .getByRole("button", { name: `Show section ${sectionType}` })
          .first();
        await node.hover().catch(() => {});
        if (await show.isVisible().catch(() => false)) {
          await expect(show).toBeEnabled({ timeout: 60_000 });
          await show.click();
        }
      }
      await expect(section, `${mode}: shown again`).toHaveCount(1, { timeout: 20_000 });
      await expect(canvas.getByText(stored(mode, "shown")).first()).toBeVisible();
      expect(
        (await storedSection(page, routeTemplateIds.get(mode)!, shownSlot))?.enabled,
        `${mode}: the Document shows it again`,
      ).not.toBe(false);
    }

    // The bridge on a document whose deferred value is held: the frame is
    // reloaded on /rm-defer, the value held for HOLD_MS, then released.
    const HOLD_MS = 10_000;
    await openEditor(page, editorPathFor("defer"));
    await releaseFromSecondTab(page, previewOrigin!).catch(() => {});
    await expect(
      previewFrame(page).locator(`[data-storefront-section-id="${renderModeSlot("defer", "shown")}"]`),
    ).toHaveCount(1, { timeout: 180_000 });
    const lines: Array<{ at: number; text: string }> = [];
    page.on("console", (message) => {
      if (message.text().startsWith("[preview-frame]")) {
        lines.push({ at: Date.now(), text: message.text() });
      }
    });
    const frame = await previewDocument(page);
    const reloaded = Date.now();
    await frame.evaluate(() => location.reload());
    const shell = previewFrame(page).locator("[data-rm-defer-shell]");
    await expect(shell).toBeAttached({ timeout: 90_000 });
    const shellAt = Date.now();
    await page.waitForTimeout(HOLD_MS);
    const bridgeBeforeRelease = lines.some(
      (line) => line.at >= reloaded && line.text.includes("bridge loaded"),
    );
    await releaseFromSecondTab(page, previewOrigin!);
    const releasedAt = Date.now();
    expect(bridgeBeforeRelease, "the hydrated shell starts the bridge before release").toBe(true);
    await expect
      .poll(
        () => lines.some((line) => line.at >= reloaded && line.text.includes("bridge loaded")),
        { timeout: 60_000, message: "the bridge loaded after the release" },
      )
      .toBe(true);
    const bridge = lines.find((line) => line.at >= reloaded && line.text.includes("bridge loaded"))!;
    const hydration = lines.find(
      (line) => line.at >= reloaded && line.text.includes("frame hydration"),
    );
    // Once loaded, the bridge may re-run the route's loader (an invalidate)
    // more than once, each holding a new deferred value (runs rm-evidence-9
    // and -10). Every one is released until the deferred sections render;
    // how many there were is recorded.
    let heldAgain = 0;
    const canvasFrame = await previewDocument(page);
    await expect
      .poll(
        async () => {
          heldAgain += await releaseOnce(page, previewOrigin!);
          return canvasFrame
            .locator(`[${renderModeRendered("defer", "loadshown")}]`)
            .count()
            .catch(() => 0);
        },
        { timeout: 90_000, intervals: [1_000], message: "the deferred sections render" },
      )
      .toBe(1);
    test.info().annotations.push({
      type: "bridge-unavailable-while-held",
      description: JSON.stringify({
        holdMs: HOLD_MS,
        shellVisibleAfterReloadMs: shellAt - reloaded,
        bridgeLoadedBeforeRelease: bridgeBeforeRelease,
        bridgeLoadedAfterReleaseMs: bridge.at - releasedAt,
        bridgeUnavailableSinceShellMs: bridge.at - shellAt,
        hydrationLine: hydration?.text ?? null,
        heldAgainAfterBridgeLoaded: heldAgain,
      }),
    });
    await expectRouteDom(await previewDocument(page), {
      mode: "defer",
      path: "/rm-defer",
      label: "editor canvas after the held reload",
      server: true,
    });
    expectNoCrash(errors, "editor");
  });

  // Render finding 2 (#511, runs rm-evidence-4 to -17): Show used to stay
  // disabled after Hide here. A content refresh re-runs the route's loader,
  // so <Await> waits on a new deferred value, and the gate of the hidden
  // section inside it (rmdeferloadhidden) is not mounted. The frame answered
  // that section not-rendered, and the editor's ack wait stalled ("cannot
  // confirm"). The frame now confirms a hidden section with no gate mounted
  // from the hidden list its gate reads (the root route's context).
  // The Hide is made while a deferred value is held: the frame's router
  // re-runs the loader first, as a content refresh does, and the route's
  // deferred promise is read back as pending. Show has to come back within a
  // bounded time while that value is still pending, and stay enabled once it
  // resolves. Show then brings the section back, and the deferred sections
  // stream again with the hidden one still absent. The panel's status text
  // and the preview's own lines are recorded for diagnosis. If Show fails,
  // the Document is put back through the write the Show control sends.
  test("on the deferred <Await> route, Show is enabled after Hide while the value is held and after its release, and shows the section again", async () => {
    const page = shared!;
    const mode = "defer" as const;
    const shownSlot = renderModeSlot(mode, "shown");
    const templateId = routeTemplateIds.get(mode)!;
    // Below the held value's own 20 s timeout (render-modes-theme.ts); that
    // the value was still held is read back, not inferred from the time.
    const SHOW_ENABLED_WITHIN_MS = 15_000;
    const lines: string[] = [];
    page.on("console", (message) => {
      if (/^\[preview-|^\[editor-|presentation/i.test(message.text())) {
        lines.push(message.text().slice(0, 300));
      }
    });
    const canvas = previewFrame(page);
    /**
     * Released until the deferred sections render; how many were held. A
     * suspended boundary keeps what it showed in the DOM, styled out of view,
     * so the section is counted only once it is visible and no fallback is on
     * screen.
     */
    const releaseUntilDeferredRender = async () => {
      let held = 0;
      await expect
        .poll(
          async () => {
            held += await releaseOnce(page, previewOrigin!);
            const fallback = await canvas
              .locator("[data-rm-defer-pending]")
              .count()
              .catch(() => 1);
            const shown = await canvas
              .locator(`[${renderModeRendered(mode, "loadshown")}]`)
              .first()
              .isVisible()
              .catch(() => false);
            return fallback === 0 && shown;
          },
          { timeout: 90_000, intervals: [1_000], message: "the deferred sections render" },
        )
        .toBe(true);
      return held;
    };
    /**
     * Releases the deferred value Show's content refresh installs. Waiting for
     * that new promise is what makes this deterministic: while the route is
     * suspending, the previous render is still in the DOM (styled out of
     * view), so a DOM-only wait can return before the held value exists and
     * leave it unreleased — the visibility assertion below then outlasts the
     * server's 20 s hold. Returns how many releases it sent.
     */
    const releaseShowDeferredRender = async () => {
      let held = 0;
      await expect
        .poll(
          async () => {
            const state = await (await previewDocument(page)).evaluate(async () => {
              const w = window as unknown as {
                __TSR_ROUTER__?: {
                  state?: { matches?: Array<{ loaderData?: { released?: unknown } }> };
                };
                __morphBeforeShowReleased?: unknown;
                __morphShowReleased?: unknown;
              };
              const current = w.__TSR_ROUTER__?.state?.matches?.at(-1)?.loaderData?.released;
              if (!current || typeof (current as Promise<unknown>).then !== "function") {
                return "none";
              }
              if (current === w.__morphBeforeShowReleased) return "before-show";
              if (w.__morphShowReleased !== current) {
                // Show's refresh installed a value the release has not seen.
                w.__morphShowReleased = current;
                return "new";
              }
              const tracked = current as Promise<unknown>;
              return Promise.race([
                tracked.then(
                  () => "resolved",
                  () => "rejected",
                ),
                new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 100)),
              ]);
            });
            if (state === "pending") {
              held += await releaseOnce(page, previewOrigin!);
              return false;
            }
            if (state !== "resolved") return false;
            const fallback = await canvas
              .locator("[data-rm-defer-pending]")
              .count()
              .catch(() => 1);
            const shown = await canvas
              .locator(`[${renderModeRendered(mode, "loadshown")}]`)
              .first()
              .isVisible()
              .catch(() => false);
            return fallback === 0 && shown;
          },
          {
            timeout: 90_000,
            intervals: [500],
            message:
              "Show's new deferred value was released and the deferred sections render with none held",
          },
        )
        .toBe(true);
      return held;
    };
    await openEditor(page, editorPathFor(mode));
    await releaseFromSecondTab(page, previewOrigin!).catch(() => {});
    const section = canvas.locator(`[data-storefront-section-id="${shownSlot}"]`);
    await expect(section).toHaveCount(1, { timeout: 180_000 });
    await releaseUntilDeferredRender();
    /** The route's deferred value as the frame's router holds it now. */
    const deferredState = async () =>
      (await previewDocument(page)).evaluate(async () => {
        const router = (
          window as unknown as {
            __TSR_ROUTER__?: { state?: { matches?: Array<{ loaderData?: unknown }> } };
          }
        ).__TSR_ROUTER__;
        const leaf = router?.state?.matches?.at(-1);
        const released = (leaf?.loaderData as { released?: unknown } | undefined)?.released;
        if (!released || typeof (released as Promise<unknown>).then !== "function") {
          return "none";
        }
        return Promise.race([
          (released as Promise<unknown>).then(
            () => "resolved",
            () => "rejected",
          ),
          new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 200)),
        ]);
      });
    expect(await deferredState(), "the deferred value is in before Hide").toBe("resolved");
    // Record the pre-Hide promise identity on window so we can prove Hide's
    // own content refresh triggered a fresh suspended deferred promise.
    await (await previewDocument(page)).evaluate(() => {
      const w = window as unknown as {
        __TSR_ROUTER__?: { state?: { matches?: Array<{ loaderData?: { released?: unknown } }> } };
        __morphBeforeHideReleased?: unknown;
      };
      w.__morphBeforeHideReleased = w.__TSR_ROUTER__?.state?.matches?.at(-1)?.loaderData?.released;
    });
    const captureHideDeferredPending = async () =>
      (await previewDocument(page)).evaluate(async () => {
        const w = window as unknown as {
          __TSR_ROUTER__?: { state?: { matches?: Array<{ loaderData?: { released?: unknown } }> } };
          __morphBeforeHideReleased?: unknown;
          __morphHideReleased?: unknown;
        };
        const current = w.__TSR_ROUTER__?.state?.matches?.at(-1)?.loaderData?.released;
        if (
          !current ||
          current === w.__morphBeforeHideReleased ||
          typeof (current as Promise<unknown>).then !== "function"
        ) {
          return "not-captured";
        }
        if (!w.__morphHideReleased) {
          w.__morphHideReleased = current;
        }
        const tracked = w.__morphHideReleased as Promise<unknown>;
        const state = await Promise.race([
          tracked.then(
            (v) => `resolved:${String(v)}`,
            () => "rejected",
          ),
          new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 100)),
        ]);
        const afterCurrent = w.__TSR_ROUTER__?.state?.matches?.at(-1)?.loaderData?.released;
        return current === tracked && afterCurrent === tracked ? state : `replaced:${state}`;
      });
    const trackedHideDeferredState = async () =>
      (await previewDocument(page)).evaluate(async () => {
        const w = window as unknown as { __morphHideReleased?: unknown };
        const tracked = w.__morphHideReleased;
        if (!tracked || typeof (tracked as Promise<unknown>).then !== "function") {
          return "missing";
        }
        return Promise.race([
          (tracked as Promise<unknown>).then(
            (v) => `resolved:${String(v)}`,
            () => "rejected",
          ),
          new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 100)),
        ]);
      });
    const loadHiddenGateMounted = async () =>
      (await previewDocument(page)).evaluate((slotId) => {
        const commits = (
          window as unknown as {
            __morphSectionGateCommits?: Set<{ slot: string; hidden: boolean }>;
          }
        ).__morphSectionGateCommits;
        if (!(commits instanceof Set)) return false;
        for (const entry of commits) {
          if (entry.slot === slotId) return true;
        }
        return false;
      }, renderModeSlot(mode, "loadhidden"));
    // Prove rmdeferloadhidden's gate is actually registered in the commit
    // registry before Hide, so its later disappearance proves suspension rather
    // than a missing commit registry.
    expect(
      await loadHiddenGateMounted(),
      "rmdeferloadhidden's gate is mounted and committed before Hide",
    ).toBe(true);
    const node = page.locator(`[data-editor-tree-node-id^="${shownSlot}:"]`).first();
    await node.hover();
    const hide = node.getByRole("button", { name: /^Hide section / });
    const sectionType = ((await hide.getAttribute("aria-label")) ?? "").replace(
      /^Hide section /,
      "",
    );
    expect(sectionType, "the Hide control names the section").not.toBe("");
    const hideAnswer = page.waitForResponse(
      (response) => isServerFunctionCall(response.url(), "updateStorefrontThemeSectionProps"),
      { timeout: 30_000 },
    );
    let shownAgain = false;
    await hide.click();
    try {
      expect(await (await hideAnswer).text(), "Hide is not refused").not.toContain(
        "SECTION_HIDE_UNSUPPORTED",
      );
      // Hide itself triggers the content refresh that suspends <Await> on a
      // fresh deferred promise and renders the fallback while Show becomes enabled.
      await expect(section, "hidden in the canvas").toHaveCount(0, { timeout: 20_000 });
      await expect(canvas.getByText(stored(mode, "shown"))).toHaveCount(0);
      await expect(canvas.getByText(renderModeDefault(mode, "shown"))).toHaveCount(0);
      expect((await storedSection(page, templateId, shownSlot))?.enabled).toBe(false);

      // The tree names a hidden section by another node id, so the node
      // hovered for Hide may be gone: a short hover, not the action timeout.
      const show = page.getByRole("button", { name: `Show section ${sectionType}` }).first();
      await node.hover({ timeout: 2_000 }).catch(() => {});
      await expect(show).toBeVisible({ timeout: 20_000 });
      // Atomically verify in the same polling attempt that Show is enabled,
      // the <Await> fallback is visible, and the exact promise created by
      // Hide's content refresh is still pending.
      // Bracket the Show + fallback read on BOTH sides with the tracked Hide
      // promise current and pending so Show cannot be sampled before suspension
      // or after a replacement/timeout.
      await expect
        .poll(
          async () => {
            const beforeState = await captureHideDeferredPending().catch(() => "error");
            if (beforeState !== "pending") {
              return { beforeState, showEnabled: false, fallbackVisible: false, afterState: "skipped" };
            }
            const showEnabled = await show.isEnabled().catch(() => false);
            const fallbackVisible = await canvas
              .locator("[data-rm-defer-pending]")
              .isVisible()
              .catch(() => false);
            // Hiding rmdefershown requires the bridge to confirm every hidden
            // section on the page, including rmdeferloadhidden inside <Await>.
            // Verifying rmdeferloadhidden's gate is unmounted while Show is
            // enabled proves the suspended-gate confirmation path was exercised.
            const loadHiddenMounted = await loadHiddenGateMounted().catch(() => true);
            const afterState = await captureHideDeferredPending().catch(() => "error");
            return { beforeState, showEnabled, fallbackVisible, loadHiddenMounted, afterState };
          },
          {
            timeout: SHOW_ENABLED_WITHIN_MS,
            intervals: [250],
            message:
              "Show is enabled and <Await> fallback is visible with rmdeferloadhidden's gate suspended while Hide's tracked promise is current and pending before and after the read",
          },
        )
        .toEqual({
          beforeState: "pending",
          showEnabled: true,
          fallbackVisible: true,
          loadHiddenMounted: false,
          afterState: "pending",
        });

      // Confirm the tracked Hide promise is still pending immediately before
      // explicit release (not already auto-released by timeout), then release
      // and verify that exact tracked promise resolves.
      expect(
        await trackedHideDeferredState(),
        "the tracked Hide promise is still pending immediately before explicit release",
      ).toBe("pending");
      const explicitlyReleased = await releaseOnce(page, previewOrigin!);
      expect(
        explicitlyReleased,
        "an explicit release unblocked the held deferred value",
      ).toBeGreaterThanOrEqual(1);
      await expect
        .poll(trackedHideDeferredState, {
          timeout: 30_000,
          intervals: [500],
          message: "the tracked Hide deferred promise resolves via explicit release (not timeout)",
        })
        .toBe("resolved:rm-defer-released");
      await expect(canvas.locator("[data-rm-defer-resolved]")).toBeVisible({ timeout: 20_000 });
      await node.hover({ timeout: 2_000 }).catch(() => {});
      await expect(show, "Show is enabled after the release").toBeEnabled({
        timeout: SHOW_ENABLED_WITHIN_MS,
      });
      await expect(canvas.locator(`[${renderModeRendered(mode, "loadhidden")}]`)).toHaveCount(0);
      const status = await page
        .getByRole("status")
        .filter({ hasText: /Preview syncing|paused/i })
        .first()
        .textContent({ timeout: 5_000 })
        .catch(() => null);
      expect(status ?? "", "the panel does not say the preview cannot confirm").not.toMatch(
        /cannot confirm/i,
      );

      // Show brings the section back, and the deferred sections stream again.
      // Record the promise Show starts from before its write: its content
      // refresh installs a new one, and releasing before that lands is the
      // race that let a held value outlive the assertion below.
      await (await previewDocument(page)).evaluate(() => {
        const w = window as unknown as {
          __TSR_ROUTER__?: {
            state?: { matches?: Array<{ loaderData?: { released?: unknown } }> };
          };
          __morphBeforeShowReleased?: unknown;
          __morphShowReleased?: unknown;
        };
        w.__morphBeforeShowReleased =
          w.__TSR_ROUTER__?.state?.matches?.at(-1)?.loaderData?.released;
        delete w.__morphShowReleased;
      });
      await show.click();
      // Release the value Show's content refresh installs before asserting on
      // the DOM: if the refresh lands while the text is still the previous
      // render's, a visibility wait here can outlast the server's 20 s hold.
      const heldAfterShow = await releaseShowDeferredRender();
      await expect(section, "shown again").toHaveCount(1, { timeout: 20_000 });
      await expect(canvas.getByText(stored(mode, "shown")).first()).toBeVisible();
      expect(
        (await storedSection(page, templateId, shownSlot))?.enabled,
        "the Document shows it again",
      ).toBe(true);
      shownAgain = true;
      test.info().annotations.push({
        type: "show-deferred-release",
        description: JSON.stringify({ heldAfterShow }),
      });
      await expectRouteDom(await previewDocument(page), {
        mode,
        path: "/rm-defer",
        label: "editor canvas after Show",
        server: true,
      });
    } finally {
      // Put the Document back through the write the Show control sends.
      if (!shownAgain && (await storedSection(page, templateId, shownSlot))?.enabled === false) {
        await writeSection(page, templateId, shownSlot, { enabled: true }, renderModePath(mode));
      }
    }
    expect((await storedSection(page, templateId, shownSlot))?.enabled).not.toBe(false);
  });
});
