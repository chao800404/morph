/** Where the injected script leaves its answer for the capture to poll. */
export const CAPTURE_STATE_GLOBAL = "__morphCaptureState";

export interface CapturePageState {
  /** The page stopped changing, or the limit was reached. */
  ready: boolean;
  /** The page asked for WebGL and this browser had none. */
  needsWebGl: boolean;
  /** HTTP status of the document, 0 when the browser does not say. */
  status: number;
}

/**
 * Runs in the captured page before its own scripts, and decides when the page
 * is worth photographing.
 *
 * "The network went quiet" is not enough: a site with an opening animation is
 * still counting up behind a black screen at that moment. The page is ready
 * when it has loaded, its fonts and first-screen images are in, animations
 * that end have ended, and nothing in the document changed for a second. An
 * animation that never ends is not waited for, and `limitMs` bounds a page
 * that keeps changing.
 *
 * A page whose main thread is blocked (a 3D scene being prepared), or that the
 * browser is not drawing, also shows no changes: a late timer or a missing
 * frame restarts the quiet second instead of passing it.
 *
 * A string, not a function: the bundler rewrites function bodies, and what
 * runs in someone else's page must be exactly what is written here.
 */
export function captureSettleScript(limitMs: number): string {
  return `(() => {
  const QUIET_MS = 1000, STALLED_MS = 400, LIMIT_MS = ${Math.trunc(limitMs)};
  const started = performance.now();
  let changedAt = started, tickedAt = started, drawnAt = started, ready = false, needsWebGl = false;

  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
    const context = getContext.call(this, type, ...rest);
    if (!context && /webgl/.test(String(type))) needsWebGl = true;
    return context;
  };

  new MutationObserver(() => { changedAt = performance.now(); }).observe(document, {
    subtree: true, childList: true, attributes: true, characterData: true,
  });

  const drawn = () => { drawnAt = performance.now(); requestAnimationFrame(drawn); };
  requestAnimationFrame(drawn);

  const onScreen = (element) => {
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 &&
      box.top < innerHeight && box.left < innerWidth;
  };
  const busy = (now) =>
    document.readyState !== "complete" ||
    (document.fonts && document.fonts.status === "loading") ||
    [...document.images].some((image) => !image.complete && onScreen(image)) ||
    [...document.querySelectorAll("video")].some((video) =>
      video.currentSrc && !video.error && video.readyState < 2 && onScreen(video)) ||
    (document.getAnimations ? document.getAnimations() : []).some((animation) =>
      animation.playState === "running" && animation.effect &&
      animation.effect.getComputedTiming().endTime !== Infinity) ||
    now - changedAt < QUIET_MS;

  const timer = setInterval(() => {
    const now = performance.now();
    if (now - tickedAt > STALLED_MS || now - drawnAt > STALLED_MS) changedAt = now;
    tickedAt = now;
    if (busy(now) && now - started < LIMIT_MS) return;
    clearInterval(timer);
    ready = true;
  }, 100);

  Object.defineProperty(globalThis, "${CAPTURE_STATE_GLOBAL}", {
    value: () => {
      const [entry] = performance.getEntriesByType("navigation");
      return { ready, needsWebGl, status: (entry && entry.responseStatus) || 0 };
    },
  });
})();`;
}
