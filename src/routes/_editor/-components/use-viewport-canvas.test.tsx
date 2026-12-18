import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useViewportCanvas } from "./use-viewport-canvas";

/**
 * The layout state is deduplicated by its serialised value. A reload resets
 * it, so the dedupe memory has to go with it: an old bridge reports the same
 * state again after a reload, and that report must still show its notice.
 */
it("shows an old bridge's notice again after the preview reloads", () => {
  const send = vi.fn();
  const { result, rerender } = renderHook(
    ({ key }) => useViewportCanvas(key, send),
    { initialProps: { key: "preview-1" } },
  );
  act(() => result.current.session.ready(null, false));
  expect(result.current.layout.legacy).toBe(true);
  rerender({ key: "preview-2" });
  expect(result.current.layout.legacy).toBe(false);
  act(() => result.current.session.ready(null, false));
  expect(result.current.layout.legacy).toBe(true);
});
