import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { leave, tasks } = vi.hoisted(() => ({ leave: vi.fn(), tasks: vi.fn() }));
vi.mock("@/server/store-setup/store-setup.serverFn", () => ({
  leaveStoreSetup: leave,
  skipSetupTask: vi.fn(),
  getStoreSetup: vi.fn(),
  getSetupTasks: tasks,
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params,
    children,
    onClick,
  }: {
    to: string;
    params: { slug: string };
    children: React.ReactNode;
    onClick: () => void;
  }) => (
    <a href={to.replace("$slug", params.slug)} onClick={onClick}>
      {children}
    </a>
  ),
}));

import { SetupChecklist } from "./setup-checklist";

const list = (pathname = "/dashboard") => (
  <QueryClientProvider client={client}>
    <SetupChecklist source="template" pathname={pathname} />
  </QueryClientProvider>
);
let client: QueryClient;

beforeEach(() => {
  window.localStorage.clear();
  leave.mockReset().mockResolvedValue({ success: true, message: "Closed" });
  tasks.mockReset().mockResolvedValue({
    success: true,
    message: "",
    data: [
      { id: "region", done: true },
      { id: "product", done: false },
      { id: "tax", done: false },
    ],
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(cleanup);

it("opens the form of what is left, and the page of what is done", async () => {
  render(list());
  await screen.findByText("1 of 3 done");
  expect(
    screen.getAllByRole("link").map((link) => link.getAttribute("href")),
  ).toEqual([
    "/dashboard/products/create",
    "/dashboard/settings/tax-regions/create",
    "/dashboard/settings/regions",
  ]);
});

it("is only made small, and stays so, until it is told to go", async () => {
  const { unmount } = render(list());
  fireEvent.click(await screen.findByRole("button", { name: "Make small" }));
  expect(leave).not.toHaveBeenCalled();
  unmount();
  render(list());
  fireEvent.click(await screen.findByRole("button", { name: /1 of 3 done/ }));
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Close for good" }));
  await waitFor(() =>
    expect(leave).toHaveBeenCalledWith({ data: { stage: "checklist" } }),
  );
});

it("asks again what is done when the page changes", async () => {
  const { rerender } = render(list());
  await screen.findByText("1 of 3 done");
  tasks.mockResolvedValue({
    success: true,
    message: "",
    data: [{ id: "product", done: true }],
  });
  rerender(list("/dashboard/products"));
  await screen.findByText("1 of 1 done");
});
