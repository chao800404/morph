// Part of the visual-editor-shell-route-document-writes tests; the fixture, mocks
// and hooks are in visual-editor-shell-route-document-writes.harness.tsx (imported first).
import {
  ROUTE_PATH,
  ROUTE_DOC_ID,
  ORPHAN_DOC_ID,
  ensureRouteTemplate,
  publishTemplate,
  prepareInitialDraft,
  createPreviewBuild,
  createThemeRevision,
  checkPublishScope,
  checkPublishMedia,
  server,
  host,
  calls,
  pause,
  firstWriteLanded,
  storedHeading,
  withReadableRoutes,
  readTheme,
} from "./visual-editor-shell-route-document-writes.harness";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

/**
 * PR #495 round 4: one rule for the document a page may use
 * (`editorPageDocument`), on the mounted editor. A page whose document is
 * only borrowed (Home of a Theme with no `index` document), or a page the
 * Theme no longer has, publishes nothing and builds the source alone: no
 * other page's document is ensured, prepared, sealed or published for it,
 * and its publish state and confirmation are not read from that document.
 */
const GONE = "/gone-page";

const publishButton = () =>
  screen.getByRole("button", { name: "Publish" }) as HTMLButtonElement;
const buildButton = () =>
  screen.getByRole("button", { name: "Build the theme" }) as HTMLButtonElement;
const publishState = () =>
  document
    .querySelector("[data-editor-save-status]")
    ?.getAttribute("data-publish-state");
const banner = () => document.querySelector("[data-editor-page-not-found]");

/** Moves the editor's address, as a link or the page picker would. */
async function go(next: Parameters<NonNullable<typeof host.go>>[0]) {
  act(() => host.go!({ section: undefined, templateId: undefined, ...next }));
  await pause(300);
}
const goHome = () => go({ routePath: undefined, template: "index" });

/** The builds asked for, as the server was sent them. */
const builds = () =>
  createPreviewBuild.mock.calls.map(
    (call) => (call[0] as { data: Record<string, unknown> }).data,
  );

/** Publish cannot be opened from here, and trying writes and asks nothing. */
async function expectPublishUnavailable(reason: string) {
  const before = calls();
  const scopeAsked = checkPublishScope.mock.calls.length;
  const mediaAsked = checkPublishMedia.mock.calls.length;
  expect(publishButton().disabled).toBe(true);
  expect(publishButton().getAttribute("data-publish-unavailable")).toBe("true");
  expect(publishButton().title).toBe(`Cannot publish: ${reason}`);
  fireEvent.click(publishButton());
  await pause(300);
  expect(document.querySelector("[data-publish-confirm]")).toBeNull();
  expect(calls()).toEqual(before);
  expect(publishTemplate).not.toHaveBeenCalled();
  expect(prepareInitialDraft).not.toHaveBeenCalled();
  expect(checkPublishScope.mock.calls.length).toBe(scopeAsked);
  expect(checkPublishMedia.mock.calls.length).toBe(mediaAsked);
}

/** A build from the toolbar is of the source alone: no content is sealed. */
async function expectSourceOnlyBuild() {
  const before = calls();
  fireEvent.click(buildButton());
  await waitFor(() => expect(createPreviewBuild).toHaveBeenCalledTimes(1));
  await pause(300);
  expect(createThemeRevision).toHaveBeenCalledTimes(1);
  expect(builds()[0]).toMatchObject({
    storefrontId: "storefront-1",
    themeId: "theme-1",
    sourceRevisionId: "source-revision-1",
  });
  expect(builds()[0]!.publicationDraft).toBeUndefined();
  // Nothing ensured, prepared, written or published on the way.
  expect(calls()).toEqual({ ...before, build: 1 });
  expect(prepareInitialDraft).not.toHaveBeenCalled();
  expect(ensureRouteTemplate.mock.calls.length).toBe(before.ensure);
}

const NO_CONTENT =
  "this page has no content of its own yet. Edit a section on it first.";
const NOT_A_PAGE = `${GONE} is not a page of this Theme. Go back to Home, or restore the page in Code mode.`;

describe("Home that has no document of its own", () => {
  /** The route document exists and is adopted; Home has none. */
  async function homeBorrowing(kind: "route-document" | "product-document") {
    await firstWriteLanded();
    server.noHome = true;
    server.product = kind === "product-document";
    readTheme();
    await goHome();
    expect(host.search?.routePath).toBeUndefined();
  }

  for (const kind of ["route-document", "product-document"] as const) {
    describe(`borrowing a ${kind.replace("-", " ")}`, () => {
      it("carries no id of the borrowed document in its address", async () => {
        await homeBorrowing(kind);
        expect(host.search?.templateId).toBeUndefined();
        expect(host.search?.template).toBe("index");
      });

      it("cannot be published from: nothing is asked, prepared or written", async () => {
        await homeBorrowing(kind);
        const heading = storedHeading();
        const generation = server.route!.generation;
        await expectPublishUnavailable(NO_CONTENT);
        // The borrowed page's draft is as it was.
        expect(storedHeading()).toBe(heading);
        expect(server.route!.generation).toBe(generation);
      });

      it("builds the source alone: the borrowed document is not prepared or sealed", async () => {
        await homeBorrowing(kind);
        await expectSourceOnlyBuild();
      });
    });
  }

  it("does not read its publish state from the borrowed page's unpublished draft", async () => {
    await firstWriteLanded();
    // Published source; the only unpublished thing is /about-us's draft.
    withReadableRoutes({ published: true });
    server.noHome = true;
    server.routeDraftRevisionId = "route-draft-1";
    readTheme();
    await pause(300);
    // On its own page, the draft is this page's unpublished change.
    expect(host.search?.routePath).toBe(ROUTE_PATH);
    expect(publishState()).toBe("unpublished");
    expect(publishButton().disabled).toBe(false);

    await goHome();
    expect(publishState()).toBe("published");
    expect(publishButton().disabled).toBe(true);
  });
});

describe("a page the Theme no longer has", () => {
  async function onGonePage(options: { orphan: boolean }) {
    await firstWriteLanded();
    withReadableRoutes();
    if (options.orphan) {
      server.orphanRoutePath = GONE;
      readTheme();
    }
    await go({ routePath: GONE });
    await waitFor(() => expect(banner()).toBeTruthy());
  }

  for (const orphan of [false, true]) {
    const named = orphan ? "with its Document kept" : "with no Document";

    it(`${named}: builds the source alone, and neither fails nor creates or seals a Document`, async () => {
      await onGonePage({ orphan });
      if (orphan) {
        // The address names the kept Document, as an id-only link would.
        expect(host.search?.templateId).toBe(ORPHAN_DOC_ID);
      }
      await expectSourceOnlyBuild();
    });

    it(`${named}: cannot be published from`, async () => {
      await onGonePage({ orphan });
      await expectPublishUnavailable(NOT_A_PAGE);
    });
  }

  it("with its Document kept: does not read its publish state from that Document's draft", async () => {
    await firstWriteLanded();
    withReadableRoutes({ published: true });
    server.orphanRoutePath = GONE;
    readTheme();
    await go({ routePath: GONE });
    await waitFor(() => expect(banner()).toBeTruthy());
    expect(publishState()).toBe("published");
    expect(publishButton().disabled).toBe(true);
  });

  it("control: a page the Theme has, with a document still to be created, builds with its own document", async () => {
    await firstWriteLanded();
    withReadableRoutes();
    await go({ routePath: ROUTE_PATH });
    expect(banner()).toBeNull();
    expect(publishButton().getAttribute("data-publish-unavailable")).toBeNull();
    prepareInitialDraft.mockImplementation(async () => ({
      success: true,
      message: "ok",
      data: { draftRevisionId: "prepared-1", draftGeneration: 3 },
    }));
    fireEvent.click(buildButton());
    await waitFor(() => expect(createPreviewBuild).toHaveBeenCalledTimes(1));
    expect(builds()[0]!.publicationDraft).toMatchObject({
      templateId: ROUTE_DOC_ID,
      expectedDraftRevisionId: "prepared-1",
    });
  });
});
