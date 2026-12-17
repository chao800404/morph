// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({
  set: vi.fn(async (_: unknown) => ({ success: true, message: "ok", data: null })),
  clear: vi.fn(async (_: unknown) => ({ success: true, message: "ok", data: null })),
}));
vi.mock("@/server/storefront/storefront-secrets.serverFn", () => ({
  setStorefrontSecretFn: spies.set,
  clearStorefrontSecretFn: spies.clear,
}));

const { clearSecretAction, createSecretAction, replaceSecretAction } =
  await import("./secret-actions");
const { secretCreateFormFields, secretReplaceFormFields } =
  await import("./config/secret-form-fields");

const form = (entries: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
};

beforeEach(() => {
  spies.set.mockClear();
  spies.clear.mockClear();
});

describe("secret form actions", () => {
  it("adds with no expected version (the name must have no value)", async () => {
    await createSecretAction(
      null,
      form({ name: " OPENAI_API_KEY ", kind: "platform", value: "v-123" }),
    );
    expect(spies.set).toHaveBeenCalledWith({
      data: {
        name: "OPENAI_API_KEY",
        kind: "platform",
        value: "v-123",
        environment: "publish",
        expectedValueVersion: null,
      },
    });
  });

  it("replaces and clears at the version the list showed", async () => {
    const fields = secretReplaceFormFields({ name: "A_KEY", kind: "site", valueVersion: 4 });
    const hidden = Object.fromEntries(
      fields
        .filter((field) => field.type === "hidden")
        .map((field) => [field.name, String(field.value)]),
    );
    await replaceSecretAction({ data: form({ ...hidden, value: "new-value" }) });
    expect(spies.set).toHaveBeenCalledWith({
      data: {
        name: "A_KEY",
        kind: "site",
        value: "new-value",
        environment: "publish",
        expectedValueVersion: 4,
      },
    });
    await clearSecretAction({ data: form({ name: "A_KEY", expectedValueVersion: "4" }) });
    expect(spies.clear).toHaveBeenCalledWith({
      data: { name: "A_KEY", environment: "publish", expectedValueVersion: 4 },
    });
  });

  it("asks for the value in a password field and pre-fills no value", () => {
    for (const fields of [
      secretCreateFormFields(),
      secretReplaceFormFields({ name: "A_KEY", kind: "site", valueVersion: 1 }),
    ]) {
      const value = fields.find((field) => field.name === "value");
      expect(value).toMatchObject({ type: "input", inputType: "password" });
      expect(value?.value).toBeUndefined();
      expect(value?.defaultValue).toBeUndefined();
    }
  });
});
