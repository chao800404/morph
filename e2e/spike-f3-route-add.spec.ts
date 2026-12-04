import { randomUUID } from "node:crypto";

import { expect, test, type Frame, type Page } from "@playwright/test";

import { decodeServerFnResult, isServerFunctionCall, median } from "./helpers";
import { openEditor } from "./native-acceptance";

/**
 * SPIKE F3 (never merge): does a running full Start Live Preview on the
 * container transport serve a page added through the editor, and stop serving
 * a deleted one, and how long does each take.
 *
 * Measurement only. Each of three rounds adds a page through the editor's own
 * "Add page", samples the new path's server-rendered document on the preview
 * origin until it is the new route's, waits for the frame, then deletes the
 * page and samples until the path stops being that route. A hidden helper
 * frame on the preview origin (the address probe document) does the sampling,
 * because the editor drops its own frame during the recovery; it sits under
 * the same top-level site as the editor's frame and so sends the same grant.
 *
 * The page the editor scaffolds is an empty `<main>`, so the route's own
 * source-file marker stands in for a heading.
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
  "Container transport only; run with MORPH_E2E_TRANSPORT=cloudflare-sandbox.",
);
test.skip(
  PREVIEW_RUNTIME !== "start",
  "Full Start preview only; run with MORPH_E2E_PREVIEW_RUNTIME=start.",
);

const ROUNDS = 3;
const PROBE_PATH = "/_morph/preview-health";
const INSTANCE_HEADER = "x-morph-preview-instance";
const HELPER_ATTRIBUTE = "data-spike-f3-helper";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The editor's own preview frame: not the editor's origin, not the helper. */
function editorPreviewFrame(page: Page): Frame | undefined {
  const editorOrigin = new URL(page.url()).origin;
  return page.frames().find((frame) => {
    const url = frame.url();
    if (!url.startsWith("http")) return false;
    const parsed = new URL(url);
    return (
      parsed.origin !== editorOrigin &&
      parsed.pathname !== PROBE_PATH &&
      !parsed.pathname.startsWith("/__morph/preview-auth/")
    );
  });
}

function helperFrame(page: Page): Frame | undefined {
  return page.frames().find((frame) => {
    const url = frame.url();
    return url.startsWith("http") && new URL(url).pathname === PROBE_PATH;
  });
}

const editorFrameLocator = (page: Page) =>
  page.frameLocator(`iframe:not([${HELPER_ATTRIBUTE}])`);

/** Records, in the editor's window, when each preview-ready message arrived. */
function recordReadyTimes() {
  if (window.top !== window) return;
  const times: number[] = [];
  (window as unknown as { __spikeReadyTimes: number[] }).__spikeReadyTimes =
    times;
  window.addEventListener("message", (event) => {
    const data = event.data as { type?: string };
    if (data?.type === "morph:storefront-preview-ready") times.push(Date.now());
  });
}

const readyTimes = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { __spikeReadyTimes?: number[] })
        .__spikeReadyTimes ?? [],
  );

type Sample = {
  status: number;
  has: boolean;
  instance: string;
  error: string;
  hmrStatus: number;
  sequence: number;
  hmr: string[];
};

/** One look at `path` and at the HMR relay, from inside a preview-origin frame. */
function sampleOnce(
  frame: Frame,
  args: { path: string; marker: string; after: number },
): Promise<Sample> {
  return frame.evaluate(
    async ({ path, marker, after, probePath, instanceHeader }) => {
      const out = {
        status: 0,
        has: false,
        instance: "",
        error: "",
        hmrStatus: 0,
        sequence: after,
        hmr: [] as string[],
      };
      try {
        const response = await fetch(path, {
          cache: "no-store",
          signal: AbortSignal.timeout(15_000),
        });
        const body = await response.text();
        out.status = response.status;
        out.has = body.includes(marker);
      } catch (error) {
        out.error = String(error).slice(0, 120);
      }
      try {
        const probe = await fetch(probePath, {
          cache: "no-store",
          signal: AbortSignal.timeout(5_000),
        });
        out.instance = (probe.headers.get(instanceHeader) ?? "").slice(0, 8);
      } catch {
        // Not answering: the page status above already says so.
      }
      try {
        const response = await fetch(`/_morph/hmr?cursor=1&after=${after}`, {
          cache: "no-store",
          signal: AbortSignal.timeout(5_000),
        });
        out.hmrStatus = response.status;
        if (response.ok) {
          const relay = (await response.json()) as {
            sequence: number;
            entries: Array<{
              sequence: number;
              payload: {
                type?: string;
                path?: string;
                triggeredBy?: string;
                event?: string;
                updates?: Array<{ type?: string; path?: string }>;
                err?: { message?: string };
              };
            }>;
          };
          out.sequence = relay.sequence;
          out.hmr = relay.entries.map(({ sequence, payload }) => {
            const detail =
              payload.type === "update"
                ? (payload.updates ?? [])
                    .slice(0, 6)
                    .map((update) => `${update.type}:${update.path}`)
                    .join(",")
                : payload.type === "full-reload"
                  ? `${payload.path ?? "*"} by ${String(payload.triggeredBy ?? "").replace(/^.*\/workspace\//, "")}`
                  : payload.type === "custom"
                    ? String(payload.event)
                    : payload.type === "error"
                      ? String(payload.err?.message ?? "").slice(0, 160)
                      : "";
            return `#${sequence} ${payload.type} ${detail}`.trim();
          });
        }
      } catch {
        // The relay not answering is visible as hmrStatus 0.
      }
      return out;
    },
    { ...args, probePath: PROBE_PATH, instanceHeader: INSTANCE_HEADER },
  );
}

type Timeline = {
  /** Every change of (status, marker, instance), ms after t0. */
  transitions: Array<{ ms: number; state: string }>;
  hmr: Array<{ ms: number; entry: string }>;
  samples: number;
  stop: () => Promise<void>;
  firstMs: (matches: (sample: Sample) => boolean) => number | null;
};

/** Samples `path` every ~200 ms until stopped. */
function startSampling(
  page: Page,
  input: { path: string; marker: string; t0: number; sequence: number },
): Timeline {
  let stopped = false;
  let after = input.sequence;
  let last = "";
  const all: Array<{ ms: number; sample: Sample }> = [];
  const timeline: Timeline = {
    transitions: [],
    hmr: [],
    samples: 0,
    stop: async () => undefined,
    firstMs: (matches) =>
      all.find(({ sample }) => matches(sample))?.ms ?? null,
  };
  const loop = (async () => {
    while (!stopped) {
      const frame = helperFrame(page) ?? editorPreviewFrame(page);
      const askedAt = Date.now();
      let sample: Sample;
      try {
        if (!frame) throw new Error("no preview-origin frame");
        sample = await sampleOnce(frame, {
          path: input.path,
          marker: input.marker,
          after,
        });
      } catch (error) {
        sample = {
          status: -1,
          has: false,
          instance: "",
          error: String(error).slice(0, 120),
          hmrStatus: 0,
          sequence: after,
          hmr: [],
        };
      }
      const ms = Date.now() - input.t0;
      timeline.samples += 1;
      all.push({ ms, sample });
      if (sample.hmrStatus === 200) {
        if (sample.sequence < after) {
          timeline.hmr.push({
            ms,
            entry: `relay sequence reset ${after} -> ${sample.sequence}`,
          });
          after = 0;
        } else {
          for (const entry of sample.hmr) timeline.hmr.push({ ms, entry });
          after = sample.sequence;
        }
      }
      const state = `${sample.status}${sample.has ? "+marker" : ""} inst=${sample.instance || "-"}${sample.error ? ` err=${sample.error}` : ""}`;
      if (state !== last) {
        last = state;
        timeline.transitions.push({ ms: askedAt - input.t0, state });
      }
      await sleep(200);
    }
  })();
  timeline.stop = async () => {
    stopped = true;
    await loop;
  };
  return timeline;
}

type StartSeen = {
  requestedMs: number;
  answeredMs: number | null;
  ok: boolean | null;
  reusedProcess: boolean | null;
  workspaceReused: boolean | null;
  attemptId: string | null;
  serverTotalMs: number | null;
  viteReadyMs: number | null;
};

test.describe("SPIKE F3: page add and delete on a running Start preview", () => {
  test.setTimeout(25 * 60_000);

  test("measures add and delete, three rounds", async ({ page }) => {
    await page.addInitScript(recordReadyTimes);

    // Every preview start and page write, by wall clock.
    const starts: Array<{ at: number; done: number | null; body: unknown }> =
      [];
    const writes: Array<{ name: string; at: number }> = [];
    const previewServerLines: Array<{ at: number; text: string }> = [];
    page.on("request", (request) => {
      if (isServerFunctionCall(request.url(), "startThemePreviewServer")) {
        const entry = {
          at: Date.now(),
          done: null as number | null,
          body: null as unknown,
        };
        starts.push(entry);
        void request
          .response()
          .then(async (response) => {
            const text = (await response?.text().catch(() => "")) ?? "";
            entry.done = Date.now();
            try {
              entry.body = decodeServerFnResult(text);
            } catch (error) {
              entry.body = { undecodable: String(error).slice(0, 160) };
            }
          })
          .catch(() => undefined);
      }
    });
    page.on("response", (response) => {
      for (const name of [
        "createStorefrontThemePage",
        "deleteStorefrontThemePage",
      ]) {
        if (isServerFunctionCall(response.url(), name)) {
          writes.push({ name, at: Date.now() });
        }
      }
    });
    page.on("console", (message) => {
      const text = message.text();
      if (text.startsWith("[preview-server]")) {
        previewServerLines.push({ at: Date.now(), text: text.slice(0, 400) });
      }
    });

    const startsSince = (t0: number): StartSeen[] =>
      starts
        .filter((entry) => entry.at >= t0)
        .map((entry) => {
          const body = entry.body as {
            success?: boolean;
            data?: {
              attemptId?: string;
              timings?: {
                reusedProcess?: boolean;
                workspaceReused?: boolean;
                totalMs?: number;
                viteReadyMs?: number;
              };
            };
          } | null;
          return {
            requestedMs: entry.at - t0,
            answeredMs: entry.done === null ? null : entry.done - t0,
            ok: body?.success ?? null,
            reusedProcess: body?.data?.timings?.reusedProcess ?? null,
            workspaceReused: body?.data?.timings?.workspaceReused ?? null,
            attemptId: body?.data?.attemptId ?? null,
            serverTotalMs: body?.data?.timings?.totalMs ?? null,
            viteReadyMs: body?.data?.timings?.viteReadyMs ?? null,
          };
        });

    // Warm: the editor open, its frame rendered.
    await openEditor(page);
    await expect
      .poll(() => Boolean(editorPreviewFrame(page)), { timeout: 120_000 })
      .toBe(true);
    await expect(
      editorFrameLocator(page).locator("[data-storefront-section-id]").first(),
    ).toBeAttached({ timeout: 120_000 });
    const previewOrigin = new URL(editorPreviewFrame(page)!.url()).origin;

    // The helper frame: the address probe document on the preview origin.
    await page.evaluate(
      ({ src, attribute }) => {
        const frame = document.createElement("iframe");
        frame.setAttribute(attribute, "1");
        frame.setAttribute("aria-hidden", "true");
        frame.style.cssText =
          "position:fixed;left:-20px;top:-20px;width:1px;height:1px;opacity:0;pointer-events:none;border:0";
        frame.src = src;
        document.body.appendChild(frame);
      },
      { src: `${previewOrigin}${PROBE_PATH}`, attribute: HELPER_ATTRIBUTE },
    );
    const helperLoaded = await expect
      .poll(() => Boolean(helperFrame(page)), { timeout: 30_000 })
      .toBe(true)
      .then(() => true)
      .catch(() => false);
    const warm = await sampleOnce(
      helperFrame(page) ?? editorPreviewFrame(page)!,
      { path: "/", marker: "starter-hero", after: 0 },
    );
    console.log(
      `SPIKE-F3-WARM ${JSON.stringify({ helperLoaded, home: warm.status, homeHasHero: warm.has, instance: warm.instance, hmrStatus: warm.hmrStatus, sequence: warm.sequence, warmStarts: startsSince(0).map((start) => ({ ok: start.ok, reusedProcess: start.reusedProcess, serverTotalMs: start.serverTotalMs })) })}`,
    );
    expect(warm.status, "the preview origin answers the sampling frame").toBe(
      200,
    );
    let sequence = warm.sequence;

    const rounds: Array<Record<string, unknown>> = [];
    for (let round = 1; round <= ROUNDS; round += 1) {
      const slug = `spike-f3-${round}-${randomUUID().slice(0, 6)}`;
      const routePath = `/${slug}`;
      const marker = `src/routes/${slug}.tsx`;

      // What the path answers before the page exists.
      const before = await sampleOnce(
        helperFrame(page) ?? editorPreviewFrame(page)!,
        { path: routePath, marker, after: sequence },
      );
      sequence = Math.max(sequence, before.sequence);

      // ---- add ----
      await page.getByRole("button", { name: "Add page", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Path").fill(routePath);
      const addT0 = Date.now();
      const addSampling = startSampling(page, {
        path: routePath,
        marker,
        t0: addT0,
        sequence,
      });
      await dialog
        .getByRole("button", { name: "Add page", exact: true })
        .click();
      const addFrameMs = await expect(
        editorFrameLocator(page).locator(
          `main[data-morph-source-file="${marker}"]`,
        ),
      )
        .toBeAttached({ timeout: 180_000 })
        .then(() => Date.now() - addT0)
        .catch(() => null);
      await expect(page.getByText("Loading React preview…"))
        .toHaveCount(0, { timeout: 60_000 })
        .catch(() => undefined);
      const addSettledMs = Date.now() - addT0;
      // Keep watching: a stale graph served after the frame is ready counts.
      await sleep(4_000);
      await addSampling.stop();
      const addStarts = startsSince(addT0);
      const addReady = (await readyTimes(page))
        .filter((at) => at >= addT0)
        .map((at) => at - addT0);
      const addServed = (sample: Sample) => sample.status === 200 && sample.has;
      const add = {
        createAnsweredMs:
          (writes.find(
            (write) =>
              write.name === "createStorefrontThemePage" && write.at >= addT0,
          )?.at ?? Number.NaN) - addT0,
        starts: addStarts,
        vite: addStarts.map((start) =>
          start.reusedProcess === null
            ? "unknown"
            : start.reusedProcess
              ? "reused"
              : "restarted",
        ),
        startAnsweredMs: addStarts.at(-1)?.answeredMs ?? null,
        ssrHasPageMs: addSampling.firstMs(addServed),
        frameShowsPageMs: addFrameMs,
        frameSettledMs: addSettledMs,
        readyMessagesMs: addReady,
        pathBefore: `${before.status}${before.has ? "+marker" : ""}`,
        ssrTransitions: addSampling.transitions,
        hmr: addSampling.hmr,
        samples: addSampling.samples,
      };
      sequence = 0;
      const afterAdd = await sampleOnce(
        helperFrame(page) ?? editorPreviewFrame(page)!,
        { path: routePath, marker, after: 0 },
      ).catch(() => null);
      sequence = afterAdd?.sequence ?? 0;

      // ---- delete ----
      const deleteButton = page.getByRole("button", {
        name: `Delete page ${routePath}`,
        exact: true,
      });
      let del: Record<string, unknown> = { skipped: "no delete control" };
      if ((await deleteButton.count()) > 0) {
        // The action sits under the page row's own button; invoke it itself.
        await deleteButton
          .first()
          .evaluate((element) => (element as HTMLButtonElement).click());
        const confirmation = page.getByRole("alertdialog");
        await expect(confirmation).toBeVisible();
        const deleteT0 = Date.now();
        const deleteSampling = startSampling(page, {
          path: routePath,
          marker,
          t0: deleteT0,
          sequence,
        });
        await confirmation
          .getByRole("button", { name: "Delete page", exact: true })
          .click();
        // The frame, back on a page that exists, after this delete's start.
        await expect
          .poll(
            () =>
              startsSince(deleteT0).some((start) => start.answeredMs !== null),
            { timeout: 180_000 },
          )
          .toBe(true)
          .catch(() => undefined);
        const deleteFrameMs = await expect(
          editorFrameLocator(page)
            .locator("[data-storefront-section-id]")
            .first(),
        )
          .toBeAttached({ timeout: 180_000 })
          .then(() => Date.now() - deleteT0)
          .catch(() => null);
        await expect(page.getByText("Loading React preview…"))
          .toHaveCount(0, { timeout: 60_000 })
          .catch(() => undefined);
        const deleteSettledMs = Date.now() - deleteT0;
        await sleep(4_000);
        await deleteSampling.stop();
        const deleteStarts = startsSince(deleteT0);
        const deleteReady = (await readyTimes(page))
          .filter((at) => at >= deleteT0)
          .map((at) => at - deleteT0);
        const gone = (sample: Sample) =>
          sample.status > 0 && !(sample.status === 200 && sample.has);
        del = {
          deleteAnsweredMs:
            (writes.find(
              (write) =>
                write.name === "deleteStorefrontThemePage" &&
                write.at >= deleteT0,
            )?.at ?? Number.NaN) - deleteT0,
          starts: deleteStarts,
          vite: deleteStarts.map((start) =>
            start.reusedProcess === null
              ? "unknown"
              : start.reusedProcess
                ? "reused"
                : "restarted",
          ),
          startAnsweredMs: deleteStarts.at(-1)?.answeredMs ?? null,
          ssrStopsPageMs: deleteSampling.firstMs(gone),
          frameShowsHomeMs: deleteFrameMs,
          frameSettledMs: deleteSettledMs,
          readyMessagesMs: deleteReady,
          ssrTransitions: deleteSampling.transitions,
          hmr: deleteSampling.hmr,
          samples: deleteSampling.samples,
        };
        const afterDelete = await sampleOnce(
          helperFrame(page) ?? editorPreviewFrame(page)!,
          { path: routePath, marker, after: 0 },
        ).catch(() => null);
        sequence = afterDelete?.sequence ?? 0;
        del.finalPath = afterDelete
          ? `${afterDelete.status}${afterDelete.has ? "+marker" : ""}`
          : "unreadable";
      }

      const result = { round, slug, add, delete: del };
      rounds.push(result);
      console.log(`SPIKE-F3-ROUND ${JSON.stringify(result)}`);
    }

    const numbers = (pick: (round: Record<string, unknown>) => unknown) =>
      rounds
        .map(pick)
        .filter((value): value is number => typeof value === "number");
    const mid = (values: number[]) =>
      values.length ? median(values) : null;
    const addOf = (round: Record<string, unknown>) =>
      round.add as Record<string, unknown>;
    const deleteOf = (round: Record<string, unknown>) =>
      round.delete as Record<string, unknown>;
    const summary = {
      rounds: rounds.length,
      vite: rounds.map((round) => ({
        add: addOf(round).vite,
        delete: deleteOf(round).vite,
      })),
      addMedianMs: {
        startAnswered: mid(numbers((round) => addOf(round).startAnsweredMs)),
        ssrHasPage: mid(numbers((round) => addOf(round).ssrHasPageMs)),
        frameShowsPage: mid(numbers((round) => addOf(round).frameShowsPageMs)),
        frameSettled: mid(numbers((round) => addOf(round).frameSettledMs)),
      },
      deleteMedianMs: {
        startAnswered: mid(numbers((round) => deleteOf(round).startAnsweredMs)),
        ssrStopsPage: mid(numbers((round) => deleteOf(round).ssrStopsPageMs)),
        frameShowsHome: mid(
          numbers((round) => deleteOf(round).frameShowsHomeMs),
        ),
        frameSettled: mid(numbers((round) => deleteOf(round).frameSettledMs)),
      },
      perRound: rounds.map((round) => ({
        add: [
          addOf(round).startAnsweredMs,
          addOf(round).ssrHasPageMs,
          addOf(round).frameShowsPageMs,
        ],
        delete: [
          deleteOf(round).startAnsweredMs,
          deleteOf(round).ssrStopsPageMs,
          deleteOf(round).frameShowsHomeMs,
        ],
      })),
      previewServerLines: previewServerLines.map((line) => line.text),
    };
    console.log(`SPIKE-F3-SUMMARY ${JSON.stringify(summary)}`);
    test.info().annotations.push({
      type: "spike-f3",
      description: JSON.stringify({ summary, rounds }),
    });

    // The spike passes when it measured: every round added a page the
    // preview's server rendered, and deleted it again.
    for (const round of rounds) {
      expect
        .soft(addOf(round).ssrHasPageMs, `round ${round.round}: SSR has the page`)
        .not.toBeNull();
      expect
        .soft(
          deleteOf(round).ssrStopsPageMs,
          `round ${round.round}: SSR stops serving the page`,
        )
        .not.toBeNull();
    }
  });
});
