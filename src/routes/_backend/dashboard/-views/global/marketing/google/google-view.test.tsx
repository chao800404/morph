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

const fns = vi.hoisted(() => ({
  getGoogleInsights: vi.fn(),
  saveGoogleClient: vi.fn(),
  startGoogleConnect: vi.fn(),
  finishGoogleConnect: vi.fn(),
  disconnectGoogle: vi.fn(),
  addSiteToSearchConsole: vi.fn(),
}));
const route = vi.hoisted(() => ({
  search: {} as object,
  navigate: vi.fn(async () => {}),
}));
vi.mock("@/server/settings/google-insights.serverFn", () => fns);
// Has its own tests.
vi.mock("./google-tag-card", () => ({ GoogleTagCard: () => null }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
  useNavigate: () => route.navigate,
  createFileRoute: () => (options: object) => ({
    options,
    useSearch: () => route.search,
  }),
}));

const { default: GoogleView } = await import("./index");
const { SiteTraffic } = await import("../../../home/site-traffic");
const { Route } = await import("../../../../google-callback");

const insights = {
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
const answer = (over: object = {}) => ({
  success: true,
  data: {
    redirectUri: "https://cms.example/dashboard/google-callback",
    clientId: null,
    email: null,
    canAddSite: false,
    insights: null,
    problem: null,
    ...over,
  },
});
const connected = answer({
  clientId: "1-a.apps.googleusercontent.com",
  email: "owner@example.com",
  insights,
});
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

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

it("asks for permission, then adds the site or says what is left", async () => {
  const data = {
    clientId: "1-a.apps.googleusercontent.com",
    email: "owner@example.com",
    insights,
  };
  fns.getGoogleInsights.mockResolvedValue(answer(data));
  fns.startGoogleConnect.mockResolvedValue({ success: false, message: "no" });
  const { unmount } = open(<GoogleView />);
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Allow adding the site to Search Console",
    }),
  );
  await waitFor(() =>
    expect(fns.startGoogleConnect).toHaveBeenCalledWith({
      data: { more: "search" },
    }),
  );
  unmount();

  fns.getGoogleInsights.mockResolvedValue(answer({ ...data, canAddSite: true }));
  fns.addSiteToSearchConsole.mockResolvedValue({
    success: true,
    data: { state: "record", name: "example.com", content: "proof" },
  });
  open(<GoogleView />);
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Add the site to Search Console",
    }),
  );
  const content = await screen.findByLabelText("Record content");
  expect((content as HTMLInputElement).value).toBe("proof");
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
});

it("links to enabling the APIs when one is not enabled", async () => {
  const problem = {
    state: "problem",
    message: "The Google Search Console API is not enabled.",
  };
  fns.getGoogleInsights.mockResolvedValue(
    answer({
      clientId: "1-a.apps.googleusercontent.com",
      email: "owner@example.com",
      insights: { ...insights, search: problem },
    }),
  );
  open(<GoogleView />);
  const link = await screen.findByRole("link", {
    name: "Enable the four APIs",
  });
  expect(link.getAttribute("href")).toContain("searchconsole.googleapis.com");
});

it("says a saved secret is saved, as its field stays empty", async () => {
  fns.getGoogleInsights.mockResolvedValue(
    answer({ clientId: "1-a.apps.googleusercontent.com" }),
  );
  open(<GoogleView />);
  const secret = (await screen.findByLabelText(
    "Client secret",
  )) as HTMLInputElement;
  expect(secret.value).toBe("");
  expect(secret.placeholder).toContain("Saved");
  expect(screen.getByText(/secret is saved and never shown/)).toBeTruthy();
});

it("saves the client with the address Google needs in sight", async () => {
  fns.getGoogleInsights.mockResolvedValue(answer());
  fns.saveGoogleClient.mockResolvedValue({ success: true });
  open(<GoogleView />);
  expect(await screen.findByText("Not set up yet.")).toBeTruthy();
  expect(
    (screen.getByLabelText("Redirect URI") as HTMLInputElement).value,
  ).toBe("https://cms.example/dashboard/google-callback");
  expect(screen.queryByRole("button", { name: "Connect Google" })).toBeNull();
  fireEvent.change(screen.getByLabelText("Client ID"), {
    target: { value: "1-a.apps.googleusercontent.com" },
  });
  fireEvent.change(screen.getByLabelText("Client secret"), {
    target: { value: "hush" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(fns.saveGoogleClient).toHaveBeenCalledWith({
      data: {
        clientId: "1-a.apps.googleusercontent.com",
        clientSecret: "hush",
      },
    }),
  );
});

it("starts the sign-in with one button once a client is saved", async () => {
  fns.getGoogleInsights.mockResolvedValue(
    answer({ clientId: "1-a.apps.googleusercontent.com" }),
  );
  fns.startGoogleConnect.mockResolvedValue({ success: false, message: "No." });
  open(<GoogleView />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Connect Google" }),
  );
  await waitFor(() => expect(fns.startGoogleConnect).toHaveBeenCalled());
});

it("says what is connected and what is missing", async () => {
  fns.getGoogleInsights.mockResolvedValue(connected);
  fns.disconnectGoogle.mockResolvedValue({ success: true });
  open(<GoogleView />);
  expect(await screen.findByText("owner@example.com")).toBeTruthy();
  expect(screen.getByText("Connected")).toBeTruthy();
  expect(screen.getByText("Needs attention")).toBeTruthy();
  expect(screen.getByText("No Search Console property.")).toBeTruthy();
  expect(screen.queryByLabelText("Client secret")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  await waitFor(() =>
    expect(fns.getGoogleInsights).toHaveBeenLastCalledWith({
      data: { refresh: true },
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(fns.disconnectGoogle).toHaveBeenCalled());
});

it("offers to connect again when the permission has ended", async () => {
  fns.getGoogleInsights.mockResolvedValue(
    answer({
      clientId: "1-a.apps.googleusercontent.com",
      email: "owner@example.com",
      problem: "Google's permission has ended. Connect again.",
    }),
  );
  open(<GoogleView />);
  expect((await screen.findByRole("alert")).textContent).toContain("ended");
  expect(screen.getByRole("button", { name: "Connect again" })).toBeTruthy();
});

it("finishes the sign-in once and leaves the used code behind", async () => {
  route.search = { code: "code", state: "state" };
  fns.finishGoogleConnect.mockResolvedValue({ success: true });
  const Callback = (Route as unknown as { options: { component: React.FC } })
    .options.component;
  open(<Callback />);
  await waitFor(() => expect(route.navigate).toHaveBeenCalled());
  expect(fns.finishGoogleConnect).toHaveBeenCalledTimes(1);
  expect(fns.finishGoogleConnect).toHaveBeenCalledWith({
    data: { code: "code", state: "state" },
  });
  expect(route.navigate).toHaveBeenCalledWith({
    to: "/dashboard/$slug",
    params: { slug: "google" },
    replace: true,
  });
});

it("asks for nothing when the sign-in was refused at Google", async () => {
  route.search = { error: "access_denied", state: "state" };
  const Callback = (Route as unknown as { options: { component: React.FC } })
    .options.component;
  open(<Callback />);
  await waitFor(() => expect(route.navigate).toHaveBeenCalled());
  expect(fns.finishGoogleConnect).not.toHaveBeenCalled();
});

it("shows the traffic on the home page", async () => {
  fns.getGoogleInsights.mockResolvedValue(connected);
  open(<SiteTraffic />);
  expect(await screen.findByText("1,200")).toBeTruthy();
  expect(screen.getByText("+20% vs previous 28 days")).toBeTruthy();
  expect(screen.getByRole("img", { name: "Dec 3: 700" })).toBeTruthy();
  expect(screen.getByText("/products")).toBeTruthy();
});

it.each([answer(), { success: false, message: "Refused." }])(
  "leaves the home page as it was without figures",
  async (result) => {
    fns.getGoogleInsights.mockResolvedValue(result);
    const { container } = open(<SiteTraffic />);
    await waitFor(() => expect(fns.getGoogleInsights).toHaveBeenCalled());
    await Promise.resolve();
    expect(container.innerHTML).toBe("");
  },
);
