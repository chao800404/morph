import { startLab, checkCanvasLab } from "./helpers/canvas-lab";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { expect, test, type Browser, type Page } from "@playwright/test";

import { EDITOR_PATH, previewFrame, saveEditedSource } from "./helpers";
import { openPagesPanel } from "./helpers/panel-rail";
import { NATIVE_COMPAT_SERVER_HELPER_FILES } from "../src/lib/storefront/compat/native-compat-server-helper";
import {
  NATIVE_COMPAT_COOKIE_HELPER_FILES,
  NATIVE_COMPAT_FILES,
  removeThemeFiles,
  themeScopeFromEditorPath,
  writeThemeFiles,
} from "./native-compat";
import {
  RECORDED_PREVIEW_RUNTIME,
  recordThemePreviewRuntime,
} from "./helpers/recorded-preview-runtime";

/**
 * Ordinary TanStack Start code in the Live Preview.
 *
 * The same Theme files as `native-compat.test.ts` (the built Worker) and
 * `native-compat-published.spec.ts` (the published storefront). The goal is
 * one behaviour in all three; the Live Preview today builds for the browser
 * only, with no Start server. What works there is asserted as working, and
 * what does not is asserted as a `KNOWN GAP`: each fails once the gap closes,
 * so it has to become an ordinary assertion instead of a stale claim.
 *
 * Runs on both preview transports. Writes the files through Code mode's own
 * save and removes them afterwards, on the seeded, disposable store.
 */
test.skip(!EDITOR_PATH, "Set E2E_EDITOR_PATH to a seeded editor store.");

const scope = EDITOR_PATH ? themeScopeFromEditorPath(EDITOR_PATH) : null;

/**
 * PROTOTYPE: the preview under test runs TanStack Start's server (workerd),
 * not the client-only build. Set with the Worker's
 * `MORPH_THEME_PREVIEW_RUNTIME=start`. Where that closes a gap, the gap's
 * `KNOWN GAP` test does not apply and an ordinary assertion runs instead.
 */
const START_PREVIEW = process.env.MORPH_E2E_PREVIEW_RUNTIME === "start";
const ALL_FILES = [
  ...NATIVE_COMPAT_FILES,
  startLab,
  ...NATIVE_COMPAT_COOKIE_HELPER_FILES,
  ...(START_PREVIEW ? NATIVE_COMPAT_SERVER_HELPER_FILES : []),
];
const FILE_PATHS = ALL_FILES.map((file) => file.path);

/** A signed-in page outside a test: hooks get no project context of their own. */
async function signedInPage(browser: Browser) {
  const { baseURL, storageState } = test.info().project.use;
  const context = await browser.newContext({ baseURL, storageState });
  return context.newPage();
}

/** The editor, with the canvas on one route. */
async function openRoute(page: Page, routePath: string) {
  const url = new URL(EDITOR_PATH!, "http://placeholder");
  url.searchParams.set("routePath", routePath);
  url.searchParams.set("section", routePath);
  await page.goto(`${url.pathname}${url.search}`, {
    waitUntil: "domcontentloaded",
  });
  await expect(page.getByRole("button", { name: /^Publish$/ })).toBeVisible({
    timeout: 45_000,
  });
}

/**
 * Lets clicks reach the Theme instead of the editor's selection tool, once
 * the page has hydrated (Start's router exists in the frame).
 */
async function interactWithTheme(page: Page) {
  // Clicks are then dispatched inside the frame (dispatchEvent): the
  // editor's panels lie over parts of the canvas, and Playwright's hit test
  // does not look across the frame boundary; see clickExposedElement.
  const disableSelection = page.getByRole("button", {
    name: "Disable section selection",
  });
  if (await disableSelection.isVisible().catch(() => false)) {
    await disableSelection.click();
  }
  await expect(
    page.getByRole("button", { name: "Enable section selection" }),
  ).toBeVisible();
  await expect
    .poll(
      () =>
        previewFrame(page)
          .locator("body")
          .evaluate(() =>
            Boolean(
              (window as unknown as { __TSR_ROUTER__?: unknown })
                .__TSR_ROUTER__,
            ),
          ),
      { timeout: 60_000 },
    )
    .toBe(true);
}

/** Marks the framed document; a document load takes the mark away. */
async function markFrame(page: Page) {
  await previewFrame(page)
    .locator("body")
    .evaluate(() => {
      (window as unknown as { __compatMark: number }).__compatMark = 1;
    });
}

async function frameMarked(page: Page) {
  return previewFrame(page)
    .locator("body")
    .evaluate(
      () => (window as unknown as { __compatMark?: number }).__compatMark,
    );
}

/**
 * The editor's client-only preview notice names this Theme file. The notice
 * comes from the start response (`previewRuntime: "client"` and its
 * `clientOnlyLimits`), so seeing the file named proves the client-only
 * runtime told the author about the gap the test below asserts.
 */
async function expectClientOnlyNoticeNames(page: Page, file: string) {
  const notice = page.locator('[data-slot="preview-client-only-notice"]');
  await expect(notice).toBeVisible({ timeout: 90_000 });
  await expect(notice).toContainText(
    "This preview runs in client-only mode, so the server functions and server APIs below do not run here",
  );
  await expect(notice).toContainText(
    "A full Start preview is a deployment-level setting that is not enabled for this preview.",
  );
  await expect(
    notice.getByRole("button", { name: file, exact: true }),
  ).toBeVisible();
}

test.describe("TanStack Start in the Live Preview", () => {
  test.describe.configure({ mode: "serial" });
  test.setTimeout(4 * 60_000);

  test.beforeAll(async ({ browser }) => {
    const page = await signedInPage(browser);
    await page.goto(EDITOR_PATH!, { waitUntil: "domcontentloaded" });
    // Only when the run names a runtime for its Themes to record (never in
    // CI); every test below opens a page of its own, so starts with it.
    if (RECORDED_PREVIEW_RUNTIME) recordThemePreviewRuntime(scope!);
    const saved = await writeThemeFiles(page, scope!, ALL_FILES);
    expect(saved.success, JSON.stringify(saved)).toBe(true);
    await page.context().close();
  });

  test.afterAll(async ({ browser }) => {
    const page = await signedInPage(browser);
    await page.goto(EDITOR_PATH!, { waitUntil: "domcontentloaded" });
    const removed = await removeThemeFiles(page, scope!, FILE_PATHS);
    expect(removed.success, JSON.stringify(removed)).toBe(true);
    await page.context().close();
  });

  test("Canvas and Device preserve the native viewport and follow the active scroller", async ({ page }) => {
    await openRoute(page, "/canvas-lab");
    await checkCanvasLab(page);
  });

  test("runs a route loader in the browser", async ({ page }) => {
    await openRoute(page, "/compat-other");
    await expect(
      previewFrame(page).locator('[data-compat="other"]'),
    ).toHaveText("other", {
      timeout: 90_000,
    });
  });

  test("preserves custom types in loader hydration and GET/POST server functions", async ({
    page,
  }) => {
    test.skip(!START_PREVIEW, "Requires the native Start serializer.");
    await openRoute(page, "/compat-advanced");
    const frame = previewFrame(page);
    await expect(frame.locator('[data-advanced="loader"]')).toHaveText(
      "true:amount:1234",
      { timeout: 90_000 },
    );
    await interactWithTheme(page);
    await frame.locator('[data-advanced="get"]').dispatchEvent("click");
    await expect(frame.locator('[data-advanced="result"]')).toHaveText(
      "true:amount:1234",
    );
    await frame.locator('[data-advanced="post"]').dispatchEvent("click");
    await expect(frame.locator('[data-advanced="result"]')).toHaveText(
      JSON.stringify({ instance: true, description: "amount:5678" }),
    );
    await expect(frame.locator('[data-advanced="loader"]')).toHaveText(
      "true:amount:1234",
    );
  });

  test("renders a deferred loader shell before release and hydrates the resolved value", async ({
    page,
  }) => {
    test.skip(!START_PREVIEW, "Requires the native Start streaming SSR.");
    await openRoute(page, "/compat-deferred");
    const frame = previewFrame(page);
    await expect(frame.locator('[data-deferred="shell"]')).toHaveText(
      "shell:ready",
      { timeout: 90_000 },
    );
    await expect(frame.locator('[data-deferred="pending"]')).toHaveText(
      "Waiting",
    );
    await expect(frame.locator('[data-deferred="result"]')).toHaveCount(0);
    const released = await frame.locator("body").evaluate(async () => {
      const response = await fetch("/api/compat-deferred-release", {
        method: "POST",
      });
      return { status: response.status, body: await response.json() };
    });
    expect(released).toEqual({ status: 200, body: { released: true } });
    await expect(frame.locator('[data-deferred="result"]')).toHaveText(
      "deferred:中文",
      { timeout: 60_000 },
    );
    await expect(frame.locator('[data-deferred-hydrated="true"]')).toBeAttached(
      { timeout: 60_000 },
    );
    await expect(frame.locator('[data-deferred="pending"]')).toHaveCount(0);
  });

  test("uses the Theme client entry and keeps one document across navigation", async ({
    page,
  }) => {
    test.skip(!START_PREVIEW, "Requires the native Start client entry.");
    await openRoute(page, "/compat");
    const frame = previewFrame(page);
    await expect(
      frame.locator('html[data-compat-client-entry="ready"]'),
    ).toBeAttached({
      timeout: 90_000,
    });
    await interactWithTheme(page);
    await markFrame(page);
    const entryReply = await frame.locator("body").evaluate(async () => {
      const response = await fetch("/api/compat");
      const rendered = await fetch("/compat-advanced");
      return {
        status: response.status,
        entry: response.headers.get("x-compat-server-entry"),
        renderer: rendered.headers.get("x-compat-renderer"),
      };
    });
    expect(entryReply).toEqual({
      status: 200,
      entry: "theme",
      renderer: "custom-stream",
    });
    expect(
      await frame
        .locator("body")
        .evaluate(
          () =>
            (window as unknown as { __compatClientEntryRuns: number })
              .__compatClientEntryRuns,
        ),
    ).toBe(1);
    await frame.locator('[data-compat="link"]').dispatchEvent("click");
    await expect(frame.locator('[data-compat="other"]')).toBeVisible();
    expect(await frameMarked(page)).toBe(1);
    expect(
      await frame
        .locator("body")
        .evaluate(
          () =>
            (window as unknown as { __compatClientEntryRuns: number })
              .__compatClientEntryRuns,
        ),
    ).toBe(1);
  });

  test("hydrates disabled and data-only SSR routes in the browser", async ({
    page,
  }) => {
    test.skip(!START_PREVIEW, "Requires native selective SSR.");
    for (const [path, marker, value] of [
      ["/compat-ssr-off", "off", "off:off-loader-ran:/compat-ssr-off"],
      ["/compat-ssr-data", "data", "data:data-loader-ran:/compat-ssr-data"],
    ]) {
      await openRoute(page, path);
      const frame = previewFrame(page);
      await expect(frame.locator(`[data-selective="${marker}"]`)).toHaveText(
        value,
        {
          timeout: 90_000,
        },
      );
      await expect(
        frame.locator('html[data-compat-client-entry="ready"]'),
      ).toBeAttached();
      await expect(
        frame.locator(`[data-selective="${marker}-pending"]`),
      ).toHaveCount(0);
    }
  });

  test("renders a loader error through the route's errorComponent", async ({
    page,
  }) => {
    await openRoute(page, "/compat-error");
    await expect(
      previewFrame(page).locator('[data-compat="error"]'),
    ).toHaveText("caught compat-loader-error", { timeout: 90_000 });
  });

  test("follows a redirect thrown from beforeLoad", async ({ page }) => {
    await openRoute(page, "/compat-redirect");
    await expect(
      previewFrame(page).locator('[data-compat="other"]'),
    ).toHaveText("other", {
      timeout: 90_000,
    });
  });

  // The published Worker server-renders this page; see native-compat.test.ts.
  test("KNOWN GAP: a loader calling a server function crashes the page", async ({
    page,
  }) => {
    test.skip(START_PREVIEW, "Closed by the Start preview; asserted below.");
    await openRoute(page, "/compat");
    // The preview has no Start server, so the server function's handler runs
    // in the browser. Start 1.170 calls that handler with the client's
    // sendContext as its `context`, which is undefined when nothing sent one
    // (start-client-core 1.170.35 defaulted it to {}, so the handler went on
    // to the preview's throwing getRequest() stand-in). The fixture's handler
    // reads `context.fromMiddleware` first, so the page now crashes there,
    // with the browser's own TypeError: the same gap, one line earlier.
    await expect(
      previewFrame(page).getByText(
        "Cannot read properties of undefined (reading 'fromMiddleware')",
      ),
    ).toBeVisible({ timeout: 90_000 });
    // And the editor said so: the loader's server functions live here.
    await expectClientOnlyNoticeNames(page, "src/compat/fns.ts");
  });

  // Start's cookie helpers read the request, which a browser cannot supply. The
  // Theme builds and previews (the page below is reached through the editor),
  // and the call says why it cannot run here; the published Worker runs it.
  // Until the preview runs Start's server, this is the behaviour to expect.
  test("KNOWN GAP: a cookie helper is refused when called, saying so", async ({
    page,
  }) => {
    test.skip(START_PREVIEW, "Closed by the Start preview; asserted below.");
    await openRoute(page, "/compat-cookies");
    await expect(
      previewFrame(page).getByText(
        "Theme preview cannot call getCookie(): server APIs run only in the deployed Theme Worker.",
      ),
    ).toBeVisible({ timeout: 90_000 });
    // And the editor said so: the cookie server functions live here.
    await expectClientOnlyNoticeNames(page, "src/compat/cookies.ts");
  });

  // The published Worker answers these; see native-compat.test.ts.
  test("KNOWN GAP: server routes do not exist", async ({ page }) => {
    test.skip(START_PREVIEW, "Closed by the Start preview; asserted below.");
    await openRoute(page, "/compat-other");
    const frame = previewFrame(page);
    await expect(frame.locator('[data-compat="other"]')).toHaveText("other", {
      timeout: 90_000,
    });
    const answer = await frame.locator("body").evaluate(async () => {
      const response = await fetch(
        new URL("api/compat?q=hi", document.baseURI).href,
      );
      return {
        status: response.status,
        type: response.headers.get("content-type") ?? "",
      };
    });
    // The dev server's HTML shell, not the route's JSON.
    expect(answer.status).toBe(200);
    expect(answer.type).toMatch(/^text\/html/);
    // And the editor said so: the route with `server` handlers is named.
    await expectClientOnlyNoticeNames(page, "src/routes/api/compat.ts");
  });

  // --- The same behaviours once the preview runs Start's server. ---

  test("native transport: raw Response and multipart upload from the browser", async ({
    page,
  }) => {
    test.skip(!START_PREVIEW, "Requires the native Start preview server.");
    await openRoute(page, "/compat-transport");
    const frame = previewFrame(page);
    await expect(frame.locator('[data-transport="result"]')).toHaveText(
      "idle",
      {
        timeout: 90_000,
      },
    );
    await interactWithTheme(page);
    const rawPath = new URL(
      (await frame
        .locator('[data-transport="urls"]')
        .getAttribute("data-raw-url"))!,
      "http://fixture.local",
    ).pathname;
    const rawReply = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname === rawPath,
    );
    await frame.locator('[data-transport="raw"]').dispatchEvent("click");
    const rawResponse = await rawReply;
    expect(rawResponse.status()).toBe(206);
    expect(rawResponse.headers()["x-compat-request-mw"]).toBe("1");
    await expect(frame.locator('[data-transport="result"]')).toHaveText(
      JSON.stringify({
        status: 206,
        mime: "application/octet-stream",
        marker: "yes",
        bytes: [0, 1, 127, 255],
      }),
    );
    const formPath = new URL(
      (await frame
        .locator('[data-transport="urls"]')
        .getAttribute("data-form-url"))!,
      "http://fixture.local",
    ).pathname;
    const formReply = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === formPath,
    );
    await frame.locator('[data-transport="form"]').dispatchEvent("click");
    const formResponse = await formReply;
    expect(formResponse.status()).toBe(200);
    expect(formResponse.headers()["x-compat-request-mw"]).toBe("1");
    await expect(frame.locator('[data-transport="result"]')).toHaveText(
      JSON.stringify({
        title: "中文",
        tags: ["a", "b"],
        filename: "fixture.bin",
        mime: "application/octet-stream",
        size: 4,
        bytes: [0, 1, 127, 255],
      }),
    );
  });

  for (const kind of ["bytes", "typed"] as const) {
    test(`native transport: ${kind} stream arrives before its remainder is released`, async ({
      page,
    }) => {
      test.skip(!START_PREVIEW, "Requires the native Start preview server.");
      await openRoute(page, "/compat-transport");
      const frame = previewFrame(page);
      await expect(frame.locator('[data-transport="result"]')).toHaveText(
        "idle",
        {
          timeout: 90_000,
        },
      );
      await interactWithTheme(page);
      await frame.locator(`[data-transport="${kind}"]`).dispatchEvent("click");
      try {
        // The server cannot produce the second chunk until this assertion passes.
        await expect(frame.locator('[data-transport="phase"]')).toHaveText(
          "partial",
        );
        await expect(frame.locator('[data-transport="result"]')).toHaveText(
          "first:中文\n",
        );
        const released = await frame.locator("body").evaluate(async () => {
          const id = document.querySelector(
            '[data-transport="id"]',
          )!.textContent!;
          return (
            await fetch(
              `/api/compat-stream-release?id=${encodeURIComponent(id)}`,
              {
                method: "POST",
              },
            )
          ).json();
        });
        expect(released).toEqual({ released: true });
        await expect(frame.locator('[data-transport="phase"]')).toHaveText(
          "done",
        );
        await expect(frame.locator('[data-transport="result"]')).toHaveText(
          "first:中文\nsecond:done\n",
        );
      } finally {
        // Release a pending fixture even when an assertion fails, without changing the claim.
        await frame
          .locator("body")
          .evaluate(async () => {
            const id = document.querySelector(
              '[data-transport="id"]',
            )?.textContent;
            if (id)
              await fetch(
                `/api/compat-stream-release?id=${encodeURIComponent(id)}`,
                {
                  method: "POST",
                },
              );
          })
          .catch(() => {});
      }
    });
  }

  test("server-renders a loader calling a GET server function through function middleware", async ({
    page,
  }) => {
    test.skip(!START_PREVIEW, "Needs the Start preview.");
    await openRoute(page, "/compat");
    const loader = previewFrame(page).locator('[data-compat="loader"]');
    await expect(loader).toContainText("hello loader", { timeout: 90_000 });
    expect(JSON.parse((await loader.textContent())!)).toEqual({
      greeting: "hello loader",
      middleware: "fn-mw-ok",
      ranOnServer: true,
      method: "GET",
    });
    await expect(
      previewFrame(page).locator('[data-compat="conditional"]'),
    ).toHaveText("server-rendered-branch");
    // The page's own document came from the server with the loader's answer
    // in it, and global request middleware ran on it.
    const document = await previewFrame(page)
      .locator("body")
      .evaluate(async () => {
        const response = await fetch(location.pathname, { cache: "no-store" });
        return {
          middleware: response.headers.get("x-compat-request-mw"),
          html: await response.text(),
        };
      });
    expect(document.middleware).toBe("1");
    expect(document.html).toContain("hello loader");
  });

  test("calls a local .server helper from the hydrated preview client", async ({
    page,
  }) => {
    test.skip(!START_PREVIEW, "Needs the Start preview.");
    await openRoute(page, "/server-helper");
    await expect(previewFrame(page).locator("[data-helper-read]")).toBeVisible({
      timeout: 90_000,
    });
    await interactWithTheme(page);
    await previewFrame(page)
      .locator("[data-helper-read]")
      .dispatchEvent("click");
    await expect(previewFrame(page).locator("[data-helper-result]")).toHaveText(
      "server-helper-ran",
    );
  });

  test("calls server functions from the client: GET, POST and a thrown error", async ({
    page,
  }) => {
    test.skip(!START_PREVIEW, "Needs the Start preview.");
    await openRoute(page, "/compat");
    const frame = previewFrame(page);
    await expect(frame.locator('[data-compat="loader"]')).toContainText(
      "hello loader",
      {
        timeout: 90_000,
      },
    );
    await interactWithTheme(page);
    const result = frame.locator('[data-compat="result"]');
    await frame.locator('[data-compat="get"]').dispatchEvent("click");
    await expect(result).toContainText('"greeting":"hello client"');
    await frame.locator('[data-compat="post"]').dispatchEvent("click");
    await expect(result).toContainText('"method":"POST"');
    await frame.locator('[data-compat="fail"]').dispatchEvent("click");
    await expect(result).toHaveText("caught:compat-fn-error");
  });

  // The canvas frames the preview on an origin of its own, cross-site to the
  // editor, so the Theme runs as a third party there: a cookie it sets with
  // the browser's default SameSite=Lax is not kept. Opened as the page itself
  // (below), the same cookie round-trips as on the published storefront.
  test("KNOWN GAP: in the editor canvas a Theme's default (Lax) cookie is not kept", async ({
    page,
  }) => {
    test.skip(!START_PREVIEW, "Needs the Start preview.");
    await openRoute(page, "/compat");
    const frame = previewFrame(page);
    await expect(frame.locator('[data-compat="loader"]')).toContainText(
      "hello loader",
      {
        timeout: 90_000,
      },
    );
    await interactWithTheme(page);
    const result = frame.locator('[data-compat="result"]');
    await frame.locator('[data-compat="post"]').dispatchEvent("click");
    await expect(result).toContainText('"count":2');
    await frame.locator('[data-compat="post"]').dispatchEvent("click");
    await expect(result).toContainText('"method":"POST"');
    await expect(result).toContainText('"count":2');
  });

  test("round-trips HttpOnly cookies on the preview's own page: setResponseHeader and getCookie/setCookie", async ({
    page,
  }) => {
    test.skip(!START_PREVIEW, "Needs the Start preview.");
    await openRoute(page, "/compat");
    await expect(
      previewFrame(page).locator('[data-compat="loader"]'),
    ).toContainText("hello loader", { timeout: 90_000 });
    const framed = new URL(
      (await page.locator("iframe").first().getAttribute("src"))!,
    );
    // The preview's own origin, top level, as a shopper meets the storefront.
    // A container lane serves the preview from a gated `pv-` host: a bare tab
    // has no grant and is refused (401 GRANT_UNKNOWN), so open it the way an
    // author does, through the editor's own control, which establishes the
    // tab's grant. The local sidecar origin is ungated and loads directly.
    const gated = framed.hostname.startsWith("pv-");
    let own: Page;
    if (gated) {
      [own] = await Promise.all([
        page.context().waitForEvent("page"),
        page.getByRole("button", { name: "Open preview in new tab" }).click(),
      ]);
      await own.waitForURL(
        (url) =>
          url.origin === framed.origin &&
          !url.pathname.startsWith("/__morph/preview-auth/"),
        { timeout: 90_000 },
      );
    } else {
      own = await page.context().newPage();
    }
    if (new URL(own.url()).pathname !== "/compat") {
      await own.goto(new URL("/compat", framed.origin).href);
    }
    await expect(own.locator('[data-compat="loader"]')).toContainText(
      "hello loader",
    );
    await expect
      .poll(
        () =>
          own.evaluate(() =>
            Boolean(
              (window as unknown as { __TSR_ROUTER__?: unknown })
                .__TSR_ROUTER__,
            ),
          ),
        { timeout: 60_000 },
      )
      .toBe(true);
    // The router can exist before React commits this route's event handlers.
    await expect(own.locator("[data-compat-page]")).toHaveAttribute(
      "data-compat-hydrated",
      "true",
    );
    const result = own.locator('[data-compat="result"]');
    await own.locator('[data-compat="post"]').click();
    await expect(result).toContainText('"method":"POST"');
    const first = JSON.parse((await result.textContent())!).count as number;
    await own.locator('[data-compat="post"]').click();
    await expect(result).toContainText(`"count":${first + 2}`);

    const answers = await own.evaluate(async () => {
      const read = async (query = "") =>
        (
          await fetch("/api/compat-cookie" + query, { cache: "no-store" })
        ).json();
      const cleared = await read("?clear=1");
      const first = await read();
      const second = await read();
      return { cleared, first, second, visible: document.cookie };
    });
    expect(answers.first).toEqual({ before: null });
    expect(answers.second).toEqual({ before: "set" });
    // Both cookies are HttpOnly: page script sees neither.
    expect(answers.visible).not.toContain("compat_helper");
    expect(answers.visible).not.toContain("compat_count");
    // A server function's loader reads the same cookie while rendering.
    await own.goto(new URL("/compat-cookies", framed.origin).href);
    await expect(own.locator('[data-compat="cookie"]')).toHaveText(
      JSON.stringify({ value: "set" }),
    );
    await own.close();
  });

  test("answers server routes: JSON GET and POST, a redirect, and robots.txt", async ({
    page,
  }) => {
    test.skip(!START_PREVIEW, "Needs the Start preview.");
    await openRoute(page, "/compat-other");
    const frame = previewFrame(page);
    await expect(frame.locator('[data-compat="other"]')).toHaveText("other", {
      timeout: 90_000,
    });
    const answers = await frame.locator("body").evaluate(async () => {
      const get = await fetch("/api/compat?q=hi", { cache: "no-store" });
      const post = await fetch("/api/compat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hello: "world" }),
      });
      const moved = await fetch("/api/compat-redirect", { redirect: "manual" });
      const robots = await fetch("/robots.txt", { cache: "no-store" });
      return {
        get: await get.json(),
        middleware: get.headers.get("x-compat-request-mw"),
        post: await post.json(),
        movedType: moved.type,
        robotsType: robots.headers.get("content-type") ?? "",
        robots: await robots.text(),
      };
    });
    expect(answers.get).toEqual({ ok: true, method: "GET", q: "hi" });
    expect(answers.middleware).toBe("1");
    expect(answers.post).toEqual({
      ok: true,
      method: "POST",
      body: { hello: "world" },
    });
    // A manual redirect is opaque to page script; that it was one is the fact.
    expect(answers.movedType).toBe("opaqueredirect");
    expect(answers.robotsType).toMatch(/^text\/plain/);
    expect(answers.robots).toBe("User-agent: *\nAllow: /\n");
  });

  test("serves dynamic and splat routes with route and method middleware", async ({
    page,
  }) => {
    test.skip(!START_PREVIEW, "Needs the Start preview.");
    await openRoute(page, "/compat-other");
    const frame = previewFrame(page);
    await expect(frame.locator('[data-compat="other"]')).toHaveText("other", {
      timeout: 90_000,
    });
    const answers = await frame.locator("body").evaluate(async () => {
      const get = await fetch("/api/compat-items/item-42?q=hello%20world");
      const post = await fetch("/api/compat-items/item-43", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "中文" }),
      });
      const denied = await fetch("/api/compat-items/item-42", {
        headers: { "x-compat-deny": "1" },
      });
      const unsupported = await fetch("/api/compat-items/item-42", {
        method: "DELETE",
      });
      const splat = await fetch("/api/compat-files/images/icons/logo.svg");
      return {
        get: {
          status: get.status,
          global: get.headers.get("x-compat-request-mw"),
          handler: get.headers.get("x-compat-handler"),
          body: await get.json(),
        },
        post: { status: post.status, body: await post.json() },
        denied: {
          status: denied.status,
          handler: denied.headers.get("x-compat-handler"),
          body: await denied.text(),
        },
        unsupported: unsupported.status,
        splat: { status: splat.status, body: await splat.json() },
      };
    });
    expect(answers).toEqual({
      get: {
        status: 200,
        global: "1",
        handler: "executed",
        body: {
          id: "item-42",
          route: "route",
          handler: "route:get",
          query: "hello world",
        },
      },
      post: {
        status: 200,
        body: {
          id: "item-43",
          route: "route",
          body: { title: "中文" },
        },
      },
      denied: { status: 403, handler: null, body: "fixture-refused" },
      unsupported: 405,
      splat: { status: 200, body: { path: "images/icons/logo.svg" } },
    });
  });

  test("navigates with a client Link, keeping the document", async ({
    page,
  }) => {
    test.skip(!START_PREVIEW, "Needs the Start preview.");
    await openRoute(page, "/compat");
    const frame = previewFrame(page);
    await expect(frame.locator('[data-compat="loader"]')).toContainText(
      "hello loader",
      {
        timeout: 90_000,
      },
    );
    await interactWithTheme(page);
    await markFrame(page);
    await frame.locator('[data-compat="link"]').dispatchEvent("click");
    await expect(frame.locator('[data-compat="other"]')).toHaveText("other");
    // Client navigation, not a document load.
    expect(await frameMarked(page)).toBe(1);
  });

  // Browser history changes the framed URL, which is where the editor's
  // channel is carried; the client-only preview never changed it. The channel
  // is kept for the document (documentPreviewRuntimeChannel), so the page goes
  // on answering the editor's heartbeat instead of being reloaded as dead.
  test("keeps answering the editor after the Theme's own navigation", async ({
    page,
  }) => {
    test.skip(!START_PREVIEW, "Needs the Start preview.");
    await openRoute(page, "/compat");
    const frame = previewFrame(page);
    await expect(frame.locator('[data-compat="loader"]')).toContainText(
      "hello loader",
      {
        timeout: 90_000,
      },
    );
    await interactWithTheme(page);
    await markFrame(page);
    await frame.locator('[data-compat="link"]').dispatchEvent("click");
    await expect(frame.locator('[data-compat="other"]')).toHaveText("other");
    // Past the editor's 15 s heartbeat timeout: still the same document.
    await page.waitForTimeout(25_000);
    expect(await frameMarked(page)).toBe(1);
  });

  test("applies a Code-mode save by HMR, keeping the document", async ({
    page,
  }) => {
    test.skip(!START_PREVIEW, "Needs the Start preview.");
    await openRoute(page, "/compat");
    const frame = previewFrame(page);
    await expect(frame.locator('[data-compat="loader"]')).toContainText(
      "hello loader",
      {
        timeout: 90_000,
      },
    );
    await interactWithTheme(page);
    // Opening a page's source also requests that route. Finish the Theme
    // navigation first so its link cannot disappear before the click.
    await test.step("Navigate from /compat before opening Code", async () => {
      const link = frame.locator('[data-compat="link"]');
      await expect(link).toBeAttached();
      await link.dispatchEvent("click", undefined, { timeout: 10_000 });
      await expect(frame.locator('[data-compat="other"]')).toHaveText("other");
    });
    await test.step("Open the current page's source and verify the preview route", async () => {
      await openPagesPanel(page);
      await page
        .getByRole("button", { name: "Open src/routes/compat-other.tsx" })
        .click();
      await expect.poll(() =>
        new URL(page.url()).searchParams.get("routePath"),
      ).toBe("/compat-other");
      await expect(frame.locator('[data-compat="other"]')).toHaveText("other");
    });
    await markFrame(page);
    const before =
      'component: () => <p data-compat="other">{Route.useLoaderData().at}</p>,';
    await saveEditedSource(page, "src/routes/compat-other.tsx", (source) => {
      expect(source).toContain(before);
      return source.replace(
        before,
        'component: () => <><p data-compat="other">{Route.useLoaderData().at}</p><span data-compat="hmr">hmr-applied</span></>,',
      );
    });
    await expect(frame.locator('[data-compat="hmr"]')).toHaveText(
      "hmr-applied",
      {
        timeout: 60_000,
      },
    );
    // Applied by HMR: the same document, still marked.
    expect(await frameMarked(page)).toBe(1);
  });

  // A preview hostname is the Theme's site, like a storefront's. This Theme
  // has neither file, so anything served must not be Morph's own.
  test("does not answer a preview's root paths with Morph's own files", async ({
    page,
  }) => {
    await openRoute(page, "/compat-other");
    const frame = previewFrame(page);
    await expect(frame.locator('[data-compat="other"]')).toHaveText("other", {
      timeout: 90_000,
    });
    for (const [path, platformFile] of [
      ["/favicon.ico", "public/favicon.ico"],
      ["/robots.txt", "public/robots.txt"],
    ] as const) {
      const served = await frame.locator("body").evaluate(async (_, path) => {
        const response = await fetch(new URL(path, location.origin).href);
        const bytes = new Uint8Array(await response.arrayBuffer());
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        return [...new Uint8Array(digest)]
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join("");
      }, path);
      expect(served, path).not.toBe(
        createHash("sha256").update(readFileSync(platformFile)).digest("hex"),
      );
    }
  });
});
