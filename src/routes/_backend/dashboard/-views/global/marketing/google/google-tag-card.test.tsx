// @vitest-environment jsdom
import { DEFAULT_GOOGLE_TAG_TEXTS } from "@/lib/google-insights/google-tag-settings";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fns = vi.hoisted(() => ({
  getGoogleTag: vi.fn(),
  getGoogleStreams: vi.fn(),
  getKeyEvents: vi.fn(),
  planGoogleTag: vi.fn(),
  applyGoogleTag: vi.fn(),
  createGoogleStream: vi.fn(),
  markKeyEvent: vi.fn(),
}));
vi.mock("@/server/settings/google-tag.serverFn", () => fns);
const money = vi.hoisted(() => ({
  getStoreCurrencySettings: vi.fn(),
  listAvailableCurrencies: vi.fn(),
}));
vi.mock("@/server/currency/currencies.serverFn", () => money);
const TWD = { code: "twd", name: "New Taiwan Dollar" };
const { GoogleTagCard } = await import("./google-tag-card");

const ok = (data: unknown) => ({ success: true, message: "", data });
const settings = {
  id: "G-ABCD1234",
  askFirst: true,
  ads: false,
  ...DEFAULT_GOOGLE_TAG_TEXTS,
};
const state = (over: object = {}) =>
  ok({
    installed: null,
    edited: false,
    others: [],
    policies: [],
    events: [],
    unread: [],
    ...over,
  });
const allow = vi.fn();
const open = (connected = false) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <GoogleTagCard connected={connected} onAllowEditing={allow} />
    </QueryClientProvider>,
  );

beforeEach(() => {
  vi.clearAllMocks();
  money.getStoreCurrencySettings.mockResolvedValue(
    ok({ supportedCurrencies: [{ ...TWD, isDefault: true }] }),
  );
  money.listAvailableCurrencies.mockResolvedValue(
    ok([TWD, { code: "usd", name: "US Dollar" }]),
  );
});
afterEach(cleanup);

it("shows what would change, and saves only after a yes", async () => {
  fns.getGoogleTag.mockResolvedValue(state());
  fns.planGoogleTag.mockResolvedValue(
    ok({
      themeId: "t",
      sourceGeneration: 3,
      changes: [
        { path: "src/google-tag.ts", before: null, after: "x\n" },
        {
          path: "src/root.tsx",
          before: "a\n".repeat(3000),
          after: `${"a\n".repeat(1500)}start();\n${"a\n".repeat(1500)}`,
        },
      ],
    }),
  );
  fns.applyGoogleTag.mockResolvedValue(ok({}));
  open();
  const id = await screen.findByLabelText("Measurement or container ID");
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  expect((await screen.findByRole("alert")).textContent).toContain("G-…");
  expect(fns.planGoogleTag).not.toHaveBeenCalled();

  fireEvent.change(id, { target: { value: "g-abcd1234" } });
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  expect((await screen.findByText("+ start();")).className).toContain(
    "emerald",
  );
  expect(fns.applyGoogleTag).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Save to draft" }));
  await waitFor(() =>
    expect(fns.applyGoogleTag).toHaveBeenCalledWith({
      data: { settings, themeId: "t", expectedSourceGeneration: 3 },
    }),
  );
  expect(fns.getGoogleStreams).not.toHaveBeenCalled();
});

it("installs nothing beside a tag that is there", async () => {
  fns.getGoogleTag.mockResolvedValue(
    state({ others: [{ path: "src/a.tsx", line: 4, id: "GTM-ABC123" }] }),
  );
  open();
  expect(await screen.findByText("src/a.tsx:4")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Review changes" })).toBeNull();
});

it("asks for more permission only to create a property", async () => {
  fns.getGoogleTag.mockResolvedValue(state());
  const streams = {
    accounts: [{ id: "accounts/1", name: "Shop" }],
    streams: [],
    more: false,
    canEdit: false,
    url: "https://shop.test",
  };
  fns.getGoogleStreams.mockResolvedValue(ok(streams));
  const { unmount } = open(true);
  fireEvent.click(
    await screen.findByRole("button", { name: "Allow creating a property" }),
  );
  expect(allow).toHaveBeenCalledTimes(1);
  unmount();

  fns.getGoogleStreams.mockResolvedValue(ok({ ...streams, canEdit: true }));
  fns.createGoogleStream.mockResolvedValue(
    ok({ id: "G-NEW12345", pages: true }),
  );
  open(true);
  await waitFor(() =>
    expect(screen.getByLabelText("Currency").textContent).toContain("TWD"),
  );
  fireEvent.click(screen.getByRole("button", { name: "Create a property" }));
  await waitFor(() =>
    expect(
      (screen.getByLabelText("Measurement or container ID") as HTMLInputElement)
        .value,
    ).toBe("G-NEW12345"),
  );
});

it("leaves the currency to the administrator when the shop has none", async () => {
  money.getStoreCurrencySettings.mockResolvedValue(
    ok({ supportedCurrencies: [] }),
  );
  fns.getGoogleTag.mockResolvedValue(state());
  fns.getGoogleStreams.mockResolvedValue(
    ok({
      accounts: [{ id: "accounts/1", name: "Shop" }],
      streams: [],
      more: false,
      canEdit: true,
      url: "https://shop.test",
    }),
  );
  open(true);
  expect(await screen.findByText("Choose a currency")).toBeTruthy();
  expect(
    (
      screen.getByRole("button", {
        name: "Create a property",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
});

it("offers no new property once one is chosen", async () => {
  fns.getGoogleTag.mockResolvedValue(state());
  fns.getGoogleStreams.mockResolvedValue(
    ok({
      accounts: [{ id: "accounts/1", name: "Shop" }],
      streams: [{ id: "G-ABCD1234", name: "Shop", url: "https://shop.test" }],
      more: false,
      canEdit: true,
      url: "https://shop.test",
    }),
  );
  open(true);
  expect(
    await screen.findByRole("button", { name: "Create a property" }),
  ).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Measurement or container ID"), {
    target: { value: "G-ABCD1234" },
  });
  expect(
    screen.queryByRole("button", { name: "Create a property" }),
  ).toBeNull();
});

it("lists the site's events and marks a key event", async () => {
  fns.getGoogleTag.mockResolvedValue(
    state({ installed: settings, events: ["purchase", "sign_up"] }),
  );
  fns.getKeyEvents.mockResolvedValue(ok(["purchase"]));
  fns.markKeyEvent.mockResolvedValue(ok(["purchase", "sign_up"]));
  open(true);
  fireEvent.click(
    await screen.findByRole("button", { name: "Mark sign_up as a key event" }),
  );
  expect(
    await screen.findByRole("button", { name: "sign_up is a key event" }),
  ).toBeTruthy();
});
