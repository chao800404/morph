// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const getInsights = vi.hoisted(() => vi.fn());
vi.mock("@/server/settings/google-insights.serverFn", () => ({
  getGoogleInsights: getInsights,
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));

const { default: GoogleView } = await import("./index");
const { SiteTraffic } = await import("../../home/site-traffic");

const insights = {
  serviceAccount: "morph@shop.iam.gserviceaccount.com",
  analytics: {
    state: "ready",
    property: "Shop",
    visitors: 1200,
    previousVisitors: 1000,
    views: 3400,
    activeNow: 3,
    days: [
      { date: "2026-12-02", visitors: 500 },
      { date: "2026-12-03", visitors: 700 },
    ],
    pages: [{ path: "/products", views: 900 }],
  },
  search: { state: "problem", message: "No Search Console property." },
  fetchedAt: "2026-12-30T00:00:00.000Z",
};
const open = (view: React.ReactNode) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {view}
    </QueryClientProvider>,
  );

beforeEach(() => getInsights.mockReset());
afterEach(cleanup);

it("says how to connect Google until a key is saved", async () => {
  getInsights.mockResolvedValue({ success: true, data: { insights: null } });
  open(<GoogleView />);
  expect(await screen.findByText("Not connected yet.")).toBeTruthy();
  expect(screen.getByText("GOOGLE_SERVICE_ACCOUNT_KEY")).toBeTruthy();
});

it("says what is connected and what is missing, and checks again", async () => {
  getInsights.mockResolvedValue({ success: true, data: { insights } });
  open(<GoogleView />);
  expect(await screen.findByText("Connected")).toBeTruthy();
  expect(screen.getByText("Needs attention")).toBeTruthy();
  expect(screen.getByText("No Search Console property.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  await waitFor(() =>
    expect(getInsights).toHaveBeenLastCalledWith({ data: { refresh: true } }),
  );
});

it("keeps the steps in sight when the saved key is refused", async () => {
  getInsights.mockResolvedValue({ success: false, message: "Key refused." });
  open(<GoogleView />);
  expect((await screen.findByRole("alert")).textContent).toBe("Key refused.");
  expect(screen.getByText("Connect Google")).toBeTruthy();
});

it("shows the traffic on the home page", async () => {
  getInsights.mockResolvedValue({ success: true, data: { insights } });
  open(<SiteTraffic />);
  expect(await screen.findByText("1,200")).toBeTruthy();
  expect(screen.getByText("+20% vs previous 28 days")).toBeTruthy();
  expect(screen.getByRole("img", { name: "Dec 3: 700" })).toBeTruthy();
  expect(screen.getByText("/products")).toBeTruthy();
});

it.each([
  { success: true, data: { insights: null } },
  { success: false, message: "Key refused." },
])("leaves the home page as it was without figures", async (answer) => {
  getInsights.mockResolvedValue(answer);
  const { container } = open(<SiteTraffic />);
  await waitFor(() => expect(getInsights).toHaveBeenCalled());
  await Promise.resolve();
  expect(container.innerHTML).toBe("");
});
