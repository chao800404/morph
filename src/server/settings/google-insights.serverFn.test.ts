// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({
  env: { PUBLIC_URL: "https://cms.example", ENVIRONMENT: "production" },
  middleware: [] as unknown[],
  vault: { value: null as string | null, version: 0 },
  cookies: new Map<string, string>(),
  cookieOptions: undefined as unknown,
  readInsights: vi.fn(),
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
      ({ data }: { data?: unknown } = {}) =>
        handler({
          data: validate(data as never),
          context: { user: { id: "admin" } },
        } as never),
  });
  return { createServerFn: () => builder() };
});
vi.mock("@tanstack/react-start/server", () => ({
  getRequest: () => new Request("https://forged.example/_serverFn/x"),
  getCookie: (name: string) => spies.cookies.get(name),
  setCookie: (name: string, value: string, options: unknown) => {
    spies.cookies.set(name, value);
    spies.cookieOptions = options;
  },
  deleteCookie: (name: string) => spies.cookies.delete(name),
}));
vi.mock("../middleware/auth.middleware", () => ({
  commerceAdminMiddleware: "admin-only",
  secretsAdminMiddleware: "admin-only",
}));
vi.mock("@/lib/storefront/dal/storefront-page.dal", () => ({
  storefrontPageDal: { activeStorefront: async () => ({ id: "sf" }) },
}));
vi.mock("@/lib/storefront/dal/storefront.dal", () => ({
  storefrontDal: {
    findActive: async () => ({ id: "sf", domain: "example.com" }),
  },
}));
vi.mock("@/lib/storefront/secrets/storefront-secrets.server", async () => {
  const { StorefrontSecretConflictError } =
    await import("@/lib/storefront/secrets/secret-errors");
  return {
    listStorefrontSecrets: async () =>
      spies.vault.value === null
        ? []
        : [{ name: "GOOGLE_CONNECTION", valueVersion: spies.vault.version }],
    readSecretForPlatform: async () => spies.vault.value,
    setStorefrontSecretValue: async ({
      input,
    }: {
      input: {
        kind: string;
        value: string;
        expectedValueVersion: number | null;
      };
    }) => {
      const current = spies.vault.value === null ? null : spies.vault.version;
      if (input.kind !== "platform" || input.expectedValueVersion !== current) {
        throw new StorefrontSecretConflictError();
      }
      spies.vault.value = input.value;
      spies.vault.version += 1;
    },
  };
});
vi.mock("@/lib/google-insights/google-insights.server", () => ({
  readGoogleInsights: spies.readInsights,
}));

const fns = await import("./google-insights.serverFn");
const { GoogleAccessError } =
  await import("@/lib/google-insights/google-oauth.server");
type Answer = {
  success: boolean;
  message: string;
  error?: string;
  data?: Record<string, unknown>;
};
const call = (fn: unknown, data?: object) =>
  (fn as (args: object) => Promise<Answer>)({ data });

const CLIENT_ID = "1-a.apps.googleusercontent.com";
const google = vi.fn();
const saveClient = () =>
  call(fns.saveGoogleClient, {
    clientId: CLIENT_ID,
    clientSecret: "hush-hush",
  });
async function connect() {
  await saveClient();
  const started = await call(fns.startGoogleConnect);
  const state = new URL(String(started.data!.url)).searchParams.get("state")!;
  return call(fns.finishGoogleConnect, { code: "code", state });
}

beforeEach(() => {
  vi.clearAllMocks();
  spies.vault.value = null;
  spies.vault.version = 0;
  spies.cookies.clear();
  google.mockImplementation(async () =>
    Response.json({
      access_token: "access-token",
      refresh_token: "refresh-token",
      id_token: `h.${btoa(JSON.stringify({ sub: "1", email: "owner@example.com" }))}.s`,
    }),
  );
  vi.stubGlobal("fetch", google);
});

describe("Marketing > Google", () => {
  it("is for administrators, every part of it", () => {
    expect(spies.middleware).toEqual(Array(5).fill("admin-only"));
  });

  it("says what to set up before there is a client", async () => {
    expect(await call(fns.getGoogleInsights)).toMatchObject({
      success: true,
      data: {
        // From the configuration, not from the request's host.
        redirectUri: "https://cms.example/dashboard/google-callback",
        clientId: null,
        email: null,
        insights: null,
        problem: null,
      },
    });
    expect((await call(fns.startGoogleConnect)).success).toBe(false);
    expect(spies.readInsights).not.toHaveBeenCalled();
  });

  it("connects an account and reads the site's figures with it", async () => {
    expect(await connect()).toMatchObject({
      success: true,
      data: { email: "owner@example.com" },
    });
    spies.readInsights.mockResolvedValue({ fetchedAt: "now" });
    const answer = await call(fns.getGoogleInsights, { refresh: true });
    expect(answer.data).toMatchObject({
      clientId: CLIENT_ID,
      email: "owner@example.com",
      insights: { fetchedAt: "now" },
    });
    expect(spies.readInsights).toHaveBeenCalledWith({
      client: expect.objectContaining({
        clientId: CLIENT_ID,
        clientSecret: "hush-hush",
      }),
      refreshToken: "refresh-token",
      domain: "example.com",
      refresh: true,
    });
    expect(JSON.stringify(answer)).not.toMatch(/hush|token/);
  });

  it("keeps the sign-in to the browser that began it", async () => {
    await saveClient();
    const started = await call(fns.startGoogleConnect);
    expect([...spies.cookies.keys()]).toEqual(["__Host-google_connect"]);
    expect(spies.cookieOptions).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      path: "/",
    });
    const state = new URL(String(started.data!.url)).searchParams.get("state")!;
    expect(
      await call(fns.finishGoogleConnect, { code: "c", state: "another" }),
    ).toMatchObject({ success: false, error: "SIGN_IN_NOT_STARTED" });
    // And one attempt only.
    expect(
      await call(fns.finishGoogleConnect, { code: "c", state }),
    ).toMatchObject({ success: false, error: "SIGN_IN_NOT_STARTED" });
    expect(google).not.toHaveBeenCalled();
  });

  it("does not undo a change made while Google answers", async () => {
    google.mockImplementationOnce(async () => {
      spies.vault.version += 1;
      return Response.json({
        access_token: "a",
        refresh_token: "r",
        id_token: `h.${btoa(JSON.stringify({ sub: "1", email: "a@b.co" }))}.s`,
      });
    });
    expect(await connect()).toMatchObject({
      success: false,
      message: expect.stringContaining("Someone else just changed"),
    });
    expect(spies.vault.value).toContain('"account":null');
  });

  it("forgets the account with a new client, and on disconnecting", async () => {
    await connect();
    expect(await call(fns.disconnectGoogle)).toMatchObject({ success: true });
    expect(google).toHaveBeenLastCalledWith(
      "https://oauth2.googleapis.com/revoke",
      expect.objectContaining({ body: "token=refresh-token" }),
    );
    expect(spies.vault.value).not.toContain("refresh-token");
    expect(spies.vault.value).toContain(CLIENT_ID);

    await connect();
    expect(spies.vault.value).toContain("refresh-token");
    await saveClient();
    expect(spies.vault.value).not.toContain("refresh-token");
  });

  it("says why a connected account gives nothing", async () => {
    await connect();
    spies.readInsights.mockRejectedValue(
      new GoogleAccessError("Connect again."),
    );
    expect((await call(fns.getGoogleInsights)).data).toMatchObject({
      email: "owner@example.com",
      insights: null,
      problem: "Connect again.",
    });
  });

  it("keeps an unexpected error's message to itself", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    google.mockRejectedValue(new Error("detail beside the secret"));
    const result = await connect();
    expect(result).toMatchObject({ success: false, error: "FAILED" });
    expect(JSON.stringify([result, log.mock.calls])).not.toContain("detail");
    log.mockRestore();
  });

  it("refuses what is no Google client", async () => {
    expect(
      await call(fns.saveGoogleClient, {
        clientId: "https://evil.example",
        clientSecret: "x",
      }),
    ).toMatchObject({ success: false });
    expect(spies.vault.value).toBeNull();
  });

  it("starts over when the saved value was replaced by hand", async () => {
    spies.vault.value = "not ours";
    spies.vault.version = 3;
    expect((await call(fns.getGoogleInsights)).data).toMatchObject({
      clientId: null,
    });
    expect((await saveClient()).success).toBe(true);
  });
});
