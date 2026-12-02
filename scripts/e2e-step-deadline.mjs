// @ts-check
/**
 * The runner's own deadline, for a step whose platform limit cannot reach it.
 *
 * In a job with `container:`, GitHub runs each step through `docker exec`, and
 * a step's `timeout-minutes` signals that `docker exec` client on the host, not
 * the processes inside the container. The runner never hears it: the step runs
 * on until the job's own limit, the job is force-cancelled, and the `if:
 * always()` upload never runs (CI run 46852513861, Editor E2E full Start shard
 * 3/3: 39 minutes, a cut-off log and no artifact). So the step's limit has to be
 * enforced from inside, by the runner, below the step's own limit.
 *
 * Playwright's `globalTimeout` was the first candidate and is not enough on its
 * own: it bounds only the Playwright process, while the runner also starts and
 * waits for the dev server and sidecar, verifies the client lane and the
 * published release after the suite, and tears everything down — any of which
 * can be where a step hangs — and it has nothing outside Playwright to enforce
 * it if Playwright itself is what is wedged. What it does on expiry is what this
 * asks of Playwright too: an interrupt, after which the reporters finish and the
 * JSON report is written. SIGINT to the suite's process group is that same
 * interrupt (it is what Ctrl-C sends), so the report is kept either way.
 *
 * At the deadline: interrupt the suite and give it `INTERRUPT_GRACE_MS` to
 * write its reports and exit; then the runner's ordinary teardown and a failing
 * exit. Should either of those hang, `force` runs `TEARDOWN_GRACE_MS` later
 * regardless. The whole of it ends within `STEP_DEADLINE_ALLOWANCE_MS` of the
 * deadline, which ci-workflow.test.mjs keeps below each step's own limit.
 */

/** Minutes from the runner's start; unset means no deadline (local runs). */
export const STEP_DEADLINE_VAR = "MORPH_E2E_STEP_DEADLINE_MINUTES";
/** How long an interrupted suite gets to write its reports and exit. */
export const INTERRUPT_GRACE_MS = 30_000;
/** How long the teardown after it gets before the run is ended outright. */
export const TEARDOWN_GRACE_MS = 60_000;
/** From the deadline to the runner's exit, at most. */
export const STEP_DEADLINE_ALLOWANCE_MS =
  INTERRUPT_GRACE_MS + TEARDOWN_GRACE_MS;

/**
 * The deadline in milliseconds, or null when none is set. A value that is set
 * but is not a positive number of minutes is refused rather than ignored: a
 * misspelt deadline would otherwise turn the guard off without a word.
 * @param {Record<string, string | undefined>} env
 * @returns {number | null}
 */
export function readStepDeadlineMs(env) {
  const raw = env[STEP_DEADLINE_VAR];
  if (raw === undefined || raw === "") return null;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error(
      `${STEP_DEADLINE_VAR} must be a positive number of minutes, got ${JSON.stringify(raw)}`,
    );
  }
  return Math.round(minutes * 60_000);
}

/**
 * Arms the deadline. Returns a disarm function.
 *
 * The timers are not unref'd: a run that is waiting on something with no live
 * handle would otherwise end with exit 0 and no report, which is the outcome
 * this exists to prevent. Every finished run exits explicitly, so a pending
 * deadline never holds one open.
 *
 * @param {{
 *   afterMs: number,
 *   interrupt: () => Promise<unknown>,
 *   finish: () => Promise<unknown>,
 *   force: () => void,
 *   log?: (message: string) => void,
 *   interruptGraceMs?: number,
 *   teardownGraceMs?: number,
 * }} options
 */
export function armStepDeadline({
  afterMs,
  interrupt,
  finish,
  force,
  log = (message) => console.error(`[e2e] ${message}`),
  interruptGraceMs = INTERRUPT_GRACE_MS,
  teardownGraceMs = TEARDOWN_GRACE_MS,
}) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let forceTimer = null;
  const timer = setTimeout(async () => {
    log(
      `STEP_DEADLINE: ${Math.round(afterMs / 1000)} s reached; interrupting the suite so its reports are written, then tearing down`,
    );
    // Armed before anything that could hang, so nothing below can delay it.
    forceTimer = setTimeout(() => {
      log(
        `STEP_DEADLINE: teardown still running ${Math.round((interruptGraceMs + teardownGraceMs) / 1000)} s after the deadline; ending the run`,
      );
      force();
    }, interruptGraceMs + teardownGraceMs);
    await settlesWithin(Promise.resolve().then(interrupt), interruptGraceMs);
    // A teardown that fails still has `force` behind it.
    await Promise.resolve()
      .then(finish)
      .catch((error) =>
        log(
          `STEP_DEADLINE: teardown failed: ${error instanceof Error ? error.message : error}`,
        ),
      );
  }, afterMs);
  return () => {
    clearTimeout(timer);
    if (forceTimer) clearTimeout(forceTimer);
  };
}

/**
 * Resolves once `promise` settles (either way) or `ms` has passed.
 * @param {Promise<unknown>} promise
 * @param {number} ms
 */
function settlesWithin(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve(undefined);
    };
    promise.then(done, done);
  });
}
