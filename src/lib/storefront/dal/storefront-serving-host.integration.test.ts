// @vitest-environment node
/**
 * `findServingHost` on the real D1 engine (Miniflare) with every migration
 * applied: the one read behind each public request.
 *
 * It replaced four reads in a row (domain, storefront, live release, build),
 * which other callers still use. So the expected answer of each case is what
 * those four give for the same rows, and the resolver refuses or serves alike.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import { servingHostDeps } from "@/lib/test-utils/serving-host";
import { resolveStorefrontHost } from "../service/storefront-host-resolver";
import { storefrontDomainDal } from "./storefront-domain.dal";
import { storefrontReleaseDal } from "./storefront-release.dal";
import { storefrontThemeBuildDal } from "./storefront-theme-build.dal";
import { storefrontDal } from "./storefront.dal";

const HOST = "shop.example.com";
const NOW = "2026-12-24T00:00:00.000Z";
let harness: Awaited<ReturnType<typeof openMigratedD1>>;

beforeAll(async () => {
  harness = await openMigratedD1("serving-host");
}, 240_000);

afterAll(async () => {
  await harness?.dispose();
});

const run = (sql: string, ...args: unknown[]) =>
  harness.d1
    .prepare(sql)
    .bind(...args)
    .run();

/** One store with a theme, a revision, a succeeded build and its release. */
async function seedStore(key: string, activeRelease: string | null) {
  await run(
    `INSERT INTO storefronts (id, sales_channel_id, name, domain, status, active_release_id, created_at, updated_at)
     VALUES (?1, ?2, 'Store', ?3, 'published', ?4, ?5, ?5)`,
    `sf_${key}`,
    `sc_${key}`,
    `${key}.example.com`,
    activeRelease,
    NOW,
  );
  await run(
    `INSERT INTO storefront_themes (id, storefront_id, name, status, created_at, updated_at)
     VALUES (?1, ?2, 'Theme', 'published', ?3, ?3)`,
    `th_${key}`,
    `sf_${key}`,
    NOW,
  );
  await run(
    `INSERT INTO storefront_theme_revisions (id, storefront_id, theme_id, revision_number, snapshot, created_at, updated_at)
     VALUES (?1, ?2, ?3, 1, '{}', ?4, ?4)`,
    `rev_${key}`,
    `sf_${key}`,
    `th_${key}`,
    NOW,
  );
  await run(
    `INSERT INTO storefront_theme_builds (id, storefront_id, theme_id, source_revision_id, status, compiler_id,
       artifact_prefix, manifest_json, route_manifest_json, content_dependency, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, 'succeeded', 'tanstack-start-native', ?5, ?6, '{"version":1}', 'none', ?7, ?7)`,
    `bld_${key}`,
    `sf_${key}`,
    `th_${key}`,
    `rev_${key}`,
    `builds/${key}`,
    JSON.stringify({ version: 1, entry: key, files: [] }),
    NOW,
  );
  await run(
    `INSERT INTO storefront_releases (id, storefront_id, theme_id, source_revision_id, theme_build_id, status, metadata, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 'available', '{"staffPaths":["/member"]}', ?6, ?6)`,
    `rel_${key}`,
    `sf_${key}`,
    `th_${key}`,
    `rev_${key}`,
    `bld_${key}`,
    NOW,
  );
}

async function seedDomain(
  id: string,
  storefront: string,
  hostname: string,
  over: {
    status?: string;
    routePath?: string;
    routeState?: string;
    deletedAt?: string;
  } = {},
) {
  await run(
    `INSERT INTO storefront_domains (id, storefront_id, hostname, status, route_path, route_state, created_at, updated_at, deleted_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8)`,
    id,
    storefront,
    hostname,
    over.status ?? "active",
    over.routePath ?? null,
    over.routeState ?? null,
    NOW,
    over.deletedAt ?? null,
  );
}

beforeEach(async () => {
  for (const table of [
    "storefront_domains",
    "storefront_releases",
    "storefront_theme_builds",
    "storefront_theme_revisions",
    "storefront_themes",
    "storefronts",
  ]) {
    await run(`DELETE FROM ${table}`);
  }
  await seedStore("a", "rel_a");
  await seedStore("b", "rel_b");
  await seedDomain("dom_a", "sf_a", HOST);
  await seedDomain("dom_b", "sf_b", "other.example.com");
});

/** The four reads this one replaced. */
const stepByStep = servingHostDeps({
  domainDal: {
    findByHostname: (hostname) => storefrontDomainDal.findByHostname(hostname),
    listServedRouteMappings: (hostname) =>
      storefrontDomainDal.listServedRouteMappings(hostname),
  },
  storefrontDalRef: storefrontDal,
  releaseDal: storefrontReleaseDal,
  buildDal: storefrontThemeBuildDal,
});

const outcome = async (hostname = HOST) => {
  const once = await resolveStorefrontHost(hostname);
  expect(once).toEqual(await resolveStorefrontHost(hostname, stepByStep));
  return once.success ? "served" : once.reason;
};

describe("the one read of a public hostname", () => {
  it("answers each part from its own table, same-named columns apart", async () => {
    expect(await outcome()).toBe("served");
    expect(await storefrontDomainDal.findServingHost(HOST)).toMatchObject({
      domain: {
        id: "dom_a",
        storefrontId: "sf_a",
        hostname: HOST,
        status: "active",
      },
      storefront: {
        id: "sf_a",
        status: "published",
        domain: "a.example.com",
      },
      release: {
        id: "rel_a",
        themeId: "th_a",
        themeBuildId: "bld_a",
        sourceRevisionId: "rev_a",
        metadata: { staffPaths: ["/member"] },
      },
      build: {
        id: "bld_a",
        storefrontId: "sf_a",
        status: "succeeded",
        artifactPrefix: "builds/a",
        compilerId: "tanstack-start-native",
        manifestJson: { version: 1, entry: "a", files: [] },
      },
      routeMappings: [],
    });
  });

  it.each<[string, string, string]>([
    [
      "a deleted domain",
      `UPDATE storefront_domains SET deleted_at = '${NOW}' WHERE id = 'dom_a'`,
      "DOMAIN_NOT_FOUND",
    ],
    [
      "a domain not active yet",
      `UPDATE storefront_domains SET status = 'pending' WHERE id = 'dom_a'`,
      "DOMAIN_NOT_ACTIVE",
    ],
    [
      "a deleted storefront",
      `UPDATE storefronts SET deleted_at = '${NOW}' WHERE id = 'sf_a'`,
      "STOREFRONT_NOT_FOUND",
    ],
    [
      "a storefront not published",
      `UPDATE storefronts SET status = 'draft' WHERE id = 'sf_a'`,
      "STOREFRONT_NOT_PUBLISHED",
    ],
    [
      "no live release",
      `UPDATE storefronts SET active_release_id = NULL WHERE id = 'sf_a'`,
      "NO_ACTIVE_RELEASE",
    ],
    [
      "a live release of another storefront",
      `UPDATE storefronts SET active_release_id = 'rel_b' WHERE id = 'sf_a'`,
      "NO_ACTIVE_RELEASE",
    ],
    [
      "a live release no longer available",
      `UPDATE storefront_releases SET status = 'archived' WHERE id = 'rel_a'`,
      "NO_ACTIVE_RELEASE",
    ],
    [
      "a deleted live release",
      `UPDATE storefront_releases SET deleted_at = '${NOW}' WHERE id = 'rel_a'`,
      "NO_ACTIVE_RELEASE",
    ],
    [
      "a deleted build",
      `UPDATE storefront_theme_builds SET deleted_at = '${NOW}' WHERE id = 'bld_a'`,
      "RELEASE_BUILD_UNAVAILABLE",
    ],
    [
      "a build that did not succeed",
      `UPDATE storefront_theme_builds SET status = 'failed' WHERE id = 'bld_a'`,
      "RELEASE_BUILD_UNAVAILABLE",
    ],
    [
      "a build of another storefront",
      `UPDATE storefront_releases SET theme_build_id = 'bld_b' WHERE id = 'rel_a'`,
      "RELEASE_BUILD_UNAVAILABLE",
    ],
  ])("refuses %s like the reads in a row did", async (_, change, code) => {
    await run(change);
    expect(await outcome()).toBe(code);
    // Another store is not touched by it.
    expect(await outcome("other.example.com")).toBe("served");
  });

  it("answers nothing for a hostname nobody has", async () => {
    expect(
      await storefrontDomainDal.findServingHost("nobody.example.com"),
    ).toBe(null);
  });

  it("brings the page subdomains in service of that storefront alone", async () => {
    await seedDomain("dom_m", "sf_a", "member.example.com", {
      routePath: "/member",
      routeState: "active",
    });
    await seedDomain("dom_n", "sf_a", "news.example.com", {
      routePath: "/news",
    });
    await seedDomain("dom_gone", "sf_a", "gone.example.com", {
      routePath: "/gone",
      routeState: "missing",
    });
    await seedDomain("dom_wait", "sf_a", "wait.example.com", {
      routePath: "/wait",
      status: "pending",
    });
    await seedDomain("dom_del", "sf_a", "del.example.com", {
      routePath: "/del",
      deletedAt: NOW,
    });
    await seedDomain("dom_other", "sf_b", "member.other.example.com", {
      routePath: "/member",
    });

    // From the main host and from a page subdomain alike.
    for (const hostname of [HOST, "member.example.com"]) {
      const found = await storefrontDomainDal.findServingHost(hostname);
      expect(
        [...found!.routeMappings].sort((x, y) =>
          x.hostname.localeCompare(y.hostname),
        ),
      ).toEqual([
        { hostname: "member.example.com", routePath: "/member" },
        { hostname: "news.example.com", routePath: "/news" },
      ]);
      expect(await outcome(hostname)).toBe("served");
    }
  });
});
