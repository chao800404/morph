// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const getUsage = vi.hoisted(() => vi.fn());
vi.mock("@/server/settings/cloudflare-usage.serverFn", () => ({
  getCloudflareUsage: getUsage,
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/routes/_backend/dashboard/-components/data-table-card", () => ({
  DataTableCard: (props: {
    rows: { name: string }[];
    errorMessage?: string | null;
    columns: { key: string; cell: (row: unknown) => unknown }[];
  }) => (
    <div>
      {props.errorMessage}
      {props.rows.map((row) => (
        <p key={row.name}>
          {props.columns.map((column) => String(column.cell(row))).join(" | ")}
        </p>
      ))}
    </div>
  ),
}));

const { default: UsageView } = await import("./index");

const usage = {
  currency: "USD",
  periodStart: "2026-12-10",
  cost: 2.004,
  days: [
    { date: "2026-12-10", cost: 0.75, charges: [{ name: "D1", cost: 0.75 }] },
    { date: "2026-12-11", cost: 1.254, charges: [{ name: "D1", cost: 1.254 }] },
  ],
  products: [{ name: "D1", family: "D1", quantity: 1500000, unit: "Rows", cost: 2.004 }],
  period: "current",
  fetchedAt: "2026-12-30T00:00:00.000Z",
};
const open = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <UsageView />
    </QueryClientProvider>,
  );

beforeEach(() => getUsage.mockReset());
afterEach(cleanup);

it("shows the total, a bar for each day and what each product used", async () => {
  getUsage.mockResolvedValue({ success: true, data: { usage } });
  open();
  expect(await screen.findByText("$2.00")).toBeTruthy();
  expect(screen.getByRole("img", { name: "Dec 10: $0.75" })).toBeTruthy();
  expect(screen.getByRole("img", { name: "Dec 11: $1.25" })).toBeTruthy();
  expect(screen.getByText("D1 | 1,500,000 Rows | $2.00")).toBeTruthy();
});

it("says how to connect billing when no token is saved", async () => {
  getUsage.mockResolvedValue({ success: true, data: { usage: null } });
  open();
  expect(await screen.findByText("CLOUDFLARE_BILLING_API_TOKEN")).toBeTruthy();
});

it("says why there is nothing to show", async () => {
  getUsage.mockResolvedValue({ success: false, message: "Cloudflare refused the token." });
  open();
  expect(await screen.findByText("Cloudflare refused the token.")).toBeTruthy();
});

it("asks for the previous period, and refreshes the one shown", async () => {
  getUsage.mockResolvedValue({ success: true, data: { usage } });
  open();
  await screen.findByText("$2.00");
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Previous" }), { button: 0 });
  await waitFor(() =>
    expect(getUsage).toHaveBeenLastCalledWith({ data: { period: "previous" } }),
  );
  await screen.findByText("$2.00");
  fireEvent.click(screen.getByRole("button", { name: "Refresh usage" }));
  await waitFor(() =>
    expect(getUsage).toHaveBeenLastCalledWith({
      data: { period: "previous", refresh: true },
    }),
  );
});
