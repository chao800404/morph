import { beforeEach, describe, expect, it, vi } from "vitest";

const createSalesChannel = vi.hoisted(() => vi.fn());

vi.mock("@/server/sales-channel/sales-channels.serverFn", () => ({
  createSalesChannel,
  deleteSalesChannels: vi.fn(),
  updateSalesChannel: vi.fn(),
}));
vi.mock("@/server/region/regions.serverFn", () => ({
  createRegion: vi.fn(),
  deleteRegions: vi.fn(),
  updateRegion: vi.fn(),
}));
vi.mock("@/server/stock-location/stock-locations.serverFn", () => ({
  createStockLocation: vi.fn(),
  deleteStockLocations: vi.fn(),
  setLocationFulfillmentProviders: vi.fn(),
  setLocationSalesChannels: vi.fn(),
  updateStockLocation: vi.fn(),
}));
vi.mock("@/server/auth/dashboard-users.serverFn", () => ({
  updateDashboardUserMetadata: vi.fn(),
}));

import { createSalesChannelAction } from "./commerce-actions";

describe("creating a sales channel", () => {
  beforeEach(() => {
    createSalesChannel.mockReset();
    createSalesChannel.mockResolvedValue({ success: true, message: "Created" });
  });

  it("sends the type the merchant chose, which cannot be changed later", async () => {
    const data = new FormData();
    data.set("name", "Web");
    data.set("type", "storefront");
    data.set("enabled", "on");

    await createSalesChannelAction(null, data);

    expect(createSalesChannel).toHaveBeenCalledWith({
      data: {
        name: "Web",
        type: "storefront",
        description: null,
        isDisabled: false,
      },
    });
  });

  it("leaves the type to the server when the form has none", async () => {
    const data = new FormData();
    data.set("name", "Web");

    await createSalesChannelAction(null, data);

    expect(createSalesChannel.mock.calls[0]![0].data.type).toBeUndefined();
  });
});
