import { randomUUID } from "node:crypto";

import { expect, test, type Frame, type Page } from "@playwright/test";

import { decodeServerFnResult, isServerFunctionCall } from "./helpers";
import { editHero, openEditor, savedField } from "./native-acceptance";
import { themeScopeFromEditorPath } from "./native-compat";

/**
 * A saved edit reaches a running full Start preview on the container
 * transport without the preview being started again
 * (docs/astro-theme-plan.md 6.5: Start's own server reads the snapshot it
 * holds, and shows a saved edit once `syncThemePreviewContent` applies).
 *
 * The canvas shows typed text before any save, from the editor's own
 * messages, so that is not what this checks. It checks what the preview's
 * server reads:
 * - the sync answers applied, not refused;
 * - the address probe names a newer content ticket and a running instance;
 * - the document the server renders for the page carries the edit;
 * - the frame, reloaded, shows it;
 * - and no preview start was requested after the save.
 *
 * A new tab is #214 P3's to prove (preview-access-container.spec.ts).
 *
 * The second case is the same promise for the Theme's routes: a page added
 * or deleted reaches the running preview's server without a new one.
 */

const STATE_DIR = process.env.MORPH_E2E_STATE_DIR;
const TRANSPORT = process.env.E2E_EXPECT_PREVIEW_TRANSPORT;
const PREVIEW_RUNTIME = process.env.MORPH_E2E_PREVIEW_RUNTIME;
const EDITOR_PATH = process.env.E2E_EDITOR_PATH;

test.skip(
  !EDITOR_PATH || !STATE_DIR,
  "Run through scripts/run-editor-e2e.mjs: this writes the run's own D1.",
);
test.skip(
  TRANSPORT !== "cloudflare-sandbox",
  "The container transport's content sync; run with MORPH_E2E_TRANSPORT=cloudflare-sandbox.",
);
test.skip(
  PREVIEW_RUNTIME !== "start",
  "Only a full Start preview reads its content on its server; run with MORPH_E2E_PREVIEW_RUNTIME=start.",
);

const HERO = '[data-storefront-section-id="starter-hero"]';
/** START_PREVIEW_ADDRESS_PROBE_PATH and its headers. */
const PROBE_PATH = "/_morph/preview-health";
const TICKET_HEADER = "x-morph-content-ticket";
const INSTANCE_HEADER = "x-morph-preview-instance";

/** The editor's preview frame: the one document not on the editor's origin. */
async function previewDocument(page: Page): Promise<Frame> {
  const editorOrigin = new URL(page.url()).origin;
  let found: Frame | undefined;
  await expect
    .poll(
      () => {
        found = page.frames().find((frame) => {
          const url = frame.url();
          return url.startsWith("http") && new URL(url).origin !== editorOrigin;
        });
        return Boolean(found);
      },
      { timeout: 90_000, message: "the preview frame has loaded" },
    )
    .toBe(true);
  return found!;
}

/** What the preview's server reads now, asked from inside the frame. */
function probe(frame: Frame) {
  return frame.evaluate(
    async ({ path, ticketHeader, instanceHeader }) => {
      const response = await fetch(path, { cache: "no-store" });
      return {
        status: response.status,
        ticket: Number(response.headers.get(ticketHeader) ?? "0"),
        instance: response.headers.get(instanceHeader) ?? "",
      };
    },
    { path: PROBE_PATH, ticketHeader: TICKET_HEADER, instanceHeader: INSTANCE_HEADER },
  );
}

/** The document the preview's server renders for `path`, fetched from the frame. */
function renderedDocument(frame: Frame, path: string) {
  return frame.evaluate(async (path) => {
    const response = await fetch(path, { cache: "no-store" });
    return { status: response.status, body: await response.text() };
  }, path);
}

test.describe("Start preview content sync on the container transport", () => {
  test.setTimeout(10 * 60_000);

  test("a saved edit reaches the running preview's server without a restart", async ({
    page,
  }) => {
    const scope = themeScopeFromEditorPath(EDITOR_PATH!);
    const starts: number[] = [];
    const syncs: unknown[] = [];
    page.on("response", async (response) => {
      const url = response.url();
      if (isServerFunctionCall(url, "startThemePreviewServer")) {
        starts.push(Date.now());
      } else if (isServerFunctionCall(url, "syncThemePreviewContent")) {
        syncs.push(decodeServerFnResult(await response.text().catch(() => "")));
      }
    });

    await openEditor(page);
    const frame = await previewDocument(page);
    await expect(frame.locator(HERO)).toBeVisible({ timeout: 90_000 });
    const before = await probe(frame);
    expect(before.status, "the address probe answers").toBe(200);
    const path = new URL(frame.url()).pathname;
    const startsBefore = starts.length;

    const marker = `Start sync ${randomUUID().slice(0, 8)}`;
    await editHero(page, marker);
    await savedField(page, scope, marker);

    await expect
      .poll(() => syncs.length, {
        timeout: 60_000,
        message: "the editor synced the saved draft into the preview",
      })
      .toBeGreaterThan(0);
    // Every observation is taken before any is judged, so a failing run
    // still records how the sync's answer, the snapshot the server reads and
    // what it renders relate.
    const applied = await expect
      .poll(() => syncs.at(-1), { timeout: 60_000 })
      .toMatchObject({ success: true })
      .then(() => true)
      .catch(() => false);
    const after = await probe(frame);
    const rendered = await renderedDocument(frame, path);
    await frame.evaluate(() => location.reload());
    const reloaded = await previewDocument(page);
    const reloadShows = await expect(
      reloaded.getByText(marker, { exact: false }).first(),
    )
      .toBeVisible({ timeout: 60_000 })
      .then(() => true)
      .catch(() => false);
    const startsAfter = starts.length - startsBefore;
    test.info().annotations.push({
      type: "observed",
      description: JSON.stringify({
        before,
        after,
        syncs,
        renderedStatus: rendered.status,
        renderedHasMarker: rendered.body.includes(marker),
        reloadShows,
        startsAfter,
      }),
    });

    expect.soft(applied, "the preview applied the sync").toBe(true);
    expect.soft(after.ticket, "the server reads a newer snapshot").toBeGreaterThan(
      before.ticket,
    );
    expect.soft(after.instance, "the snapshot names the running server").not.toBe("");
    expect.soft(rendered.status).toBe(200);
    expect.soft(rendered.body, "the server renders the saved edit").toContain(marker);
    expect.soft(reloadShows, "the reloaded frame shows the saved edit").toBe(true);
    expect.soft(startsAfter, "no preview start after the save").toBe(0);
  });

  /**
   * A page added through the editor, then deleted, on the running preview:
   * the start that follows each lays the route file out under the dev server
   * that is already serving and keeps it, and answers only once that server
   * renders the new page (or no longer renders the deleted one). The editor
   * keeps its frame through both: the page in it takes the framework's own
   * reload, and the editor opens the added page in that same frame.
   */
  test("a page added, then deleted, is served by the same dev server in the same frame", async ({
    page,
  }) => {
    type StartSeen = { at: number; body: unknown };
    type CreateSeen = { at: number; body: unknown };
    const starts: StartSeen[] = [];
    const creates: CreateSeen[] = [];
    page.on("request", (request) => {
      if (isServerFunctionCall(request.url(), "startThemePreviewServer")) {
        const entry: StartSeen = { at: Date.now(), body: null };
        starts.push(entry);
        void request
          .response()
          .then(async (response) => {
            entry.body = decodeServerFnResult(
              (await response?.text().catch(() => "")) ?? "",
            );
          })
          .catch(() => {
            entry.body = { success: false };
          });
        return;
      }
      if (!isServerFunctionCall(request.url(), "createStorefrontThemePage")) {
        return;
      }
      const entry: CreateSeen = { at: Date.now(), body: null };
      creates.push(entry);
      void request
        .response()
        .then(async (response) => {
          entry.body = decodeServerFnResult(
            (await response?.text().catch(() => "")) ?? "",
          );
        })
        .catch(() => {
          entry.body = { success: false };
        });
    });
    const mapStartEntry = (start: StartSeen) => {
      const body = start.body as {
        success?: boolean;
        data?: { timings?: { reusedProcess?: boolean } };
      } | null;
      return {
        success: body?.success === true,
        reusedProcess: body?.data?.timings?.reusedProcess ?? null,
      };
    };
    const startsSince = (since: number) =>
      starts.filter((start) => start.at >= since).map(mapStartEntry);
    const answeredCreatesSince = async (since: number) => {
      await expect
        .poll(
          () => {
            const asked = creates.filter((create) => create.at >= since);
            return asked.length > 0 && asked.every((create) => create.body !== null);
          },
          { timeout: 180_000, message: "createStorefrontThemePage answered" },
        )
        .toBe(true);
      return creates
        .filter((create) => create.at >= since)
        .map((create) => {
          const body = create.body as {
            success?: boolean;
            data?: { previewSync?: { status?: string } };
          } | null;
          return {
            success: body?.success === true,
            previewSyncStatus: body?.data?.previewSync?.status ?? null,
          };
        });
    };
    /** The starts asked for since `since`, once every one has answered. */
    const answeredStartsSince = async (since: number) => {
      await expect
        .poll(
          () => {
            const asked = starts.filter((start) => start.at >= since);
            return asked.length > 0 && asked.every((start) => start.body !== null);
          },
          { timeout: 180_000, message: "the start after the change answered" },
        )
        .toBe(true);
      return startsSince(since);
    };
    /** What the preview's server renders for `path`, through a reloading frame. */
    const served = async (frame: Frame, path: string, marker: string) => {
      let last = { status: 0, hasMarker: false };
      await expect
        .poll(
          async () => {
            try {
              const rendered = await renderedDocument(frame, path);
              last = {
                status: rendered.status,
                hasMarker: rendered.body.includes(marker),
              };
              return true;
            } catch {
              // The frame is between two documents: ask the next one.
              return false;
            }
          },
          { timeout: 60_000, message: `the frame could ask for ${path}` },
        )
        .toBe(true);
      return last;
    };

    // The editor's own account of its preview. A page is added or deleted
    // here only under a preview the editor calls ready: one still loading
    // its frame is reconnected for a route change, as it always was.
    const phases: string[] = [];
    page.on("console", (message) => {
      const phase = /^\[preview-lifecycle\] (\S+)/.exec(message.text())?.[1];
      if (phase) phases.push(phase);
    });
    const previewIsReady = (when: string) =>
      expect
        .poll(() => phases.at(-1), {
          timeout: 120_000,
          message: `the editor's preview is ready ${when}`,
        })
        .toBe("ready");

    const bridgeTimeline: ("request" | "hydrated")[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/src/morph/preview-bridge.ts") {
        bridgeTimeline.push("request");
      }
    });
    page.on("console", (message) => {
      if (
        /^\[preview-frame\] frame hydration (waited|timed-out) /.test(
          message.text(),
        )
      ) {
        bridgeTimeline.push("hydrated");
      }
    });

    await openEditor(page);
    const frame = await previewDocument(page);
    await expect(frame.locator(HERO)).toBeVisible({ timeout: 90_000 });
    await previewIsReady("before the page is added");
    expect
      .soft(
        bridgeTimeline.splice(0),
        "the first document preloads the bridge once",
      )
      .toEqual(["request", "hydrated"]);
    // The frame's own element, to tell a kept frame from a new one.
    const element = await frame.frameElement();
    await element.evaluate((node) => {
      (node as unknown as { morphKeptFrame?: true }).morphKeptFrame = true;
    });
    // Every document the frame asked for, by the time it was answered.
    const openedAt = Date.now();
    const navigationOrigins: unknown[] = [];
    const session = await page.context().newCDPSession(page);
    session.on("Network.requestWillBeSent", (event) => {
      if (event.type !== "Document") return;
      navigationOrigins.push({
        at: Date.now() - openedAt,
        path: new URL(event.request.url).pathname,
        type: event.initiator.type,
        stack: event.initiator.stack?.callFrames.slice(0, 3).map((frame) => ({
          file: frame.url ? new URL(frame.url).pathname : "",
          line: frame.lineNumber + 1,
          fn: frame.functionName,
        })),
      });
    });
    await session.send("Network.enable");
    const frameDocuments: string[] = [];
    page.on("response", (response) => {
      const request = response.request();
      if (!request.isNavigationRequest() || request.frame() !== frame) return;
      const url = new URL(response.url());
      frameDocuments.push(
        `${Date.now() - openedAt} ${response.status()} ${url.pathname}`,
      );
    });
    const frameIsKept = async () =>
      !frame.isDetached() &&
      (await (await frame.frameElement()).evaluate(
        (node) =>
          (node as unknown as { morphKeptFrame?: true }).morphKeptFrame === true,
      ));

    const routeUpdates: Array<{ document: string; revision: number }> = [];
    await page.exposeFunction("recordFixedPageUpdate", (document: string, revision: number) => {
      routeUpdates.push({ document, revision });
    });
    await element.evaluate((iframe) => {
      window.addEventListener("message", (event) => {
        if (
          !(iframe instanceof HTMLIFrameElement) ||
          event.source !== iframe.contentWindow ||
          event.data?.type !== "morph:storefront-preview-theme-files-applied" ||
          event.data?.fixedPageApplied !== true
        ) return;
        void (window as unknown as {
          recordFixedPageUpdate: (document: string, revision: number) => Promise<void>;
        }).recordFixedPageUpdate(event.data.previewDocument, event.data.styleRevision);
      });
    });

    const slug = `route-delta-${randomUUID().slice(0, 8)}`;
    const routePath = `/${slug}`;
    const marker = `src/routes/${slug}.tsx`;
    const ownPage = `main[data-morph-source-file="${marker}"]`;

    // ---- add ----
    await page.getByRole("button", { name: "Add page", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Path").fill(routePath);
    const addedAt = Date.now();
    await dialog.getByRole("button", { name: "Add page", exact: true }).click();
    const addCreates = await answeredCreatesSince(addedAt);
    const addWarmApplied = addCreates[0]?.previewSyncStatus === "applied";
    if (!addWarmApplied) {
      await answeredStartsSince(addedAt);
    }
    const afterAdd = await served(frame, routePath, marker);
    const frameShowsPage = await expect(frame.locator(ownPage))
      .toBeAttached({ timeout: 120_000 })
      .then(() => true)
      .catch(() => false);
    const keptAfterAdd = await frameIsKept().catch(() => false);
    const frameAfterAdd = {
      path: new URL(frame.url()).pathname,
      editor: new URL(page.url()).search,
    };
    const documentsAfterAdd = frameDocuments.length;

    // ---- delete, while the frame shows the page ----
    await previewIsReady("before the page is deleted");
    expect
      .soft(
        bridgeTimeline.splice(0),
        "the added route uses the hydrated bridge",
      )
      .toEqual([]);
    await expect.poll(() => routeUpdates.length).toBe(1);
    const addStarts = startsSince(addedAt);
    const phasesBeforeDelete = phases.length;
    // The action sits under the page row's own button; invoke it itself.
    await page
      .getByRole("button", { name: `Delete page ${routePath}`, exact: true })
      .first()
      .evaluate((button) => (button as HTMLButtonElement).click());
    const confirmation = page.getByRole("alertdialog");
    await expect(confirmation).toBeVisible();
    const deletedAt = Date.now();
    await confirmation
      .getByRole("button", { name: "Delete page", exact: true })
      .click();
    const deleteStarts = await answeredStartsSince(deletedAt);
    const frameShowsHome = await expect(frame.locator(HERO))
      .toBeVisible({ timeout: 120_000 })
      .then(() => true)
      .catch(() => false);
    await expect
      .poll(() => routeUpdates.length, { message: "the kept home document applied the deletion" })
      .toBe(2);
    expect(routeUpdates[1]?.document).toBe(routeUpdates[0]?.document);
    expect(routeUpdates[1]?.revision).toBeGreaterThan(routeUpdates[0]?.revision ?? -1);
    expect
      .soft(
        bridgeTimeline,
        "the home page uses its existing bridge",
      )
      .toEqual([]);
    const afterDelete = await served(frame, routePath, marker);
    const keptAfterDelete = await frameIsKept().catch(() => false);

    // ---- add 2 → delete 2 (deferred Vite prune from delete 1 must not trigger a reload) ----
    const slug2 = `route-delta-${randomUUID().slice(0, 8)}`;
    const routePath2 = `/${slug2}`;
    const marker2 = `src/routes/${slug2}.tsx`;
    const ownPage2 = `main[data-morph-source-file="${marker2}"]`;

    await page.getByRole("button", { name: "Add page", exact: true }).click();
    const dialog2 = page.getByRole("dialog");
    await dialog2.getByLabel("Path").fill(routePath2);
    const addedAt2 = Date.now();
    await dialog2.getByRole("button", { name: "Add page", exact: true }).click();
    const addCreates2 = await answeredCreatesSince(addedAt2);
    const addWarmApplied2 = addCreates2[0]?.previewSyncStatus === "applied";
    if (!addWarmApplied2) {
      await answeredStartsSince(addedAt2);
    }
    const afterAdd2 = await served(frame, routePath2, marker2);
    const frameShowsPage2 = await expect(frame.locator(ownPage2))
      .toBeAttached({ timeout: 120_000 })
      .then(() => true)
      .catch(() => false);
    const keptAfterAdd2 = await frameIsKept().catch(() => false);
    const documentsAfterAdd2 = frameDocuments.length;

    await previewIsReady("before the second page is deleted");
    await expect.poll(() => routeUpdates.length).toBe(3);
    const addStarts2 = startsSince(addedAt2);
    expect(routeUpdates[2]?.document).toBe(routeUpdates[0]?.document);
    expect(routeUpdates[2]?.revision).toBeGreaterThan(routeUpdates[1]?.revision ?? -1);

    await page
      .getByRole("button", { name: `Delete page ${routePath2}`, exact: true })
      .first()
      .evaluate((button) => (button as HTMLButtonElement).click());
    const confirmation2 = page.getByRole("alertdialog");
    await expect(confirmation2).toBeVisible();
    const deletedAt2 = Date.now();
    await confirmation2
      .getByRole("button", { name: "Delete page", exact: true })
      .click();
    const deleteStarts2 = await answeredStartsSince(deletedAt2);
    const frameShowsHome2 = await expect(frame.locator(HERO))
      .toBeVisible({ timeout: 120_000 })
      .then(() => true)
      .catch(() => false);
    await expect
      .poll(() => routeUpdates.length, { message: "the kept home document applied the second deletion" })
      .toBe(4);
    expect(routeUpdates[3]?.document).toBe(routeUpdates[0]?.document);
    expect(routeUpdates[3]?.revision).toBeGreaterThan(routeUpdates[2]?.revision ?? -1);
    const afterDelete2 = await served(frame, routePath2, marker2);
    const keptAfterDelete2 = await frameIsKept().catch(() => false);

    test.info().annotations.push({
      type: "observed",
      description: JSON.stringify({
        addCreates,
        addStarts,
        afterAdd,
        frameShowsPage,
        keptAfterAdd,
        frameAfterAdd,
        frameDocuments,
        navigationOrigins,
        phases: [
          ...phases.slice(0, phasesBeforeDelete),
          "(delete)",
          ...phases.slice(phasesBeforeDelete),
        ],
        deleteStarts,
        afterDelete,
        frameShowsHome,
        keptAfterDelete,
        addCreates2,
        addStarts2,
        afterAdd2,
        frameShowsPage2,
        keptAfterAdd2,
        deleteStarts2,
        afterDelete2,
        frameShowsHome2,
        keptAfterDelete2,
        routeUpdates,
      }),
    });

    expect.soft(addCreates, "add calls createStorefrontThemePage once").toHaveLength(1);
    expect
      .soft(addCreates[0]?.success, "createStorefrontThemePage succeeded on first add")
      .toBe(true);
    if (process.env.MORPH_E2E_TRANSPORT === "cloudflare-sandbox") {
      expect
        .soft(
          addCreates[0]?.previewSyncStatus,
          "container warm add applied route delta server-side",
        )
        .toBe("applied");
      expect
        .soft(addStarts, "warm page add skips follow-up startThemePreviewServer")
        .toEqual([]);
    } else if (addWarmApplied) {
      expect
        .soft(addStarts, "warm page add skips follow-up startThemePreviewServer")
        .toEqual([]);
    } else {
      expect
        .soft(addStarts, "the start after the add kept the dev server")
        .toEqual(addStarts.map(() => ({ success: true, reusedProcess: true })));
    }
    expect.soft(afterAdd, "the server renders the added page").toEqual({
      status: 200,
      hasMarker: true,
    });
    expect.soft(frameShowsPage, "the frame shows the added page").toBe(true);
    expect
      .soft(documentsAfterAdd, "the frame kept its document for the added route")
      .toBe(0);
    expect.soft(keptAfterAdd, "the add kept the editor's frame").toBe(true);
    expect
      .soft(deleteStarts, "the start after the delete kept the dev server")
      .toEqual(deleteStarts.map(() => ({ success: true, reusedProcess: true })));
    expect
      .soft(afterDelete.hasMarker, "the server no longer renders the deleted page")
      .toBe(false);
    expect.soft(afterDelete.status, "the deleted path answers").toBeGreaterThan(0);
    expect
      .soft(afterDelete.status, "the deleted path is not a server error")
      .toBeLessThan(500);
    expect.soft(frameShowsHome, "the frame is back on the home page").toBe(true);
    expect.soft(keptAfterDelete, "the delete kept the editor's frame").toBe(true);
    expect
      .soft(frameDocuments.length - documentsAfterAdd, "the delete kept its document")
      .toBe(0);
    expect.soft(addCreates2, "second add calls createStorefrontThemePage once").toHaveLength(1);
    expect
      .soft(addCreates2[0]?.success, "createStorefrontThemePage succeeded on second add")
      .toBe(true);
    if (process.env.MORPH_E2E_TRANSPORT === "cloudflare-sandbox") {
      expect
        .soft(
          addCreates2[0]?.previewSyncStatus,
          "container second warm add applied route delta server-side",
        )
        .toBe("applied");
      expect
        .soft(addStarts2, "second warm page add skips follow-up startThemePreviewServer")
        .toEqual([]);
    } else if (addWarmApplied2) {
      expect
        .soft(addStarts2, "second warm page add skips follow-up startThemePreviewServer")
        .toEqual([]);
    } else {
      expect
        .soft(addStarts2, "the start after the second add kept the dev server")
        .toEqual(addStarts2.map(() => ({ success: true, reusedProcess: true })));
    }
    expect.soft(afterAdd2, "the server renders the second added page").toEqual({
      status: 200,
      hasMarker: true,
    });
    expect.soft(frameShowsPage2, "the frame shows the second added page").toBe(true);
    expect
      .soft(documentsAfterAdd2, "the frame kept its document for the second added route")
      .toBe(0);
    expect.soft(keptAfterAdd2, "the second add kept the editor's frame").toBe(true);
    expect
      .soft(deleteStarts2, "the start after the second delete kept the dev server")
      .toEqual(deleteStarts2.map(() => ({ success: true, reusedProcess: true })));
    expect
      .soft(afterDelete2.hasMarker, "the server no longer renders the second deleted page")
      .toBe(false);
    expect.soft(afterDelete2.status, "the second deleted path answers").toBeGreaterThan(0);
    expect
      .soft(afterDelete2.status, "the second deleted path is not a server error")
      .toBeLessThan(500);
    expect.soft(frameShowsHome2, "the frame is back on the home page after second delete").toBe(true);
    expect.soft(keptAfterDelete2, "the second delete kept the editor's frame").toBe(true);
    expect
      .soft(frameDocuments.length, "the second delete kept its document")
      .toBe(0);
    expect.soft(navigationOrigins, "no new document was requested")
      .toHaveLength(0);

    const scope = themeScopeFromEditorPath(EDITOR_PATH!);
    const edited = `After route changes ${randomUUID().slice(0, 8)}`;
    await expect(page.getByRole("button", { name: "hero", exact: true }))
      .toBeEnabled({ timeout: 15_000 });
    await editHero(page, edited);
    await savedField(page, scope, edited);
    await expect(frame.getByText(edited).first()).toBeVisible();
  });
});
