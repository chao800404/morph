// @vitest-environment node
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import * as storefrontSchema from "@/db/storefront.schema";
import { storefrontDomainDal } from "@/lib/storefront/dal/storefront-domain.dal";

/**
 * Page subdomains through the domain settings' own server functions: a
 * hostname is connected with, moved to, or cleared of a Theme route on the
 * existing create/update/delete path. The real handlers and the real DAL
 * run against SQLite with the table's indexes as the migration creates
 * them; `createServerFn` is a stand-in that runs the validator and the
 * handler and keeps the middleware each function was given. The Cloudflare
 * provider is a spy that must never be reached: the local provider attaches.
 */

const cloudflare = vi.hoisted(() => ({
  attach: vi.fn(),
  detach: vi.fn(),
}));
const published = vi.hoisted(() => ({
  readPublishedPagePaths: vi.fn(),
}));
const middleware = vi.hoisted(() => ({
  admin: { name: "commerce-admin" },
  read: { name: "commerce-read" },
}));

vi.mock("@tanstack/react-start", () => {
  type Validator = (data: unknown) => unknown;
  type Handler = (args: {
    data: unknown;
    context: { user: { id: string } };
  }) => unknown;
  function builder(
    validator: Validator = (data) => data,
    middlewares: unknown[] = [],
  ) {
    return {
      validator: (next: Validator) => builder(next, middlewares),
      middleware: (next: unknown[]) => builder(validator, next),
      handler: (handler: Handler) =>
        Object.assign(
          ({ data }: { data?: unknown } = {}) =>
            handler({ data: validator(data), context: { user: { id: "u1" } } }),
          { middlewares },
        ),
    };
  }
  return { createServerFn: () => builder() };
});
vi.mock("../middleware/auth.middleware", () => ({
  commerceAdminMiddleware: middleware.admin,
  commerceReadMiddleware: middleware.read,
}));
vi.mock("cloudflare:workers", () => ({
  env: { MORPH_ALLOW_LOCAL_DOMAIN_PROVISIONING: "true" },
}));
vi.mock("@/db", () => ({ getDb: vi.fn() }));
vi.mock("@/lib/storefront/cloudflare-domain.server", () => ({
  cloudflareDomainProvider: cloudflare,
}));
vi.mock("@/lib/storefront/service/storefront-published-routes.server", () => ({
  readPublishedPagePaths: published.readPublishedPagePaths,
}));

import {
  createStorefrontDomain,
  deleteStorefrontDomains,
  listStorefrontDomainRouteOptions,
  listStorefrontDomains,
  setPrimaryStorefrontDomain,
  updateStorefrontDomainRoute,
} from "./storefront-domains.serverFn";

let sqlite: Database.Database;

type Row = {
  id: string;
  hostname: string;
  route_path: string | null;
  is_primary: number;
  status: string;
  updated_at: string;
  deleted_at: string | null;
};
const rows = () =>
  sqlite
    .prepare(
      "SELECT id, hostname, route_path, is_primary, status, updated_at, deleted_at FROM storefront_domains ORDER BY rowid",
    )
    .all() as Row[];
const rowOf = (hostname: string) =>
  rows().find((row) => row.hostname === hostname && !row.deleted_at)!;

const SHOP = "11111111-1111-4111-8111-111111111111";
const OLD = "2026-12-01T00:00:00.000Z";
const insertDomain = (row: {
  id: string;
  hostname: string;
  routePath?: string | null;
  primary?: boolean;
  status?: string;
  deletedAt?: string | null;
}) =>
  sqlite
    .prepare(
      `INSERT INTO storefront_domains
        (id, storefront_id, hostname, is_primary, status, route_path, created_at, updated_at, deleted_at)
       VALUES (?, 'storefront-a', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.hostname,
      row.primary ? 1 : 0,
      row.status ?? "active",
      row.routePath ?? null,
      OLD,
      OLD,
      row.deletedAt ?? null,
    );

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE storefronts (
      id text PRIMARY KEY NOT NULL,
      sales_channel_id text NOT NULL,
      name text NOT NULL,
      domain text,
      status text NOT NULL,
      active_theme_id text,
      active_release_id text,
      metadata text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE TABLE storefront_domains (
      id text PRIMARY KEY NOT NULL,
      storefront_id text NOT NULL,
      hostname text NOT NULL,
      is_primary integer DEFAULT false NOT NULL,
      status text DEFAULT 'pending' NOT NULL,
      cloudflare_domain_id text,
      error_message text,
      route_path text,
      route_state text,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      deleted_at text
    );
    CREATE UNIQUE INDEX storefront_domains_active_hostname_unique
      ON storefront_domains (hostname) WHERE deleted_at IS NULL;
    CREATE UNIQUE INDEX storefront_domains_primary_unique
      ON storefront_domains (storefront_id) WHERE deleted_at IS NULL AND is_primary = 1;
    CREATE UNIQUE INDEX storefront_domains_route_path_unique
      ON storefront_domains (storefront_id, route_path)
      WHERE deleted_at IS NULL AND route_path IS NOT NULL;
    INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
    VALUES ('storefront-a', 'channel-a', 'Store A', 'active', 'now', 'now');
  `);
  // D1's `batch`, which this driver lacks: the statements in order.
  const db = Object.assign(drizzle(sqlite, { schema: storefrontSchema }), {
    batch: async (statements: PromiseLike<unknown>[]) => {
      const results: unknown[] = [];
      for (const statement of statements) results.push(await statement);
      return results;
    },
  });
  vi.mocked(getDb).mockResolvedValue(db as never);
  published.readPublishedPagePaths.mockResolvedValue({
    available: true,
    paths: ["/about", "/member", "/member/orders"],
  });
  insertDomain({ id: SHOP, hostname: "shop.example.com", primary: true });
});

afterEach(() => {
  sqlite.close();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("who may change a page subdomain", () => {
  it("every write keeps the admin check the domain settings already use; reads keep the read check", () => {
    const of = (fn: unknown) => (fn as { middlewares: unknown[] }).middlewares;
    for (const write of [
      createStorefrontDomain,
      updateStorefrontDomainRoute,
      setPrimaryStorefrontDomain,
      deleteStorefrontDomains,
    ]) {
      expect(of(write)).toEqual([middleware.admin]);
    }
    for (const read of [listStorefrontDomains, listStorefrontDomainRouteOptions]) {
      expect(of(read)).toEqual([middleware.read]);
    }
  });
});

describe("connecting a hostname to a page", () => {
  it("stores the route on the new domain row, attached through the selected provider and never primary", async () => {
    const result = await createStorefrontDomain({
      data: { hostname: "Member.Example.com", routePath: "/member/" },
    });
    expect(result).toMatchObject({ success: true });
    expect(rowOf("member.example.com")).toMatchObject({
      route_path: "/member",
      is_primary: 0,
      status: "active",
    });
    expect(rowOf("shop.example.com")).toMatchObject({
      is_primary: 1,
      route_path: null,
    });
    expect(cloudflare.attach).not.toHaveBeenCalled();
  });

  it("still connects a hostname with no route, as before", async () => {
    expect(
      await createStorefrontDomain({ data: { hostname: "www.example.com" } }),
    ).toMatchObject({ success: true });
    expect(rowOf("www.example.com")).toMatchObject({ route_path: null });
    expect(published.readPublishedPagePaths).not.toHaveBeenCalled();
  });

  it.each(["/__morph/api", "/_morph/content", "/api/store", "/admin", "/", "member", "/a/../b"])(
    "refuses the route %s before anything is written",
    async (routePath) => {
      const result = await createStorefrontDomain({
        data: { hostname: "member.example.com", routePath },
      });
      expect(result).toMatchObject({ success: false });
      expect(rows()).toHaveLength(1);
    },
  );

  it("refuses a route that is not a page of the published storefront", async () => {
    const result = await createStorefrontDomain({
      data: { hostname: "member.example.com", routePath: "/missing" },
    });
    expect(result).toMatchObject({
      success: false,
      errors: { routePath: [expect.stringContaining("/missing")] },
    });
    expect(rows()).toHaveLength(1);
    expect(published.readPublishedPagePaths).toHaveBeenCalledWith(
      "storefront-a",
    );
  });

  it("refuses while the storefront has no published pages to read", async () => {
    published.readPublishedPagePaths.mockResolvedValue({
      available: false,
      reason: "Publish the storefront before assigning a subdomain to a page",
    });
    const result = await createStorefrontDomain({
      data: { hostname: "member.example.com", routePath: "/member" },
    });
    expect(result).toMatchObject({
      success: false,
      error: "ROUTES_UNAVAILABLE",
      message: "Publish the storefront before assigning a subdomain to a page",
    });
    expect(rows()).toHaveLength(1);
  });

  it("refuses a route another hostname already serves, or one inside it or around it", async () => {
    insertDomain({
      id: "22222222-2222-4222-8222-222222222222",
      hostname: "member.example.com",
      routePath: "/member",
    });
    published.readPublishedPagePaths.mockResolvedValue({
      available: true,
      paths: ["/member", "/member/orders"],
    });
    for (const routePath of ["/member", "/member/orders"]) {
      const result = await createStorefrontDomain({
        data: { hostname: "orders.example.com", routePath },
      });
      expect(result).toMatchObject({
        success: false,
        errors: {
          routePath: [expect.stringContaining("member.example.com")],
        },
      });
    }
    expect(rows()).toHaveLength(2);
  });

  it("refuses a route on the storefront's first domain, which becomes the primary one", async () => {
    sqlite.exec("DELETE FROM storefront_domains");
    const result = await createStorefrontDomain({
      data: { hostname: "member.example.com", routePath: "/member" },
    });
    expect(result).toMatchObject({
      success: false,
      errors: { routePath: [expect.any(String)] },
    });
    expect(rows()).toHaveLength(0);
  });

  it("answers with a field error when another request took the route first (the unique index decides)", async () => {
    // The overlap read saw nothing; the other request's row lands before
    // this one's insert.
    vi.spyOn(storefrontDomainDal, "listRouteMappings").mockImplementationOnce(
      async () => {
        insertDomain({
          id: "22222222-2222-4222-8222-222222222222",
          hostname: "member.example.com",
          routePath: "/member",
        });
        return [];
      },
    );
    const result = await createStorefrontDomain({
      data: { hostname: "other.example.com", routePath: "/member" },
    });
    expect(result).toMatchObject({
      success: false,
      errors: { routePath: [expect.any(String)] },
    });
    expect(rows().map((row) => row.hostname)).toEqual([
      "shop.example.com",
      "member.example.com",
    ]);
  });
});

describe("changing a connected hostname's page", () => {
  const MEMBER = "22222222-2222-4222-8222-222222222222";
  beforeEach(() => {
    insertDomain({ id: MEMBER, hostname: "member.example.com" });
  });
  const update = (
    routePath: string | null,
    overrides: { id?: string; expectedUpdatedAt?: string } = {},
  ) =>
    updateStorefrontDomainRoute({
      data: {
        id: overrides.id ?? MEMBER,
        routePath,
        expectedUpdatedAt: overrides.expectedUpdatedAt ?? OLD,
      },
    });

  it("assigns, moves and clears the route, each against the version it read", async () => {
    expect(await update("/member")).toMatchObject({ success: true });
    const assigned = rowOf("member.example.com");
    expect(assigned.route_path).toBe("/member");
    expect(assigned.updated_at).not.toBe(OLD);

    expect(
      await update("/about", { expectedUpdatedAt: assigned.updated_at }),
    ).toMatchObject({ success: true });
    const moved = rowOf("member.example.com");
    expect(moved.route_path).toBe("/about");

    expect(
      await update(null, { expectedUpdatedAt: moved.updated_at }),
    ).toMatchObject({ success: true });
    expect(rowOf("member.example.com").route_path).toBeNull();
    expect(cloudflare.attach).not.toHaveBeenCalled();
    expect(cloudflare.detach).not.toHaveBeenCalled();
  });

  it("refuses a write made against an older version of the row, and changes nothing", async () => {
    const result = await update("/member", {
      expectedUpdatedAt: "2026-11-30T00:00:00.000Z",
    });
    expect(result).toMatchObject({ success: false, error: "CONFLICT" });
    expect(rowOf("member.example.com")).toMatchObject({
      route_path: null,
      updated_at: OLD,
    });
  });

  it("refuses a route on the primary domain", async () => {
    const result = await update("/member", { id: SHOP });
    expect(result).toMatchObject({ success: false, error: "INVALID_STATE" });
    expect(rowOf("shop.example.com").route_path).toBeNull();
  });

  it("never writes a route onto a row that became primary after it was read", async () => {
    // Read as a secondary domain; made primary before the write lands.
    const original = storefrontDomainDal.findById.bind(storefrontDomainDal);
    vi.spyOn(storefrontDomainDal, "findById").mockImplementationOnce(
      async (id) => {
        const row = await original(id);
        sqlite.exec(
          `UPDATE storefront_domains SET is_primary = 0;
           UPDATE storefront_domains SET is_primary = 1 WHERE id = '${MEMBER}'`,
        );
        return row;
      },
    );
    expect(await update("/member")).toMatchObject({
      success: false,
      error: "CONFLICT",
    });
    expect(rowOf("member.example.com").route_path).toBeNull();
  });

  it("answers NOT_FOUND for a domain that does not exist or was removed", async () => {
    expect(
      await update("/member", { id: "99999999-9999-4999-8999-999999999999" }),
    ).toMatchObject({ success: false, error: "NOT_FOUND" });
    sqlite.exec(
      `UPDATE storefront_domains SET deleted_at = 'now' WHERE id = '${MEMBER}'`,
    );
    expect(await update("/member")).toMatchObject({
      success: false,
      error: "NOT_FOUND",
    });
  });

  it("refuses an invalid route, an unpublished page, and a route another hostname serves", async () => {
    expect(await update("/__morph/api")).toMatchObject({ success: false });
    expect(await update("/missing")).toMatchObject({
      success: false,
      errors: { routePath: [expect.stringContaining("/missing")] },
    });
    insertDomain({
      id: "33333333-3333-4333-8333-333333333333",
      hostname: "orders.example.com",
      routePath: "/member/orders",
    });
    expect(await update("/member")).toMatchObject({
      success: false,
      errors: { routePath: [expect.stringContaining("orders.example.com")] },
    });
    expect(rowOf("member.example.com")).toMatchObject({
      route_path: null,
      updated_at: OLD,
    });
  });

  it("does not count the hostname's own route, a removed hostname's, or a failed one's as taken", async () => {
    insertDomain({
      id: "33333333-3333-4333-8333-333333333333",
      hostname: "gone.example.com",
      routePath: "/member",
      deletedAt: OLD,
    });
    insertDomain({
      id: "44444444-4444-4444-8444-444444444444",
      hostname: "failed.example.com",
      status: "failed",
    });
    expect(await update("/member")).toMatchObject({ success: true });
    const assigned = rowOf("member.example.com");
    // The same route again is no conflict with itself.
    expect(
      await update("/member", { expectedUpdatedAt: assigned.updated_at }),
    ).toMatchObject({ success: true });
  });

  it("clears a route without asking which pages are published", async () => {
    sqlite.exec(
      `UPDATE storefront_domains SET route_path = '/retired' WHERE id = '${MEMBER}'`,
    );
    published.readPublishedPagePaths.mockResolvedValue({
      available: false,
      reason: "no release",
    });
    expect(await update(null)).toMatchObject({ success: true });
    expect(rowOf("member.example.com").route_path).toBeNull();
  });
});

describe("the rest of the domain settings with a page subdomain", () => {
  const MEMBER = "22222222-2222-4222-8222-222222222222";
  beforeEach(() => {
    insertDomain({
      id: MEMBER,
      hostname: "member.example.com",
      routePath: "/member",
    });
  });

  it("lists the route with its domain", async () => {
    const result = await listStorefrontDomains({ data: {} });
    expect(result.success && result.data.domains).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hostname: "member.example.com",
          routePath: "/member",
        }),
        expect.objectContaining({
          hostname: "shop.example.com",
          routePath: null,
        }),
      ]),
    );
  });

  it("does not make a page subdomain the primary domain", async () => {
    const result = await setPrimaryStorefrontDomain({ data: { id: MEMBER } });
    expect(result).toMatchObject({ success: false, error: "INVALID_STATE" });
    expect(rowOf("shop.example.com").is_primary).toBe(1);
    expect(rowOf("member.example.com").is_primary).toBe(0);
  });

  it("removing the hostname frees its route for another", async () => {
    expect(
      await deleteStorefrontDomains({ data: { ids: [MEMBER] } }),
    ).toMatchObject({ success: true });
    expect(rows().find((row) => row.id === MEMBER)?.deleted_at).toEqual(
      expect.any(String),
    );
    expect(
      await createStorefrontDomain({
        data: { hostname: "account.example.com", routePath: "/member" },
      }),
    ).toMatchObject({ success: true });
    expect(rowOf("account.example.com").route_path).toBe("/member");
  });

  it("offers the published pages, marking the ones a hostname already serves", async () => {
    const result = await listStorefrontDomainRouteOptions();
    expect(result).toMatchObject({
      success: true,
      data: {
        available: true,
        routes: [
          { path: "/about", hostname: null },
          { path: "/member", hostname: "member.example.com" },
          { path: "/member/orders", hostname: "member.example.com" },
        ],
      },
    });
  });

  it("says why no page can be offered", async () => {
    published.readPublishedPagePaths.mockResolvedValue({
      available: false,
      reason: "Publish the storefront before assigning a subdomain to a page",
    });
    expect(
      await listStorefrontDomainRouteOptions(),
    ).toMatchObject({
      success: true,
      data: {
        available: false,
        reason: "Publish the storefront before assigning a subdomain to a page",
        routes: [],
      },
    });
  });
});

describe("the page subdomains the published storefront serves", () => {
  it("are the active hostnames with a route: not a pending, failed, removed or unmapped one, nor another store's", async () => {
    insertDomain({
      id: "22222222-2222-4222-8222-222222222222",
      hostname: "member.example.com",
      routePath: "/member",
    });
    insertDomain({
      id: "33333333-3333-4333-8333-333333333333",
      hostname: "soon.example.com",
      routePath: "/soon",
      status: "pending",
    });
    insertDomain({
      id: "44444444-4444-4444-8444-444444444444",
      hostname: "broken.example.com",
      routePath: "/broken",
      status: "failed",
    });
    insertDomain({
      id: "55555555-5555-4555-8555-555555555555",
      hostname: "gone.example.com",
      routePath: "/gone",
      deletedAt: OLD,
    });
    insertDomain({
      id: "66666666-6666-4666-8666-666666666666",
      hostname: "www.example.com",
    });

    expect(
      await storefrontDomainDal.listServedRouteMappings("www.example.com"),
    ).toEqual([{ hostname: "member.example.com", routePath: "/member" }]);
    expect(
      await storefrontDomainDal.listServedRouteMappings("gone.example.com"),
    ).toEqual([]);
    // What the request path reads for the subdomain itself: the same row.
    expect(
      await storefrontDomainDal.findByHostname("member.example.com"),
    ).toMatchObject({ status: "active", routePath: "/member" });
  });
});
