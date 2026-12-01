// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeAuthEndpoint } from "@/server/same-origin-write";

const ORIGIN = "https://admin.example.com";
const TOKEN = "Zk3-tOkEn-9f8e7d6c5b4a39281706f5e4d3c2b1a0";

const createAuth = vi.hoisted(() => vi.fn());
vi.mock("cloudflare:workers", () => ({ env: {}, waitUntil: () => {} }));
vi.mock("@/auth", () => ({
  createAuth,
  resolveAuthBaseURL: () => "https://admin.example.com",
}));

type Handler = (ctx: { request: Request }) => Promise<Response>;

async function loadPost(diagnostics: boolean): Promise<Handler> {
  vi.resetModules();
  vi.stubEnv("MORPH_E2E_AUTH_DIAGNOSTICS", diagnostics ? "1" : "0");
  const mod = await import("@/routes/_backend/api/auth/$");
  const route = mod.Route as unknown as {
    options: { server: { handlers: Record<string, Handler> } };
  };
  return route.options.server.handlers.POST!;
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
    ["/api/auth/", "other"],
    ["/api/other/sign-in", "other"],
  ])("%s -> %s", (path, label) => {
    expect(describeAuthEndpoint(path)).toBe(label);
  });
});

describe("/api/auth/* cross-origin refusal log", () => {
  it.each([true, false])(
    "logs one line with no token-bearing path (diagnostics %s) and answers 403 before Better Auth",
    async (diagnostics) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const post = await loadPost(diagnostics);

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
      }
    },
  );

  it("logs a token-shaped first segment as other", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const post = await loadPost(false);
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
