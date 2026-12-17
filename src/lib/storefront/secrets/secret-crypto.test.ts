// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  SECRETS_KEY_INVALID,
  SECRETS_KEY_MISSING,
  SecretDecryptError,
  SecretsKeyError,
  currentSecretsKeyVersion,
  decryptSecretValue,
  encryptSecretValue,
  secretAad,
} from "./secret-crypto";

const KEY_1 = "k1-0123456789abcdef0123456789abcdef";
const KEY_2 = "k2-fedcba9876543210fedcba9876543210";
const env = { MORPH_SECRETS_KEY_V1: KEY_1, MORPH_SECRETS_KEY_V2: KEY_2 };
const SCOPE = {
  storefrontId: "11111111-1111-4111-8111-111111111111",
  environment: "publish" as const,
  name: "OPENAI_API_KEY",
};
const VALUE = "sk-test-value-ABCDEFGHIJ-1234";

describe("secret crypto", () => {
  it("round-trips a value under the highest configured key version", async () => {
    const sealed = await encryptSecretValue(VALUE, SCOPE, env);
    expect(sealed.keyVersion).toBe(2);
    expect(sealed.ciphertext).not.toContain(VALUE);
    expect(atob(sealed.iv)).toHaveLength(12);
    expect(await decryptSecretValue(sealed, SCOPE, env)).toBe(VALUE);
  });

  it("uses a fresh IV per encryption", async () => {
    const a = await encryptSecretValue(VALUE, SCOPE, env);
    const b = await encryptSecretValue(VALUE, SCOPE, env);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  it("binds the AAD v1|storefront|environment|name|keyVersion", () => {
    expect(secretAad({ ...SCOPE, keyVersion: 3 })).toBe(
      `v1|${SCOPE.storefrontId}|publish|OPENAI_API_KEY|3`,
    );
    expect(() =>
      secretAad({ ...SCOPE, name: "A|B", keyVersion: 1 }),
    ).toThrow();
  });

  for (const [part, change] of [
    ["storefront", { storefrontId: "22222222-2222-4222-8222-222222222222" }],
    // Only `publish` is a real environment; the AAD still has to bind it, so
    // a value moved to any other environment label must not open.
    ["environment", { environment: "preview" as never }],
    ["name", { name: "ANTHROPIC_API_KEY" }],
  ] as const) {
    it(`refuses to decrypt when the ${part} in the AAD differs`, async () => {
      const sealed = await encryptSecretValue(VALUE, SCOPE, env);
      await expect(
        decryptSecretValue(sealed, { ...SCOPE, ...change }, env),
      ).rejects.toBeInstanceOf(SecretDecryptError);
    });
  }

  it("refuses to decrypt when the key version is swapped", async () => {
    const sealed = await encryptSecretValue(VALUE, SCOPE, env);
    await expect(
      decryptSecretValue({ ...sealed, keyVersion: 1 }, SCOPE, env),
    ).rejects.toBeInstanceOf(SecretDecryptError);
    // Same key bytes under another version label: the AAD alone refuses it.
    const sameKey = { MORPH_SECRETS_KEY_V1: KEY_2, MORPH_SECRETS_KEY_V2: KEY_2 };
    const sealedSame = await encryptSecretValue(VALUE, SCOPE, sameKey);
    await expect(
      decryptSecretValue({ ...sealedSame, keyVersion: 1 }, SCOPE, sameKey),
    ).rejects.toBeInstanceOf(SecretDecryptError);
  });

  it("refuses tampered ciphertext and a tampered IV", async () => {
    const sealed = await encryptSecretValue(VALUE, SCOPE, env);
    const bytes = Uint8Array.from(atob(sealed.ciphertext), (c) =>
      c.charCodeAt(0),
    );
    bytes[0] = (bytes[0] ?? 0) ^ 0x01;
    const tampered = btoa(String.fromCharCode(...bytes));
    await expect(
      decryptSecretValue({ ...sealed, ciphertext: tampered }, SCOPE, env),
    ).rejects.toBeInstanceOf(SecretDecryptError);
    const iv = Uint8Array.from(atob(sealed.iv), (c) => c.charCodeAt(0));
    iv[0] = (iv[0] ?? 0) ^ 0x01;
    await expect(
      decryptSecretValue(
        { ...sealed, iv: btoa(String.fromCharCode(...iv)) },
        SCOPE,
        env,
      ),
    ).rejects.toBeInstanceOf(SecretDecryptError);
  });

  it("refuses to encrypt without a key secret, never using a fallback key", async () => {
    await expect(encryptSecretValue(VALUE, SCOPE, {})).rejects.toMatchObject({
      code: SECRETS_KEY_MISSING,
    });
    await expect(
      encryptSecretValue(VALUE, SCOPE, { MORPH_SECRETS_KEY_V1: "   " }),
    ).rejects.toMatchObject({ code: SECRETS_KEY_MISSING });
    expect(() => currentSecretsKeyVersion({})).toThrow(SecretsKeyError);
  });

  it("refuses a key secret too short to be a real key", async () => {
    await expect(
      encryptSecretValue(VALUE, SCOPE, { MORPH_SECRETS_KEY_V1: "short" }),
    ).rejects.toMatchObject({ code: SECRETS_KEY_INVALID });
  });

  it("refuses to decrypt a value whose key version is no longer configured", async () => {
    const sealed = await encryptSecretValue(VALUE, SCOPE, env);
    await expect(
      decryptSecretValue(sealed, SCOPE, { MORPH_SECRETS_KEY_V1: KEY_1 }),
    ).rejects.toMatchObject({ code: SECRETS_KEY_MISSING });
  });

  it("decrypts an older row with its own key version after rotation", async () => {
    const old = await encryptSecretValue(VALUE, SCOPE, {
      MORPH_SECRETS_KEY_V1: KEY_1,
    });
    expect(old.keyVersion).toBe(1);
    expect(await decryptSecretValue(old, SCOPE, env)).toBe(VALUE);
  });

  it("never puts key material or the value in an error message", async () => {
    const sealed = await encryptSecretValue(VALUE, SCOPE, env);
    const error = await decryptSecretValue(
      { ...sealed, keyVersion: 1 },
      SCOPE,
      env,
    ).catch((e: unknown) => e);
    const text = String((error as Error).message);
    expect(text).not.toContain(KEY_1);
    expect(text).not.toContain(KEY_2);
    expect(text).not.toContain(VALUE);
  });
});
