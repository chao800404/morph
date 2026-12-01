// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  describeAuthEndpoint,
  describeAuthError,
} from "@/server/same-origin-write";

const ORIGIN = "https://admin.example.com";
const TOKEN = "Zk3-tOkEn-9f8e7d6c5b4a39281706f5e4d3c2b1a0";

const createAuth = vi.hoisted(() => vi.fn());
vi.mock("cloudflare:workers", () => ({ env: {}, waitUntil: () => {} }));
vi.mock("@/auth", () => ({
  createAuth,
  resolveAuthBaseURL: () => "https://admin.example.com",
}));

type Handler = (ctx: { request: Request }) => Promise<Response>;

async function loadHandler(method: "GET" | "POST"): Promise<Handler> {
  vi.resetModules();
  const mod = await import("@/routes/_backend/api/auth/$");
  const route = mod.Route as unknown as {
    options: { server: { handlers: Record<string, Handler> } };
  };
  return route.options.server.handlers[method]!;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  createAuth.mockReset();
});

describe("describeAuthEndpoint", () => {
  it.each([
    ["/api/auth/sign-in/email", "sign-in"],
    ["/api/auth/reset-password/abc", "reset-password"],
    ["/api/auth/get-session", "get-session"],
    [`/api/auth/${TOKEN}`, "other"],
    ["/api/auth/Sign-In", "other"],
    ["/api/auth/example-secret", "other"],
    ["/api/auth/abcdefghijklmnop/reset-password", "other"],
    ["/api/auth/admin/list-users", "admin"],
    ["/api/auth/email-otp/change-email", "email-otp"],
    ["/api/auth/", "other"],
    ["/api/other/sign-in", "other"],
  ])("%s -> %s", (path, label) => {
    expect(describeAuthEndpoint(path)).toBe(label);
  });
});

describe("/api/auth/* cross-origin refusal log", () => {
  it("logs one line with no token-bearing path and answers 403 before Better Auth", async () => {
    {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const post = await loadHandler("POST");

      const response = await post({
        request: new Request(
          `${ORIGIN}/api/auth/reset-password/${TOKEN}?token=${TOKEN}`,
          {
            method: "POST",
            headers: {
              origin: "https://stg.example.com",
              cookie: `s=${TOKEN}`,
            },
            body: TOKEN,
          },
        ),
      });

      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: "CROSS_ORIGIN_REQUEST",
      });
      expect(createAuth).not.toHaveBeenCalled();

      const lines = [log, warn, error].flatMap((spy) =>
        spy.mock.calls.map((args) => args.join(" ")),
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("endpoint=reset-password");
      for (const line of lines) {
        expect(line).not.toContain(TOKEN);
        expect(line).not.toContain("?");
        expect(line).not.toContain("cookie");
        expect(line).not.toContain("https://stg.example.com");
        expect(line).not.toContain("stg.example.com");
      }
    }
  });

  it("logs a token-shaped first segment as other", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const post = await loadHandler("POST");
    const response = await post({
      request: new Request(`${ORIGIN}/api/auth/${TOKEN}`, {
        method: "POST",
        headers: { origin: "https://stg.example.com" },
      }),
    });
    expect(response.status).toBe(403);
    expect(warn.mock.calls.flat().join(" ")).toContain("endpoint=other");
    expect(warn.mock.calls.flat().join(" ")).not.toContain(TOKEN);
  });
});

describe("describeAuthError", () => {
  it("never returns a value taken from the error", () => {
    const hostile = Object.assign(new Error("x"), {
      name: "token=abc",
      code: "?token=abc",
    });
    expect(describeAuthError(hostile)).toEqual({ name: "error", code: "none" });
    const throwing = {
      get name(): string {
        throw new Error("x");
      },
    };
    expect(describeAuthError(throwing)).toEqual({
      name: "error",
      code: "none",
    });
    expect(describeAuthError(null)).toEqual({ name: "error", code: "none" });
    expect(
      describeAuthError(
        Object.assign(new TypeError("x"), { code: "SQLITE_BUSY" }),
      ),
    ).toEqual({ name: "TypeError", code: "SQLITE_BUSY" });
  });
});

describe("/api/auth/* errors", () => {
  it("a throwing name or code getter does not replace the original error", async () => {
    const original = new Error("boom");
    Object.defineProperty(original, "name", {
      get() {
        throw new Error("getter");
      },
    });
    Object.defineProperty(original, "code", {
      get() {
        throw new Error("getter");
      },
    });
    createAuth.mockReturnValue({
      handler: async () => Promise.reject(original),
    });
    const post = await loadHandler("POST");
    await expect(
      post({
        request: new Request(`${ORIGIN}/api/auth/sign-in/email?t=${TOKEN}`, {
          method: "POST",
          headers: { "sec-fetch-site": "same-origin" },
        }),
      }),
    ).rejects.toBe(original);
  });
});
