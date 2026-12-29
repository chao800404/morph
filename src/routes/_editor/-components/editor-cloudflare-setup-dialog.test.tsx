// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ inspect: vi.fn(), apply: vi.fn() }));
vi.mock("@/server/storefront/storefront-theme-cloudflare-setup.serverFn", () => ({
  inspectThemeCloudflareSetup: mocks.inspect,
  applyThemeCloudflareSetup: mocks.apply,
}));
vi.mock("@/lib/storefront/editor/send-editor-write", () => ({
  sendEditorWrite: (_scope: unknown, _kind: unknown, send: () => unknown) => send(),
}));

import {
  EditorCloudflareSetupDialog,
  lacksCloudflareSetup,
} from "./editor-cloudflare-setup-dialog";

const READY = {
  success: true,
  data: {
    kind: "ready",
    sourceGeneration: 7,
    planDigest: "a".repeat(64),
    added: ["wrangler.jsonc"],
    changed: ["vite.config.ts", "package.json"],
    packages: [
      { name: "wrangler", version: "4.146.0", from: null },
      { name: "vite", version: "8.3.8", from: "8.1.6" },
    ],
    removes: ["Nitro (nitro() in vite.config.ts)"],
    notices: [],
  },
};

function open(quietWhenNone = false) {
  const onOpenChange = vi.fn();
  const onApplied = vi.fn();
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <EditorCloudflareSetupDialog
        open
        onOpenChange={onOpenChange}
        storefrontId="sf"
        themeId="th"
        quietWhenNone={quietWhenNone}
        onApplied={onApplied}
      />
    </QueryClientProvider>,
  );
  return { onOpenChange, onApplied };
}

describe("EditorCloudflareSetupDialog", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lists the changes and writes only once confirmed", async () => {
    mocks.inspect.mockResolvedValue(READY);
    mocks.apply.mockResolvedValue({ success: true, data: { sourceGeneration: 8 } });
    const { onApplied } = open();
    expect(await screen.findByText("wrangler.jsonc")).toBeTruthy();
    expect(screen.getByText("vite 8.1.6 → 8.3.8")).toBeTruthy();
    expect(screen.getByText("Nitro (nitro() in vite.config.ts)")).toBeTruthy();
    expect(mocks.apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Set up Cloudflare" }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    expect(mocks.apply).toHaveBeenCalledWith({
      data: {
        storefrontId: "sf",
        themeId: "th",
        expectedSourceGeneration: 7,
        planDigest: "a".repeat(64),
      },
    });
  });

  it("writes nothing on Cancel", async () => {
    mocks.inspect.mockResolvedValue(READY);
    const { onOpenChange } = open();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it("gives the reason, and nothing to confirm, where it cannot be done", async () => {
    mocks.inspect.mockResolvedValue({
      success: true,
      data: { kind: "refused", sourceGeneration: 7, message: "vite.config.ts sets routeRules." },
    });
    open();
    expect(await screen.findByText("vite.config.ts sets routeRules.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Set up Cloudflare" })).toBeNull();
  });

  it("shows why a confirmed setup was not written, and lists it again when out of date", async () => {
    mocks.inspect.mockResolvedValue(READY);
    mocks.apply.mockResolvedValue({
      success: false,
      message: "The project changed since this list was made.",
      error: "SOURCE_GENERATION_CONFLICT",
    });
    const { onApplied } = open();
    fireEvent.click(await screen.findByRole("button", { name: "Set up Cloudflare" }));
    expect(await screen.findByText(/changed since this list/)).toBeTruthy();
    await waitFor(() => expect(mocks.inspect).toHaveBeenCalledTimes(2));
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("asks nothing after an import that needs nothing", async () => {
    mocks.inspect.mockResolvedValue({ success: true, data: { kind: "none", sourceGeneration: 7 } });
    const { onOpenChange } = open(true);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("is offered for a preview refused for want of a Cloudflare setup only", () => {
    expect(lacksCloudflareSetup("NATIVE_WRANGLER_CONFIG: The project has no wrangler.jsonc.")).toBe(true);
    expect(lacksCloudflareSetup("Live Preview server could not be started.")).toBe(false);
    expect(lacksCloudflareSetup(null)).toBe(false);
  });
});
