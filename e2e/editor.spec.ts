import { expect, test, type Page } from "@playwright/test";

import {
  EDITOR_PATH,
  clickExposedElement,
  enableSelection,
  isServerFunctionCall,
  openEditor,
  openStylesTab,
  previewFrame,
} from "./helpers";
import { clientLaneTheme, laneStarterVersion } from "./helpers/client-lane-theme";
import { STOREFRONT_STARTER_TEMPLATE_VERSION } from "../src/lib/storefront/default-storefront-document";

test.skip(
  !EDITOR_PATH,
  "Set E2E_EDITOR_PATH to the editor route of a theme with content.",
);

/**
 * On the client lane, the lane's dedicated Starter 31 Theme; elsewhere the
 * shared Theme. Used by the tests that open a page, switch to it and save,
 * and that make a style edit and undo it, so that on the client lane they
 * exercise a real Starter 31 client Theme whatever the current Starter is.
 */
function clientLaneEditorPath(): string {
  return clientLaneTheme("editor")?.editorPath ?? EDITOR_PATH!;
}

test.describe("visual editor", () => {
  test("the Code file tree scrolls when its rows exceed the sidebar", async ({
    page,
  }) => {
    await openEditor(page);
    await page.getByRole("button", { name: "Code", exact: true }).click();

    const tree = page.getByRole("tree", { name: "Theme files" });
    const scrollArea = tree.locator(
      "xpath=ancestor::*[@data-slot='scroll-area']",
    );
    const viewport = scrollArea.locator("[data-slot='scroll-area-viewport']");

    await expect
      .poll(() =>
        viewport.evaluate(
          (element) => element.scrollHeight > element.clientHeight,
        ),
      )
      .toBe(true);
    await viewport.hover();
    await page.mouse.wheel(0, 700);
    await expect
      .poll(() => viewport.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);

    await page.mouse.wheel(0, 10_000);
    await expect
      .poll(() =>
        viewport.evaluate(
          (element) =>
            element.scrollTop + element.clientHeight >=
            element.scrollHeight - 1,
        ),
      )
      .toBe(true);
  });

  test("a page can be created, populated, and removed without a source conflict", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await openEditor(page, clientLaneEditorPath());
    const routePath = `/e2e-page-${Date.now().toString(36)}`;
    const routeButton = page.getByRole("button", {
      name: routePath,
      exact: true,
    });

    const removeTestPages = async () => {
      const deleteButtons = page.getByRole("button", {
        name: /^Delete page \/e2e-page-/,
      });
      while ((await deleteButtons.count()) > 0) {
        const button = deleteButtons.first();
        const label = await button.getAttribute("aria-label");
        const previousFrame = await page
          .locator("iframe")
          .first()
          .elementHandle();
        // Sidebar actions sit above the page row only while it is hovered, and
        // its larger preview button owns the same hit area. Invoke the action
        // element itself so cleanup exercises its handler without selecting
        // the page row instead.
        await button.evaluate((element) =>
          (element as HTMLButtonElement).click(),
        );
        const confirmation = page.getByRole("alertdialog");
        await expect(confirmation).toBeVisible();
        await confirmation
          .getByRole("button", { name: "Delete page", exact: true })
          .click();
        if (label) {
          await expect(
            page.getByRole("button", { name: label, exact: true }),
          ).toHaveCount(0, { timeout: 20_000 });
        }
        // Deletion rebuilds the route plan. Let that recovery finish before
        // deleting another disposable page or ending the browser session;
        // otherwise the request can be cancelled while the old file still
        // exists in the warm sandbox.
        if (previousFrame) {
          await expect
            .poll(() =>
              previousFrame.evaluate((element) => element.isConnected),
            )
            .toBe(false);
        }
        await expect(page.getByText("Loading React preview…")).toHaveCount(0, {
          timeout: 45_000,
        });
        await expect(
          previewFrame(page).locator("[data-storefront-section-id]").first(),
        ).toBeAttached({ timeout: 45_000 });
      }
    };

    try {
      // A killed run can close the browser before `finally` gets time to use
      // the UI. Clear any prior disposable route before making a new one.
      await removeTestPages();
      await page.getByRole("button", { name: "Add page", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Path").fill(routePath);
      await dialog
        .getByRole("button", { name: "Add page", exact: true })
        .click();

      await expect(routeButton).toBeVisible({ timeout: 20_000 });
      await expect(
        page.getByText(/Remote source changes detected/i),
      ).toHaveCount(0);
      // A newly-created route intentionally starts with an empty <main> and
      // therefore has no section markers until the author adds one. Wait for
      // that route shell rather than accepting a marker left by the old page.
      await expect(
        previewFrame(page).locator(
          `main[data-morph-source-file="src/routes/${routePath.slice(1)}.tsx"]`,
        ),
      ).toBeAttached({
        timeout: 45_000,
      });
      await expect(page.getByText("Loading React preview…")).toHaveCount(0, {
        timeout: 45_000,
      });
      const sectionsBeforeAdd = await previewFrame(page)
        .locator("[data-storefront-section-id]")
        .count();

      const addSection = page.getByRole("button", {
        name: "Add section",
        exact: true,
      });
      await expect(addSection).toBeEnabled({ timeout: 20_000 });
      await addSection.click();
      const option = page.getByRole("menuitem").first();
      const sectionType = (await option.innerText()).trim();
      expect(sectionType).not.toBe("");
      await option.click();

      await expect
        .poll(() => new URL(page.url()).searchParams.get("section"), {
          timeout: 20_000,
        })
        .toBe(sectionType);
      await expect
        .poll(
          () =>
            previewFrame(page).locator("[data-storefront-section-id]").count(),
          { timeout: 45_000 },
        )
        .toBeGreaterThan(sectionsBeforeAdd);

      await removeTestPages();
      await expect
        .poll(() => new URL(page.url()).searchParams.get("routePath") ?? "/", {
          timeout: 20_000,
        })
        .toBe("/");
      await expect(
        previewFrame(page).locator("[data-storefront-section-id]").first(),
      ).toBeAttached({ timeout: 45_000 });
      await expect(
        page.getByText(/Remote source changes detected/i),
      ).toHaveCount(0);
    } finally {
      // The suite runs against a real Theme. A failed assertion must not leave
      // its disposable route in the author's Pages list.
      await removeTestPages().catch(() => undefined);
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
   * Only where an add syncs its preview apart: the full Start preview in a
   * container. Any other preview is reconnected by the add, with no sync.
   */
  test("an added page is listed before its preview answers, and a reload recovers the preview only", async ({
    page,
  }) => {
    test.skip(
      process.env.MORPH_E2E_PREVIEW_RUNTIME !== "start" ||
        process.env.MORPH_E2E_TRANSPORT !== "cloudflare-sandbox",
      "An add syncs its preview apart only under the full Start preview in a container.",
    );
    test.setTimeout(420_000);
    await openEditor(page);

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
      const deleteButtons = page.getByRole("button", {
        name: /^Delete page \/e2e-early-/,
      });
      while ((await deleteButtons.count()) > 0) {
        const button = deleteButtons.first();
        const label = await button.getAttribute("aria-label");
        await button.evaluate((element) =>
          (element as HTMLButtonElement).click(),
        );
        const confirmation = page.getByRole("alertdialog");
        await expect(confirmation).toBeVisible();
        await confirmation
          .getByRole("button", { name: "Delete page", exact: true })
          .click();
        if (label) {
          await expect(
            page.getByRole("button", { name: label, exact: true }),
          ).toHaveCount(0, { timeout: 60_000 });
        }
        await expect(page.getByText("Loading React preview…")).toHaveCount(0, {
          timeout: 120_000,
        });
      }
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
      await expect(row(first)).toHaveCount(1, { timeout: 60_000 });
      // The preview reaches the page, by a start of its own.
      await expect(previewFrame(page).locator(ownPage(first))).toBeAttached({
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
      await expect(previewFrame(page).locator(ownPage(second))).toHaveCount(0);

      // The right answer is the preview showing the page, after its own start.
      holdStarts = false;
      releaseStarts();
      await expect(previewFrame(page).locator(ownPage(second))).toBeAttached({
        timeout: 180_000,
      });
      await expect(shield).toHaveCount(0, { timeout: 120_000 });
      await expect(row(second).getByText("Preparing preview")).toHaveCount(0, {
        timeout: 60_000,
      });
      expect(createsFor(second)).toBe(1);
      expect(syncsFor(second)).toBe(1);
    } finally {
      releaseFirst();
      holdStarts = false;
      releaseStarts();
      await page.unroute("**/_serverFn/**").catch(() => undefined);
      await removeTestPages().catch(() => undefined);
    }
  });

  test("selecting a plain container on the canvas selects its tree row", async ({
    page,
  }) => {
    await openEditor(page);
    await enableSelection(page);

    // Every marker excluded on purpose: an element carrying a field, a stable
    // node id or an element key is matched by one of the other branches, so it
    // would pass whether or not the source-position branch exists. Only an
    // element with nothing but its compile-time position tests that branch.
    const containers = previewFrame(page).locator(
      [
        "[data-storefront-section-id] [data-morph-loc]",
        ":not([data-storefront-field])",
        ":not([data-storefront-field-path])",
        ":not([data-morph-node])",
        ":not([data-morph-element])",
      ].join(""),
    );
    expect(
      await containers.count(),
      "the canvas rendered no plain containers",
    ).toBeGreaterThan(0);

    const clicked = await clickExposedElement(page, containers);
    expect(
      clicked,
      "no plain container was reachable in the canvas",
    ).not.toBeNull();

    await expect(
      page.locator('[data-editor-tree-node-selected="true"]'),
    ).toHaveCount(1, { timeout: 15_000 });
  });

  test("selecting a deep field expands the tree to its selected row", async ({
    page,
  }) => {
    await openEditor(page);
    await enableSelection(page);

    // `image`, not `imageSrc`. The starter groups the picture into
    // `image: { src, alt }` and declares that as the content field; `imageSrc`
    // survives only as a read-only fallback for documents written before the
    // grouping. A store that has existed for a while still holds the flat
    // shape, so this assertion kept passing there long after a newly created
    // store stopped producing it — the failure only appears on a fresh
    // database, which is what an end-to-end run starts from.
    const image = previewFrame(page).locator(
      '[data-storefront-section-id="starter-hero"] [data-storefront-field="image"]',
    );
    await expect(image).toHaveCount(1);
    expect(await clickExposedElement(page, image)).not.toBeNull();

    // The field sits below two collapsed layout nodes. Seeing its own row is
    // evidence that the post-React structure arrived and every ancestor was
    // expanded; a selected canvas ring by itself does not prove either one.
    const selected = page.locator('[data-editor-tree-node-selected="true"]');
    await expect(selected).toHaveCount(1, { timeout: 15_000 });
    await expect(selected).toBeVisible();
    await expect(selected).toHaveAttribute(
      "data-editor-tree-node-id",
      "starter-hero:field:image",
    );
  });

  test("the preview frame is as tall as the rendered page, not taller", async ({
    page,
  }) => {
    await openEditor(page);
    const frame = page.locator("iframe").first();
    await expect(frame).toBeVisible();

    // Layout is the whole point of running in a browser: jsdom reports 0 for
    // every height, so this measurement cannot exist in the unit suite.
    await expect
      .poll(
        async () => {
          const frameHeight = await frame.evaluate(
            (el) => el.getBoundingClientRect().height,
          );
          const contentHeight = await previewFrame(page)
            .locator("[data-storefront-preview-root]")
            .evaluate((el) =>
              Math.max(el.getBoundingClientRect().height, el.scrollHeight),
            );
          return Math.abs(frameHeight - contentHeight);
        },
        {
          timeout: 30_000,
          message: "frame height never settled on the content height",
        },
      )
      .toBeLessThan(4);
  });

  test("the frame follows content that shrinks, not only content that grows", async ({
    page,
  }) => {
    await openEditor(page);

    const frame = page.locator("iframe").first();
    const measure = async () => {
      const frameHeight = await frame.evaluate((el) =>
        Math.round(el.getBoundingClientRect().height),
      );
      const contentHeight = await previewFrame(page)
        .locator("[data-storefront-preview-root]")
        .evaluate((el) =>
          Math.round(
            Math.max(el.getBoundingClientRect().height, el.scrollHeight),
          ),
        );
      return { frameHeight, contentHeight };
    };

    const before = await settleHeight(page, measure);
    const hide = page.getByRole("button", { name: /^Hide section / }).first();
    // Restoring by "the first Show button" put the wrong section back when an
    // earlier failure had left another one hidden, and the suite shares one
    // theme workspace: the next test then started from a tree nobody expected.
    const hidden = ((await hide.getAttribute("aria-label")) ?? "").replace(
      /^Hide section /,
      "",
    );
    if (laneStarterVersion(STOREFRONT_STARTER_TEMPLATE_VERSION) === 31) {
      // M3 Hide step 2: a Starter 31 Theme turns a failed content read into
      // empty content, so Morph refuses to hide its sections until the Theme
      // is upgraded. Nothing is hidden, and the frame keeps its height.
      await hide.click();
      await expect(
        page.getByText(/^Morph cannot hide this section yet: this Theme still has an older Starter/).first(),
      ).toBeVisible({ timeout: 20_000 });
      await expect(
        page.getByRole("button", { name: `Hide section ${hidden}` }),
      ).toBeVisible({ timeout: 15_000 });
      await expect(
        page.getByRole("button", { name: `Show section ${hidden}` }),
      ).toHaveCount(0);
      return;
    }
    await hide.click();

    try {
      // The theme's own `min-h-screen` resolves against the frame, so content
      // that becomes shorter cannot report itself shorter while the frame is
      // still tall. Without a re-measure the removed section's space stays
      // behind as blank canvas, and only a file write ever cleared it.
      await expect
        .poll(async () => (await measure()).frameHeight, {
          timeout: 20_000,
          message: "the hidden section never changed the preview height",
        })
        .toBeLessThan(before.frameHeight);
      const after = await settleHeight(page, measure);
      expect(
        after.frameHeight,
        "the frame kept the height of a section that is no longer rendered",
      ).toBeLessThan(before.frameHeight);
      expect(Math.abs(after.frameHeight - after.contentHeight)).toBeLessThan(4);
    } finally {
      const show = page.getByRole("button", {
        name: `Show section ${hidden}`,
      });
      if (await show.count()) await show.click();
      // Wait for the write, not a guess at how long it takes.
      await expect(
        page.getByRole("button", { name: `Hide section ${hidden}` }),
      ).toBeVisible({ timeout: 15_000 });
    }
  });

  test("a stale preview measurement cannot resize the current route", async ({
    page,
  }) => {
    await openEditor(page);

    const frame = page.locator("iframe").first();
    const currentHeight = await settleHeight(page, async () => {
      const frameHeight = await frame.evaluate((element) =>
        Math.round(element.getBoundingClientRect().height),
      );
      const contentHeight = await previewFrame(page)
        .locator("[data-storefront-preview-root]")
        .evaluate((element) =>
          Math.round(
            Math.max(
              element.getBoundingClientRect().height,
              element.scrollHeight,
            ),
          ),
        );
      return { frameHeight, contentHeight };
    });

    // The channel the frame was loaded with. Read from the editor's iframe
    // element rather than the frame's own location: a TanStack Start preview
    // navigates on load, and its address no longer carries the query (the
    // bridge keeps the channel it was loaded with; see
    // documentPreviewRuntimeChannel).
    const frameSrc = new URL((await frame.getAttribute("src"))!, page.url());
    const channel = {
      editorOrigin: frameSrc.searchParams.get("editorOrigin"),
      previewSession: frameSrc.searchParams.get("previewSession"),
    };
    expect(channel.editorOrigin, "the frame's editor origin").toBeTruthy();
    expect(channel.previewSession, "the frame's preview session").toBeTruthy();
    await previewFrame(page)
      .locator("body")
      .evaluate((_body, { editorOrigin, previewSession }) => {
        if (!editorOrigin || !previewSession) {
          throw new Error("Preview channel is missing from the iframe src");
        }
        window.parent.postMessage(
          {
            type: "morph:storefront-preview-size",
            height: 30_000,
            measurementRevision: 0,
            previewSession,
          },
          editorOrigin,
        );
      }, channel);

    await page.waitForTimeout(250);
    await expect
      .poll(() =>
        frame.evaluate((element) =>
          Math.round(element.getBoundingClientRect().height),
        ),
      )
      .toBe(currentHeight.frameHeight);
  });

  test("a style edit reaches the canvas and can be reversed", async ({
    page,
  }) => {
    await openEditor(page, clientLaneEditorPath());
    await enableSelection(page);

    // Which element the canvas exposes first differs by engine, and not every
    // one of them offers a text colour — an image field does not. The test is
    // about the round trip, so it looks for an element that can make one.
    const fields = previewFrame(page).locator("[data-storefront-field]");
    const colorInput = page.getByLabel("Text color value");
    let clicked: string | null = null;
    for (let attempt = 0; attempt < 6 && !clicked; attempt += 1) {
      const candidate = await clickExposedElement(page, fields, attempt);
      if (!candidate) break;
      // Selecting a node opens Content; a text colour lives in Styles.
      await openStylesTab(page);
      if (await colorInput.isVisible().catch(() => false)) clicked = candidate;
    }
    expect(
      clicked,
      "no content element offering a text colour was reachable",
    ).not.toBeNull();
    await expect(colorInput).toBeVisible();

    // The editor marks what it selected, which is the only handle that names
    // one element. `data-morph-loc` is a source position, and a node inside a
    // `map()` renders it once per row — three nav links share the header's,
    // so re-finding the clicked element by it matches all three.
    const selected = previewFrame(page).locator(
      '[data-storefront-editor-selected="true"]',
    );
    const colorOf = () =>
      selected.evaluate((element) => getComputedStyle(element).color);
    const original = await colorOf();

    const undo = page.getByRole("button", { name: /undo/i }).first();
    // Nothing has been edited yet: an undo that is always enabled would hide
    // exactly the defect this test exists to catch.
    await expect(undo).toBeDisabled();

    try {
      await writeTextColor(page, "rgb(200, 30, 30)");
      await expect.poll(colorOf, { timeout: 20_000 }).toBe("rgb(200, 30, 30)");
      await writeTextColor(page, "rgb(10, 90, 180)");
      await expect.poll(colorOf, { timeout: 20_000 }).toBe("rgb(10, 90, 180)");

      await undo.click();
      // The editor's own source-application deadline is 15 seconds. Give the
      // real sandbox that full contract rather than failing at Playwright's
      // shorter 10 second default while the same update is still in flight.
      await expect.poll(colorOf, { timeout: 20_000 }).toBe("rgb(200, 30, 30)");
      await undo.click();
      await expect.poll(colorOf, { timeout: 20_000 }).toBe(original);
    } finally {
      // The theme file is real, so the test puts it back whether it passed or
      // not; a failed run must not leave the workspace edited.
      await undoEverything(page);
    }

    await expect.poll(colorOf, { timeout: 20_000 }).toBe(original);
  });

  test("undo steps back through each write, not just the last one", async ({
    page,
  }) => {
    await openEditor(page);
    const original = await settledSectionOrder(page);
    expect(
      original.length,
      "this template needs at least three sections",
    ).toBeGreaterThan(2);

    const undo = page.getByRole("button", { name: /undo/i }).first();
    await expect(undo).toBeDisabled();

    try {
      // Each reorder rewrites the route file through the same save path, so
      // two of them are two entries for one file. Before per-file history
      // became a stack, the second write retired the first entry and one press
      // was all there was — the first order could never be reached again.
      await dragSection(page, 0, 1);
      await expect.poll(() => sectionOrder(page)).not.toEqual(original);
      await settleAfterWrite(page, 1);
      const afterFirst = await settledSectionOrder(page, original.length);

      await dragSection(page, 1, 2);
      await expect.poll(() => sectionOrder(page)).not.toEqual(afterFirst);
      // Two writes, so two entries before anything is undone. This is the line
      // whose absence was the bug.
      await settleAfterWrite(page, 2);

      await undo.click();
      await expect
        .poll(() => sectionOrder(page), { timeout: 20_000 })
        .toEqual(afterFirst);
      await undo.click();
      await expect
        .poll(() => sectionOrder(page), { timeout: 20_000 })
        .toEqual(original);
    } finally {
      await undoEverything(page);
    }

    await expect
      .poll(() => sectionOrder(page), { timeout: 20_000 })
      .toEqual(original);
  });
});

/** Writes a colour through the Inspector the way a person would. */
async function writeTextColor(page: Page, value: string) {
  const input = page.getByLabel("Text color value");
  await input.scrollIntoViewIfNeeded();
  await input.fill(value);
  await input.press("Enter");
}

/** Presses undo until there is nothing left to reverse. */
async function undoEverything(page: Page) {
  const undo = page.getByRole("button", { name: /undo/i }).first();
  for (let press = 0; press < 20; press += 1) {
    if (!(await undo.isEnabled())) return;
    await undo.click();
    await page.waitForTimeout(400);
  }
}

/** Section rows in the left tree, in the order they are shown. */
function sectionRows(page: Page) {
  // Identified by the icon the panel gives a section row, not by its label:
  // labels are the theme author's words and the page row sits in the same list.
  return page.locator(
    '[data-sidebar="menu-item"] button:has([data-editor-tree-icon="section"])',
  );
}

/**
 * The rows a drag can actually move.
 *
 * Header and Footer are the shell's, shared by every page, and are kept out of
 * the sortable list on purpose — dragging one was never going to reorder
 * anything. They read like any other section row, so a test that takes "the
 * first two rows" was dragging the header and reporting reordering as broken.
 */
function sortableSectionRows(page: Page) {
  return page.locator(
    '[data-editor-tree-sortable="true"] button:has([data-editor-tree-icon="section"])',
  );
}

/**
 * The section order once the panel has stopped re-rendering.
 *
 * A single read can land mid-render, when the row being moved is briefly
 * present twice — once where it was, once where it is going — and the order
 * captured then is one the panel never settles on. Every later comparison
 * against it fails for 20 seconds and reads as an undo that went wrong. So the
 * order is taken only when no name repeats, it matches the row count the page
 * is known to have, and the same order comes back twice in a row.
 */
async function settledSectionOrder(page: Page, expectedLength?: number) {
  let previous: string[] | null = null;
  let settled: string[] = [];
  await expect
    .poll(
      async () => {
        const current = await sectionOrder(page);
        const stable =
          new Set(current).size === current.length &&
          (expectedLength === undefined || current.length === expectedLength) &&
          previous !== null &&
          previous.join("\u0000") === current.join("\u0000");
        previous = current;
        if (stable) settled = current;
        return stable;
      },
      { timeout: 15_000, intervals: [100, 200, 300] },
    )
    .toBe(true);
  return settled;
}

async function sectionOrder(page: Page) {
  // The row's name, not everything printed on it. A section row also shows
  // what its element is — `section#hero` — and that arrives only once the
  // preview has reported its structure, so comparing the whole row would read
  // as a reorder every time the supplementary line appeared or went away.
  //
  // A row can also be read mid-render with no text yet. Dropping the blanks
  // keeps a transient frame from being compared as if a section had lost its
  // name; a row that is genuinely missing still shows up as a shorter list.
  return (await sectionRows(page).allInnerTexts())
    .map((text) => text.split("\n")[0]?.trim() ?? "")
    .filter((text) => text.length > 0);
}

/**
 * Drags one section row onto another.
 *
 * The sidebar uses pointer-based sorting rather than native drag and drop, so
 * a real pointer sequence drives it — including the small first move that gets
 * past the sensor's activation distance.
 */
async function dragSection(page: Page, fromIndex: number, toIndex: number) {
  // The panel re-renders whenever the preview reports its structure, so the
  // rows are waited for rather than assumed to be settled from a prior read.
  await sectionRows(page).nth(fromIndex).waitFor({ state: "visible" });
  await sectionRows(page).nth(toIndex).waitFor({ state: "visible" });
  // Visible is not the same as draggable. The row paints first and dnd-kit
  // registers it a moment later, and a pointer sequence that starts in that
  // gap is delivered to a row that is not yet a drag source -- no drag, no
  // error, and a test that reads as "reordering is broken".
  await expect(sectionRows(page).nth(fromIndex)).toHaveAttribute(
    "aria-roledescription",
    "draggable",
    { timeout: 15_000 },
  );
  // The helper verifies its own effect rather than leaving that to the caller.
  // The panel re-renders on every preview structure message, and one arriving
  // mid-gesture replaces the row and swallows the pointer sequence: no drag,
  // no error. A caller that only sees "the order did not change" cannot tell
  // that from "reordering is broken", so the retry lives here, where the
  // difference is knowable, and a genuinely dead drag still fails loudly.
  const before = await sectionOrder(page);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const from = await sortableSectionRows(page).nth(fromIndex).boundingBox();
    const to = await sortableSectionRows(page).nth(toIndex).boundingBox();
    if (!from || !to) throw new Error("section rows are not laid out");

    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      from.x + from.width / 2,
      from.y + from.height / 2 + 10,
      { steps: 5 },
    );

    const started = await sortableSectionRows(page)
      .nth(fromIndex)
      .getAttribute("aria-grabbed")
      .then((value) => value === "true")
      .catch(() => false);
    if (!started) {
      await page.mouse.up();
      await page.waitForTimeout(500);
      continue;
    }

    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2 + 4, {
      steps: 12,
    });
    await page.mouse.up();

    const landed = await expect
      .poll(() => sectionOrder(page), { timeout: 8_000 })
      .not.toEqual(before)
      .then(() => true)
      .catch(() => false);
    if (landed) return;
  }
  throw new Error("the drag never changed the section order");
}

/**
 * Waits until a reorder has actually landed.
 *
 * The panel reorders optimistically, so the new order is on screen before the
 * route file has been written. Pressing undo in that window reverses the write
 * before it — which is what made this test fail while the editor was behaving
 * correctly.
 */
async function settleAfterWrite(page: Page, expectedDepth: number) {
  // `canUndo` cannot say "the write you just made has landed": it is already
  // true from the first recorded edit, so a second write is invisible to it and
  // this helper used to return while that write was still in its debounce. The
  // test then pressed undo against a history that did not yet hold the write it
  // meant to reverse, the order went back one step too far, and the failure
  // surfaced 20 seconds later as a poll for an order that was never coming.
  //
  // Depth is the number of writes that landed, so waiting for the count this
  // test caused is exact and monotonic, and a write that never lands fails here
  // — where the reason is knowable — rather than somewhere unrelated later.
  // Passing the count also states the premise the assertions rest on: two
  // reorders, two entries.
  const undo = page.getByRole("button", { name: /undo/i }).first();
  await expect(undo).toHaveAttribute(
    "data-editor-undo-depth",
    String(expectedDepth),
    { timeout: 20_000 },
  );
}

/** Reads a measurement repeatedly until two consecutive reads agree. */
async function settleHeight(
  page: Page,
  measure: () => Promise<{ frameHeight: number; contentHeight: number }>,
) {
  let previous = "";
  let latest = await measure();
  for (let attempt = 0; attempt < 25; attempt += 1) {
    await page.waitForTimeout(600);
    latest = await measure();
    const now = `${latest.frameHeight}/${latest.contentHeight}`;
    if (now === previous) return latest;
    previous = now;
  }
  return latest;
}
