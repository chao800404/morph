// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({
  middleware: [] as unknown[],
  activeStorefront: vi.fn(),
  list: vi.fn(),
  setStatus: vi.fn(),
  listStorefrontSecrets: vi.fn(),
}));
vi.mock("cloudflare:workers", () => ({
  env: { PUBLIC_URL: "https://admin.shop.example" },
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
      ({ data }: { data?: unknown } = {}) =>
        handler({
          data: validate(data as never),
          context: { user: { id: "admin-1" } },
        } as never),
  });
  return { createServerFn: () => builder() };
});
vi.mock("../middleware/auth.middleware", () => ({
  secretsAdminMiddleware: "admin-only",
}));
vi.mock("@/lib/storefront/dal/storefront-page.dal", () => ({
  storefrontPageDal: { activeStorefront: spies.activeStorefront },
}));
vi.mock("@/lib/storefront/external-hosts/storefront-external-host.dal", () => ({
  storefrontExternalHostDal: spies,
}));

vi.mock("@/lib/storefront/secrets/storefront-secrets.server", () => ({
  listStorefrontSecrets: spies.listStorefrontSecrets,
}));

import { ExternalHostConflictError } from "@/lib/storefront/external-hosts/external-host-errors";
import {
  changeExternalHost,
  listExternalHosts,
} from "./external-hosts.serverFn";

type Answer = { success: boolean; message: string; error?: string };
const change = (data: object) =>
  (changeExternalHost as unknown as (args: object) => Promise<Answer>)({
    data: { action: "allow", expectedVersion: null, ...data },
  });

beforeEach(() => {
  spies.activeStorefront.mockReset().mockResolvedValue({ id: "sf-1" });
  spies.setStatus.mockReset().mockResolvedValue({ version: 1 });
  spies.list.mockReset().mockResolvedValue([]);
});

describe("Settings > External hosts", () => {
  it("is for admins alone", () => {
    expect(spies.middleware).toEqual(["admin-only", "admin-only"]);
  });

  it("allows the exact origin of what was typed, for the active site", async () => {
    expect(
      await change({ host: "https://API.example.com/v1?key=x" }),
    ).toMatchObject({ success: true });
    expect(spies.setStatus).toHaveBeenCalledWith({
      storefrontId: "sf-1",
      origin: "https://api.example.com",
      status: "approved",
      expectedVersion: null,
      actorId: "admin-1",
      now: expect.any(String),
    });
  });

  it.each([
    ["*.example.com", "INVALID_HOST"],
    ["http://api.example.com", "INVALID_HOST"],
    ["127.0.0.1", "INVALID_HOST"],
    ["admin.shop.example", "OWN_HOST"],
  ])("does not allow %s", async (host, error) => {
    expect(await change({ host })).toMatchObject({ success: false, error });
    expect(spies.setStatus).not.toHaveBeenCalled();
  });

  it("says when someone else changed the host first", async () => {
    spies.setStatus.mockRejectedValue(new ExternalHostConflictError());
    expect(
      await change({
        host: "api.example.com",
        action: "remove",
        expectedVersion: 1,
      }),
    ).toMatchObject({
      success: false,
      error: "EXTERNAL_HOST_VERSION_CONFLICT",
    });
  });

  it("does not echo an unexpected error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    spies.setStatus.mockRejectedValue(new Error("SQL near 'secret'"));
    const answer = await change({ host: "api.example.com" });
    expect(JSON.stringify(answer)).not.toContain("SQL");
  });

  it("sets the secrets an allowed host receives", async () => {
    await change({
      host: "api.example.com",
      action: "secrets",
      secretNames: ["API_KEY"],
      expectedVersion: 2,
    });
    expect(spies.setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "approved",
        secretNames: ["API_KEY"],
        expectedVersion: 2,
      }),
    );
  });

  it("offers the names of the site's own secrets", async () => {
    spies.listStorefrontSecrets.mockResolvedValue([
      { name: "API_KEY", kind: "site" },
      { name: "CLOUDFLARE_BILLING_API_TOKEN", kind: "morph" },
    ]);
    expect(
      await (listExternalHosts as unknown as () => Promise<Answer>)(),
    ).toMatchObject({ data: { hosts: [], secretNames: ["API_KEY"] } });
  });

  it("answers without a site", async () => {
    spies.activeStorefront.mockResolvedValue(null);
    expect(
      await (listExternalHosts as unknown as () => Promise<Answer>)(),
    ).toMatchObject({ success: false, error: "NOT_FOUND" });
  });
});
