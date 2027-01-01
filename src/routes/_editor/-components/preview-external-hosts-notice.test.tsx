import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { list, change } = vi.hoisted(() => ({ list: vi.fn(), change: vi.fn() }));
vi.mock("@/server/settings/external-hosts.serverFn", () => ({
  listExternalHosts: list,
  changeExternalHost: change,
}));

import { PreviewExternalHostsNotice } from "./preview-external-hosts-notice";

const hosts = (...all: [name: string, status: string][]) => ({
  success: true,
  data: {
    hosts: all.map(([name, status]) => ({
      origin: `https://${name}`,
      status,
      version: 3,
      secretNames: [],
    })),
    secretNames: [],
  },
});
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const show = async (loading = true) => {
  const onReload = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PreviewExternalHostsNotice loading={loading} onReload={onReload} />
    </QueryClientProvider>,
  );
  await pass(10);
  return onReload;
};

describe("hosts a preview was refused", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    list.mockReset();
    change.mockReset().mockResolvedValue({ success: true });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("names them as soon as the loading page is refused one, and allows nothing by itself", async () => {
    list
      .mockResolvedValueOnce(hosts(["ok.example.com", "approved"]))
      .mockResolvedValue(
        hosts(["ok.example.com", "approved"], ["img.example.com", "asked"]),
      );
    await show();
    expect(screen.queryByRole("alert")).toBeNull();
    await pass(4_100);
    const said = screen.getByRole("alert").textContent;
    expect(said).toContain("img.example.com");
    expect(said).not.toContain("ok.example.com");
    expect(change).not.toHaveBeenCalled();
  });

  it("allows the ones it named, then reloads once that is in force", async () => {
    list
      .mockResolvedValueOnce(hosts(["a.example.com", "asked"], ["b.example.com", "asked"]))
      .mockResolvedValue(hosts(["a.example.com", "approved"], ["b.example.com", "approved"]));
    const onReload = await show(false);
    fireEvent.click(screen.getByRole("button", { name: "Allow and reload" }));
    await pass(5_000);
    expect(change.mock.calls.map(([sent]) => sent.data)).toEqual(
      ["a", "b"].map((name) => ({
        host: `https://${name}.example.com`,
        action: "allow",
        expectedVersion: 3,
      })),
    );
    expect(onReload).not.toHaveBeenCalled();
    await pass(1_000);
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not reload when a host could not be allowed", async () => {
    list.mockResolvedValue(hosts(["a.example.com", "asked"]));
    change.mockResolvedValue({ success: false, message: "Changed elsewhere" });
    const onReload = await show(false);
    fireEvent.click(screen.getByRole("button", { name: "Allow and reload" }));
    await pass(10_000);
    expect(onReload).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("stays closed for the hosts it was closed for, and asks about another", async () => {
    list.mockResolvedValue(hosts(["a.example.com", "asked"]));
    await show();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await pass(4_100);
    expect(screen.queryByRole("alert")).toBeNull();
    list.mockResolvedValue(hosts(["a.example.com", "asked"], ["c.example.com", "asked"]));
    await pass(4_100);
    expect(screen.getByRole("listitem").textContent).toBe("c.example.com");
  });

  it("says nothing to someone who may not decide it", async () => {
    list.mockRejectedValue(new Error("Forbidden"));
    await show();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
