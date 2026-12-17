// @vitest-environment node
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import * as schema from "@/db/storefront-site-binding.schema";
import { siteBindingDal } from "./site-binding.dal";
import type { SiteBindingInsert } from "./site-binding-store";

vi.mock("@/db", () => ({ getDb: vi.fn() }));

let sqlite: Database.Database;

// As drizzle/0091_storefront_site_bindings.sql creates it (indexes included).
const DDL = `
CREATE TABLE storefronts (id TEXT PRIMARY KEY);
CREATE TABLE storefront_site_bindings (
  id text PRIMARY KEY NOT NULL,
  storefront_id text NOT NULL,
  environment text NOT NULL,
  binding_name text NOT NULL,
  type text NOT NULL,
  resource_id text NOT NULL,
  resource_name text,
  created_by_morph integer NOT NULL,
  created_by text,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  deleted_at text,
  FOREIGN KEY (storefront_id) REFERENCES storefronts(id) ON UPDATE no action ON DELETE cascade
);
CREATE UNIQUE INDEX storefront_site_bindings_binding_unique ON storefront_site_bindings (storefront_id,environment,binding_name) WHERE "storefront_site_bindings"."deleted_at" IS NULL;
CREATE UNIQUE INDEX storefront_site_bindings_resource_unique ON storefront_site_bindings (type,resource_id) WHERE "storefront_site_bindings"."deleted_at" IS NULL;
CREATE INDEX storefront_site_bindings_storefront_idx ON storefront_site_bindings (storefront_id,environment,deleted_at);
INSERT INTO storefronts (id) VALUES ('sf-1'), ('sf-2');
`;

const record = (overrides: Partial<SiteBindingInsert> = {}): SiteBindingInsert => ({
  id: crypto.randomUUID(),
  storefrontId: "sf-1",
  environment: "publish",
  bindingName: "AUTH_DB",
  type: "d1",
  resourceId: "d1-1",
  resourceName: "morph-site-x-publish-auth-db",
  createdByMorph: true,
  createdBy: null,
  createdAt: "2026-12-17T00:00:00.000Z",
  ...overrides,
});

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  sqlite.exec(DDL);
  vi.mocked(getDb).mockResolvedValue(drizzle(sqlite, { schema }) as never);
});

afterEach(() => sqlite.close());

describe("siteBindingDal", () => {
  it("inserts and lists the storefront's live rows for one environment", async () => {
    expect(await siteBindingDal.insert(record())).toBe("inserted");
    expect(await siteBindingDal.insert(record({ storefrontId: "sf-2", resourceId: "d1-2" }))).toBe("inserted");
    const rows = await siteBindingDal.list("sf-1", "publish");
    expect(rows).toMatchObject([{ bindingName: "AUTH_DB", resourceId: "d1-1", createdByMorph: true, updatedAt: "2026-12-17T00:00:00.000Z" }]);
  });

  it("reports a second mapping of the same binding as binding-taken", async () => {
    await siteBindingDal.insert(record());
    expect(await siteBindingDal.insert(record({ resourceId: "d1-other" }))).toBe("binding-taken");
  });

  it("reports a resource already mapped anywhere as resource-taken (one ratelimit namespace per account)", async () => {
    await siteBindingDal.insert(record({ type: "ratelimit", bindingName: "L", resourceId: "900002", resourceName: null }));
    expect(
      await siteBindingDal.insert(record({ storefrontId: "sf-2", type: "ratelimit", bindingName: "L", resourceId: "900002", resourceName: null })),
    ).toBe("resource-taken");
    expect(await siteBindingDal.listRatelimitNamespaceIds()).toEqual(["900002"]);
  });

  it("soft-deletes a row of its own storefront only, after which the binding can be mapped again", async () => {
    const first = record();
    await siteBindingDal.insert(first);
    expect(await siteBindingDal.remove(first.id, "sf-2", "2026-12-18T00:00:00.000Z")).toBe(false);
    expect(await siteBindingDal.remove(first.id, "sf-1", "2026-12-18T00:00:00.000Z")).toBe(true);
    expect(await siteBindingDal.remove(first.id, "sf-1", "2026-12-18T00:00:00.000Z")).toBe(false);
    expect(await siteBindingDal.list("sf-1", "publish")).toEqual([]);
    expect(await siteBindingDal.insert(record())).toBe("inserted");
  });

  it("rethrows errors that are not one of its unique indexes", async () => {
    await expect(siteBindingDal.insert(record({ storefrontId: "missing" }))).rejects.toThrow();
  });
});
