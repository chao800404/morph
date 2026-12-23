import { previewScrollPixel } from "@/lib/storefront/editor/preview-protocol";
import type {
  EditorToPreviewMessage,
  PreviewScrollMetrics,
  PreviewToEditorMessage,
} from "@/lib/storefront/editor/preview-protocol";
import { CANVAS_TOP_INSET } from "./editor-canvas-geometry";

export type CanvasMode = "canvas" | "device";
type Reason = Extract<
  EditorToPreviewMessage,
  { type: "morph:storefront-preview-scroll-to" }
>["reason"];
export function frameBox(
  mode: CanvasMode,
  height: number,
  preset: number,
  scale: number,
) {
  return mode === "device" || height <= CANVAS_TOP_INSET
    ? preset
    : Math.max(1, Math.round((height - CANVAS_TOP_INSET) / scale));
}

// Free canvas pins use the existing optional element key as their versioned
// page anchor. Keep positionY in percent for clients without this convention.
export function pinAnchor(y: number, height: number) {
  return "page:v1:" + y.toFixed(3) + ":" + Math.round(height);
}
export function pinTop(
  key: string | null | undefined,
  percent: number,
  height: number,
) {
  const match = key?.match(/^page:v1:(\d{1,7}(?:\.\d{1,3})?):(\d{1,7})$/);
  if (
    match &&
    Number(match[1]) <= Number(match[2]) &&
    Number(match[2]) <= 1_000_000
  )
    return Math.min(height, Number(match[1]));
  return (percent / 100) * height;
}

type Placement = (y: number, key: string) => void;
/** Called only after the existing channel and document verdict. No editor
 * write or navigation is reachable from telemetry. */
export function createCanvasSession(
  send: (m: EditorToPreviewMessage) => void,
  paint: (m: PreviewScrollMetrics | null) => void,
) {
  let doc: string | null = null,
    epoch: number | null = null,
    route: string | null = null;
  let active = false,
    legacy = false,
    timedOut = false,
    sequence = 0,
    request = 0;
  let metrics: PreviewScrollMetrics | null = null;
  // The bridge samples a navigation in its next animation frame, which can
  // reach the editor before that epoch's structure. Held until it arrives.
  let early: PreviewScrollMetrics | null = null;
  let previous: { route: string; y: number } | null = null;
  // A position sent to the page that it has not answered yet. An Astro page
  // reloads on every edit, so the next document can come before the answer.
  let restoring: { route: string; y: number } | null = null;
  let attempts = 0;
  let pending: { rootGeneration: number; y: number; reason: Reason } | null =
    null;
  // The last target sent, until a report settles it (echoes its intent id or
  // a later one). Relative input builds on it, not on a report from before.
  let sent: { id: number; y: number } | null = null;
  let pin: { id: number; place: Placement } | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let raf: number | null = null;
  function cancel() {
    if (raf !== null) cancelAnimationFrame(raf);
    raf = null;
    pending = null;
    sent = null;
    pin = null;
    clearTimeout(retry);
    request = 0;
    attempts = 0;
  }
  function flush() {
    if (raf !== null) cancelAnimationFrame(raf);
    raf = null;
    if (
      pending &&
      doc &&
      epoch !== null &&
      active &&
      pending.rootGeneration === metrics?.rootGeneration
    ) {
      send({
        type: "morph:storefront-preview-scroll-to",
        previewDocument: doc,
        frameNavigationEpoch: epoch,
        ...pending,
        intentId: ++sequence,
        y: previewScrollPixel(pending.y),
      });
      sent = { id: sequence, y: pending.y };
    }
    pending = null;
  }
  function to(y: number, reason: Reason) {
    previous = null;
    restoring = null;
    if (!metrics || metrics.root === "unavailable" || !Number.isFinite(y))
      return;
    pending = {
      rootGeneration: metrics.rootGeneration,
      y: Math.max(0, Math.min(metrics.scrollHeight - metrics.innerHeight, y)),
      reason,
    };
    if (raf === null) raf = requestAnimationFrame(flush);
  }
  function activate() {
    if (!doc || epoch === null || active || !request) return;
    if (++attempts > 3) {
      // Remain on the legacy layout. A late verified ack is still valid
      // because its sender may have torn down the legacy reporter already.
      // The bridge said it supports this; it may only be slow.
      legacy = true;
      timedOut = true;
      paint(null);
      return;
    }
    send({
      type: "morph:storefront-preview-activate-viewport-frame",
      previewDocument: doc,
      frameNavigationEpoch: epoch,
      requestId: request,
    });
    retry = setTimeout(activate, 1000);
  }
  function detach() {
    if (route && metrics && metrics.root !== "unavailable" && metrics.y > 0)
      previous = { route, y: metrics.y };
    else if (restoring) previous = restoring;
    // Otherwise a position still waiting for a tall enough page waits on.
    restoring = null;
    cancel();
    doc = null;
    epoch = null;
    metrics = null;
    early = null;
    active = false;
    legacy = false;
    timedOut = false;
    route = null;
  }
  function receive(m: PreviewToEditorMessage) {
    if (!doc || epoch === null) return;
    if (m.type === "morph:storefront-preview-viewport-frame-active") {
      if (
        !request ||
        m.requestId !== request ||
        m.frameNavigationEpoch !== epoch
      )
        return;
      clearTimeout(retry);
      request = 0;
      legacy = false;
      timedOut = false;
      active = true;
      paint(null);
    } else if (
      active &&
      m.type === "morph:storefront-preview-scroll-metrics" &&
      m.frameNavigationEpoch > epoch
    ) {
      if (!early || m.frameNavigationEpoch >= early.frameNavigationEpoch)
        early = m;
    } else if (
      active &&
      m.type === "morph:storefront-preview-scroll-metrics" &&
      m.frameNavigationEpoch === epoch
    ) {
      if (metrics && m.rootGeneration < metrics.rootGeneration) return;
      if (metrics && metrics.rootGeneration !== m.rootGeneration) {
        pending = null;
        sent = null;
        previous = null;
        restoring = null;
        pin = null;
      }
      if (sent && m.intentId !== undefined && m.intentId >= sent.id) {
        sent = null;
        restoring = null;
      }
      metrics = m;
      paint(m);
      if (!m.canRestore || m.y !== 0 || m.cause === "nav")
        previous = restoring = null;
      if (previous && m.scrollHeight - m.innerHeight >= previous.y) {
        const target = previous;
        to(target.y, "restore");
        restoring = target;
      }
    } else if (
      active &&
      m.type === "morph:storefront-preview-pin-sample" &&
      m.frameNavigationEpoch === epoch &&
      pin?.id === m.requestId
    ) {
      const { place } = pin;
      pin = null;
      if (m.hit)
        place(
          (m.documentY / m.scrollHeight) * 100,
          pinAnchor(m.documentY, m.scrollHeight),
        );
    }
  }
  return {
    get active() {
      return active;
    },
    get legacy() {
      return legacy;
    },
    /** Legacy because a supporting bridge never acknowledged, not an old one. */
    get timedOut() {
      return timedOut;
    },
    get metrics() {
      return metrics;
    },
    ready(id: string | null, supported: boolean) {
      if (supported && doc === id && id && active) return;
      detach();
      doc = supported ? id : null;
      legacy = !doc;
      paint(null);
    },
    structure(next: number | undefined, path: string | null) {
      if (!doc || next === undefined || (epoch !== null && next <= epoch))
        return;
      if (
        epoch !== null ||
        !path ||
        previous?.route !== path ||
        path.includes("$")
      )
        previous = null;
      restoring = null;
      cancel();
      epoch = next;
      route = path;
      metrics = null;
      const held = early?.frameNavigationEpoch === next ? early : null;
      if (early && early.frameNavigationEpoch <= next) early = null;
      paint(null);
      if (!active) {
        request = ++sequence;
        activate();
      } else if (held) receive(held);
    },
    receive,
    sample(x: number, y: number, place: Placement) {
      if (!doc || epoch === null || !active) return;
      pin = { id: ++sequence, place };
      send({
        type: "morph:storefront-preview-sample-pin",
        previewDocument: doc,
        frameNavigationEpoch: epoch,
        requestId: pin.id,
        x,
        y,
      });
    },
    zoomAt(pointerY: number, from: number, toScale: number) {
      this.by(pointerY * (1 / from - 1 / toScale));
    },
    by(delta: number) {
      to((pending?.y ?? sent?.y ?? metrics?.y ?? 0) + delta, "outer");
    },
    to,
    flush,
    dispose: detach,
  };
}
