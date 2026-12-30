// @vitest-environment node
/**
 * The vault service end to end on real D1: what is stored, what the list
 * shows and what `readSecretForPlatform` gives Morph's own server code.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import { SecretDecryptError } from "./secret-crypto";
import {
  clearStorefrontSecretValue,
  listStorefrontSecrets,
  readSecretForPlatform,
  readSiteSecretsForDeploy,
  readSiteSecretsForHost,
  readSiteSecretVersions,
  setSiteSecretPreviewReadable,
  siteSecretEnvironment,
  setStorefrontSecretValue,
} from "./storefront-secrets.server";

let harness: Awaited<ReturnType<typeof openMigratedD1>>;
const NOW = "2026-12-17T00:00:00.000Z";
const KEY_ENV = { MORPH_SECRETS_KEY_V1: "integration-vault-key-0123456789abcdef" };
const deps = { env: KEY_ENV, now: () => NOW };
const VALUE = "sk-platform-secret-value-XYZ-9876";

beforeAll(async () => {
  harness = await openMigratedD1("storefront-secrets-service");
}, 240_000);

afterAll(async () => {
  await harness?.dispose();
});

const run = (sql: string, ...args: unknown[]) =>
  harness.d1
    .prepare(sql)
    .bind(...args)
    .run();
const all = async <T>(sql: string, ...args: unknown[]) =>
  (
    await harness.d1
      .prepare(sql)
      .bind(...args)
      .all<T>()
  ).results;

const seedStorefront = async () => {
  const id = randomUUID();
  await run(
    `INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
     VALUES (?1, ?2, 'Store', 'draft', ?3, ?3)`,
    id,
    `channel-${id}`,
    NOW,
  );
  return id;
};

let storefrontId = "";
beforeEach(async () => {
  storefrontId = await seedStorefront();
});

const set = (
  name: string,
  value: string,
  options: { kind?: "site" | "platform"; expected?: number | null; env?: Record<string, string> } = {},
) =>
  setStorefrontSecretValue(
    {
      storefrontId,
      actorId: "admin-1",
      input: {
        name,
        value,
        environment: "publish",
        kind: options.kind ?? "platform",
        expectedValueVersion: options.expected ?? null,
      },
    },
    { ...deps, env: options.env ?? KEY_ENV },
  );

describe("storefront secrets service (real D1)", () => {
  it("stores only ciphertext and gives Morph's server code the plaintext", async () => {
    await set("STRIPE_SECRET_KEY", VALUE);
    const rows = await all<Record<string, unknown>>(
      `SELECT * FROM storefront_secrets WHERE storefront_id = ?1`,
      storefrontId,
    );
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(VALUE);
    expect(rows[0]).toMatchObject({ key_version: 1, last4: "9876", value_version: 1 });
    expect(
      await readSecretForPlatform(storefrontId, "publish", "STRIPE_SECRET_KEY", deps),
    ).toBe(VALUE);

    const listed = await listStorefrontSecrets(storefrontId, "publish");
    expect(JSON.stringify(listed)).not.toContain(VALUE);
    expect(JSON.stringify(listed)).not.toContain(String(rows[0]?.ciphertext));
    expect(listed[0]?.last4).toBe("9876");
  });

  it("gives the platform reader nothing for a site secret, a cleared one or another storefront", async () => {
    await set("SITE_ONLY", VALUE, { kind: "site" });
    expect(await readSecretForPlatform(storefrontId, "publish", "SITE_ONLY", deps)).toBeNull();

    await set("GONE_SOON", VALUE);
    await clearStorefrontSecretValue(
      {
        storefrontId,
        actorId: "admin-1",
        input: { name: "GONE_SOON", environment: "publish", expectedValueVersion: 1 },
      },
      deps,
    );
    expect(await readSecretForPlatform(storefrontId, "publish", "GONE_SOON", deps)).toBeNull();

    expect(
      await readSecretForPlatform(await seedStorefront(), "publish", "SITE_ONLY", deps),
    ).toBeNull();
  });

  it("gives the Theme Worker deployer the declared site secrets only", async () => {
    await set("ANTHROPIC_API_KEY", VALUE, { kind: "site" });
    await set("STRIPE_SECRET_KEY", VALUE, { kind: "platform" });
    const read = await readSiteSecretsForDeploy(
      storefrontId,
      "publish",
      ["ANTHROPIC_API_KEY", "STRIPE_SECRET_KEY", "NEVER_SET"],
      deps,
    );
    // A platform value is never a Theme's; a name with no value is absent,
    // which the deployer refuses as SITE_SECRET_MISSING. Each value comes
    // with the version it was read at.
    expect([...read.entries()]).toEqual([
      ["ANTHROPIC_API_KEY", { value: VALUE, valueVersion: 1 }],
    ]);
    expect(
      (await readSiteSecretsForDeploy(await seedStorefront(), "publish", ["ANTHROPIC_API_KEY"], deps)).size,
    ).toBe(0);
  });

  it("tells which site value is current by version alone: replaced, cleared, platform and undeclared names", async () => {
    await set("ROTATED", VALUE, { kind: "site" });
    await set("ROTATED", `${VALUE}-2`, { kind: "site", expected: 1 });
    await set("CLEARED", VALUE, { kind: "site" });
    await clearStorefrontSecretValue(
      {
        storefrontId,
        actorId: "admin-1",
        input: { name: "CLEARED", environment: "publish", expectedValueVersion: 1 },
      },
      deps,
    );
    await set("PLATFORM_ONE", VALUE, { kind: "platform" });
    await set("NOT_ASKED", VALUE, { kind: "site" });

    const versions = await readSiteSecretVersions(storefrontId, "publish", [
      "ROTATED",
      "CLEARED",
      "PLATFORM_ONE",
      "NEVER_SET",
    ]);

    expect([...versions.entries()]).toEqual([["ROTATED", 2]]);
    // It reads no value and needs no key.
    expect(
      (await readSiteSecretVersions(storefrontId, "publish", [])).size,
    ).toBe(0);
  });

  it("refuses to open a ciphertext copied to another storefront or name", async () => {
    await set("COPIED", VALUE);
    const other = await seedStorefront();
    await run(
      `INSERT INTO storefront_secrets (id, storefront_id, environment, name, kind, ciphertext, iv, key_version, value_version, last4, updated_by, created_at, updated_at)
       SELECT ?1, ?2, environment, name, kind, ciphertext, iv, key_version, value_version, last4, updated_by, created_at, updated_at
       FROM storefront_secrets WHERE storefront_id = ?3 AND name = 'COPIED'`,
      randomUUID(),
      other,
      storefrontId,
    );
    await expect(
      readSecretForPlatform(other, "publish", "COPIED", deps),
    ).rejects.toBeInstanceOf(SecretDecryptError);

    await run(
      `UPDATE storefront_secrets SET name = 'RENAMED' WHERE storefront_id = ?1 AND name = 'COPIED'`,
      other,
    );
    await expect(
      readSecretForPlatform(other, "publish", "RENAMED", deps),
    ).rejects.toBeInstanceOf(SecretDecryptError);
  });

  it("refuses a write without the vault key and stores nothing", async () => {
    await expect(set("NO_KEY", VALUE, { env: {} })).rejects.toMatchObject({
      code: "SECRETS_KEY_MISSING",
    });
    expect(
      await all(`SELECT id FROM storefront_secrets WHERE storefront_id = ?1`, storefrontId),
    ).toEqual([]);
    expect(
      await all(
        `SELECT id FROM storefront_secret_audit_events WHERE storefront_id = ?1`,
        storefrontId,
      ),
    ).toEqual([]);
  });
});

describe("the site's secrets outside its published Worker", () => {
  const save = (name: string, kind: "site" | "platform") =>
    setStorefrontSecretValue(
      {
        storefrontId,
        actorId: "admin-1",
        input: {
          name,
          kind,
          value: VALUE,
          environment: "publish",
          expectedValueVersion: null,
        },
      },
      deps,
    );

  it("are placeholders, and the value only in a preview an admin let read it", async () => {
    await save("API_KEY", "site");
    await save("NODE_OPTIONS", "site");
    const environment = (values: boolean) =>
      siteSecretEnvironment(storefrontId, { values }, deps);
    const placeholder = { API_KEY: "morph-secret-API_KEY-end" };
    expect(await environment(true)).toEqual(placeholder);
    await setSiteSecretPreviewReadable(
      {
        storefrontId,
        actorId: "admin-1",
        input: { name: "API_KEY", readable: true, expectedValueVersion: 1 },
      },
      deps,
    );
    expect(await environment(true)).toEqual({ API_KEY: VALUE });
    // A build's output is stored and published: never a value there.
    expect(await environment(false)).toEqual(placeholder);
  });

  it("are read for one host's request by name", async () => {
    await save("API_KEY", "site");
    await save("OTHER_KEY", "site");
    expect([
      ...(await readSiteSecretsForHost(storefrontId, ["API_KEY"], deps)),
    ]).toEqual([["API_KEY", VALUE]]);
    expect((await readSiteSecretsForHost(storefrontId, [], deps)).size).toBe(0);
  });
});
