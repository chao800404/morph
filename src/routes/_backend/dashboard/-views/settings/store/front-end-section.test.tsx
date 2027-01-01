// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { remove, restore } = vi.hoisted(() => ({
  remove: vi.fn(),
  restore: vi.fn(),
}));
vi.mock("@/server/storefront/front-end.serverFn", () => ({
  deleteFrontEnd: remove,
  restoreFrontEnd: restore,
}));
vi.mock("@queries/store-setup.queries", () => ({
  storeSetupQueries: { all: () => ["setup"] },
}));
vi.mock("@queries/storefront.queries", () => ({
  storefrontQueries: {
    all: () => ["storefront"],
    detail: () => ({
      queryKey: ["storefront", "detail"],
      queryFn: async () => ({
        success: true,
        data: { id: "site", activeThemeId: "now" },
      }),
    }),
    deletedFrontEnds: () => ({
      queryKey: ["storefront", "deleted"],
      queryFn: async () => ({
        success: true,
        data: [
          {
            themeId: "before",
            framework: "astro",
            deletedAt: "2027-01-01T00:00:00.000Z",
          },
        ],
      }),
    }),
  },
}));

import { FrontEndSection } from "./front-end-section";

beforeEach(() => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FrontEndSection />
    </QueryClientProvider>,
  );
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const password = () => screen.getByLabelText("Your password");
/** The one in the dialog, which hides the page behind it. */
const confirm = (name: string) => screen.getByRole("button", { name });

it("deletes only with the password, and says when it is wrong", async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
  expect(confirm("Delete")).toHaveProperty("disabled", true);
  expect(password().getAttribute("type")).toBe("password");

  remove.mockResolvedValueOnce({
    success: false,
    message: "The password is not correct",
  });
  fireEvent.change(password(), { target: { value: "nope" } });
  fireEvent.click(confirm("Delete"));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "The password is not correct",
  );
  expect(password()).toHaveProperty("value", "");

  remove.mockResolvedValueOnce({ success: true, message: "Gone", data: null });
  fireEvent.change(password(), { target: { value: "right" } });
  fireEvent.click(confirm("Delete"));
  await waitFor(() =>
    expect(screen.queryByLabelText("Your password")).toBeNull(),
  );
  expect(remove).toHaveBeenLastCalledWith({
    data: { storefrontId: "site", themeId: "now", password: "right" },
  });
});

it("puts a deleted one back with the password too", async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
  restore.mockResolvedValueOnce({ success: true, message: "Back", data: null });
  fireEvent.change(password(), { target: { value: "right" } });
  fireEvent.click(confirm("Restore"));
  await waitFor(() =>
    expect(restore).toHaveBeenCalledWith({
      data: {
        storefrontId: "site",
        themeId: "now",
        restoreThemeId: "before",
        password: "right",
      },
    }),
  );
});
