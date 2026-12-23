// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import {
  THEME_BUILD_ABANDONED,
  THEME_BUILD_ABANDONED_AFTER_MS,
} from "../compiler/theme-build-deadline";

/**
 * A build whose Queue consumer was cut by the platform is left "building":
 * nobody marks it, and the redelivered message leaves a build that is not
 * queued alone. The Worker's cron fails such a build once no consumer can
 * still be running it.
 *
 * On a real D1 (Miniflare) with every migration, through the real build DAL
 * and service: the transition is the DAL's own `markBuildFailed`, whose write
 * holds only while the row is still in the state that was read.
 */
const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

let harness: Awaited<ReturnType<typeof openMigratedD1>> | null = null;
let d1: D1Database;

async function run(sql: string, ...values: unknown[]) {
  await d1.prepare(sql).bind(...values).run();
}

async function seedBuild(
  id: string,
  status: string,
  startedMsAgo: number | null,
) {
  await run(
    `INSERT INTO storefront_theme_builds
       (id, storefront_id, theme_id, source_revision_id, status, started_at, created_at, updated_at)
     VALUES (?, 'sf_ab', 'th_ab', 'rev_ab', ?, ?, ?, ?)`,
    id,
    status,
    startedMsAgo === null ? null : at(startedMsAgo),
    at(startedMsAgo ?? 60 * 60_000),
    at(startedMsAgo ?? 60 * 60_000),
  );
}

async function row(id: string) {
  return (await d1
    .prepare(
      `SELECT status, error_message, diagnostics_json, completed_at FROM storefront_theme_builds WHERE id = ?`,
    )
    .bind(id)
    .first()) as {
    status: string;
    error_message: string | null;
    diagnostics_json: string | null;
    completed_at: string | null;
  };
}

beforeAll(async () => {
  harness = await openMigratedD1("theme-build-abandoned");
  d1 = harness.d1;
  const created = at(24 * 60 * 60_000);
  await run(
    `INSERT INTO sales_channels (id, name, created_at, updated_at) VALUES ('sc_ab', 'Online', ?, ?)`,
    created,
    created,
  );
  await run(
    `INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
     VALUES ('sf_ab', 'sc_ab', 'Store', 'published', ?, ?)`,
    created,
    created,
  );
  await run(
    `INSERT INTO storefront_themes (id, storefront_id, name, created_at, updated_at, framework)
     VALUES ('th_ab', 'sf_ab', 'Theme', ?, ?, 'astro')`,
    created,
    created,
  );
  await run(
    `INSERT INTO storefront_theme_revisions (id, storefront_id, theme_id, revision_number, snapshot, created_at, updated_at)
     VALUES ('rev_ab', 'sf_ab', 'th_ab', 1, '{}', ?, ?)`,
    created,
    created,
  );
}, 180_000);

afterAll(async () => {
  await harness?.dispose();
});

async function service(terminate = vi.fn(async () => {})) {
  const { ThemeBuildService } = await import("./theme-build.service");
  const { storefrontThemeBuildDal } = await import(
    "../dal/storefront-theme-build.dal"
  );
  return {
    terminate,
    dal: storefrontThemeBuildDal,
    service: new ThemeBuildService(
      storefrontThemeBuildDal,
      undefined,
      undefined,
      undefined,
      undefined,
      { terminate },
    ),
  };
}

describe("builds a cut consumer left building", () => {
  it("are failed once they started longer ago than any consumer can run, and no others", async () => {
    await seedBuild("b_stale", "building", THEME_BUILD_ABANDONED_AFTER_MS + 1_000);
    await seedBuild("b_fresh", "building", THEME_BUILD_ABANDONED_AFTER_MS - 60_000);
    await seedBuild("b_queued", "queued", null);
    await seedBuild("b_done", "succeeded", 2 * THEME_BUILD_ABANDONED_AFTER_MS);
    await seedBuild("b_cancelled", "cancelled", 2 * THEME_BUILD_ABANDONED_AFTER_MS);

    const { service: builds, terminate, dal } = await service();
    const failed = await builds.failAbandonedBuilds(NOW);
    expect(failed.map((build) => build.id)).toEqual(["b_stale"]);

    const stale = await row("b_stale");
    expect(stale.status).toBe("failed");
    expect(stale.error_message).toMatch(/^THEME_BUILD_ABANDONED: /);
    expect(stale.error_message).toContain("Build again");
    expect(stale.completed_at).not.toBeNull();
    expect(JSON.parse(stale.diagnostics_json!)).toMatchObject({
      stage: "build-abandoned",
      errors: [{ code: THEME_BUILD_ABANDONED }],
    });
    // Its container, if it still runs, is asked to stop.
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledWith("b_stale");

    expect((await row("b_fresh")).status).toBe("building");
    expect((await row("b_queued")).status).toBe("queued");
    expect((await row("b_done")).status).toBe("succeeded");
    expect((await row("b_cancelled")).status).toBe("cancelled");

    // What every reader of a build sees: a terminal, failed build.
    const read = await dal.getBuild("sf_ab", "th_ab", "b_stale");
    expect(read).toMatchObject({ status: "failed" });
    expect(read?.errorMessage).toMatch(/^THEME_BUILD_ABANDONED: /);

    // A second sweep finds nothing left to fail.
    expect(await builds.failAbandonedBuilds(NOW)).toEqual([]);
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it("never fails a build that finished between the sweep reading it and writing", async () => {
    await seedBuild("b_race", "building", THEME_BUILD_ABANDONED_AFTER_MS + 1_000);
    const { service: builds, terminate, dal } = await service();
    // The build's own consumer wins the row just as the sweep is about to
    // write: the sweep's write holds only on a row still "building".
    const markBuildFailed = dal.markBuildFailed.bind(dal);
    const spy = vi
      .spyOn(dal, "markBuildFailed")
      .mockImplementation(async (storefrontId, themeId, buildId, options) => {
        if (buildId === "b_race") {
          await run(
            `UPDATE storefront_theme_builds SET status = 'succeeded', artifact_prefix = 'p', manifest_json = '{}' WHERE id = 'b_race'`,
          );
        }
        return markBuildFailed(storefrontId, themeId, buildId, options);
      });
    try {
      expect(await builds.failAbandonedBuilds(NOW)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect((await row("b_race")).status).toBe("succeeded");
    expect((await row("b_race")).error_message).toBeNull();
    expect(terminate).not.toHaveBeenCalled();
  });

  it("never fails a build that finished after the failure transition read it", async () => {
    await seedBuild("b_cas", "building", THEME_BUILD_ABANDONED_AFTER_MS + 2_000);
    const { service: builds, terminate, dal } = await service();
    // The transition reads the row as "building"; the build's own consumer
    // then finishes it before the write. Only the write's own condition (the
    // row still in the state that was read) can keep the result.
    const getBuild = dal.getBuild.bind(dal);
    const spy = vi
      .spyOn(dal, "getBuild")
      .mockImplementation(async (storefrontId, themeId, buildId) => {
        const read = await getBuild(storefrontId, themeId, buildId);
        if (buildId === "b_cas") {
          await run(
            `UPDATE storefront_theme_builds SET status = 'succeeded', artifact_prefix = 'p', manifest_json = '{}' WHERE id = 'b_cas'`,
          );
        }
        return read;
      });
    try {
      expect(await builds.failAbandonedBuilds(NOW)).toEqual([]);
      expect(spy).toHaveBeenCalledWith("sf_ab", "th_ab", "b_cas");
    } finally {
      spy.mockRestore();
    }
    expect((await row("b_cas")).status).toBe("succeeded");
    expect((await row("b_cas")).error_message).toBeNull();
    expect(terminate).not.toHaveBeenCalled();
  });

  it("goes on to the next build when one cannot be failed", async () => {
    await seedBuild("b_first", "building", THEME_BUILD_ABANDONED_AFTER_MS + 5_000);
    await seedBuild("b_second", "building", THEME_BUILD_ABANDONED_AFTER_MS + 4_000);
    const { service: builds, dal } = await service(
      vi.fn(async () => {
        throw new Error("the container is gone");
      }),
    );
    const markBuildFailed = dal.markBuildFailed.bind(dal);
    const spy = vi
      .spyOn(dal, "markBuildFailed")
      .mockImplementation(async (storefrontId, themeId, buildId, options) => {
        if (buildId === "b_first") throw new Error("D1 answered an error");
        return markBuildFailed(storefrontId, themeId, buildId, options);
      });
    try {
      const failed = await builds.failAbandonedBuilds(NOW);
      expect(failed.map((build) => build.id)).toEqual(["b_second"]);
    } finally {
      spy.mockRestore();
    }
    expect((await row("b_first")).status).toBe("building");
    expect((await row("b_second")).status).toBe("failed");
  });
});
