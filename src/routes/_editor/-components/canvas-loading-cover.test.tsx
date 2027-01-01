// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { CanvasLoadingCover } from "./canvas-loading-cover";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const cover = () =>
  document
    .querySelector("[data-canvas-loading-cover]")
    ?.getAttribute("data-canvas-loading-cover") ?? null;

it("leaves over the page that came, and is back for the next load", () => {
  const { rerender } = render(
    <CanvasLoadingCover isLoading label="Loading preview…" />,
  );
  expect(screen.getByRole("status").textContent).toBe("Loading preview…");

  rerender(<CanvasLoadingCover isLoading={false} label="Live" />);
  // Still drawn, and no longer said to be loading.
  expect(cover()).toBe("leaving");
  expect(screen.queryByRole("status")).toBeNull();
  act(() => void vi.advanceTimersByTime(600));
  expect(cover()).toBeNull();

  rerender(<CanvasLoadingCover isLoading label="Loading preview…" />);
  expect(cover()).toBe("loading");
});

it("is not there for a page that is there from the start", () => {
  render(<CanvasLoadingCover isLoading={false} label="Live" />);
  expect(cover()).toBeNull();
});
