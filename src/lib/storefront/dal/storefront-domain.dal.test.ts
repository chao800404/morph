import Database from "better-sqlite3";
import { getDb } from "@/db";
import * as storefrontSchema from "@/db/storefront.schema";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storefrontDomainDal } from "./storefront-domain.dal";

vi.mock("@/db", () => ({
  getDb: vi.fn(),
}));

let sqlite: Database.Database;

function createTables(db: Database.Database) {
  db.exec(`
    CREATE TABLE storefronts (
      id TEXT PRIMARY KEY,
      domain TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE storefront_domains (
      id TEXT PRIMARY KEY,
      storefront_id TEXT NOT NULL,
      hostname TEXT NOT NULL,
      is_primary INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      cloudflare_domain_id TEXT,
      error_message TEXT,
      route_path TEXT,
      route_state TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
  `);
}

describe("storefrontDomainDal route_state lifecycle", () => {
  beforeEach(() => {
    sqlite = new Database(":memory:");
    createTables(sqlite);
    const db = drizzle(sqlite, { schema: storefrontSchema });
    // Shim `db.batch` on better-sqlite3 drizzle to match D1 batch semantics.
    (db as unknown as { batch: (stmts: Promise<unknown>[]) => Promise<unknown[]> }).batch =
      async (stmts) => Promise.all(stmts);
    vi.mocked(getDb).mockResolvedValue(db as never);

    const now = "2026-12-16T00:00:00.000Z";
    sqlite
      .prepare(
        "INSERT INTO storefronts (id, domain, created_at, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run("sf_1", "shop.example.com", now, now);
    sqlite
      .prepare(
        `INSERT INTO storefront_domains
          (id, storefront_id, hostname, is_primary, status, route_path, route_state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("dom_primary", "sf_1", "shop.example.com", 1, "active", null, null, now, now);
    sqlite
      .prepare(
        `INSERT INTO storefront_domains
          (id, storefront_id, hostname, is_primary, status, route_path, route_state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("dom_member", "sf_1", "member.example.com", 0, "active", "/member", "ok", now, now);
    sqlite
      .prepare(
        `INSERT INTO storefront_domains
          (id, storefront_id, hostname, is_primary, status, route_path, route_state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("dom_blog", "sf_1", "blog.example.com", 0, "active", "/blog", null, now, now);
  });

  afterEach(() => {
    sqlite.close();
    vi.clearAllMocks();
  });

  it("excludes route_state='missing' from listServedRouteMappings and restores when updated back to 'ok'", async () => {
    expect(await storefrontDomainDal.listServedRouteMappings("shop.example.com")).toEqual(
      expect.arrayContaining([
        { hostname: "member.example.com", routePath: "/member" },
        { hostname: "blog.example.com", routePath: "/blog" },
      ]),
    );

    const beforeUpdatedAt = (await storefrontDomainDal.findById("dom_member"))!
      .updatedAt;
    await storefrontDomainDal.updateRouteStates("sf_1", [
      { id: "dom_member", routePath: "/member", routeState: "missing" },
      { id: "dom_blog", routePath: "/blog", routeState: "unverified" },
    ]);

    // Missing is excluded (main host stops 301-ing); unverified stays served.
    expect(await storefrontDomainDal.listServedRouteMappings("shop.example.com")).toEqual([
      { hostname: "blog.example.com", routePath: "/blog" },
    ]);

    const memberRow = await storefrontDomainDal.findByHostname("member.example.com");
    expect(memberRow?.routeState).toBe("missing");
    // route_state writes must never bump updated_at (setRoutePath's OCC token).
    expect(memberRow?.updatedAt).toBe(beforeUpdatedAt);

    // Rolling forward restores route_state='ok', resuming main-host 301s.
    await storefrontDomainDal.updateRouteStates("sf_1", [
      { id: "dom_member", routePath: "/member", routeState: "ok" },
      { id: "dom_blog", routePath: "/blog", routeState: "ok" },
    ]);
    expect(await storefrontDomainDal.listServedRouteMappings("shop.example.com")).toEqual(
      expect.arrayContaining([
        { hostname: "member.example.com", routePath: "/member" },
        { hostname: "blog.example.com", routePath: "/blog" },
      ]),
    );
  });

  it("does not overwrite a row whose route_path changed concurrently, and markMappedRoutesUnverified clears stale missing without bumping updated_at", async () => {
    const before = (await storefrontDomainDal.findById("dom_member"))!;
    // Admin changes route_path while a stale sync is judging "/member".
    expect(
      await storefrontDomainDal.setRoutePath({
        id: "dom_member",
        routePath: "/vip",
        expectedUpdatedAt: before.updatedAt,
      }),
    ).toBe(true);
    const afterAdminEdit = (await storefrontDomainDal.findById("dom_member"))!;

    await storefrontDomainDal.updateRouteStates("sf_1", [
      { id: "dom_member", routePath: "/member", routeState: "missing" },
    ]);
    const afterStaleSync = (await storefrontDomainDal.findById("dom_member"))!;
    expect(afterStaleSync.routePath).toBe("/vip");
    expect(afterStaleSync.routeState).toBe("ok");

    // Mark dom_member missing under its current route_path, then verify fallback.
    await storefrontDomainDal.updateRouteStates("sf_1", [
      { id: "dom_member", routePath: "/vip", routeState: "missing" },
    ]);
    expect((await storefrontDomainDal.findById("dom_member"))?.routeState).toBe(
      "missing",
    );

    await storefrontDomainDal.markMappedRoutesUnverified("sf_1");
    const afterFallback = (await storefrontDomainDal.findById("dom_member"))!;
    expect(afterFallback.routeState).toBe("unverified");
    expect(afterFallback.updatedAt).toBe(afterAdminEdit.updatedAt);
  });

  it("resets route_state to 'ok' when setRoutePath assigns a route and null when cleared", async () => {
    await storefrontDomainDal.updateRouteStates("sf_1", [
      { id: "dom_member", routePath: "/member", routeState: "missing" },
    ]);
    const before = await storefrontDomainDal.findById("dom_member");
    expect(before?.routeState).toBe("missing");

    const reassigned = await storefrontDomainDal.setRoutePath({
      id: "dom_member",
      routePath: "/vip",
      expectedUpdatedAt: before!.updatedAt,
    });
    expect(reassigned).toBe(true);
    const afterAssign = await storefrontDomainDal.findById("dom_member");
    expect(afterAssign?.routePath).toBe("/vip");
    expect(afterAssign?.routeState).toBe("ok");

    const cleared = await storefrontDomainDal.setRoutePath({
      id: "dom_member",
      routePath: null,
      expectedUpdatedAt: afterAssign!.updatedAt,
    });
    expect(cleared).toBe(true);
    const afterClear = await storefrontDomainDal.findById("dom_member");
    expect(afterClear?.routePath).toBeNull();
    expect(afterClear?.routeState).toBeNull();
  });
});
