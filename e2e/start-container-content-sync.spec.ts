import { openPagesPanel } from "./helpers/panel-rail";
import { randomUUID } from "node:crypto";

import { expect, test, type Frame, type Page } from "@playwright/test";

import { THEME_PREVIEW_BRIDGE_READY_EVENT } from "../src/lib/storefront/compiler/theme-preview-diagnostic-script";
import { decodeServerFnResult, isServerFunctionCall } from "./helpers";
import { editHero, openEditor, savedField, serverFn } from "./native-acceptance";
import {
  removeThemeFiles,
  themeScopeFromEditorPath,
  writeThemeFiles,
} from "./native-compat";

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
 * or deleted reaches the running preview's server without a new one. The
 * third holds it for pages whose HTML never carries their own marker
 * (`ssr: false`, `ssr: "data-only"`): the start judges those on the running
 * router's signed answer, not on the page's HTML.
 *
 * The fourth is the add's early answer: the page is listed once it is
 * committed, before its preview sync answers, and an editor reloaded in that
 * window recovers the preview only.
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
          if (!url.startsWith("http")) return false;
          // The editor signs in through a hidden frame first, which goes away.
          const { origin, pathname } = new URL(url);
          return (
            origin !== editorOrigin &&
            !pathname.startsWith("/__morph/preview-auth/")
          );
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

const PREVIEW_SERVER =
  "/src/server/storefront/storefront-theme-preview-server.serverFn.ts";

/**
 * A route file whose component renders only in the browser: its server HTML
 * holds no element of its own. `option` is the route's `ssr` option.
 */
function clientRenderedRoute(slug: string, option: string) {
  return `import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/${slug}")({
  ${option}
  loader: () => ({ slug: ${JSON.stringify(slug)} }),
  component: RouteDeltaPage,
});

function RouteDeltaPage() {
  const data = Route.useLoaderData();
  return <main data-route-delta-page={data.slug}>route delta {data.slug}</main>;
}
`;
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
    const syncs: CreateSeen[] = [];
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
      if (isServerFunctionCall(request.url(), "syncAddedPagePreview")) {
        // The add's preview sync, asked for once the add has answered.
        const entry: CreateSeen = { at: Date.now(), body: null };
        syncs.push(entry);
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
      // An add that says its preview is synced apart (`previewOpId`) is
      // followed by that sync; its outcome is in the sync's own answer.
      const syncedApart = creates
        .filter((create) => create.at >= since)
        .some(
          (create) =>
            typeof (create.body as { data?: { previewOpId?: unknown } } | null)
              ?.data?.previewOpId === "string",
        );
      if (syncedApart) {
        await expect
          .poll(
            () => {
              const asked = syncs.filter((sync) => sync.at >= since);
              return asked.length > 0 && asked.every((sync) => sync.body !== null);
            },
            { timeout: 180_000, message: "syncAddedPagePreview answered" },
          )
          .toBe(true);
      }
      const syncStatus =
        (
          syncs.filter((sync) => sync.at >= since).at(-1)?.body as {
            data?: { previewSync?: { status?: string } };
          } | null
        )?.data?.previewSync?.status ?? null;
      return creates
        .filter((create) => create.at >= since)
        .map((create) => {
          const body = create.body as {
            success?: boolean;
            data?: { previewSync?: { status?: string } };
          } | null;
          return {
            success: body?.success === true,
            previewSyncStatus: body?.data?.previewSync?.status ?? syncStatus,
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
    await openPagesPanel(page);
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
    // A real pointer click on the shown (active) page's own action: the
    // active row must not cover it.
    await page
      .getByRole("button", { name: `Delete page ${routePath}`, exact: true })
      .first()
      .click({ timeout: 10_000 });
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

    await openPagesPanel(page);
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
      .click({ timeout: 10_000 });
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
    const sections = page.getByRole("button", { name: "Sections", exact: true });
    if ((await sections.getAttribute("aria-pressed")) !== "true") await sections.click();
    await expect(page.getByRole("button", { name: "hero", exact: true }))
      .toBeEnabled({ timeout: 15_000 });
    await editHero(page, edited);
    await savedField(page, scope, edited);
    await expect(frame.getByText(edited).first()).toBeVisible();
  });

  /**
   * The same add and delete for pages whose HTML never carries their marker.
   * Before the start asked the running router, adding one waited out the
   * whole 10 s check and then replaced Vite. Each file is written the way
   * Code mode saves it, then the start the editor would ask for is asked for
   * directly, so its answer is this case's own: a reused process
   * (`timings.reusedProcess`, false whenever Vite was replaced, the failed
   * check included) and the route delta the check verified
   * (`verifiedFixedPage`, present only when the check passed, which it does
   * only on the router's signed answer). The routeGate observation itself
   * (`evidence`, `waitedMs`, `vite.action`) is logged on the server's
   * `[preview-observe] start` line and not sent to the browser; what the
   * browser sees is recorded as timings.
   */
  test("a page with ssr: false or data-only, added then deleted, is served by the same dev server", async ({
    page,
  }) => {
    // The editor owns the frame's route: on every document the frame loads it
    // sends its own page back (set-route on the frame's ready), so a page this
    // test loads by URL is on screen only until then, often for less than one
    // Playwright retry. Record, in the frame's own document, the first
    // route-delta page that renders visibly; the editor's client
    // navigation keeps the document, so the record outlives the page.
    await page.context().addInitScript((readyEvent) => {
      if (!/^pv-/.test(location.hostname)) return;
      // Record the document that announced readiness, even if the editor
      // immediately routes it home before Playwright can observe the 404.
      window.addEventListener(readyEvent, () => {
        Object.assign(window, { __routeDeltaReadyPath: location.pathname });
      }, { once: true });
      const target = window as unknown as { __routeDeltaSeen?: { slug: string | null } };
      const record = () => {
        if (target.__routeDeltaSeen) return true;
        const element = document.querySelector("main[data-route-delta-page]");
        const box = element?.getBoundingClientRect();
        if (!element || !box || box.width === 0 || box.height === 0) return false;
        // What toBeVisible counts as visible: a box and no visibility: hidden.
        if (!element.checkVisibility({ visibilityProperty: true })) return false;
        target.__routeDeltaSeen = { slug: element.getAttribute("data-route-delta-page") };
        return true;
      };
      const observer = new MutationObserver(() => {
        if (record()) observer.disconnect();
      });
      observer.observe(document, { childList: true, subtree: true });
      // A box can appear without a DOM change (a stylesheet arriving).
      const timer = setInterval(() => {
        if (record()) clearInterval(timer);
      }, 50);
    }, THEME_PREVIEW_BRIDGE_READY_EVENT);
    /** The route-delta page this frame document has rendered, if any. */
    const routeDeltaSeen = (frame: Frame) =>
      frame
        .evaluate(
          () =>
            (window as unknown as { __routeDeltaSeen?: { slug: string | null } })
              .__routeDeltaSeen?.slug ?? null,
        )
        .catch(() => null);
    const scope = themeScopeFromEditorPath(EDITOR_PATH!);
    type StartSeen = { at: number; body: unknown };
    const starts: StartSeen[] = [];
    page.on("request", (request) => {
      if (!isServerFunctionCall(request.url(), "startThemePreviewServer")) return;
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
    });
    type StartAnswer = {
      success?: boolean;
      message?: string;
      error?: string;
      data?: {
        attemptId?: string;
        readyMs?: number;
        timings?: { reusedProcess?: boolean; totalMs?: number; workspaceMs?: number };
        verifiedFixedPage?: { routePath?: string; added?: boolean };
      };
    } | null;
    const summary = (answer: StartAnswer) => ({
      success: answer?.success === true,
      reusedProcess: answer?.data?.timings?.reusedProcess ?? null,
      verifiedFixedPage: answer?.data?.verifiedFixedPage
        ? {
            routePath: answer.data.verifiedFixedPage.routePath ?? null,
            added: answer.data.verifiedFixedPage.added ?? null,
          }
        : null,
      totalMs: answer?.data?.timings?.totalMs ?? null,
      workspaceMs: answer?.data?.timings?.workspaceMs ?? null,
      readyMs: answer?.data?.readyMs ?? null,
      error: answer?.success === true ? null : (answer?.error ?? answer?.message ?? null),
    });
    /** Every start asked for since `since`, ours and the editor's, once answered. */
    const answeredStartsSince = async (since: number) => {
      await expect
        .poll(
          () => {
            const asked = starts.filter((start) => start.at >= since);
            return asked.every((start) => start.body !== null);
          },
          { timeout: 180_000, message: "every start since the change answered" },
        )
        .toBe(true);
      return starts
        .filter((start) => start.at >= since)
        .map((start) => summary(start.body as StartAnswer));
    };
    /** Asks for the start the editor would, and times its answer. */
    const startNow = async () => {
      const askedAt = Date.now();
      const answer = (await serverFn(
        page,
        PREVIEW_SERVER,
        "startThemePreviewServer",
        scope,
      )) as StartAnswer;
      return { ...summary(answer), wallMs: Date.now() - askedAt };
    };
    /** Loads `path` as the frame's document; whether `selector` showed, and when. */
    const loadInFrame = async (frame: Frame, url: string, selector: string) => {
      const loadStartedAt = Date.now();
      const response = await frame
        .goto(url, { waitUntil: "commit", timeout: 60_000 })
        .catch(() => null);
      const shown = await expect(frame.locator(selector).first())
        .toBeVisible({ timeout: 60_000 })
        .then(() => true)
        .catch(() => false);
      return {
        status: response?.status() ?? 0,
        shown,
        shownMs: shown ? Date.now() - loadStartedAt : null,
      };
    };
    /**
     * Loads route-delta page `slug` as the frame's document; whether it
     * rendered, and when. The page renders in the browser, so the editor can
     * send the document home between the page's module arriving and its first
     * render (CI run 51476623984: 0.4 s). That load says nothing about the
     * page, so it is loaded again, three times at most and each time only once
     * the editor has the frame; a page that does not render fails all three.
     */
    const routeDeltaShownInFrame = async (frame: Frame, url: string, slug: string) => {
      const loadStartedAt = Date.now();
      let status = 0;
      for (let load = 1; ; load += 1) {
        const since = connected;
        const response = await frame
          .goto(url, { waitUntil: "commit", timeout: 60_000 })
          .catch(() => null);
        status = response?.status() ?? 0;
        const shown = await expect
          .poll(() => routeDeltaSeen(frame), { timeout: 20_000 })
          .toBe(slug)
          .then(() => true)
          .catch(() => false);
        if (shown || load === 3 || frame.isDetached()) {
          return {
            status,
            shown,
            loads: load,
            shownMs: shown ? Date.now() - loadStartedAt : null,
          };
        }
        await reachesEditor(since, `load ${load} of ${slug}`);
      }
    };
    /** Loads `url` and, once Start's client has booted, whether route-delta page `slug` rendered. */
    const absentInFrame = async (frame: Frame, url: string, slug: string) => {
      const response = await frame
        .goto(url, { waitUntil: "commit", timeout: 60_000 })
        .catch(() => null);
      const booted = await expect
        .poll(
          () =>
            frame
              .evaluate(
                () =>
                  document.readyState === "complete" &&
                  Boolean((window as unknown as { __TSR_ROUTER__?: unknown }).__TSR_ROUTER__),
              )
              .catch(() => false),
          { timeout: 60_000, message: "Start's client router is running" },
        )
        .toBe(true)
        .then(() => true)
        .catch(() => false);
      // The page, were it still served, renders in the browser: give the
      // client the same time it had to show it after the add. Recorded in the
      // document, so a page the editor takes away between two retries counts.
      const appeared = await expect
        .poll(() => routeDeltaSeen(frame), { timeout: 10_000 })
        .toBe(slug)
        .then(() => true)
        .catch(() => false);
      return { status: response?.status() ?? 0, booted, appeared };
    };

    const phases: string[] = [];
    page.on("console", (message) => {
      const phase = /^\[preview-lifecycle\] (\S+)/.exec(message.text())?.[1];
      if (phase) phases.push(phase);
    });
    // Each navigation below loads a document with no channel, which loads
    // itself once more to get one. At most three of those may be left
    // unfinished in thirty seconds (preview-channel-bootstrap.ts); a fourth
    // stays without a channel and the editor reconnects. So the page is let
    // reach the editor before it is sent on, as an author would.
    let connected = 0;
    page.on("console", (message) => {
      if (message.text().startsWith("[preview-frame] ready accepted")) connected += 1;
    });
    const reachesEditor = (since: number, what: string) =>
      expect
        .poll(() => connected, { timeout: 60_000, message: `${what} reaches the editor` })
        .toBeGreaterThan(since);

    await openEditor(page);
    const frame = await previewDocument(page);
    await expect(frame.locator(HERO)).toBeVisible({ timeout: 90_000 });
    // Not while the editor's own start is still in flight: this case's start
    // would race it for the workspace.
    await expect
      .poll(() => phases.at(-1), {
        timeout: 120_000,
        message: "the editor's preview is ready before the page is added",
      })
      .toBe("ready");
    const homeUrl = frame.url();
    const before = await probe(frame);

    /**
     * Home, as the frame on screen now shows it. The editor may replace the
     * frame while this case holds it on a page (its automatic reconnect keeps
     * the dev server and mounts a new iframe that lands on home), so every
     * step looks the frame up when it acts. After such a recovery its own
     * landing is the evidence: it is checked as it is, not navigated over.
     */
    const homeNow = async (phasesSince: number) => {
      const recoveredSince = () => {
        const seen = phases.slice(phasesSince);
        return seen.includes("reconnecting");
      };
      const current = await previewDocument(page);
      if (!recoveredSince()) {
        const loaded = await loadInFrame(current, homeUrl, HERO);
        if (loaded.shown || (!current.isDetached() && !recoveredSince())) {
          return { ...loaded, frameReplaced: false, recoveredReady: null, onHome: null };
        }
      }
      const recoveredReady = await expect
        .poll(
          () => {
            const seen = phases.slice(phasesSince);
            return seen.lastIndexOf("ready") > seen.lastIndexOf("reconnecting");
          },
          { timeout: 120_000, message: "the editor's preview is ready again after its reconnect" },
        )
        .toBe(true)
        .then(() => true)
        .catch(() => false);
      const recovered = await previewDocument(page);
      const shown = await expect(recovered.locator(HERO).first())
        .toBeVisible({ timeout: 60_000 })
        .then(() => true)
        .catch(() => false);
      console.log(
        `[route-delta-csr] frame replaced by the editor's reconnect; ready=${recoveredReady} home=${shown}`,
      );
      return {
        status: null,
        shown,
        shownMs: null,
        frameReplaced: true,
        recoveredReady,
        onHome: new URL(recovered.url()).pathname === new URL(homeUrl).pathname,
      };
    };

    const cases = [
      { label: "ssr: false", option: "ssr: false," },
      { label: 'ssr: "data-only"', option: 'ssr: "data-only",' },
    ] as const;
    const observed: Record<string, unknown>[] = [];
    const leftover = new Set<string>();
    try {
      for (const routeCase of cases) {
        const slug = `route-delta-csr-${randomUUID().slice(0, 8)}`;
        const routePath = `/${slug}`;
        const file = `src/routes/${slug}.tsx`;
        const routeUrl = new URL(routePath, homeUrl).href;

        // ---- add ----
        const addedAt = Date.now();
        const addPhases = phases.length;
        const written = await writeThemeFiles(page, scope, [
          { path: file, content: clientRenderedRoute(slug, routeCase.option) },
        ]);
        leftover.add(file);
        expect(written.success, `${routeCase.label}: ${JSON.stringify(written)}`).toBe(true);
        const writeMs = Date.now() - addedAt;
        const addStart = await startNow();
        const addStarts = await answeredStartsSince(addedAt);
        const addServed = await renderedDocument(await previewDocument(page), routePath).catch(
          () => ({ status: 0, body: "" }),
        );
        const addShown = await routeDeltaShownInFrame(await previewDocument(page), routeUrl, slug);
        const addToShownMs = addShown.shown ? Date.now() - addedAt : null;
        const beforeHome = connected;
        const homeAfterAdd = await homeNow(addPhases);
        // A frame the editor replaced has already reached it (recoveredReady).
        if (!homeAfterAdd.frameReplaced) {
          await reachesEditor(beforeHome, `${routeCase.label}: home after the add`);
        }

        // ---- delete ----
        const deletedAt = Date.now();
        const deletePhases = phases.length;
        const removed = await removeThemeFiles(page, scope, [file]);
        expect(removed.success, `${routeCase.label}: ${JSON.stringify(removed)}`).toBe(true);
        leftover.delete(file);
        const deleteStart = await startNow();
        const deleteStarts = await answeredStartsSince(deletedAt);
        const deleteServed = await renderedDocument(await previewDocument(page), routePath).catch(
          () => ({ status: 0, body: "" }),
        );
        // Check recovery before homeNow can navigate or accept a new frame.
        const deletedFrame = await previewDocument(page);
        const beforeDeadLink = phases.length;
        const afterDelete = await absentInFrame(deletedFrame, routeUrl, slug);
        expect.soft(afterDelete.status, routeCase.label).toBe(404);
        expect.soft(phases.slice(beforeDeadLink), routeCase.label).not.toContain("reconnecting");
        expect.soft(deletedFrame.isDetached(), routeCase.label).toBe(false);
        const readyPath = await deletedFrame.evaluate(
          () => (window as Window & { __routeDeltaReadyPath?: string }).__routeDeltaReadyPath,
        ).catch(() => null);
        expect.soft(readyPath, routeCase.label).toBe(routePath);
        const deleteToCheckedMs = Date.now() - deletedAt;
        const homeAfterDelete = await homeNow(deletePhases);
        // Every start since the delete, an editor reconnect's included.
        const startsAfterDelete = await answeredStartsSince(deletedAt);

        const entry = {
          label: routeCase.label,
          routePath,
          writeMs,
          addStart,
          addStarts,
          addServedStatus: addServed.status,
          addShown,
          addToShownMs,
          homeAfterAdd,
          deleteStart,
          deleteStarts,
          deleteServedStatus: deleteServed.status,
          afterDelete,
          deleteToCheckedMs,
          homeAfterDelete,
          startsAfterDelete,
        };
        observed.push(entry);
        console.log(`[route-delta-csr] ${JSON.stringify(entry)}`);

        const where = routeCase.label;
        expect.soft(addStart.success, `${where}: the start after the add succeeded`).toBe(true);
        expect
          .soft(addStart.reusedProcess, `${where}: the add kept the running dev server`)
          .toBe(true);
        expect
          .soft(
            addStart.verifiedFixedPage,
            `${where}: the start verified the added route on the running router`,
          )
          .toEqual({ routePath, added: true });
        expect
          .soft(addStarts, `${where}: every start after the add kept the dev server`)
          .toEqual(addStarts.map((start) => ({ ...start, success: true, reusedProcess: true })));
        expect
          .soft(addServed.status, `${where}: the server answers the added path`)
          .toBe(200);
        expect.soft(addShown.shown, `${where}: the frame shows the added page`).toBe(true);
        expect.soft(homeAfterAdd.shown, `${where}: the frame is back home`).toBe(true);
        expect
          .soft(deleteStart.success, `${where}: the start after the delete succeeded`)
          .toBe(true);
        expect
          .soft(deleteStart.reusedProcess, `${where}: the delete kept the running dev server`)
          .toBe(true);
        expect
          .soft(
            deleteStart.verifiedFixedPage,
            `${where}: the start verified the deleted route on the running router`,
          )
          .toEqual({ routePath, added: false });
        expect
          .soft(deleteStarts, `${where}: every start after the delete kept the dev server`)
          .toEqual(
            deleteStarts.map((start) => ({ ...start, success: true, reusedProcess: true })),
          );
        expect
          .soft(deleteServed.status, `${where}: the deleted path answers`)
          .toBeGreaterThan(0);
        expect
          .soft(deleteServed.status, `${where}: the deleted path is not a server error`)
          .toBeLessThan(500);
        expect
          .soft(afterDelete.booted, `${where}: the deleted path's document booted`)
          .toBe(true);
        expect
          .soft(afterDelete.appeared, `${where}: the frame no longer shows the deleted page`)
          .toBe(false);
        expect.soft(homeAfterDelete.shown, `${where}: the frame is back home`).toBe(true);
        for (const [step, home] of [
          ["add", homeAfterAdd],
          ["delete", homeAfterDelete],
        ] as const) {
          if (!home.frameReplaced) continue;
          // The editor reconnected and mounted a new frame: allowed here, as
          // long as it is ready again on home and kept the dev server.
          expect
            .soft(home.recoveredReady, `${where}: after the ${step}, the editor is ready again`)
            .toBe(true);
          expect.soft(home.onHome, `${where}: after the ${step}, the new frame is on home`).toBe(true);
        }
        expect
          .soft(
            startsAfterDelete,
            `${where}: every start after the delete, a reconnect's included, kept the dev server`,
          )
          .toEqual(
            startsAfterDelete.map((start) => ({ ...start, success: true, reusedProcess: true })),
          );
      }
    } finally {
      // A case that stopped between its add and its delete leaves no route
      // file behind for the next run on this Theme.
      if (leftover.size > 0) {
        await removeThemeFiles(page, scope, [...leftover]).catch(() => undefined);
      }
      test.info().annotations.push({
        type: "observed",
        description: JSON.stringify({
          before,
          after: await probe(await previewDocument(page)).catch(() => null),
          cases: observed,
        }),
      });
    }
  });

  /**
   * Early "Added" (add-page-speed design, item 4): the add answers once the
   * page is committed, and its preview is asked for apart from it
   * (`syncAddedPagePreview`). Held here, so what the author has before the
   * preview answers can be seen, and so the editor can be reloaded in that
   * window: the page was committed, so the reload must list it once, send no
   * second create, and recover the preview only. Then a second add whose sync
   * is answered with the first add's body: an answer for another add must
   * not be taken as this one's.
   *
   * An add syncs its preview apart only under the full Start preview in a
   * container, which this file is limited to. Any other preview is
   * reconnected by the add, with no sync.
   */
  test("an added page is listed before its preview answers, and a reload recovers the preview only", async ({
    page,
  }) => {
    // The editor's own account of its preview: the first add waits for a
    // preview the editor calls ready, so it takes the warm path rather than
    // a reconnect of a frame still loading.
    const phases: string[] = [];
    page.on("console", (message) => {
      const phase = /^\[preview-lifecycle\] (\S+)/.exec(message.text())?.[1];
      if (phase) phases.push(phase);
    });
    await openEditor(page);
    await expect
      .poll(() => phases.at(-1), {
        timeout: 120_000,
        message: "the editor's preview is ready before the first page is added",
      })
      .toBe("ready");
    // The canvas, whichever frame element holds it after a reload.
    const canvas = () => page.frameLocator("iframe");

    const stamp = Date.now().toString(36);
    const first = `/e2e-early-a-${stamp}`;
    const second = `/e2e-early-b-${stamp}`;
    const ownPage = (routePath: string) =>
      `main[data-morph-source-file="src/routes/${routePath.slice(1)}.tsx"]`;
    // A page's row, by its delete action: the row's own button is named
    // with its preview status while one is shown.
    const deleteAction = (routePath: string) =>
      page.getByRole("button", {
        name: `Delete page ${routePath}`,
        exact: true,
      });
    const row = (routePath: string) =>
      page.locator("li").filter({ has: deleteAction(routePath) });
    const shield = page.locator("[data-page-add-preview-shield]");

    /** Deletes this test's pages; the container preview keeps its frame. */
    const removeTestPages = async () => {
      await openPagesPanel(page);
      const deleteButtons = page.getByRole("button", {
        name: /^Delete page \/e2e-early-/,
      });
      // A preview restart can briefly restore a deleted row. Snapshot the
      // targets once so a stale row cannot trigger a third delete.
      const labels = await deleteButtons.evaluateAll((buttons) =>
        buttons.map((button) => button.getAttribute("aria-label")),
      );
      for (const label of labels) {
        if (!label) throw new Error("Missing test page delete label");
        const button = page.getByRole("button", { name: label, exact: true });
        await button.click();
        const confirmation = page.getByRole("alertdialog");
        await expect(confirmation).toBeVisible();
        await confirmation
          .getByRole("button", { name: "Delete page", exact: true })
          .click();
        await expect(button).toHaveCount(0, { timeout: 60_000 });
        await expect(page.getByText("Loading React preview…")).toHaveCount(0, {
          timeout: 120_000,
        });
      }
      await expect(deleteButtons).toHaveCount(0, { timeout: 60_000 });
    };

    const addPage = async (routePath: string) => {
      await page.getByRole("button", { name: "Add page", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Path").fill(routePath);
      await dialog
        .getByRole("button", { name: "Add page", exact: true })
        .click();
    };

    /** Every create sent, by the page it names. */
    const createsFor = (routePath: string) =>
      creates.filter((body) => body.includes(routePath)).length;
    const creates: string[] = [];
    const syncsFor = (routePath: string) =>
      syncs.filter((body) => body.includes(routePath)).length;
    const syncs: string[] = [];
    page.on("request", (request) => {
      if (request.method() !== "POST") return;
      const body = request.postData() ?? "";
      if (isServerFunctionCall(request.url(), "createStorefrontThemePage")) {
        creates.push(body);
      } else if (isServerFunctionCall(request.url(), "syncAddedPagePreview")) {
        syncs.push(body);
      }
    });

    // The first add's sync reaches the server, and its answer is kept from
    // the editor: the window an author can reload in.
    type Answer = {
      status: number;
      headers: Record<string, string>;
      body: Buffer;
    };
    let firstAnswer: Answer | null = null;
    let firstAnswered!: () => void;
    const firstSyncAnswered = new Promise<void>(
      (resolve) => (firstAnswered = resolve),
    );
    let releaseFirst!: () => void;
    const firstReleased = new Promise<void>((resolve) => (releaseFirst = resolve));
    let replayed!: () => void;
    const secondSyncReplayed = new Promise<void>(
      (resolve) => (replayed = resolve),
    );
    let holdStarts = false;
    let releaseStarts!: () => void;
    const startsReleased = new Promise<void>(
      (resolve) => (releaseStarts = resolve),
    );
    await page.route("**/_serverFn/**", async (route) => {
      const request = route.request();
      const body = request.postData() ?? "";
      if (isServerFunctionCall(request.url(), "syncAddedPagePreview")) {
        if (body.includes(first)) {
          const response = await route.fetch();
          // The body is read decoded, so what described its encoding and
          // length no longer does.
          const headers = Object.fromEntries(
            Object.entries(response.headers()).filter(
              ([name]) =>
                !["content-encoding", "content-length", "transfer-encoding"].includes(
                  name.toLowerCase(),
                ),
            ),
          );
          firstAnswer = {
            status: response.status(),
            headers,
            body: await response.body(),
          };
          firstAnswered();
          await firstReleased;
          // The document that asked is gone by now; nothing takes this.
          return route.fulfill(firstAnswer).catch(() => undefined);
        }
        if (body.includes(second) && firstAnswer) {
          // The second add's sync never reaches the server: it is answered
          // with what the first add's sync said.
          holdStarts = true;
          await route.fulfill(firstAnswer);
          replayed();
          return;
        }
        return route.fallback();
      }
      if (
        holdStarts &&
        isServerFunctionCall(request.url(), "startThemePreviewServer")
      ) {
        await startsReleased;
      }
      return route.fallback();
    });

    // A cleanup failure must not replace the body's own failure in the
    // report; after a passing body it still fails the test.
    let bodyPassed = false;
    try {
      await removeTestPages();

      // ---- the page is listed while its preview sync is still out ----
      await addPage(first);
      await firstSyncAnswered;
      await expect(row(first)).toHaveCount(1, { timeout: 20_000 });
      await expect(row(first).getByText("Preparing preview")).toBeVisible();
      expect(createsFor(first)).toBe(1);

      // ---- reloaded before the sync's answer arrived ----
      await page.reload();
      releaseFirst();
      // The rail can render before hydration. Wait for the client to mount
      // the preview frame before clicking, without waiting for its content.
      await expect(page.locator("iframe")).toBeAttached({ timeout: 60_000 });
      await openPagesPanel(page);
      await expect(page.getByRole("list", { name: "Theme pages" })).toBeVisible();
      await expect(row(first)).toHaveCount(1, { timeout: 60_000 });
      // The preview reaches the page, by a start of its own.
      await expect(canvas().locator(ownPage(first))).toBeAttached({
        timeout: 180_000,
      });
      await expect
        .poll(() => new URL(page.url()).searchParams.get("routePath"), {
          timeout: 60_000,
        })
        .toBe(first);
      await expect(shield).toHaveCount(0, { timeout: 120_000 });
      await expect(row(first).getByText("Preparing preview")).toHaveCount(0);
      // Listed once, from one create; the reload sent neither a create nor
      // a sync for it.
      await expect(deleteAction(first)).toHaveCount(1);
      await expect(
        page.getByRole("button", { name: first, exact: true }),
      ).toHaveCount(1);
      expect(createsFor(first)).toBe(1);
      expect(syncsFor(first)).toBe(1);
      await expect(
        page.getByText(/Remote source changes detected/i),
      ).toHaveCount(0);

      // ---- a second add, its sync answered with the first add's answer ----
      await addPage(second);
      await secondSyncReplayed;
      await expect(row(second)).toHaveCount(1, { timeout: 20_000 });
      // Not taken as this add's: still owed, and no tree was announced on
      // its word. The editor stays where it was, the frame too.
      await expect(row(second).getByText("Preparing preview")).toBeVisible();
      await page.waitForTimeout(2_000);
      await expect(row(second).getByText("Preparing preview")).toBeVisible();
      expect(new URL(page.url()).searchParams.get("routePath")).toBe(first);
      await expect(canvas().locator(ownPage(second))).toHaveCount(0);

      // The right answer is the preview showing the page, after its own start.
      holdStarts = false;
      releaseStarts();
      await expect(canvas().locator(ownPage(second))).toBeAttached({
        timeout: 180_000,
      });
      await expect(shield).toHaveCount(0, { timeout: 120_000 });
      await expect(row(second).getByText("Preparing preview")).toHaveCount(0, {
        timeout: 60_000,
      });
      expect(createsFor(second)).toBe(1);
      expect(syncsFor(second)).toBe(1);
      bodyPassed = true;
    } finally {
      releaseFirst();
      holdStarts = false;
      releaseStarts();
      await page.unroute("**/_serverFn/**").catch(() => undefined);
      if (bodyPassed) await removeTestPages();
      else await removeTestPages().catch(() => undefined);
    }
  });
});
