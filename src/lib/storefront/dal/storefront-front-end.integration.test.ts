// @vitest-environment node
/**
 * Deleting a site's front end and putting it back, on the real D1 engine with
 * every migration applied.
 */
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { confirmPassword } from "@/server/auth/confirm-password.server";
import type { AuthWithAdmin } from "@/server/auth/helpers";
import { APIError } from "better-auth/api";
import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import {
  FrontEndChangedError,
  storefrontFrontEndDal,
} from "./storefront-front-end.dal";
import { storefrontDal } from "./storefront.dal";
import { storefrontThemeDal } from "./storefront-theme.dal";
import { storefrontThemeFileDal } from "./storefront-theme-file.dal";

let harness: Awaited<ReturnType<typeof openMigratedD1>>;
const CHANNEL = "front-end-channel";
let storefrontId = "";
let first = "";

const run = (sql: string, ...args: unknown[]) =>
  harness.d1
    .prepare(sql)
    .bind(...args)
    .run();
const value = async (sql: string, ...args: unknown[]) =>
  Object.values(
    (await harness.d1
      .prepare(sql)
      .bind(...args)
      .first<Record<string, unknown>>()) ?? {},
  )[0];
const activeTheme = async () =>
  (await value(
    "SELECT active_theme_id FROM storefronts WHERE id = ?1",
    storefrontId,
  )) as string;
const livePages = () =>
  value(
    "SELECT group_concat(handle) FROM (SELECT handle FROM storefront_pages WHERE storefront_id = ?1 AND deleted_at IS NULL ORDER BY handle)",
    storefrontId,
  );
const remove = (themeId: string) =>
  storefrontFrontEndDal.remove({
    storefrontId,
    themeId,
    userId: "admin",
    storeId: "default",
  });

beforeAll(async () => {
  harness = await openMigratedD1("front-end");
  Object.assign(env, { DATABASE: harness.d1 });
  await storefrontDal.ensureDefault(CHANNEL);
  storefrontId = (await value(
    "SELECT id FROM storefronts WHERE sales_channel_id = ?1",
    CHANNEL,
  )) as string;
  first = await activeTheme();
  await run(
    "INSERT INTO stores (id, name, setup_stage, created_at, updated_at) VALUES ('default', 'Shop', 'done', 'x', 'x')",
  );
  for (const [id, handle, deletedAt] of [
    ["page-about", "about", null],
    ["page-old", "old", "2026-01-01T00:00:00.000Z"],
  ])
    await run(
      `INSERT INTO storefront_pages (id, storefront_id, title, handle, status, created_by, created_at, updated_at, deleted_at)
       VALUES (?1, ?2, ?3, ?3, 'draft', 'admin', 'x', 'x', ?4)`,
      id,
      storefrontId,
      handle,
      deletedAt,
    );
  await run(
    "UPDATE storefront_themes SET framework = 'astro', metadata = json_set(metadata, '$.kept', 'yes') WHERE id = ?1",
    first,
  );
  await run(
    "UPDATE storefronts SET active_release_id = 'live' WHERE id = ?1",
    storefrontId,
  );
}, 240_000);
afterAll(async () => {
  await harness?.dispose();
});

describe("the front end of a site", () => {
  it("is deleted whole, with the live site and the shop left alone", async () => {
    const products = await value("SELECT count(*) FROM products");
    const { themeId } = await remove(first);
    expect(await activeTheme()).toBe(themeId);
    expect(
      await harness.d1
        .prepare(
          "SELECT active_release_id, sales_channel_id FROM storefronts WHERE id = ?1",
        )
        .bind(storefrontId)
        .first(),
    ).toEqual({ active_release_id: "live", sales_channel_id: CHANNEL });
    expect(await value("SELECT count(*) FROM products")).toBe(products);
    expect(await livePages()).toBeNull();
    expect(await value("SELECT setup_stage FROM stores")).toBe("site");
    // The editor has nothing at the old address any more.
    expect(
      await storefrontThemeDal.findEditorContext(storefrontId, first),
    ).toBeNull();

    // As new as a first site: no framework yet, and the template's files.
    await storefrontDal.ensureDefault(CHANNEL);
    expect(await activeTheme()).toBe(themeId);
    expect(
      await value(
        "SELECT framework FROM storefront_themes WHERE id = ?1",
        themeId,
      ),
    ).toBeNull();
    expect(
      (await storefrontThemeFileDal.listFiles(storefrontId, themeId)).length,
    ).toBeGreaterThan(5);
    expect(
      await storefrontThemeDal.findEditorContext(storefrontId, themeId),
    ).not.toBeNull();
  });

  it("is not deleted twice by a second click", async () => {
    const now = await activeTheme();
    await expect(remove(first)).rejects.toBeInstanceOf(FrontEndChangedError);
    expect(await activeTheme()).toBe(now);
    expect(await storefrontFrontEndDal.listDeleted(storefrontId)).toEqual([
      { themeId: first, framework: "astro", deletedAt: expect.any(String) },
    ]);
  });

  it("is put back with its own pages, and the other one is kept", async () => {
    const second = await activeTheme();
    await run(
      `INSERT INTO storefront_pages (id, storefront_id, title, handle, status, created_by, created_at, updated_at)
       VALUES ('page-new', ?1, 'about', 'about', 'draft', 'admin', 'x', 'x')`,
      storefrontId,
    );
    await storefrontFrontEndDal.restore({
      storefrontId,
      themeId: second,
      restoreThemeId: first,
      userId: "admin",
    });
    expect(await activeTheme()).toBe(first);
    expect(
      await value(
        "SELECT id FROM storefront_pages WHERE storefront_id = ?1 AND deleted_at IS NULL",
        storefrontId,
      ),
    ).toBe("page-about");
    expect(await livePages()).toBe("about");
    const theme = await harness.d1
      .prepare(
        "SELECT name, status, metadata FROM storefront_themes WHERE id = ?1",
      )
      .bind(first)
      .first<{ name: string; status: string; metadata: string }>();
    expect(theme).toMatchObject({ name: "Default", status: "published" });
    expect(JSON.parse(theme!.metadata)).toMatchObject({ kept: "yes" });
    expect(theme!.metadata).not.toContain("deletedFrontEnd");
    expect(
      (await storefrontFrontEndDal.listDeleted(storefrontId)).map(
        (entry) => entry.themeId,
      ),
    ).toEqual([second]);
  });

  it("is not put back from another site", async () => {
    await expect(
      storefrontFrontEndDal.restore({
        storefrontId,
        themeId: first,
        restoreThemeId: first,
        userId: "admin",
      }),
    ).rejects.toBeInstanceOf(FrontEndChangedError);
  });
});

describe("the password asked for again", () => {
  const auth = {
    api: {
      verifyPassword: async ({ body }: { body: { password: string } }) => {
        if (body.password === "down") throw new Error("database");
        if (body.password !== "right") {
          throw new APIError("BAD_REQUEST", { code: "INVALID_PASSWORD" });
        }
        return { status: true };
      },
    },
  } as unknown as AuthWithAdmin;
  const ask = (password: string, userId: string) =>
    confirmPassword({ auth, headers: new Headers(), userId, password });

  it("locks after five wrong ones, also for the right one and at once", async () => {
    expect(
      await Promise.all(["1", "2", "3", "4", "5", "6"].map((p) => ask(p, "a"))),
    ).toEqual(["wrong", "wrong", "wrong", "wrong", "wrong", "locked"]);
    expect(await ask("right", "a")).toBe("locked");
    // Nobody else is locked out with them.
    expect(await ask("right", "b")).toBe("confirmed");
    // A quarter of an hour later.
    await run("UPDATE rate_limits SET last_request = last_request - 900001");
    expect(await ask("right", "a")).toBe("confirmed");
  });

  it("starts counting again after the right one", async () => {
    for (const password of ["1", "2", "3", "4", "right", "1", "2"])
      await ask(password, "c");
    expect(await ask("right", "c")).toBe("confirmed");
  });

  it("does not take a failure for a wrong password", async () => {
    await expect(ask("down", "d")).rejects.toThrow("database");
  });
});
