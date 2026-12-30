// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudflareUsageError } from "@/lib/cloudflare-usage/cloudflare-usage.server";

const spies = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  middleware: [] as unknown[],
  readSecret: vi.fn(),
  readUsage: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({ env: spies.env }));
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
vi.mock("@/lib/storefront/secrets/storefront-secrets.server", () => ({
  readSecretForPlatform: spies.readSecret,
}));
vi.mock(
  "@/lib/cloudflare-usage/cloudflare-usage.server",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    readCloudflareUsage: spies.readUsage,
  }),
);

const { getCloudflareUsage } = await import("./cloudflare-usage.serverFn");
const get = (data: object = {}) =>
  (getCloudflareUsage as unknown as (args: object) => Promise<unknown>)({ data });

beforeEach(() => {
  vi.clearAllMocks();
  spies.env.CLOUDFLARE_ACCOUNT_ID = "acct";
  spies.readSecret.mockResolvedValue("billing-token");
});

describe("getCloudflareUsage", () => {
  it("is for administrators", () => {
    expect(spies.middleware).toEqual(["admin-only"]);
  });

  it("asks with the vault's billing token, and never answers with it", async () => {
    spies.readUsage.mockResolvedValue({ cost: 1 });
    const result = await get({ period: "previous", refresh: true });
    expect(result).toMatchObject({ success: true, data: { usage: { cost: 1 } } });
    expect(spies.readSecret).toHaveBeenCalledWith(
      "sf",
      "publish",
      "CLOUDFLARE_BILLING_API_TOKEN",
    );
    expect(spies.readUsage).toHaveBeenCalledWith({
      accountId: "acct",
      token: "billing-token",
      period: "previous",
      refresh: true,
    });
    expect(JSON.stringify(result)).not.toContain("billing-token");
  });

  it("says there is no token yet without asking Cloudflare", async () => {
    spies.readSecret.mockResolvedValue(null);
    expect(await get()).toMatchObject({ success: true, data: { usage: null } });
    expect(spies.readUsage).not.toHaveBeenCalled();
  });

  it("says why Cloudflare refused", async () => {
    spies.readUsage.mockRejectedValue(
      new CloudflareUsageError("TOKEN_REFUSED", "Cloudflare refused the token."),
    );
    expect(await get()).toMatchObject({
      success: false,
      error: "TOKEN_REFUSED",
      message: "Cloudflare refused the token.",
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

  it("refuses a period it does not know", async () => {
    expect(await get({ period: "all" })).toMatchObject({ success: false });
    expect(spies.readUsage).not.toHaveBeenCalled();
  });
});
