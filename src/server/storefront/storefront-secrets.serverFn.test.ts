// @vitest-environment node
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STOREFRONT_SECRET_DTO_KEYS } from "@/lib/storefront/dto/storefront-secret.dto";
import type { SealedSecret } from "@/lib/storefront/secrets/secret-crypto";
import { StorefrontSecretConflictError } from "@/lib/storefront/secrets/secret-errors";

/**
 * The vault's server functions over the real validation, crypto and service,
 * with an in-memory DAL (the DAL's own guards are pinned on real D1 in
 * `storefront-secret.integration.test.ts`).
 *
 * `createServerFn` is a stand-in that runs the validator, the declared
 * middleware as a role check over a stubbed session, then the handler.
 */

const spies = vi.hoisted(() => ({
  role: { current: "admin" as string | null },
  rows: new Map<
    string,
    {
      kind: string;
      sealed: { ciphertext: string; iv: string; keyVersion: number } | null;
      last4: string | null;
      valueVersion: number;
      updatedBy: string;
      updatedAt: string;
    }
  >(),
  writes: [] as unknown[],
}));

vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-start")>();
  type Validator = (data: unknown) => unknown;
  type Middleware = { allowed: readonly string[] };
  type Handler = (args: { data: unknown; context: object }) => unknown;
  function builder(
    validator: Validator = (data) => data,
    middleware: readonly Middleware[] = [],
  ) {
    return {
      validator: (next: Validator) => builder(next, middleware),
      middleware: (next: readonly Middleware[]) => builder(validator, next),
      handler: (handler: Handler) =>
        Object.assign(
          async ({ data }: { data: unknown }) => {
            const role = spies.role.current;
            if (middleware.length === 0) throw new Error("NO_MIDDLEWARE");
            if (!role) throw new Error("AUTH_REQUIRED");
            for (const entry of middleware) {
              if (!entry.allowed.includes(role)) throw new Error("FORBIDDEN");
            }
            return handler({
              data: validator(data),
              context: { user: { id: "session-user", role } },
            });
          },
          { middleware },
        ),
    };
  }
  return { ...actual, createServerFn: () => builder() };
});
vi.mock("../middleware/auth.middleware", () => ({
  secretsAdminMiddleware: { allowed: ["admin"] },
}));
vi.mock("@/lib/storefront/dal/storefront-page.dal", () => ({
  storefrontPageDal: { activeStorefront: async () => ({ id: STOREFRONT }) },
}));
vi.mock("@/lib/storefront/dal/storefront-secret.dal", () => ({
  storefrontSecretDal: {
    async list() {
      return [...spies.rows.entries()]
        .filter(([, row]) => row.sealed)
        .map(([name, row]) => ({
          name,
          environment: "publish",
          kind: row.kind,
          last4: row.last4,
          valueVersion: row.valueVersion,
          previewReadable: false,
          updatedAt: row.updatedAt,
          updatedBy: { id: row.updatedBy, name: "Admin" },
        }));
    },
    async readSealed() {
      return null;
    },
    async writeValue(input: {
      name: string;
      kind: string;
      sealed: SealedSecret;
      last4: string | null;
      expectedValueVersion: number | null;
      actorId: string;
      now: string;
    }) {
      const row = spies.rows.get(input.name);
      const current = row?.sealed ? row.valueVersion : null;
      if (current !== input.expectedValueVersion) {
        throw new StorefrontSecretConflictError();
      }
      const valueVersion = (row?.valueVersion ?? 0) + 1;
      spies.rows.set(input.name, {
        kind: input.kind,
        sealed: input.sealed,
        last4: input.last4,
        valueVersion,
        updatedBy: input.actorId,
        updatedAt: input.now,
      });
      spies.writes.push(input);
      return { valueVersion, action: row?.sealed ? "replace" : "set" };
    },
    async clearValue(input: {
      name: string;
      expectedValueVersion: number;
      actorId: string;
    }) {
      const row = spies.rows.get(input.name);
      if (!row?.sealed || row.valueVersion !== input.expectedValueVersion) {
        throw new StorefrontSecretConflictError();
      }
      row.sealed = null;
      row.last4 = null;
      row.valueVersion += 1;
      spies.writes.push(input);
      return { valueVersion: row.valueVersion };
    },
  },
}));

const STOREFRONT = "33333333-3333-4333-8333-333333333333";
const KEY = "test-vault-key-0123456789abcdef0123456789";
const VALUE = "sk-live-like-secret-VALUE-000111222333";

const fns = await import("./storefront-secrets.serverFn");

type Result = {
  success: boolean;
  error?: string;
  message: string;
  data: unknown;
  errors?: Record<string, string[]>;
};
const call = (fn: unknown, data?: unknown) =>
  (fn as (args: { data: unknown }) => Promise<Result>)({ data });

const workerEnv = env as unknown as Record<string, unknown>;

beforeEach(() => {
  spies.role.current = "admin";
  spies.rows.clear();
  spies.writes.length = 0;
  workerEnv.MORPH_SECRETS_KEY_V1 = KEY;
});
afterEach(() => {
  delete workerEnv.MORPH_SECRETS_KEY_V1;
});

const add = (name = "OPENAI_API_KEY", value = VALUE) =>
  call(fns.setStorefrontSecretFn, {
    name,
    value,
    kind: "site",
    expectedValueVersion: null,
  });

describe("storefront secrets server functions", () => {
  it("exports exactly list, set, clear and the preview switch, all behind the secrets admin check", () => {
    expect(Object.keys(fns).sort()).toEqual(
      [
        "clearStorefrontSecretFn",
        "listStorefrontSecretsFn",
        "setSecretPreviewReadableFn",
        "setStorefrontSecretFn",
      ].sort(),
    );
    for (const fn of Object.values(fns)) {
      expect((fn as unknown as { middleware: unknown[] }).middleware).toEqual([
        { allowed: ["admin"] },
      ]);
    }
  });

  it("refuses a non-administrator and a signed-out caller before any write", async () => {
    for (const role of ["user", "guest", null]) {
      spies.role.current = role;
      await expect(add()).rejects.toThrow(role ? "FORBIDDEN" : "AUTH_REQUIRED");
      await expect(call(fns.listStorefrontSecretsFn, {})).rejects.toThrow();
      await expect(
        call(fns.clearStorefrontSecretFn, {
          name: "OPENAI_API_KEY",
          expectedValueVersion: 1,
        }),
      ).rejects.toThrow();
    }
    expect(spies.writes).toEqual([]);
  });

  it("refuses MORPH_* names and malformed names", async () => {
    for (const name of ["MORPH_SERVER_KEY", "MORPH_", "morph_x", "1ABC", "A-B", "A|B"]) {
      const result = await add(name);
      expect(result).toMatchObject({ success: false, error: "INVALID_INPUT" });
    }
    const reserved = await add("MORPH_SERVER_KEY");
    expect(reserved.errors?.name?.[0]).toContain("MORPH_");
    expect(spies.writes).toEqual([]);
  });

  it("refuses to write when the vault key is not configured", async () => {
    delete workerEnv.MORPH_SECRETS_KEY_V1;
    const result = await add();
    expect(result).toMatchObject({ success: false, error: "SECRETS_KEY_MISSING" });
    expect(spies.writes).toEqual([]);
    workerEnv.MORPH_SECRETS_KEY_V1 = "too-short";
    expect(await add()).toMatchObject({
      success: false,
      error: "SECRETS_KEY_INVALID",
    });
    expect(spies.writes).toEqual([]);
  });

  it("answers an OCC conflict as a conflict", async () => {
    expect(await add()).toMatchObject({ success: true });
    // Adding again, and replacing from a stale version, both conflict.
    expect(await add()).toMatchObject({
      success: false,
      error: "SECRET_VERSION_CONFLICT",
    });
    expect(
      await call(fns.setStorefrontSecretFn, {
        name: "OPENAI_API_KEY",
        value: "another-value-123456",
        expectedValueVersion: 7,
      }),
    ).toMatchObject({ success: false, error: "SECRET_VERSION_CONFLICT" });
    expect(
      await call(fns.clearStorefrontSecretFn, {
        name: "OPENAI_API_KEY",
        expectedValueVersion: 7,
      }),
    ).toMatchObject({ success: false, error: "SECRET_VERSION_CONFLICT" });
  });

  it("records the session's user as the actor, never one the client sends", async () => {
    await call(fns.setStorefrontSecretFn, {
      name: "OPENAI_API_KEY",
      value: VALUE,
      expectedValueVersion: null,
      actorId: "forged-user",
      updatedBy: "forged-user",
    });
    expect(spies.writes).toHaveLength(1);
    expect(spies.writes[0]).toMatchObject({ actorId: "session-user" });
  });

  it("stores ciphertext only and never returns the value, ciphertext or IV from any function", async () => {
    const responses: Result[] = [];
    responses.push(await add());
    responses.push(await call(fns.listStorefrontSecretsFn, {}));
    responses.push(
      await call(fns.setStorefrontSecretFn, {
        name: "OPENAI_API_KEY",
        value: `${VALUE}-2`,
        expectedValueVersion: 1,
      }),
    );
    responses.push(await call(fns.listStorefrontSecretsFn, {}));
    // A refused write that carried the value.
    responses.push(await add("OPENAI_API_KEY", `${VALUE}-3`));
    responses.push(
      await call(fns.clearStorefrontSecretFn, {
        name: "OPENAI_API_KEY",
        expectedValueVersion: 2,
      }),
    );
    responses.push(await call(fns.listStorefrontSecretsFn, {}));

    const sealedParts = spies.writes.flatMap((write) => {
      const sealed = (write as { sealed?: SealedSecret }).sealed;
      return sealed ? [sealed.ciphertext, sealed.iv] : [];
    });
    expect(sealedParts).toHaveLength(4);
    for (const write of spies.writes) {
      expect(JSON.stringify(write)).not.toContain(VALUE);
    }
    const text = JSON.stringify(responses);
    for (const forbidden of [VALUE, KEY, ...sealedParts]) {
      expect(text).not.toContain(forbidden);
    }
    expect(text).not.toMatch(/ciphertext|"iv"|keyVersion/);

    const listed = responses[1]?.data as { secrets: Array<Record<string, unknown>> };
    expect(listed.secrets).toHaveLength(1);
    expect(Object.keys(listed.secrets[0] ?? {}).sort()).toEqual(
      [...STOREFRONT_SECRET_DTO_KEYS].sort(),
    );
    expect(listed.secrets[0]).toMatchObject({
      name: "OPENAI_API_KEY",
      last4: VALUE.slice(-4),
      valueVersion: 1,
    });
    expect((responses[6]?.data as { secrets: unknown[] }).secrets).toEqual([]);
  });

  it("keeps no last4 for a value shorter than eight characters", async () => {
    await add("SHORT_ONE", "abc1234");
    const listed = await call(fns.listStorefrontSecretsFn, {});
    expect(
      (listed.data as { secrets: Array<{ last4: unknown }> }).secrets[0]?.last4,
    ).toBeNull();
  });
});
