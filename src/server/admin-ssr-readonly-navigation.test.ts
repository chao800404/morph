// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  request: new Request("https://admin-stg.showtrue.com.tw/dashboard"),
  reconcileManagedVariants: vi.fn(async () => {}),
  listPage: vi.fn(async () => ({ items: [], total: 0 })),
  ensureStoredStarterPreview: vi.fn(async () => {}),
  findEditorContext: vi.fn(async () => null),
  readStarterUpgradeStatus: vi.fn(async () => null),
  readEditorStarterContext: vi.fn(async () => ({ starterUpgrade: null })),
  listAvailable: vi.fn(async () => []),
  getStoreSettings: vi.fn(async () => ({
    store: { id: "default", name: "Test", default_currency_code: "USD" },
    supportedCurrencies: [],
  })),
}));

vi.mock("cloudflare:workers", () => ({
  env: {},
}));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const chain = {
      validator: () => chain,
      inputValidator: () => chain,
      middleware: () => chain,
      handler: (fn: (arg: unknown) => unknown) => fn,
    };
    return chain;
  },
}));

vi.mock("@tanstack/react-start/server", () => ({
  getRequest: () => state.request,
}));

vi.mock("@/server/middleware/auth.middleware", () => ({
  commerceReadMiddleware: {},
  commerceAdminMiddleware: {},
  productReadMiddleware: {},
  productAdminMiddleware: {},
  storefrontReadMiddleware: {},
  storefrontAdminMiddleware: {},
}));

vi.mock("@/lib/inventory/dal/inventory.dal", () => ({
  inventoryDal: {
    reconcileManagedVariants: state.reconcileManagedVariants,
    listPage: state.listPage,
  },
}));

vi.mock("@/lib/storefront/dal/storefront.dal", () => ({
  storefrontDal: {
    ensureStoredStarterPreview: state.ensureStoredStarterPreview,
    readStarterUpgradeStatus: state.readStarterUpgradeStatus,
    readEditorStarterContext: state.readEditorStarterContext,
  },
}));

vi.mock("@/lib/storefront/dal/storefront-theme.dal", () => ({
  storefrontThemeDal: {
    findEditorContext: state.findEditorContext,
  },
}));

vi.mock("@/lib/currency/dal/currency.dal", () => ({
  currencyDal: {
    listAvailable: state.listAvailable,
    getStoreSettings: state.getStoreSettings,
  },
}));

describe("CMS SSR read loaders skip lazy setup writes on same-site and cross-site navigations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const makeReq = (path: string, secFetchSite?: string) =>
    new Request(`https://admin-stg.showtrue.com.tw${path}`, {
      headers: secFetchSite ? { "sec-fetch-site": secFetchSite } : {},
    });

  it("listInventory skips reconcileManagedVariants on same-site and cross-site, and runs it on same-origin", async () => {
    const { listInventory } = await import("./inventory/inventory.serverFn");
    const run = listInventory as unknown as (arg: {
      data: { success: true; data: { page: number; limit: number } };
    }) => Promise<unknown>;

    for (const site of ["same-site", "cross-site"]) {
      state.reconcileManagedVariants.mockClear();
      state.request = makeReq("/dashboard/inventory", site);
      await run({ data: { success: true, data: { page: 1, limit: 20 } } });
      expect(state.reconcileManagedVariants, site).not.toHaveBeenCalled();
    }

    state.reconcileManagedVariants.mockClear();
    state.request = makeReq("/dashboard/inventory", "same-origin");
    await run({ data: { success: true, data: { page: 1, limit: 20 } } });
    expect(state.reconcileManagedVariants).toHaveBeenCalledOnce();
  });

  it("getStorefrontThemeEditor passes allowProvision=false on same-site and cross-site, and true on same-origin", async () => {
    const { getStorefrontThemeEditor } = await import(
      "./storefront/storefront-themes.serverFn"
    );
    const run = getStorefrontThemeEditor as unknown as (arg: {
      data: { success: true; data: { storefrontId: string; themeId: string } };
      context: { authContext: { user: { id: string } } };
    }) => Promise<unknown>;
    const arg = {
      data: { success: true as const, data: { storefrontId: "sf_1", themeId: "th_1" } },
      context: { authContext: { user: { id: "u_1" } }, user: { id: "u_1" } },
    };

    for (const site of ["same-site", "cross-site"]) {
      state.readEditorStarterContext.mockClear();
      state.request = makeReq("/store/sf_1/themes/th_1/editor", site);
      await run(arg);
      expect(state.readEditorStarterContext, site).toHaveBeenCalledWith({
        storefrontId: "sf_1",
        themeId: "th_1",
        createdBy: "u_1",
        allowProvision: false,
      });
    }

    state.readEditorStarterContext.mockClear();
    state.request = makeReq("/store/sf_1/themes/th_1/editor", "same-origin");
    await run(arg);
    expect(state.readEditorStarterContext).toHaveBeenCalledWith({
      storefrontId: "sf_1",
      themeId: "th_1",
      createdBy: "u_1",
      allowProvision: true,
    });
  });

  it("getStoreCurrencySettings and listAvailableCurrencies pass skipInit=true on same-site and cross-site", async () => {
    const { getStoreCurrencySettings, listAvailableCurrencies } = await import(
      "./currency/currencies.serverFn"
    );
    const runSettings = getStoreCurrencySettings as unknown as () => Promise<unknown>;
    const runList = listAvailableCurrencies as unknown as (arg: {
      data: { success: true; data: { query?: string } };
    }) => Promise<unknown>;

    for (const site of ["same-site", "cross-site"]) {
      state.getStoreSettings.mockClear();
      state.listAvailable.mockClear();
      state.request = makeReq("/dashboard/settings/store", site);
      await runSettings();
      await runList({ data: { success: true, data: {} } });
      expect(state.getStoreSettings, site).toHaveBeenCalledWith({ skipInit: true });
      expect(state.listAvailable, site).toHaveBeenCalledWith(undefined, { skipInit: true });
    }

    state.getStoreSettings.mockClear();
    state.listAvailable.mockClear();
    state.request = makeReq("/dashboard/settings/store", "same-origin");
    await runSettings();
    await runList({ data: { success: true, data: {} } });
    expect(state.getStoreSettings).toHaveBeenCalledWith({ skipInit: false });
    expect(state.listAvailable).toHaveBeenCalledWith(undefined, { skipInit: false });
  });
});
