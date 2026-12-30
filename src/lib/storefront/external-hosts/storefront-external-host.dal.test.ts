// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import {
  EXTERNAL_HOSTS_PER_STATUS,
  storefrontExternalHostDal as dal,
} from "./storefront-external-host.dal";

let harness: Awaited<ReturnType<typeof openMigratedD1>>;
const NOW = "2026-12-30T00:00:00.000Z";
const API = "https://api.example.com";
let storefrontId = "";

beforeAll(async () => {
  harness = await openMigratedD1("storefront-external-hosts");
}, 240_000);
afterAll(async () => {
  await harness?.dispose();
});

const newStorefront = async () => {
  const id = randomUUID();
  await harness.d1
    .prepare(
      `INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
       VALUES (?1, ?2, 'Store', 'draft', ?3, ?3)`,
    )
    .bind(id, `channel-${id}`, NOW)
    .run();
  return id;
};
beforeEach(async () => {
  storefrontId = await newStorefront();
});

const change = (
  status: "approved" | "removed",
  expectedVersion: number | null,
  origin = API,
) =>
  dal.setStatus({
    storefrontId,
    origin,
    status,
    expectedVersion,
    actorId: "admin-1",
    now: NOW,
  });
const asked = (origin = API) =>
  dal.recordAsked({ storefrontId, origin, now: NOW });
const approved = async () => [
  ...(await dal.approvedOrigins(storefrontId)).keys(),
];
const conflict = { code: "EXTERNAL_HOST_VERSION_CONFLICT" };

describe("a site's external hosts", () => {
  it("shows a host the site asked for, which is not allowed by asking", async () => {
    await asked();
    await asked();
    expect(await dal.list(storefrontId)).toEqual([
      { origin: API, status: "asked", secretNames: [], version: 1 },
    ]);
    expect(await approved()).toEqual([]);
  });

  it("allows it, takes it back, and shows it again when asked once more", async () => {
    await asked();
    expect(await change("approved", 1)).toEqual({ version: 2 });
    expect(await approved()).toEqual([API]);
    await asked();
    expect(await approved()).toEqual([API]);
    expect(await change("removed", 2)).toEqual({ version: 3 });
    expect(await approved()).toEqual([]);
    expect(await dal.list(storefrontId)).toEqual([]);
    await asked();
    expect(await dal.list(storefrontId)).toEqual([
      { origin: API, status: "asked", secretNames: [], version: 4 },
    ]);
  });

  it("allows a host the admin typed, whether or not the site asked", async () => {
    expect(await change("approved", null)).toEqual({ version: 1 });
    await expect(change("approved", null)).rejects.toMatchObject(conflict);
    await asked("https://b.example.com");
    await change("approved", null, "https://b.example.com");
    expect(await approved()).toEqual([API, "https://b.example.com"]);
  });

  it("refuses a change made against an older version", async () => {
    await change("approved", null);
    await change("removed", 1);
    await expect(change("removed", 1)).rejects.toMatchObject(conflict);
    await expect(change("approved", 1)).rejects.toMatchObject(conflict);
    await expect(change("removed", null)).rejects.toMatchObject(conflict);
  });

  it("lets one of two changes at once through", async () => {
    await asked();
    const both = await Promise.allSettled([
      change("approved", 1),
      change("approved", 1),
    ]);
    expect(both.map((one) => one.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
  });

  it("belongs to one site", async () => {
    await change("approved", null);
    expect([...(await dal.approvedOrigins(await newStorefront()))]).toEqual([]);
  });

  it("stops recording what a site asks for at the limit", async () => {
    for (let n = 0; n < EXTERNAL_HOSTS_PER_STATUS + 3; n++)
      await asked(`https://h${n}.example.com`);
    expect(await dal.list(storefrontId)).toHaveLength(
      EXTERNAL_HOSTS_PER_STATUS,
    );
  });

  it("stops allowing hosts at the limit", async () => {
    for (let n = 0; n < EXTERNAL_HOSTS_PER_STATUS; n++)
      await change("approved", null, `https://h${n}.example.com`);
    await expect(change("approved", null)).rejects.toMatchObject({
      code: "EXTERNAL_HOST_LIMIT_REACHED",
    });
  });

  it("sends an allowed host its secrets until the host is removed", async () => {
    const attach = (secretNames: string[], expectedVersion: number | null) =>
      dal.setStatus({
        storefrontId,
        origin: API,
        status: "approved",
        secretNames,
        expectedVersion,
        actorId: "admin-1",
        now: NOW,
      });
    const attached = async () =>
      (await dal.approvedOrigins(storefrontId)).get(API);
    // Attaching never allows a host by itself.
    await expect(attach(["API_KEY"], null)).rejects.toMatchObject(conflict);
    await asked();
    await expect(attach(["API_KEY"], 1)).rejects.toMatchObject(conflict);
    await change("approved", 1);
    expect(await attached()).toEqual([]);
    expect(await attach(["API_KEY"], 2)).toEqual({ version: 3 });
    expect(await attached()).toEqual(["API_KEY"]);
    await expect(attach([], 2)).rejects.toMatchObject(conflict);
    await change("removed", 3);
    await change("approved", 4);
    expect(await attached()).toEqual([]);
    const { results } = await harness.d1
      .prepare(
        `SELECT action, secret_names FROM storefront_external_host_audit_events
         WHERE storefront_id = ?1 AND version = 3`,
      )
      .bind(storefrontId)
      .all();
    expect(results).toEqual([{ action: "secrets", secret_names: '["API_KEY"]' }]);
  });

  it("records who allowed and removed a host", async () => {
    await change("approved", null);
    await change("removed", 1);
    const { results } = await harness.d1
      .prepare(
        `SELECT origin, action, version, actor_id FROM storefront_external_host_audit_events
         WHERE storefront_id = ?1 ORDER BY version`,
      )
      .bind(storefrontId)
      .all();
    expect(results).toEqual([
      { origin: API, action: "approve", version: 1, actor_id: "admin-1" },
      { origin: API, action: "remove", version: 2, actor_id: "admin-1" },
    ]);
  });
});
