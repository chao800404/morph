import { expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  admin: Symbol(),
  commit: vi.fn(),
  role: "user",
}));
vi.mock("../middleware/auth.middleware", () => ({
  commerceAdminMiddleware: mocks.admin,
}));
vi.mock("@/lib/storefront/storage/theme-storage.server", () => ({
  themeSourceStore: {},
}));
vi.mock("@/lib/storefront/service/source-import", async (original) => ({
  ...(await original<
    typeof import("@/lib/storefront/service/source-import")
  >()),
  commitImport: mocks.commit,
}));
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => ({
    validator: (validate: (input: unknown) => unknown) => ({
      middleware: (roles: unknown[]) => ({
        handler:
          (run: (input: unknown) => unknown) =>
          async ({ data }: { data: unknown }) => {
            expect(roles).toEqual([mocks.admin]);
            if (mocks.role !== "admin") throw Error("Forbidden");
            return run({
              data: validate(data),
              context: { user: { id: "session" } },
            });
          },
      }),
    }),
  }),
}));
import { importThemeSource } from "./source-import.serverFn";
it("requires the admin middleware and uses only the session actor", async () => {
  const data = {
    storefrontId: "s",
    themeId: "t",
    files: [{ path: "file.ts", content: "a" }],
    expectedSourceGeneration: 1,
    createdBy: "forged",
  };
  await expect(importThemeSource({ data })).rejects.toThrow("Forbidden");
  expect(mocks.commit).not.toHaveBeenCalled();
  mocks.role = "admin";
  await importThemeSource({ data });
  expect(mocks.commit).toHaveBeenCalledWith(
    {},
    expect.not.objectContaining({ createdBy: "forged" }),
    "session",
  );
});
