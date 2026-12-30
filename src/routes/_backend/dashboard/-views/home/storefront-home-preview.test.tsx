// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const fns = vi.hoisted(() => ({ getStorefront: vi.fn() }));
vi.mock("@/server/storefront/storefronts.serverFn", () => fns);

const { StorefrontHomePreview } = await import("./storefront-home-preview");

const open = (over: object) => {
  fns.getStorefront.mockResolvedValue({
    success: true,
    data: {
      activeReleaseId: "rel-1",
      activeReleaseCapturedAt: "2026-12-30T01:02:03.000Z",
      ...over,
    },
  });
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <StorefrontHomePreview />
    </QueryClientProvider>,
  ).container;
};
const placeholder = (page: HTMLElement) => page.querySelector(".grid-cols-4");

afterEach(cleanup);

it("shows the capture of the live home page", async () => {
  const page = open({});
  await waitFor(() =>
    expect(page.querySelector("img")?.getAttribute("src")).toBe(
      "/release-preview/rel-1/desktop?v=2026-12-30T01%3A02%3A03.000Z",
    ),
  );
  expect(placeholder(page)).toBeNull();
});

it("keeps the drawing until the live release has a capture", async () => {
  const page = open({ activeReleaseCapturedAt: null });
  await waitFor(() => expect(fns.getStorefront).toHaveBeenCalled());
  expect(placeholder(page)).not.toBeNull();
  expect(page.querySelector("img")).toBeNull();
});

it("goes back to the drawing when the picture does not load", async () => {
  const page = open({});
  await waitFor(() => expect(page.querySelector("img")).not.toBeNull());
  fireEvent.error(page.querySelector("img")!);
  expect(placeholder(page)).not.toBeNull();
});
