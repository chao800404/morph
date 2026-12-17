import type { StorefrontSecretEnvironment } from "@/db/storefront-secret.schema";

/**
 * Encryption for the secrets vault. WebCrypto only, so it runs unchanged in
 * the Worker and in Node tests.
 *
 * - AES-256-GCM with a random 96-bit IV per value.
 * - The AES key is HKDF-SHA256 over a dedicated Core secret,
 *   `MORPH_SECRETS_KEY_V<n>`: one Worker secret per key version. New values
 *   use the highest configured version; a stored value names the version
 *   that sealed it, so rotation is "add V<n+1>, re-wrap, then remove V<n>".
 * - The AAD is `v1|<storefrontId>|<environment>|<name>|<keyVersion>`: a
 *   ciphertext copied to another storefront, environment, name or key
 *   version does not open.
 *
 * There is no fallback key. A missing or unusable key secret is an error the
 * caller turns into a refused write.
 */

export const SECRETS_KEY_MISSING = "SECRETS_KEY_MISSING";
export const SECRETS_KEY_INVALID = "SECRETS_KEY_INVALID";
export const SECRET_DECRYPT_FAILED = "SECRET_DECRYPT_FAILED";

/**
 * The env var family. Server-only: `scripts/check-client-bundle.mjs` fails
 * the build if this name reaches the browser bundle.
 */
const KEY_PREFIX = "MORPH_SECRETS_KEY_V";
/** Versions probed when looking for the newest key; rotation never gets near it. */
const MAX_KEY_VERSION = 32;
/** A 32-byte key in base64 is 44 characters; anything much shorter is not a key. */
const MIN_KEY_MATERIAL_LENGTH = 32;
const AAD_VERSION = "v1";
const HKDF_SALT = "morph/storefront-secrets";
const IV_BYTES = 12;

export type SecretsKeyEnv = Readonly<Record<string, unknown>>;

export class SecretsKeyError extends Error {
  readonly code: typeof SECRETS_KEY_MISSING | typeof SECRETS_KEY_INVALID;
  constructor(
    code: typeof SECRETS_KEY_MISSING | typeof SECRETS_KEY_INVALID,
    message: string,
  ) {
    super(message);
    this.name = "SecretsKeyError";
    this.code = code;
  }
}

export class SecretDecryptError extends Error {
  readonly code = SECRET_DECRYPT_FAILED;
  constructor() {
    super("The stored secret could not be decrypted with its key and scope");
    this.name = "SecretDecryptError";
  }
}

export type SecretScope = {
  storefrontId: string;
  environment: StorefrontSecretEnvironment;
  name: string;
};

export type SealedSecret = {
  ciphertext: string;
  iv: string;
  keyVersion: number;
};

export const secretsKeyEnvName = (version: number) => `${KEY_PREFIX}${version}`;

const keyMaterialOf = (env: SecretsKeyEnv, version: number): string | null => {
  const value = env[secretsKeyEnvName(version)];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
};

/** The newest configured key version; throws when none is configured. */
export function currentSecretsKeyVersion(env: SecretsKeyEnv): number {
  for (let version = MAX_KEY_VERSION; version >= 1; version -= 1) {
    if (keyMaterialOf(env, version) !== null) return version;
  }
  throw new SecretsKeyError(
    SECRETS_KEY_MISSING,
    `The secrets vault key is not configured (${secretsKeyEnvName(1)}). Set it as a Worker secret before storing secrets.`,
  );
}

const encoder = new TextEncoder();

async function aesKey(env: SecretsKeyEnv, version: number): Promise<CryptoKey> {
  const material = keyMaterialOf(env, version);
  if (material === null) {
    throw new SecretsKeyError(
      SECRETS_KEY_MISSING,
      `The secrets vault key version ${version} is not configured (${secretsKeyEnvName(version)}).`,
    );
  }
  if (material.length < MIN_KEY_MATERIAL_LENGTH) {
    throw new SecretsKeyError(
      SECRETS_KEY_INVALID,
      `${secretsKeyEnvName(version)} is too short to be a key; generate one with: openssl rand -base64 32`,
    );
  }
  const base = await crypto.subtle.importKey(
    "raw",
    encoder.encode(material),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode(HKDF_SALT),
      info: encoder.encode(`aes-256-gcm|key-version|${version}`),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** The additional authenticated data that binds a ciphertext to its place. */
export function secretAad(scope: SecretScope & { keyVersion: number }): string {
  const parts = [
    scope.storefrontId,
    scope.environment,
    scope.name,
    String(scope.keyVersion),
  ];
  if (parts.some((part) => part === "" || part.includes("|"))) {
    throw new Error("A secret's scope cannot be empty or contain '|'");
  }
  return [AAD_VERSION, ...parts].join("|");
}

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const fromBase64 = (value: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

export async function encryptSecretValue(
  plaintext: string,
  scope: SecretScope,
  env: SecretsKeyEnv,
): Promise<SealedSecret> {
  const keyVersion = currentSecretsKeyVersion(env);
  const key = await aesKey(env, keyVersion);
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(IV_BYTES)));
  const sealed = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: encoder.encode(secretAad({ ...scope, keyVersion })),
    },
    key,
    encoder.encode(plaintext),
  );
  return {
    ciphertext: toBase64(new Uint8Array(sealed)),
    iv: toBase64(iv),
    keyVersion,
  };
}

export async function decryptSecretValue(
  sealed: SealedSecret,
  scope: SecretScope,
  env: SecretsKeyEnv,
): Promise<string> {
  // A missing key is its own error: "configure the key", not "tampered".
  const key = await aesKey(env, sealed.keyVersion);
  try {
    const iv = fromBase64(sealed.iv);
    if (iv.byteLength !== IV_BYTES) throw new SecretDecryptError();
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: encoder.encode(
          secretAad({ ...scope, keyVersion: sealed.keyVersion }),
        ),
      },
      key,
      fromBase64(sealed.ciphertext),
    );
    return new TextDecoder("utf-8", { fatal: true }).decode(plain);
  } catch {
    throw new SecretDecryptError();
  }
}
