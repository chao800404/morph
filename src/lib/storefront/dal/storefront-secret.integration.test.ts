// @vitest-environment node
/**
 * The secrets vault DAL on the real D1 engine (Miniflare) with every
 * migration applied.
 *
 * Each write is one batch: an OCC guard on `value_version`, the row write and
 * its audit event. A refused write leaves the row and the audit trail as
 * they were.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import {
  StorefrontSecretConflictError,
  StorefrontSecretLimitError,
} from "../secrets/secret-errors";
import { storefrontSecretDal as dal } from "./storefront-secret.dal";

let harness: Awaited<ReturnType<typeof openMigratedD1>>;
const NOW = "2026-12-17T00:00:00.000Z";
const LATER = "2026-12-17T01:00:00.000Z";
const ACTOR = "user-admin-1";
const SEALED = { ciphertext: "Q0lQSEVSVEVYVA==", iv: "SVZJVklWSVZJVklW", keyVersion: 1 };
const SEALED_2 = { ciphertext: "T1RIRVJDSVBIRVI=", iv: "T1RIRVJJVk9USEVS", keyVersion: 2 };

beforeAll(async () => {
  harness = await openMigratedD1("storefront-secret");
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

let storefrontId = "";

beforeEach(async () => {
  storefrontId = randomUUID();
  await run(
    `INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
     VALUES (?1, ?2, 'Store', 'draft', ?3, ?3)`,
    storefrontId,
    `channel-${storefrontId}`,
    NOW,
  );
  await run(
    `INSERT OR IGNORE INTO users (id, name, email) VALUES (?1, 'Admin One', 'admin1@morph.invalid')`,
    ACTOR,
  );
});

const add = (name: string, overrides: Partial<Parameters<typeof dal.writeValue>[0]> = {}) =>
  dal.writeValue({
    storefrontId,
    environment: "publish",
    name,
    kind: "site",
    sealed: SEALED,
    last4: "1234",
    expectedValueVersion: null,
    actorId: ACTOR,
    now: NOW,
    maxPerEnvironment: 100,
    ...overrides,
  });

const auditRows = () =>
  all<Record<string, unknown>>(
    `SELECT * FROM storefront_secret_audit_events WHERE storefront_id = ?1 ORDER BY value_version`,
    storefrontId,
  );

describe("storefront secret DAL (real D1)", () => {
  it("lets previews read a site secret until it is cleared, at the version seen", async () => {
    await add("API_KEY");
    await add("MORPH_ONLY", { kind: "morph" as never });
    const set = (name: string, readable: boolean, expectedValueVersion = 1) =>
      dal.setPreviewReadable({
        storefrontId,
        environment: "publish",
        name,
        readable,
        expectedValueVersion,
        actorId: ACTOR,
        now: LATER,
      });
    const readable = async () =>
      (await dal.list(storefrontId, "publish"))
        .filter((secret) => secret.previewReadable)
        .map((secret) => secret.name);
    await set("API_KEY", true);
    expect(await readable()).toEqual(["API_KEY"]);
    const audited = (await auditRows()).length;
    // Twice, against a version nobody saw, and for a secret only Morph reads.
    for (const refused of [
      () => set("API_KEY", true),
      () => set("API_KEY", false, 2),
      () => set("MORPH_ONLY", true),
    ])
      await expect(refused()).rejects.toBeInstanceOf(StorefrontSecretConflictError);
    expect(await auditRows()).toHaveLength(audited);
    await set("API_KEY", false);
    expect(await readable()).toEqual([]);
    expect((await auditRows()).map((row) => row.action)).toEqual(
      expect.arrayContaining(["preview-on", "preview-off"]),
    );
  });

  it("adds a secret and lists name, last4, time and actor only", async () => {
    expect(await add("OPENAI_API_KEY")).toEqual({ valueVersion: 1, action: "set" });
    const list = await dal.list(storefrontId, "publish");
    expect(list).toEqual([
      {
        name: "OPENAI_API_KEY",
        environment: "publish",
        kind: "site",
        last4: "1234",
        valueVersion: 1,
        previewReadable: false,
        updatedAt: NOW,
        updatedBy: { id: ACTOR, name: "Admin One" },
      },
    ]);
    const text = JSON.stringify(list);
    expect(text).not.toContain(SEALED.ciphertext);
    expect(text).not.toContain(SEALED.iv);
  });

  it("replaces with the version it read, and refuses a stale version", async () => {
    await add("A_KEY");
    expect(
      await add("A_KEY", { expectedValueVersion: 1, sealed: SEALED_2, last4: "9999", now: LATER }),
    ).toEqual({ valueVersion: 2, action: "replace" });
    await expect(
      add("A_KEY", { expectedValueVersion: 1, last4: "0000" }),
    ).rejects.toBeInstanceOf(StorefrontSecretConflictError);
    const [row] = await all<Record<string, unknown>>(
      `SELECT ciphertext, iv, key_version, value_version, last4 FROM storefront_secrets WHERE storefront_id = ?1`,
      storefrontId,
    );
    expect(row).toEqual({
      ciphertext: SEALED_2.ciphertext,
      iv: SEALED_2.iv,
      key_version: 2,
      value_version: 2,
      last4: "9999",
    });
    expect((await auditRows()).map((r) => r.action)).toEqual(["set", "replace"]);
  });

  it("refuses adding a name that already has a value", async () => {
    await add("DUP_KEY");
    await expect(add("DUP_KEY")).rejects.toBeInstanceOf(StorefrontSecretConflictError);
    expect(await auditRows()).toHaveLength(1);
  });

  it("lets exactly one of two concurrent adds of the same name win", async () => {
    const results = await Promise.allSettled([add("RACE_KEY"), add("RACE_KEY")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected");
    expect((lost as PromiseRejectedResult).reason).toBeInstanceOf(
      StorefrontSecretConflictError,
    );
    expect(await auditRows()).toHaveLength(1);
  });

  it("clears with the version it read: value gone, row kept, version counts on", async () => {
    await add("CLEAR_ME");
    await expect(
      dal.clearValue({
        storefrontId,
        environment: "publish",
        name: "CLEAR_ME",
        expectedValueVersion: 7,
        actorId: ACTOR,
        now: LATER,
      }),
    ).rejects.toBeInstanceOf(StorefrontSecretConflictError);
    expect(
      await dal.clearValue({
        storefrontId,
        environment: "publish",
        name: "CLEAR_ME",
        expectedValueVersion: 1,
        actorId: ACTOR,
        now: LATER,
      }),
    ).toEqual({ valueVersion: 2 });
    expect(await dal.list(storefrontId, "publish")).toEqual([]);
    expect(await dal.readSealed(storefrontId, "publish", "CLEAR_ME")).toBeNull();
    const [row] = await all<Record<string, unknown>>(
      `SELECT ciphertext, iv, key_version, last4, value_version FROM storefront_secrets WHERE storefront_id = ?1`,
      storefrontId,
    );
    expect(row).toEqual({ ciphertext: null, iv: null, key_version: null, last4: null, value_version: 2 });

    // A stale editor that saw version 1 cannot write over the cleared name;
    // adding it again continues the version count (no ABA).
    await expect(add("CLEAR_ME", { expectedValueVersion: 1 })).rejects.toBeInstanceOf(
      StorefrontSecretConflictError,
    );
    expect(await add("CLEAR_ME")).toEqual({ valueVersion: 3, action: "set" });
    expect((await auditRows()).map((r) => [r.action, r.value_version])).toEqual([
      ["set", 1],
      ["clear", 2],
      ["set", 3],
    ]);
  });

  it("keeps no value, ciphertext, IV or last4 in the audit trail", async () => {
    await add("AUDITED", { last4: "WXYZ" });
    const columns = (
      await all<{ name: string }>(`PRAGMA table_info(storefront_secret_audit_events)`)
    ).map((c) => c.name);
    expect(columns.sort()).toEqual(
      [
        "action",
        "actor_id",
        "created_at",
        "environment",
        "id",
        "name",
        "storefront_id",
        "value_version",
      ].sort(),
    );
    const [event] = await auditRows();
    const text = JSON.stringify(event);
    for (const secretPart of [SEALED.ciphertext, SEALED.iv, "WXYZ"]) {
      expect(text).not.toContain(secretPart);
    }
    expect(event).toMatchObject({
      storefront_id: storefrontId,
      environment: "publish",
      name: "AUDITED",
      action: "set",
      value_version: 1,
      actor_id: ACTOR,
      created_at: NOW,
    });
  });

  it("refuses to add past the per-environment limit", async () => {
    await add("ONE", { maxPerEnvironment: 2 });
    await add("TWO", { maxPerEnvironment: 2 });
    await expect(add("THREE", { maxPerEnvironment: 2 })).rejects.toBeInstanceOf(
      StorefrontSecretLimitError,
    );
    // Replacing an existing one is not an addition.
    await expect(
      add("TWO", { maxPerEnvironment: 2, expectedValueVersion: 1 }),
    ).resolves.toEqual({ valueVersion: 2, action: "replace" });
  });

  it("reads the sealed value of its own storefront only, filtered by kind", async () => {
    await add("PLATFORM_KEY", { kind: "platform" });
    await add("SITE_KEY", { kind: "site" });
    expect(await dal.readSealed(storefrontId, "publish", "PLATFORM_KEY", "platform")).toEqual({
      kind: "platform",
      ...SEALED,
      // The version the value is, read with it (secret-change redeploy).
      valueVersion: 1,
    });
    expect(await dal.readSealed(storefrontId, "publish", "SITE_KEY", "platform")).toBeNull();
    expect(await dal.readSealed(randomUUID(), "publish", "PLATFORM_KEY", "platform")).toBeNull();
  });
});
