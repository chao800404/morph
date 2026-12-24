// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { classifyAuthFailure } from "@/lib/auth/auth-failure";

/**
 * `readThemeAstroElements` through the real handler and the real
 * `commerceAdminMiddleware`, as in
 * storefront-themes-route-bindings.serverFn.test.ts. Only the session lookup
 * and the DAL are stubbed; the DAL's own checks are tested against SQLite and
 * the real parser in storefront-theme.dal.astro.test.ts.
 */

const state = vi.hoisted(() => ({
  session: null as { user: { id: string; role: string } } | null,
}));
const dal = vi.hoisted(() => ({ readAstroElements: vi.fn() }));

vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-start")>();
  type Validator = (data: unknown) => unknown;
  type Middleware = {
    options: {
      server: (args: {
        next: (options?: { context?: object }) => Promise<unknown>;
        context: object;
      }) => Promise<unknown>;
    };
  };
  type Handler = (args: { data: unknown; context: object }) => unknown;
  function builder(
    validator: Validator = (data) => data,
    middlewares: readonly Middleware[] = [],
  ) {
    return {
      validator: (next: Validator) => builder(next, middlewares),
      middleware: (next: readonly Middleware[]) =>
        builder(validator, [...middlewares, ...next]),
      handler:
        (handler: Handler) =>
        async ({ data }: { data: unknown }) => {
          const validated = validator(data);
          const run = async (
            index: number,
            context: object,
          ): Promise<unknown> =>
            index === middlewares.length
              ? handler({ data: validated, context })
              : middlewares[index]!.options.server({
                  context,
                  next: (options) =>
                    run(index + 1, { ...context, ...options?.context }),
                });
          return run(0, {});
        },
    };
  }
  return { ...actual, createServerFn: () => builder() };
});
vi.mock("@tanstack/react-start/server", () => ({
  getRequest: () => new Request("http://localhost/_serverFn/x"),
}));
vi.mock("../auth/helpers", () => ({
  getAuthWithAdmin: () => ({
    api: { getSession: async () => state.session },
  }),
}));
vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/lib/storefront/dal/storefront-theme.dal", () => ({
  storefrontThemeDal: { readAstroElements: dal.readAstroElements },
}));

const { readThemeAstroElements } = await import("./storefront-themes.serverFn");

type Result = {
  success: boolean;
  error?: string;
  message: string;
  data?: unknown;
};
const call = (data: unknown) =>
  (
    readThemeAstroElements as unknown as (args: {
      data: unknown;
    }) => Promise<Result>
  )({
    data,
  });

async function refusalOf(data: unknown) {
  try {
    await call(data);
    return null;
  } catch (error) {
    return classifyAuthFailure(error);
  }
}

const input = {
  storefrontId: "11111111-1111-4111-8111-111111111111",
  themeId: "22222222-2222-4222-8222-222222222222",
  path: "src/pages/index.astro",
  source: "<h1>Hello</h1>\n",
};

beforeEach(() => {
  vi.clearAllMocks();
  state.session = { user: { id: "admin-1", role: "admin" } };
});

describe("readThemeAstroElements", () => {
  it("refuses a caller who is not signed in, before anything is read", async () => {
    state.session = null;
    expect(await refusalOf(input)).toBe("AUTH_REQUIRED");
    expect(dal.readAstroElements).not.toHaveBeenCalled();
  });

  it("refuses a signed-in account that is not an administrator, before anything is read", async () => {
    state.session = { user: { id: "user-1", role: "user" } };
    expect(await refusalOf(input)).toBe("ACCESS_DENIED");
    expect(dal.readAstroElements).not.toHaveBeenCalled();
  });

  it.each([
    ["a path outside the Theme", { ...input, path: "../index.astro" }],
    ["a file that is not .astro", { ...input, path: "src/index.ts" }],
    [
      "a source over the parser's limit",
      { ...input, source: "x".repeat(102_401) },
    ],
  ])("refuses %s", async (_name, data) => {
    expect(await call(data)).toMatchObject({
      success: false,
      error: "INVALID_INPUT",
    });
    expect(dal.readAstroElements).not.toHaveBeenCalled();
  });

  it("answers the elements the DAL reads for the storefront, Theme and source asked for", async () => {
    const elements = [{ key: "0" }];
    dal.readAstroElements.mockResolvedValue({ status: "read", elements });
    expect(await call(input)).toMatchObject({
      success: true,
      data: { elements },
    });
    expect(dal.readAstroElements).toHaveBeenCalledWith(input);
  });

  it("answers NOT_FOUND for a Theme of another storefront or a deleted one", async () => {
    dal.readAstroElements.mockResolvedValue({ status: "not-found" });
    expect(await call(input)).toMatchObject({
      success: false,
      error: "NOT_FOUND",
    });
  });

  it("tells a refusal to try again from one the source itself causes", async () => {
    dal.readAstroElements.mockResolvedValue({
      status: "refused",
      reason: "Parser away.",
      temporary: true,
    });
    expect(await call(input)).toMatchObject({
      success: false,
      error: "ASTRO_PARSER_UNAVAILABLE",
      message: "Parser away.",
    });
    dal.readAstroElements.mockResolvedValue({
      status: "refused",
      reason: "This file has a syntax error. Fix it in Code.",
      temporary: false,
    });
    expect(await call(input)).toMatchObject({
      success: false,
      error: "ASTRO_ELEMENTS_UNAVAILABLE",
      message: "This file has a syntax error. Fix it in Code.",
    });
  });
});
