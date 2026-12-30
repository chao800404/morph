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

const fns = vi.hoisted(() => ({
  listExternalHosts: vi.fn(),
  changeExternalHost: vi.fn(),
}));
vi.mock("@/server/settings/external-hosts.serverFn", () => fns);
const { default: ExternalHostsView } = await import("./index");

const answer = (hosts: object[]) => ({ success: true, data: { hosts, secretNames: ["API_KEY", "OTHER_KEY"] },
});
const open = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ExternalHostsView />
    </QueryClientProvider>,
  );

beforeEach(() => {
  fns.listExternalHosts.mockReset().mockResolvedValue(
    answer([
      { origin: "https://api.example.com", status: "asked", secretNames: [], version: 3 },
      { origin: "https://cms.example.com", status: "approved", secretNames: ["API_KEY"], version: 2 },
    ]),
  );
  fns.changeExternalHost
    .mockReset()
    .mockResolvedValue({ success: true, data: {} });
});
afterEach(cleanup);

it("allows a host the site asked for and removes one, at the version shown", async () => {
  open();
  fireEvent.click(
    await screen.findByRole("button", { name: "Allow api.example.com" }),
  );
  await waitFor(() =>
    expect(fns.changeExternalHost).toHaveBeenCalledWith({
      data: {
        host: "https://api.example.com",
        action: "allow",
        expectedVersion: 3,
      },
    }),
  );
  await waitFor(() => expect(fns.listExternalHosts).toHaveBeenCalledTimes(2));
  fireEvent.click(
    screen.getByRole("button", { name: "Remove cms.example.com" }),
  );
  await waitFor(() =>
    expect(fns.changeExternalHost).toHaveBeenLastCalledWith({
      data: {
        host: "https://cms.example.com",
        action: "remove",
        expectedVersion: 2,
      },
    }),
  );
});

it("allows a typed host, and keeps what was typed when it is refused", async () => {
  fns.listExternalHosts.mockResolvedValue(answer([]));
  fns.changeExternalHost.mockResolvedValueOnce({
    success: false,
    message: "no",
  });
  open();
  await screen.findByText("No hosts allowed yet.");
  expect(screen.queryByText("Waiting for you")).toBeNull();
  const input = screen.getByLabelText<HTMLInputElement>("Host");
  const add = screen.getByRole("button", { name: "Allow host" });
  fireEvent.change(input, { target: { value: "*.example.com" } });
  fireEvent.click(add);
  await waitFor(() => expect(fns.listExternalHosts).toHaveBeenCalledTimes(2));
  expect(input.value).toBe("*.example.com");
  fireEvent.change(input, { target: { value: "api.example.com" } });
  fireEvent.click(add);
  await waitFor(() => expect(input.value).toBe(""));
});

it("sends another secret to an allowed host, keeping the ones it has", async () => {
  open();
  await screen.findByText("API_KEY");
  expect(
    screen.queryByRole("button", { name: "Secrets for api.example.com" }),
  ).toBeNull();
  fireEvent.keyDown(
    screen.getByRole("button", { name: "Secrets for cms.example.com" }),
    { key: "Enter" },
  );
  fireEvent.click(
    await screen.findByRole("menuitemcheckbox", { name: "OTHER_KEY" }),
  );
  await waitFor(() =>
    expect(fns.changeExternalHost).toHaveBeenCalledWith({
      data: {
        host: "https://cms.example.com",
        action: "secrets",
        secretNames: ["API_KEY", "OTHER_KEY"],
        expectedVersion: 2,
      },
    }),
  );
});

it("says when the list cannot be read", async () => {
  fns.listExternalHosts.mockResolvedValue({
    success: false,
    message: "Create the site first",
  });
  open();
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Create the site first",
  );
  expect(screen.queryByText("No hosts allowed yet.")).toBeNull();
});
