import { cleanup, render, screen } from "@testing-library/react";
import { Suspense, lazy } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { loadOrExplain } from "./lazy-workspace";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const show = (load: () => Promise<() => React.ReactNode>) => {
  const Workspace = lazy(() => loadOrExplain(load));
  render(
    <>
      <p>The rest of the editor</p>
      <Suspense fallback="Loading">
        <Workspace />
      </Suspense>
    </>,
  );
};

it("shows the workspace once it has loaded", async () => {
  show(async () => () => <p>Code</p>);
  expect(await screen.findByText("Code")).toBeTruthy();
});

it("keeps the editor when the workspace's files cannot be fetched", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  show(() =>
    Promise.reject(
      new TypeError("Failed to fetch dynamically imported module"),
    ),
  );
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Code mode could not load",
  );
  expect(screen.getByText("The rest of the editor")).toBeTruthy();
  expect(error).toHaveBeenCalledTimes(1);
});
