// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CAPTURE_STATE_GLOBAL,
  captureSettleScript,
  type CapturePageState,
} from "./capture-settle-script";

const LIMIT_MS = 10_000;

function state(): CapturePageState {
  return (globalThis as unknown as Record<string, () => CapturePageState>)[
    CAPTURE_STATE_GLOBAL
  ]();
}

/** Runs the script in this page; the global is per document in a browser. */
function start(): void {
  const source = captureSettleScript(LIMIT_MS).replace(
    "value: () =>",
    "configurable: true, value: () =>",
  );
  new Function(source)();
}

describe("captureSettleScript", () => {
  const getContext = HTMLCanvasElement.prototype.getContext;
  let images: { complete: boolean; getBoundingClientRect: () => object }[];
  let animations: object[];

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        "setInterval",
        "clearInterval",
        "performance",
        "requestAnimationFrame",
      ],
    });
    performance.getEntriesByType ??= () => [];
    images = [];
    animations = [];
    vi.spyOn(document, "images", "get").mockImplementation(
      () => images as unknown as HTMLCollectionOf<HTMLImageElement>,
    );
    document.getAnimations = () => animations as Animation[];
    HTMLCanvasElement.prototype.getContext = (() => null) as never;
  });

  afterEach(() => {
    HTMLCanvasElement.prototype.getContext = getContext;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const image = (complete: boolean, top: number) => ({
    complete,
    getBoundingClientRect: () => ({
      width: 10,
      height: 10,
      top,
      left: 0,
      bottom: top + 10,
      right: 10,
    }),
  });

  it("is ready after a quiet second", async () => {
    start();
    await vi.advanceTimersByTimeAsync(900);
    expect(state().ready).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(state().ready).toBe(true);
  });

  it("waits while an opening counter is still running", async () => {
    start();
    for (let count = 0; count < 20; count++) {
      document.body.textContent = String(count);
      await vi.advanceTimersByTimeAsync(200);
      expect(state().ready).toBe(false);
    }
    await vi.advanceTimersByTimeAsync(1_100);
    expect(state().ready).toBe(true);
  });

  it("waits for an image on the first screen, not for one below it", async () => {
    images = [image(false, 0), image(false, 50_000)];
    start();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(state().ready).toBe(false);
    images[0].complete = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(state().ready).toBe(true);
  });

  it("waits for an animation that ends, not for an endless one", async () => {
    const running = (endTime: number) => ({
      playState: "running",
      effect: { getComputedTiming: () => ({ endTime }) },
    });
    animations = [running(Infinity), running(500)];
    start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(state().ready).toBe(false);
    animations = [running(Infinity)];
    await vi.advanceTimersByTimeAsync(100);
    expect(state().ready).toBe(true);
  });

  it("does not take a blocked page for a quiet one", async () => {
    start();
    await vi.advanceTimersByTimeAsync(300);
    // The main thread stops for 5 s: time passes and no timer runs.
    const blockedUntil = performance.now() + 5_000;
    const now = vi.spyOn(performance, "now").mockReturnValue(blockedUntil);
    await vi.advanceTimersByTimeAsync(100);
    now.mockRestore();
    expect(state().ready).toBe(false);
  });

  it("does not take a page that is not being drawn for a quiet one", async () => {
    vi.stubGlobal("requestAnimationFrame", () => 0);
    start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state().ready).toBe(false);
    vi.unstubAllGlobals();
  });

  it("stops waiting at the limit for a page that never rests", async () => {
    start();
    for (let elapsed = 0; elapsed <= LIMIT_MS; elapsed += 200) {
      document.body.textContent = String(elapsed);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(state().ready).toBe(true);
  });

  it("reports a page that asked for WebGL and got none", () => {
    start();
    document.createElement("canvas").getContext("2d");
    expect(state().needsWebGl).toBe(false);
    document.createElement("canvas").getContext("webgl2");
    expect(state().needsWebGl).toBe(true);
  });
});
