/**
 * The runner's step deadline (scripts/e2e-step-deadline.mjs), on short clocks.
 *
 * The runner's own wiring is covered against the real runner in
 * run-editor-e2e.test.mjs; this pins the order and the bounds: interrupt, a
 * bounded wait for it, the teardown, and the last resort exactly the
 * allowance after the deadline whatever the first two do.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  INTERRUPT_GRACE_MS,
  STEP_DEADLINE_ALLOWANCE_MS,
  STEP_DEADLINE_VAR,
  TEARDOWN_GRACE_MS,
  armStepDeadline,
  readStepDeadlineMs,
} from "./e2e-step-deadline.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A Node timer can fire up to a millisecond before Date.now() shows its delay
// has passed (libuv rounds its loop clock down to whole milliseconds), so a
// lower bound measured with Date.now() allows that much. CI saw 159 ms for a
// 160 ms allowance.
const TIMER_EARLY_MS = 2;

describe("readStepDeadlineMs", () => {
  it("is off when unset or empty", () => {
    assert.equal(readStepDeadlineMs({}), null);
    assert.equal(readStepDeadlineMs({ [STEP_DEADLINE_VAR]: "" }), null);
  });

  it("reads minutes, fractions included", () => {
    assert.equal(readStepDeadlineMs({ [STEP_DEADLINE_VAR]: "22" }), 1_320_000);
    assert.equal(readStepDeadlineMs({ [STEP_DEADLINE_VAR]: "0.5" }), 30_000);
  });

  it("refuses a value that would silently turn the deadline off", () => {
    for (const value of ["0", "-1", "abc", "22m", "Infinity"]) {
      assert.throws(
        () => readStepDeadlineMs({ [STEP_DEADLINE_VAR]: value }),
        new RegExp(STEP_DEADLINE_VAR),
        value,
      );
    }
  });
});

describe("armStepDeadline", () => {
  it("the allowance is the two graces", () => {
    assert.equal(
      STEP_DEADLINE_ALLOWANCE_MS,
      INTERRUPT_GRACE_MS + TEARDOWN_GRACE_MS,
    );
  });

  it("interrupts first, then tears down, and never forces a run that ended", async () => {
    const events = [];
    armStepDeadline({
      afterMs: 20,
      interruptGraceMs: 200,
      teardownGraceMs: 200,
      log: () => {},
      interrupt: async () => {
        events.push("interrupt");
        await sleep(10);
        events.push("interrupted");
      },
      finish: async () => {
        events.push("finish");
      },
      force: () => events.push("force"),
    })();
    // Disarmed at once: nothing fires.
    await sleep(60);
    assert.deepEqual(events, []);

    const disarm = armStepDeadline({
      afterMs: 20,
      interruptGraceMs: 200,
      teardownGraceMs: 200,
      log: () => {},
      interrupt: async () => {
        events.push("interrupt");
        await sleep(10);
        events.push("interrupted");
      },
      finish: async () => {
        events.push("finish");
      },
      force: () => events.push("force"),
    });
    await sleep(100);
    assert.deepEqual(events, ["interrupt", "interrupted", "finish"]);
    // What the runner's exit does: the process is gone before `force` is due.
    disarm();
    await sleep(450);
    assert.deepEqual(events, ["interrupt", "interrupted", "finish"]);
  });

  it("a suite that ignores the interrupt gets only its grace before the teardown", async () => {
    const events = [];
    const start = Date.now();
    const disarm = armStepDeadline({
      afterMs: 10,
      interruptGraceMs: 150,
      teardownGraceMs: 1_000,
      log: () => {},
      interrupt: () => new Promise(() => {}),
      finish: async () => {
        events.push(["finish", Date.now() - start]);
      },
      force: () => events.push(["force"]),
    });
    await sleep(400);
    disarm();
    assert.equal(events.length, 1);
    assert.equal(events[0][0], "finish");
    assert.ok(
      events[0][1] >= 150 - TIMER_EARLY_MS,
      `teardown began after the grace: ${events[0][1]} ms`,
    );
  });

  it("a teardown that hangs or throws is ended by force at the allowance, not later", async () => {
    for (const finish of [
      () => new Promise(() => {}),
      async () => {
        throw new Error("boom");
      },
    ]) {
      const events = [];
      const logs = [];
      const start = Date.now();
      armStepDeadline({
        afterMs: 10,
        interruptGraceMs: 50,
        teardownGraceMs: 100,
        log: (message) => logs.push(message),
        interrupt: async () => {
          throw new Error("no suite");
        },
        finish,
        force: () => events.push(Date.now() - start),
      });
      await sleep(400);
      assert.equal(events.length, 1, "force ran once");
      assert.ok(
        events[0] >= 160 - TIMER_EARLY_MS && events[0] < 360,
        `force at ${events[0]} ms`,
      );
      assert.match(logs[0], /^STEP_DEADLINE: /);
      assert.ok(logs.some((line) => /ending the run/.test(line)));
    }
  });
});
