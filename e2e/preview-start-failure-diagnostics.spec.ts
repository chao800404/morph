import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { expect, test, type Page, type Response } from "@playwright/test";

import { themeToolchainForFramework } from "../src/lib/storefront/theme-framework/theme-toolchains";
import { decodeServerFnResult, isServerFunctionCall } from "./helpers";
import { stopPreviewServer } from "./helpers/preview-server-stop";
import { openEditor, signedInPage } from "./native-acceptance";
import {
  removeThemeFiles,
  themeScopeFromEditorPath,
  writeThemeFiles,
  type ThemeScope,
} from "./native-compat";

/**
 * The failure diagnostics of a Live Preview whose dev server never served,
 * on a real container (handoff/2026-12-11/starter-upgrade-timeout.md).
 *
 * A Vite that never answers the start's probe used to leave nothing behind:
 * no output, no listener, no process state. The start now records, before it
 * fails closed, the tail of the process's own stdout/stderr, the listener on
 * the preview port, the process tree and one classification. This proves it
 * through the real Sandbox image, the real SDK and the same serve-gated launch
 * (`sh -c 'gate && exec <toolchain>/node_modules/.bin/vite ...'`), for both
 * failures a start can meet:
 *
 * (a) the dev server prints a marker and exits before it serves:
 *     PREVIEW_SERVER_EXITED, classified `exited`, the marker in the record;
 * (b) the dev server binds the preview port and never answers:
 *     PREVIEW_SERVER_TIMEOUT after the full ready wait (180 s; no shorter
 *     setting exists for a container start), classified
 *     `listening-not-serving`, the marker in the record.
 *
 * The fault: a Theme's source cannot make Vite fail before it serves on this
 * platform (the generated vite.config is platform-owned, and the probe is
 * answered before Start loads any Theme module), and the product has no
 * fault switch (none is added). So the spec puts it in the container itself,
 * as the two-tab spec reads it: `docker exec` replaces the toolchain's
 * `.bin/vite` with a small Node script for one start, and restores it after.
 * The start that meets it is a real one: a Theme source change, then the
 * editor opened, so the start restarts its dev server through the gate.
 *
 * Evidence: the start's answer (reference only; the cause never reaches the
 * browser), and the dev server's `storefront.preview.start` and
 * `[preview-observe]` lines the runner keeps in `preview-start.log`
 * (MORPH_E2E_STATE_DIR, copied beside the report for CI).
 */

const STATE_DIR = process.env.MORPH_E2E_STATE_DIR;
const TRANSPORT = process.env.E2E_EXPECT_PREVIEW_TRANSPORT;
const PREVIEW_RUNTIME = process.env.MORPH_E2E_PREVIEW_RUNTIME;
const EDITOR_PATH = process.env.E2E_EDITOR_PATH;

test.skip(
  !EDITOR_PATH || !STATE_DIR,
  "Run through scripts/run-editor-e2e.mjs: this reads the run's own dev server record.",
);
test.skip(
  TRANSPORT !== "cloudflare-sandbox",
  "The fault is put in the Sandbox container; run with MORPH_E2E_TRANSPORT=cloudflare-sandbox.",
);
test.skip(
  PREVIEW_RUNTIME !== "start",
  "Written against the full Start preview's start; run with MORPH_E2E_PREVIEW_RUNTIME=start.",
);

const run = promisify(execFile);

/** THEME_PREVIEW_SERVER_PORT. */
const DEV_PORT = 5173;
/** What a container start may take before its ready wait (180 s) begins. */
const START_ANSWER_TIMEOUT_MS = 330_000;
/** Above the diagnostics' own bound (3 s): its parallel steps and logging. */
const DIAGNOSTICS_SLACK_MS = 1_000;
/** Ready wait end to the answer: diagnostics, then fail-closed's marker. */
const FAILURE_ANSWER_AFTER_WAIT_MS = 30_000;

/** One shell command, with fd 3 closed (see preview-start-two-tab-race). */
async function bash(script: string, args: string[] = []): Promise<string> {
  const { stdout } = await run("bash", ["-c", `${script} 3>&-`, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/** This run's preview containers (never a developer's `workerd-morph-…`). */
async function previewContainers(): Promise<string[]> {
  const listed = await bash(
    'docker ps --filter "name=^workerd-morph-e2e-" --format "{{.ID}} {{.Names}}"',
  );
  return listed
    .split("\n")
    .map((line) => line.trim())
    .filter((row) => row.includes("-PreviewSandbox-") && !row.endsWith("-proxy"))
    .map((row) => row.split(" ")[0]!);
}

/**
 * The `.bin/vite` a Start preview launches: the registry's toolchain for
 * the framework, as the start itself resolves it (`devServerCommand`).
 */
const VITE_BIN = `${themeToolchainForFramework("tanstack-start").root}/node_modules/.bin/vite`;

/** Whether `bin` is in the container, as a file or a link. */
async function binPresent(container: string, bin: string): Promise<boolean> {
  return bash('docker exec "$0" sh -c \'[ -e "$1" ] || [ -L "$1" ]\' sh "$1"', [
    container,
    bin,
  ]).then(
    () => true,
    () => false,
  );
}

const ORIGINAL_SUFFIX = ".morph-e2e-original";

/** Puts `script` where `bin` is, keeping the original beside it once. */
async function installFault(container: string, bin: string, script: string) {
  await bash(
    'docker exec "$0" sh -c \'set -e; b="$1"; [ -e "$b$3" ] || [ -L "$b$3" ] || mv "$b" "$b$3"; printf "%s" "$2" > "$b"; chmod 755 "$b"\' sh "$1" "$2" "$3"',
    [container, bin, script, ORIGINAL_SUFFIX],
  );
}

/** The original `.bin/vite` back, if a fault replaced it. */
async function restoreBin(container: string, bin: string) {
  await bash(
    'docker exec "$0" sh -c \'b="$1"; if [ -e "$b$2" ] || [ -L "$b$2" ]; then mv -f "$b$2" "$b"; fi\' sh "$1" "$2"',
    [container, bin, ORIGINAL_SUFFIX],
  );
}

/**
 * What `bin` is, to compare before and after: its link target (empty for a
 * file), the SHA-256 of what it resolves to, and whether a kept original is
 * still beside it.
 */
async function binIdentity(container: string, bin: string): Promise<string> {
  const out = await bash(
    'docker exec "$0" sh -c \'b="$1"; printf "link=%s\\n" "$(readlink "$b" || true)"; printf "sha256=%s\\n" "$(sha256sum "$(readlink -f "$b")" | cut -d" " -f1)"; if [ -e "$b$2" ] || [ -L "$b$2" ]; then echo kept=yes; else echo kept=no; fi\' sh "$1" "$2"',
    [container, bin, ORIGINAL_SUFFIX],
  );
  return out.trim();
}

/** (a): says so on both streams, then exits before it serves. */
const exitingVite = (marker: string) => `#!/usr/bin/env node
console.log(${JSON.stringify(`${marker} stdout`)});
console.error(${JSON.stringify(`${marker} stderr`)});
process.exit(3);
`;

/**
 * (b): says so, binds the preview port, and never answers a request. A probe
 * that gives up resets its connection; that socket error is ignored, or it
 * would end the process (measured: ECONNRESET, exit 1, on the first run).
 */
const silentVite = (marker: string) => `#!/usr/bin/env node
console.log(${JSON.stringify(`${marker} stdout`)});
require("net")
  .createServer((socket) => socket.on("error", () => {}))
  .listen(${DEV_PORT}, "0.0.0.0");
`;

type StartAnswer = { success: boolean; error: string | null; reference: string | null };

const isStart = (response: Response) =>
  isServerFunctionCall(response.url(), "startThemePreviewServer");

async function startAnswer(response: Response): Promise<StartAnswer> {
  const result = decodeServerFnResult(await response.text()) as {
    success?: unknown;
    error?: unknown;
    message?: unknown;
  };
  const message = typeof result.message === "string" ? result.message : "";
  return {
    success: result.success === true,
    error: typeof result.error === "string" ? result.error : null,
    reference: /\(reference ([0-9a-f]{8})\)/.exec(message)?.[1] ?? null,
  };
}

type FailureRecord = {
  traceId: string;
  stage: string;
  errorMessage: string | null;
  attemptId: string | null;
  logs: string[];
};

type ObserveEvent = { at: string; attemptId?: string } & Record<string, unknown>;

/** The JSON a dev server line carries, from its first brace. */
function jsonOf(line: string): Record<string, unknown> | null {
  const start = line.indexOf("{");
  if (start < 0) return null;
  try {
    return JSON.parse(line.slice(start)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function previewStartLines(): Promise<string[]> {
  const text = await readFile(path.join(STATE_DIR!, "preview-start.log"), "utf8").catch(
    () => "",
  );
  return text.split("\n").filter(Boolean);
}

/** The start's failure line, by the reference its answer carried. */
async function failureRecord(reference: string): Promise<FailureRecord> {
  let found: FailureRecord | null = null;
  await expect
    .poll(
      async () => {
        for (const line of await previewStartLines()) {
          if (!line.includes('"scope":"storefront.preview.start"')) continue;
          const parsed = jsonOf(line);
          if (parsed?.traceId === reference) {
            found = parsed as unknown as FailureRecord;
            return true;
          }
        }
        return false;
      },
      { timeout: 30_000, message: `the dev server logged the failure ${reference}` },
    )
    .toBe(true);
  return found!;
}

/** The `[preview-observe] <event>` line of one attempt. */
async function observeEvent(event: string, attemptId: string): Promise<ObserveEvent> {
  let found: ObserveEvent | null = null;
  await expect
    .poll(
      async () => {
        for (const line of await previewStartLines()) {
          if (!line.includes(`[preview-observe] ${event} {`)) continue;
          const parsed = jsonOf(line) as ObserveEvent | null;
          if (parsed?.attemptId === attemptId) {
            found = parsed;
            return true;
          }
        }
        return false;
      },
      { timeout: 30_000, message: `the dev server logged ${event} for ${attemptId}` },
    )
    .toBe(true);
  return found!;
}

/** Opens the editor and returns the answer of the start it sends. */
async function startThroughEditor(page: Page): Promise<StartAnswer> {
  const answered = page.waitForResponse(isStart, { timeout: START_ANSWER_TIMEOUT_MS });
  await openEditor(page);
  return startAnswer(await answered);
}

const CLASSIFICATION = "[failure diagnostics] classification: ";

test.describe("a Live Preview whose dev server never served, on the container", () => {
  test.setTimeout(20 * 60_000);

  test("records the dev server's own output and how it failed: (a) exited before serving, (b) listening but never serving", async ({
    browser,
  }) => {
    const scope: ThemeScope = themeScopeFromEditorPath(EDITOR_PATH!);
    const tag = randomUUID().slice(0, 8);
    const probeFile = `src/components/FailureDiagnosticsProbe${tag}.tsx`;
    const evidence: Record<string, unknown> = { tag };
    const page = await signedInPage(browser);
    let container = "";
    let bin = "";
    let originalBin = "";
    let bodyFailed = false;

    try {
      // A serving preview: one container, and the .bin/vite it launched.
      const first = await startThroughEditor(page);
      expect(first.success, `the first start serves (${first.error})`).toBe(true);
      await expect
        .poll(
          async () => {
            const listed = await previewContainers();
            container = listed.length === 1 ? listed[0]! : "";
            return listed.length;
          },
          { timeout: 120_000, message: "one preview container" },
        )
        .toBe(1);
      evidence.container = container;
      evidence.bin = VITE_BIN;
      expect(
        await binPresent(container, VITE_BIN),
        `the container has the toolchain's ${VITE_BIN}`,
      ).toBe(true);
      originalBin = await binIdentity(container, VITE_BIN);
      evidence.originalBin = originalBin;
      expect(originalBin, "no fault of an earlier run is in place").toContain("kept=no");
      bin = VITE_BIN;
      await page.goto("/", { waitUntil: "domcontentloaded" });

      const cases = [
        {
          name: "exited",
          marker: `MORPH_E2E_FAULT_EXIT_${tag}`,
          script: exitingVite,
          streams: ["stdout", "stderr"],
          code: "PREVIEW_SERVER_EXITED",
          classification: "exited",
          waitOutcome: "exited",
        },
        {
          name: "listening-not-serving",
          marker: `MORPH_E2E_FAULT_SILENT_${tag}`,
          script: silentVite,
          streams: ["stdout"],
          code: "PREVIEW_SERVER_TIMEOUT",
          classification: "listening-not-serving",
          waitOutcome: "timeout",
        },
      ] as const;

      for (const [index, fault] of cases.entries()) {
        await installFault(container, bin, fault.script(fault.marker));
        // A Theme source change: the next start lays the workspace out
        // again and restarts its dev server, through the serve gate, as the
        // faulty `.bin/vite`. (After (a) the workspace is marked dirty, which
        // restarts it too; a second change keeps the two cases alike.)
        const saved = await writeThemeFiles(page, scope, [
          {
            path: probeFile,
            content: `export default function FailureDiagnosticsProbe() {\n  return <span>${tag} ${index}</span>;\n}\n`,
          },
        ]);
        expect(saved.success, `the probe file is saved (${saved.message})`).toBe(true);

        const answer = await startThroughEditor(page);
        evidence[`${fault.name}.answer`] = answer;
        expect(answer.success, `${fault.name}: the start fails`).toBe(false);
        expect(answer.reference, `${fault.name}: the failure carries a reference`).not.toBeNull();

        const record = await failureRecord(answer.reference!);
        evidence[`${fault.name}.record`] = record;
        // The answer's cause is the one it had before diagnostics existed.
        expect(record.stage).toBe("preview-server-start");
        expect(record.errorMessage ?? "").toContain(`${fault.code}:`);
        // The dev server's own output, from the container.
        for (const stream of fault.streams) {
          expect(
            record.logs.some((line) => line.includes(`${fault.marker} ${stream}`)),
            `${fault.name}: the record holds the dev server's ${stream} marker`,
          ).toBe(true);
        }
        const classified = record.logs.find((line) => line.startsWith(CLASSIFICATION));
        expect(classified, `${fault.name}: the record has a classification line`).toBeDefined();
        expect(classified!.slice(CLASSIFICATION.length).split(" ")[0]).toBe(
          fault.classification,
        );

        // Bounded: the diagnostics took at most their own limit, and the
        // answer came soon after the ready wait ended.
        expect(record.attemptId, `${fault.name}: the record names its attempt`).not.toBeNull();
        const diagnostics = await observeEvent("failure-diagnostics", record.attemptId!);
        const started = await observeEvent("start", record.attemptId!);
        evidence[`${fault.name}.diagnostics`] = {
          ...diagnostics,
          lines: undefined,
        };
        expect(diagnostics.waitOutcome).toBe(fault.waitOutcome);
        const diagnosticsMs = Number(diagnostics.diagnosticsMs);
        const boundMs = Number(diagnostics.diagnosticsTimeoutMs);
        expect(Number.isFinite(diagnosticsMs) && Number.isFinite(boundMs)).toBe(true);
        expect(
          diagnosticsMs,
          `${fault.name}: diagnostics within their bound (${boundMs} ms)`,
        ).toBeLessThanOrEqual(boundMs + DIAGNOSTICS_SLACK_MS);
        const waitEndedAt = Date.parse(diagnostics.at) - diagnosticsMs;
        const afterWaitMs = Date.parse(started.at) - waitEndedAt;
        evidence[`${fault.name}.answerAfterReadyWaitMs`] = afterWaitMs;
        expect(
          afterWaitMs,
          `${fault.name}: answered within ${FAILURE_ANSWER_AFTER_WAIT_MS} ms of the ready wait`,
        ).toBeLessThanOrEqual(FAILURE_ANSWER_AFTER_WAIT_MS);

        await restoreBin(container, bin);
        await page.goto("/", { waitUntil: "domcontentloaded" });
      }
    } catch (error) {
      bodyFailed = true;
      throw error;
    } finally {
      // Every step is attempted whatever an earlier one did, each outcome
      // is recorded, and a cleanup that did not hold fails the test.
      const cleanup: Record<string, string> = {};
      const attempt = async (name: string, step: () => Promise<string>) => {
        try {
          cleanup[name] = await step();
        } catch (error) {
          cleanup[name] = `failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
        }
      };
      if (container && bin) {
        await attempt("binRestored", async () => {
          await restoreBin(container, bin);
          return "ok";
        });
        // Before the stop: the container, and the bin in it, are still there.
        await attempt("binIsOriginal", async () => {
          const now = await binIdentity(container, bin);
          if (now !== originalBin) {
            throw new Error(`bin is ${JSON.stringify(now)}, was ${JSON.stringify(originalBin)}`);
          }
          return "ok";
        });
      }
      await attempt("appPage", async () => {
        await page.goto("/", { waitUntil: "domcontentloaded" });
        return "ok";
      });
      await attempt("probeFileRemoved", async () => {
        const removed = await removeThemeFiles(page, scope, [probeFile]);
        if (!removed.success) throw new Error(`remove answered ${JSON.stringify(removed)}`);
        return "ok";
      });
      // The next spec starts from a fresh container, and this one's goes
      // inside its network window.
      await attempt("previewStopped", async () => {
        await stopPreviewServer(page, scope);
        return "ok";
      });
      await attempt("containersGone", async () => {
        await expect
          .poll(previewContainers, {
            timeout: 120_000,
            message: "no preview container of this spec remains",
          })
          .toEqual([]);
        return "ok";
      });
      evidence.cleanup = cleanup;
      const failedSteps = Object.entries(cleanup).filter(([, outcome]) => outcome !== "ok");
      test.info().annotations.push({
        type: "preview-start-failure-diagnostics",
        description: JSON.stringify(evidence),
      });
      await test.info().attach("preview-start-failure-diagnostics.json", {
        body: JSON.stringify(evidence, null, 2),
        contentType: "application/json",
      });
      await page.context().close();
      // A body that already failed keeps its own error; the cleanup's is in
      // the evidence. Otherwise the cleanup's failure is this test's.
      if (!bodyFailed && failedSteps.length > 0) {
        throw new Error(`CLEANUP_FAILED: ${JSON.stringify(Object.fromEntries(failedSteps))}`);
      }
    }
  });
});
