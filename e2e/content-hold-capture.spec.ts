import { expect, test, type Page, type TestInfo } from "@playwright/test";
import {
  EDITOR_PATH,
  clickExposedElement,
  openEditor,
  previewFrame,
} from "./helpers";
import {
  isServerFn,
  sectionContentField,
  storedSectionProp,
  writeSectionField,
} from "./helpers/editor-writes-paused";

/**
 * Capture, not acceptance: the staging sequence that left an Inspector edit
 * "Unsaved" with no write and no prompt (handoff 2026-12-01, design v3 §1a
 * and §4, v4 §0 and §4), replayed on the local writable fixture.
 *
 * For each section: A is written and saved through the Inspector, the
 * editor is opened fresh, the section is selected from the layers list, B
 * is typed into the same Inspector field and left past the 300 ms debounce,
 * then the field is clicked on the canvas. At each step the spec records the
 * editor's `[morph:content-hold]` console lines (generations, booleans and
 * enums only; see `content-hold-diagnostics.ts`), the status of every
 * section-props, publish and editor-detail response, the toolbar's save
 * state and whether Publish is enabled, and attaches them to the test.
 *
 * It asserts: A saves; B, typed while the field keeps focus after the layers
 * selection, is staged as it is typed, sent on the debounce and saved within
 * the debounce plus 2 s (these Inspector text inputs stage on input, as
 * declared content fields do, PR-1a); focus leaving the field afterwards (the
 * canvas click: selecting from the layers list has already turned the
 * pointer tool on) sends no second write; and B stays in the field.
 * Publishing builds in the
 * Sandbox container, which
 * this lane does
 * not run, so A is saved but not published; the Publish button's state is
 * recorded instead.
 *
 * Each section's field is put back in `finally`, through the editor, so the
 * seeded Theme other specs read is left as it was. Leaving with B still held
 * sends it on the way out (a request the navigation cuts off, which the
 * server may still apply), so the restore waits for the stored prop to stop
 * moving and opens the editor again on that copy before writing.
 */

test.skip(
  !EDITOR_PATH,
  "Run through scripts/run-editor-e2e.mjs, or set E2E_EDITOR_PATH.",
);

const TAG = "[morph:content-hold]";

/**
 * Section rows of the seeded Theme, the Inspector text input written, and
 * the stored prop it shows (as in recovery-editor-writes.spec.ts).
 */
const SECTIONS = [
  { row: "hero", index: 0, sectionId: "starter-hero", prop: "eyebrow" },
  {
    row: "editorial-intro",
    index: 0,
    sectionId: "starter-introduction",
    prop: "label",
  },
] as const;

type Phase =
  | "seed"
  | "open"
  | "layers-select"
  | "type-b"
  | "canvas-click"
  | "verify"
  | "restore";

type Call = "section-props" | "publish" | "editor-detail";
/** `phase` is the page's own label: `load` until the spec names one. */
type CapturedLine = { phase: string; payload: unknown };
type CapturedRequest = {
  phase: Phase;
  call: Call;
  /** Sent, answered (with its status) or failed (no answer reached the page). */
  event: "sent" | "answered" | "failed";
  status?: number;
  outcome?: string;
};
type Snapshot = {
  phase: Phase;
  saveState: string | null;
  publishEnabled: boolean;
  fieldMatchesB: boolean | null;
};

/**
 * Records, from now on, the content-hold lines and the responses that say
 * whether a write left and how it was answered. Nothing else of the console
 * or the bodies is kept.
 */
async function startCapture(page: Page) {
  const state = {
    phase: "seed" as Phase,
    lines: [] as CapturedLine[],
    requests: [] as CapturedRequest[],
    snapshots: [] as Snapshot[],
    pending: [] as Promise<unknown>[],
  };
  // The editor's own lines, copied as it writes them (top window only) and
  // labelled with the phase the spec last named in that document. Reading
  // console arguments from Playwright's console event was tried first; their
  // values were not read back until the page had navigated away.
  await page.addInitScript((tag) => {
    if (window.top !== window) return;
    const holder = window as unknown as {
      __morphContentHold?: Array<{ phase: string; payload: unknown }>;
      __morphContentHoldPhase?: string;
    };
    holder.__morphContentHold = [];
    holder.__morphContentHoldPhase = "load";
    const info = console.info.bind(console);
    console.info = (...args: unknown[]) => {
      if (args[0] === tag) {
        try {
          holder.__morphContentHold!.push({
            phase: holder.__morphContentHoldPhase ?? "load",
            payload: JSON.parse(JSON.stringify(args[1] ?? null)),
          });
        } catch {
          holder.__morphContentHold!.push({
            phase: holder.__morphContentHoldPhase ?? "load",
            payload: "unreadable",
          });
        }
      }
      info(...args);
    };
  }, TAG);
  const callOf = (url: string): Call | null =>
    isServerFn(url, "updateStorefrontThemeSectionProps")
      ? "section-props"
      : isServerFn(url, "publishStorefrontThemeTemplate")
        ? "publish"
        : isServerFn(url, "getStorefrontThemeEditor")
          ? "editor-detail"
          : null;
  page.on("request", (request) => {
    const call = request.method() === "POST" ? callOf(request.url()) : null;
    if (call) state.requests.push({ phase: state.phase, call, event: "sent" });
  });
  page.on("requestfailed", (request) => {
    const call = request.method() === "POST" ? callOf(request.url()) : null;
    if (call) {
      state.requests.push({ phase: state.phase, call, event: "failed" });
    }
  });
  page.on("response", (response) => {
    const request = response.request();
    const call = request.method() === "POST" ? callOf(request.url()) : null;
    if (!call) return;
    const phase = state.phase;
    state.pending.push(
      response
        .text()
        .then((body) =>
          call !== "section-props"
            ? "answered"
            : body.includes("Theme section props updated")
              ? "saved"
              : body.includes("SELECTION_SOURCE_CONFLICT")
                ? "source-conflict"
                : body.includes("TEMPLATE_DRAFT_CONFLICT")
                  ? "draft-conflict"
                  : "failed",
        )
        .catch(() => "unread")
        .then((outcome) =>
          state.requests.push({
            phase,
            call,
            event: "answered",
            status: response.status(),
            outcome,
          }),
        ),
    );
  });
  /** Takes the lines the current document has written since the last drain. */
  const drain = async () => {
    const taken = await page
      .evaluate(() => {
        const holder = window as unknown as {
          __morphContentHold?: Array<{ phase: string; payload: unknown }>;
        };
        return holder.__morphContentHold?.splice(0) ?? [];
      })
      .catch(() => [] as CapturedLine[]);
    state.lines.push(...taken);
  };
  return {
    state,
    drain,
    async enter(phase: Phase) {
      await drain();
      state.phase = phase;
      await page
        .evaluate((label) => {
          (
            window as unknown as { __morphContentHoldPhase?: string }
          ).__morphContentHoldPhase = label;
        }, phase)
        .catch(() => undefined);
    },
    async snapshot(fieldValue: string | null, b: string) {
      const status = page.locator("[data-editor-save-status]").first();
      state.snapshots.push({
        phase: state.phase,
        saveState: (await status.count())
          ? await status.getAttribute("data-save-state")
          : null,
        publishEnabled: await page
          .getByRole("button", { name: /^Publish$/ })
          .isEnabled(),
        fieldMatchesB: fieldValue === null ? null : fieldValue === b,
      });
    },
    async settle() {
      await drain();
      await Promise.all(state.pending);
    },
  };
}

async function attachCapture(
  testInfo: TestInfo,
  name: string,
  capture: Awaited<ReturnType<typeof startCapture>>,
) {
  await capture.settle();
  const { lines, requests, snapshots } = capture.state;
  const body = JSON.stringify({ lines, requests, snapshots }, null, 2);
  await testInfo.attach(`content-hold-${name}`, {
    body,
    contentType: "application/json",
  });
  console.log(`[content-hold-capture] ${name}\n${body}`);
}

for (const section of SECTIONS) {
  test(`layers-list select, Inspector type, then canvas click: ${section.row}`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(300_000);
    const marker = Date.now();
    const a = `content-hold A ${marker}`;
    const b = `content-hold B ${marker}`;
    const capture = await startCapture(page);
    await openEditor(page);
    const original = await (
      await sectionContentField(page, section.row, section.index)
    ).inputValue();

    let failure: unknown = null;
    try {
      await capture.enter("seed");
      await writeSectionField(page, section.row, section.index, a);

      await capture.enter("open");
      await openEditor(page);
      await capture.snapshot(null, b);

      // Selected from the layers list (the section's row), not the canvas.
      await capture.enter("layers-select");
      const field = await sectionContentField(page, section.row, section.index);
      await expect(field).toHaveValue(a);

      await capture.enter("type-b");
      await field.click();
      await field.fill(b);
      // The field keeps focus. B is staged as it is typed, and within the
      // 300 ms debounce plus 2 s it is sent on the debounce and saved.
      const typeBLines = () =>
        capture.state.lines
          .filter((line) => line.phase === "type-b")
          .map(
            (line) =>
              line.payload as {
                event?: string;
                outcome?: string;
                trigger?: string;
              } | null,
          );
      await expect
        .poll(
          async () => {
            await capture.settle();
            const lines = typeBLines();
            return {
              staged: lines.some(
                (line) =>
                  line?.event === "stage" && line.outcome === "debounce-armed",
              ),
              sentOnDebounce: lines.some(
                (line) => line?.event === "send" && line.trigger === "debounce",
              ),
              saved: capture.state.requests.some(
                (request) =>
                  request.phase === "type-b" &&
                  request.call === "section-props" &&
                  request.event === "answered" &&
                  request.status === 200 &&
                  request.outcome === "saved",
              ),
              saveState: await page
                .locator("[data-editor-save-status]")
                .first()
                .getAttribute("data-save-state"),
            };
          },
          {
            message:
              "B typed with focus kept was staged, sent on the debounce and saved",
            timeout: 2_300,
          },
        )
        .toEqual({
          staged: true,
          sentOnDebounce: true,
          saved: true,
          saveState: "saved",
        });
      await expect(field).toBeFocused();
      await capture.snapshot(await field.inputValue(), b);

      // A tree row turns the pointer tool on, so the canvas click below is
      // the first thing that takes focus from the field, as on staging.
      await expect(
        page.getByRole("button", { name: "Disable section selection" }),
      ).toBeVisible();
      await expect(
        previewFrame(page).locator(
          "html[data-storefront-editor-selection-enabled]",
        ),
      ).toBeAttached({ timeout: 45_000 });

      // The field on the canvas: it shows B if the canvas was told, else A.
      await capture.enter("canvas-click");
      const onCanvas = previewFrame(page).getByText(
        new RegExp(`^content-hold [AB] ${marker}$`),
      );
      expect(
        await clickExposedElement(page, onCanvas),
        "the field was clicked on the canvas",
      ).not.toBeNull();
      await expect(field).not.toBeFocused();
      await page.waitForTimeout(3_000);
      await capture.snapshot(null, b);
      // Focus has left the field by now. B was already saved while it was
      // typed, so leaving the field sends no second write.
      await capture.settle();
      expect(
        capture.state.requests.filter(
          (request) =>
            request.phase === "canvas-click" &&
            request.call === "section-props",
        ),
        "no second write once focus left the field",
      ).toEqual([]);

      // The row again, to read the field: B is still the author's input.
      await capture.enter("verify");
      const after = await sectionContentField(page, section.row, section.index);
      await expect(after).toHaveValue(b);
      await capture.snapshot(await after.inputValue(), b);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await capture.enter("restore");
      await attachCapture(testInfo, section.row, capture);
      try {
        // B may still be held: leaving warns (beforeunload), and is accepted.
        page.on("dialog", (dialog) => void dialog.accept());
        await openEditor(page);
        let stored: unknown = await storedSectionProp(
          page,
          section.sectionId,
          section.prop,
        );
        if (failure === null) {
          // The case saw B staged and sent: wait for B itself to be stored,
          // so the restore below never races B's write.
          await expect
            .poll(
              async () => {
                stored = await storedSectionProp(
                  page,
                  section.sectionId,
                  section.prop,
                );
                return stored;
              },
              {
                message: "B's write is stored before the restore",
                timeout: 30_000,
              },
            )
            .toBe(b);
        } else {
          // After a failure B may never land: read until two reads a second
          // apart agree.
          await expect
            .poll(
              async () => {
                const previous = stored;
                await page.waitForTimeout(1_000);
                stored = await storedSectionProp(
                  page,
                  section.sectionId,
                  section.prop,
                );
                return stored === previous;
              },
              { message: "the stored prop settled", timeout: 30_000 },
            )
            .toBe(true);
        }
        console.log(
          `[content-hold-capture] ${section.row} stored after leaving: ${
            stored === b ? "B" : stored === a ? "A" : "other"
          }`,
        );
        await openEditor(page);
        await writeSectionField(page, section.row, section.index, original);
      } catch (restoreError) {
        // A restore failure after a failed case must not hide that failure.
        if (failure === null) throw restoreError;
        console.log(
          `[content-hold-capture] ${section.row} restore failed after the case failed: ${String(restoreError)}`,
        );
      }
    }
  });
}
