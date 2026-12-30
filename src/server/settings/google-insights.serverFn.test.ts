// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleAccessError } from "@/lib/google-insights/google-service-account.server";

const spies = vi.hoisted(() => ({
  middleware: [] as unknown[],
  readSecret: vi.fn(),
  readInsights: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => {
  type Fn = (value: never) => unknown;
  const builder = (validate: Fn = (data) => data) => ({
    validator: (next: Fn) => builder(next),
    middleware: (list: unknown[]) => {
      spies.middleware.push(...list);
      return builder(validate);
    },
    handler:
      (handler: Fn) =>
      ({ data }: { data: unknown }) =>
        handler({ data: validate(data as never) } as never),
  });
  return { createServerFn: () => builder() };
});
vi.mock("../middleware/auth.middleware", () => ({
  commerceAdminMiddleware: "admin-only",
}));
vi.mock("@/lib/storefront/dal/storefront-page.dal", () => ({
  storefrontPageDal: { activeStorefront: async () => ({ id: "sf" }) },
}));
vi.mock("@/lib/storefront/dal/storefront.dal", () => ({
  storefrontDal: {
    findActive: async () => ({ id: "sf", domain: "example.com" }),
  },
}));
vi.mock("@/lib/storefront/secrets/storefront-secrets.server", () => ({
  readSecretForPlatform: spies.readSecret,
}));
vi.mock("@/lib/google-insights/google-insights.server", () => ({
  readGoogleInsights: spies.readInsights,
}));

const { getGoogleInsights } = await import("./google-insights.serverFn");
const get = (data: object = {}) =>
  (getGoogleInsights as unknown as (args: object) => Promise<unknown>)({
    data,
  });

beforeEach(() => {
  vi.clearAllMocks();
  spies.readSecret.mockResolvedValue("google-key");
});

describe("getGoogleInsights", () => {
  it("is for administrators", () => {
    expect(spies.middleware).toEqual(["admin-only"]);
  });

  it("asks with the vault's key for the site's domain, and never answers with it", async () => {
    spies.readInsights.mockResolvedValue({ fetchedAt: "now" });
    const result = await get({ refresh: true });
    expect(result).toMatchObject({
      success: true,
      data: { insights: { fetchedAt: "now" } },
    });
    expect(spies.readSecret).toHaveBeenCalledWith(
      "sf",
      "publish",
      "GOOGLE_SERVICE_ACCOUNT_KEY",
    );
    expect(spies.readInsights).toHaveBeenCalledWith({
      key: "google-key",
      domain: "example.com",
      refresh: true,
    });
    expect(JSON.stringify(result)).not.toContain("google-key");
  });

  it("asks Google nothing before a key is saved", async () => {
    spies.readSecret.mockResolvedValue(null);
    expect(await get()).toMatchObject({
      success: true,
      data: { insights: null },
    });
    expect(spies.readInsights).not.toHaveBeenCalled();
  });

  it("says why the key does not work", async () => {
    spies.readInsights.mockRejectedValue(new GoogleAccessError("Key refused."));
    expect(await get()).toMatchObject({
      success: false,
      error: "GOOGLE_KEY_REFUSED",
      message: "Key refused.",
    });
  });

  it("keeps an unexpected error's message to itself", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    spies.readSecret.mockRejectedValue(new Error("detail beside the secret"));
    const result = await get();
    expect(result).toMatchObject({ success: false, error: "GET_FAILED" });
    expect(JSON.stringify([result, log.mock.calls])).not.toContain("detail");
    log.mockRestore();
  });
});
