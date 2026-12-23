import { previewScrollPixel } from "@/lib/storefront/editor/preview-protocol";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type {
  EditorToPreviewMessage,
  PreviewScrollMetrics,
} from "@/lib/storefront/editor/preview-protocol";
import { createCanvasSession, type CanvasMode } from "./preview-canvas-session";

/** How the frame sits in the canvas, as its page last reported it. */
export type ViewportCanvasLayout = {
  active: boolean;
  legacy: boolean;
  timedOut?: boolean;
  root?: PreviewScrollMetrics["root"];
  height: number;
};

export function useViewportCanvas(
  key: string | null,
  send: (m: EditorToPreviewMessage) => void,
) {
  const [mode, setMode] = useState<CanvasMode>("canvas");
  const [layout, setLayout] = useState<ViewportCanvasLayout>({
    active: false,
    legacy: false,
    height: 0,
  });
  // What was last set, to skip repeats. Reset with the layout on a new key:
  // an old bridge reports the same legacy state again after a reload.
  const last = useRef("");
  const outer = useRef<HTMLDivElement>(null),
    spacer = useRef<HTMLDivElement>(null),
    pins = useRef<HTMLDivElement>(null);
  const scale = useRef(1);
  const currentMode = useRef(mode);
  const sync = useCallback((m: PreviewScrollMetrics | null) => {
    if (outer.current && spacer.current) {
      const range =
        currentMode.current === "canvas" && m
          ? (m.scrollHeight - m.innerHeight) * scale.current
          : 0;
      spacer.current.style.height = "calc(100% + " + range + "px)";
      outer.current.scrollTop =
        range && m ? previewScrollPixel(m.y * scale.current) : 0;
    }
    if (pins.current)
      pins.current.style.transform = m
        ? "translateY(" + (m.origin - m.y) + "px)"
        : "";
  }, []);
  // A new callback identity does not represent a new preview document.
  const sender = useRef(send);
  useLayoutEffect(() => {
    sender.current = send;
  }, [send]);
  const session = useMemo(() => {
    const instance = createCanvasSession(
      (message) => sender.current(message),
      (m) => {
        sync(m);
        const next = {
          active: instance.active,
          legacy: instance.legacy,
          ...(instance.timedOut ? { timedOut: true } : {}),
          root: m?.root,
          height: m?.scrollHeight ?? 0,
        };
        const id = JSON.stringify(next);
        if (id !== last.current) {
          last.current = id;
          setLayout(next);
        }
      },
    );
    return instance;
  }, [sync]);
  useLayoutEffect(() => {
    last.current = "";
    setLayout({ active: false, legacy: false, height: 0 });
    return () => session.dispose();
  }, [session, key]);
  return {
    mode,
    setMode,
    outer,
    spacer,
    pins,
    session,
    layout,
    scale,
    currentMode,
    sync,
    key,
  };
}

export function useViewportGeometry(
  canvas: ReturnType<typeof useViewportCanvas>,
  viewport: RefObject<HTMLDivElement | null>,
  zoom: number,
) {
  const { mode, layout, session, scale, currentMode, sync, key } = canvas;
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !layout.active) return;
    const read = () => {
      if (node.clientHeight) setHeight(node.clientHeight);
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(node);
    return () => observer.disconnect();
  }, [viewport, layout.active, key]);
  useLayoutEffect(() => {
    currentMode.current = mode;
    scale.current = zoom;
    sync(session.metrics);
  });
  return height;
}
