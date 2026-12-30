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
 * What happens inside a canvas changes nothing in the document. So while one
 * is on the first screen, a download still open (the model, its textures) and
 * geometry, textures or shaders still being handed to WebGL count as changes
 * too, and the quiet lasts longer: a model is unpacked between the two. The
 * capture passes in the open downloads, because a page cannot see them.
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
  const QUIET_MS = 1000, CANVAS_QUIET_MS = 2000, STALLED_MS = 400, LIMIT_MS = ${Math.trunc(limitMs)};
  const started = performance.now();
  let changedAt = started, tickedAt = started, drawnAt = started, ready = false, needsWebGl = false;

  const canvases = new Set();
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
    const context = getContext.call(this, type, ...rest);
    if (!context && /webgl/.test(String(type))) needsWebGl = true;
    if (context) canvases.add(this);
    return context;
  };
  const { transferControlToOffscreen } = HTMLCanvasElement.prototype;
  if (transferControlToOffscreen) {
    HTMLCanvasElement.prototype.transferControlToOffscreen = function () {
      canvases.add(this);
      return transferControlToOffscreen.call(this);
    };
  }
  for (const name of ["WebGLRenderingContext", "WebGL2RenderingContext"]) {
    const prototype = globalThis[name] && globalThis[name].prototype;
    for (const method of ["bufferData", "texImage2D", "texSubImage2D", "texImage3D", "texSubImage3D",
      "compressedTexImage2D", "compressedTexSubImage2D", "linkProgram"]) {
      const upload = prototype && prototype[method];
      if (!upload) continue;
      prototype[method] = function (...args) {
        if (canvases.has(this.canvas) || !this.canvas) changedAt = performance.now();
        return upload.apply(this, args);
      };
    }
  }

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
  const canvasOnScreen = () => [...canvases].some(onScreen);
  const busy = (now) =>
    document.readyState !== "complete" ||
    (document.fonts && document.fonts.status === "loading") ||
    [...document.images].some((image) => !image.complete && onScreen(image)) ||
    [...document.querySelectorAll("video")].some((video) =>
      video.currentSrc && !video.error && video.readyState < 2 && onScreen(video)) ||
    (document.getAnimations ? document.getAnimations() : []).some((animation) =>
      animation.playState === "running" && animation.effect &&
      animation.effect.getComputedTiming().endTime !== Infinity) ||
    now - changedAt < (canvasOnScreen() ? CANVAS_QUIET_MS : QUIET_MS);

  const timer = setInterval(() => {
    const now = performance.now();
    if (now - tickedAt > STALLED_MS || now - drawnAt > STALLED_MS) changedAt = now;
    tickedAt = now;
    if (busy(now) && now - started < LIMIT_MS) return;
    clearInterval(timer);
    ready = true;
  }, 100);

  Object.defineProperty(globalThis, "${CAPTURE_STATE_GLOBAL}", {
    value: (scripts, others) => {
      if (scripts > 0 || (others > 0 && canvasOnScreen())) changedAt = performance.now();
      const [entry] = performance.getEntriesByType("navigation");
      return { ready, needsWebGl, status: (entry && entry.responseStatus) || 0 };
    },
  });
})();`;
}
