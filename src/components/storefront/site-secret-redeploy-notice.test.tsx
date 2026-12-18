import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fns = vi.hoisted(() => ({
  status: vi.fn(),
  redeploy: vi.fn(),
}));
vi.mock(
  "@/server/storefront/storefront-site-secret-deployment.serverFn",
  () => ({
    getSiteSecretDeploymentStatusFn: fns.status,
    redeploySiteForSecretsFn: fns.redeploy,
  }),
);
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import {
  SITE_SECRET_REDEPLOY_LABEL,
  SITE_SECRET_STALE_MESSAGE,
  SiteSecretRedeployNotice,
} from "./site-secret-redeploy-notice";

const LIVE = "00000000-0000-4000-8000-000000000011";

const renderNotice = (props: Parameters<typeof SiteSecretRedeployNotice>[0] = {}) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <SiteSecretRedeployNotice {...props} />
    </QueryClientProvider>,
  );

const status = (data: {
  staleSecretNames: string[];
  redeployAvailable?: boolean;
}) => ({
  success: true,
  message: "ok",
  data: {
    liveReleaseId: LIVE,
    redeployAvailable: data.redeployAvailable ?? true,
    staleSecretNames: data.staleSecretNames,
  },
});

beforeEach(() => {
  fns.status.mockReset();
  fns.redeploy.mockReset();
});

describe("SiteSecretRedeployNotice", () => {
  it("names the stale secrets and redeploys the live release it was told about", async () => {
    fns.status.mockResolvedValue(
      status({ staleSecretNames: ["ANTHROPIC_API_KEY", "CONTACT_TO"] }),
    );
    fns.redeploy.mockResolvedValue({ success: true, message: "done", data: {} });

    renderNotice();

    expect(await screen.findByText(SITE_SECRET_STALE_MESSAGE)).toBeTruthy();
    expect(screen.getByText(/ANTHROPIC_API_KEY、CONTACT_TO/)).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: SITE_SECRET_REDEPLOY_LABEL }),
    );
    await waitFor(() =>
      expect(fns.redeploy).toHaveBeenCalledWith({
        data: { expectedActiveReleaseId: LIVE },
      }),
    );
  });

  it("says nothing when the live site runs the vault's values", async () => {
    fns.status.mockResolvedValue(status({ staleSecretNames: [] }));
    const { container } = renderNotice();
    await waitFor(() => expect(fns.status).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });

  it("says nothing when the status is refused (not an administrator)", async () => {
    fns.status.mockRejectedValue(new Error("FORBIDDEN"));
    const { container } = renderNotice();
    await waitFor(() => expect(fns.status).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });

  it("does not ask until enabled", () => {
    renderNotice({ enabled: false });
    expect(fns.status).not.toHaveBeenCalled();
  });

  it("offers no redeploy where this server cannot deploy", async () => {
    fns.status.mockResolvedValue(
      status({ staleSecretNames: ["A_KEY"], redeployAvailable: false }),
    );
    renderNotice({ compact: true });
    expect(await screen.findByText(SITE_SECRET_STALE_MESSAGE)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: SITE_SECRET_REDEPLOY_LABEL }),
    ).toBeNull();
  });
});
