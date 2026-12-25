// @vitest-environment node
/**
 * A new Starter site holds the picture its Documents and components name, on
 * the real D1 and R2 engines (Miniflare) with every migration applied.
 */
import { readFileSync } from "node:fs";

import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import { createDefaultStorefrontHomeDocument } from "../default-storefront-document";

/** The address the Starter's Documents and components name. */
const STARTER_PICTURE_URL = "/static/storefront/theme-preview-default.png";
const PICTURE = new Uint8Array(readFileSync(`public${STARTER_PICTURE_URL}`));
const assets = vi.fn(async (request: Request) =>
  new URL(request.url).pathname === STARTER_PICTURE_URL
    ? new Response(PICTURE, { headers: { "content-type": "image/png" } })
    : new Response(null, { status: 404 }),
);

let harness: Awaited<ReturnType<typeof openMigratedD1>>;
// The source store takes its bucket when it is loaded, so both come after it.
let storefrontDal: (typeof import("./storefront.dal"))["storefrontDal"];
let themeSourceStore: (typeof import("../storage/theme-storage.server"))["themeSourceStore"];

beforeAll(async () => {
  harness = await openMigratedD1("starter-picture", { r2: true });
  ({ storefrontDal } = await import("./storefront.dal"));
  ({ themeSourceStore } = await import("../storage/theme-storage.server"));
}, 240_000);

afterAll(async () => {
  delete (env as { ASSETS?: unknown }).ASSETS;
  await harness?.dispose();
});

async function createSite(channel: string) {
  await storefrontDal.ensureDefault(channel);
  const site = await harness.d1
    .prepare(
      "SELECT id, active_theme_id AS themeId FROM storefronts WHERE sales_channel_id = ?1",
    )
    .bind(channel)
    .first<{ id: string; themeId: string }>();
  return site!;
}

const pictureOf = (site: { id: string; themeId: string }) =>
  themeSourceStore.getBinaryFileByPath(
    site.id,
    site.themeId,
    `public${STARTER_PICTURE_URL}`,
  );

describe("a new Starter site's picture", () => {
  it("is the one its home page names", () => {
    expect(JSON.stringify(createDefaultStorefrontHomeDocument())).toContain(
      STARTER_PICTURE_URL,
    );
  });

  it("is a file of the site, and stays out once the author deletes it", async () => {
    Object.assign(env, { ASSETS: { fetch: assets } });
    const site = await createSite("with-picture");
    const stored = await pictureOf(site);
    expect(stored).toMatchObject({
      mimeType: "image/png",
      sizeBytes: PICTURE.byteLength,
    });
    expect(await themeSourceStore.readBinaryFile(stored!.blobDigest)).toEqual(
      PICTURE,
    );

    await themeSourceStore.deleteFile(
      site.id,
      site.themeId,
      stored!.path,
      stored!.id,
      stored!.version,
      {
        expectedSourceGeneration: (await themeSourceStore.getSourceGeneration(
          site.id,
          site.themeId,
        ))!,
      },
    );
    await storefrontDal.ensureDefault("with-picture");
    expect(await pictureOf(site)).toBeNull();
  });

  it("does not stop a site from being created when it cannot be read", async () => {
    Object.assign(env, {
      ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const site = await createSite("without-picture");
      expect(site.themeId).toBeTruthy();
      expect(await pictureOf(site)).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
