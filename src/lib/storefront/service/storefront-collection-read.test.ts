// @vitest-environment node
/**
 * The collection reads of `/_morph/content` on the merchant host
 * (`StorefrontProductionService`), read by the real SDK (collections v1
 * design §3, "正式站請求時"): the active release's collections, or the
 * release a render context pins, and never an empty list for a collection
 * the release's source does not declare.
 */
import { describe, expect, it, vi } from "vitest";
import {
  createMorph,
  isMorphError,
} from "../../../../packages/morph-sdk/src/index";
import type { StorefrontCollectionsContent } from "../collections/collection-read";
import type { ContentRuntimePorts } from "./storefront-content-runtime";
import {
  servingHostDeps,
  type ServingHostParts,
} from "@/lib/test-utils/serving-host";
import { StorefrontProductionService } from "./storefront-production.service";
import {
  STOREFRONT_RENDER_CONTEXT_HEADER,
  signStorefrontRenderContext,
} from "./storefront-render-context";

vi.mock("cloudflare:workers", () => ({ env: {} }));

const HOST = "shop.example.com";
const BASE = `https://${HOST}`;
const SECRET = "render-context-secret-for-collection-reads";

/** Two releases: B added an entry and renamed another's title. */
const RELEASES: Record<string, StorefrontCollectionsContent> = {
  rel_a: {
    cases: [
      { slug: "a", data: { title: "A1" } },
      { slug: "案例二", data: { title: "二" } },
    ],
    empty: [],
  },
  rel_b: {
    cases: [
      { slug: "a", data: { title: "A2" } },
      { slug: "案例二", data: { title: "二" } },
      { slug: "c", data: { title: "C" } },
    ],
    empty: [],
  },
};

const contentPorts: ContentRuntimePorts = {
  getPublishedDocument: async () => ({
    sections: [{ id: "hero", enabled: true, props: { heading: "Home" } }],
  }),
};

function resolverDeps(active: () => string): ServingHostParts {
  return {
    domainDal: {
      findByHostname: async () => ({
        id: "dom_1",
        storefrontId: "sf_1",
        hostname: HOST,
        status: "active",
      }),
    },
    storefrontDalRef: {
      findActive: async () => ({ id: "sf_1", status: "published" }),
    },
    releaseDal: {
      getActive: async () => ({
        id: active(),
        themeId: "th_1",
        sourceRevisionId: "rev_1",
        themeBuildId: "bld_1",
        contentPublicationId: `pub_${active()}`,
      }),
    },
    buildDal: {
      getBuildById: async () => ({
        id: "bld_1",
        storefrontId: "sf_1",
        themeId: "th_1",
        status: "succeeded",
        artifactPrefix: "themes/th_1/builds/bld_1",
        manifestJson: { artifactEntry: "preview/index.html", files: [] },
      }),
    },
  } as unknown as ServingHostParts;
}

function site(options: { collections?: boolean } = {}) {
  let active = "rel_a";
  const asked: unknown[] = [];
  const service = new StorefrontProductionService({
    runtime: { kind: "local-direct", handle: vi.fn() } as never,
    resolverDeps: servingHostDeps(resolverDeps(() => active)),
    contentPorts,
    renderContextSecret: SECRET,
    ...(options.collections === false
      ? {}
      : {
          collectionPorts: {
            getReleaseCollections: async (input) => {
              asked.push(input);
              return input.publicationId === `pub_${input.releaseId}`
                ? (RELEASES[input.releaseId] ?? null)
                : null;
            },
          },
        }),
  });
  const raw = async (query: string, headers: Record<string, string> = {}) => {
    const response = await service.handleRequest(
      new Request(`${BASE}/_morph/content${query}`, { headers }),
    );
    return {
      status: response.status,
      text: await response.text(),
      etag: response.headers.get("etag"),
      cache: response.headers.get("cache-control"),
    };
  };
  const morph = (headers: Record<string, string> = {}) =>
    createMorph({
      baseUrl: BASE,
      fetch: (input, init) =>
        service.handleRequest(
          new Request(input, {
            ...init,
            headers: { ...(init.headers as Record<string, string>), ...headers },
          }),
        ),
    });
  return {
    raw,
    morph,
    asked,
    activate(release: string) {
      active = release;
    },
  };
}

const pin = (releaseId: string, publicationId = `pub_${releaseId}`) =>
  signStorefrontRenderContext({
    pin: {
      storefrontId: "sf_1",
      hostname: HOST,
      releaseId,
      contentPublicationId: publicationId,
    },
    secret: SECRET,
    now: Date.now(),
  });

async function codeOf(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    if (isMorphError(error)) return `${error.code}/${error.status}`;
    throw error;
  }
  return "resolved";
}

describe("collection reads on the merchant host", () => {
  it("answers the active release's entries, in their order, to the SDK", async () => {
    const shop = site();
    expect(await shop.morph().collections.list("cases")).toEqual([
      { slug: "a", data: { title: "A1" } },
      { slug: "案例二", data: { title: "二" } },
    ]);
    expect(await shop.morph().collections.get("cases", "案例二")).toEqual({
      slug: "案例二",
      data: { title: "二" },
    });
    expect(await shop.morph().collections.get("cases", "c")).toBeNull();
    expect(await shop.morph().collections.list("empty")).toEqual([]);
    expect(shop.asked[0]).toEqual({
      storefrontId: "sf_1",
      releaseId: "rel_a",
      publicationId: "pub_rel_a",
    });
  });

  it("follows a publish and a rollback with the active release", async () => {
    const shop = site();
    shop.activate("rel_b");
    expect(
      (await shop.morph().collections.list("cases")).map((entry) => entry.slug),
    ).toEqual(["a", "案例二", "c"]);
    shop.activate("rel_a");
    expect(
      (await shop.morph().collections.list("cases")).map((entry) => entry.slug),
    ).toEqual(["a", "案例二"]);
  });

  it("keeps a render's reads on the release its render context pins", async () => {
    const shop = site();
    const pinnedToA = { [STOREFRONT_RENDER_CONTEXT_HEADER]: await pin("rel_a") };
    shop.activate("rel_b");
    expect(
      await shop.morph(pinnedToA).collections.get("cases", "a"),
    ).toEqual({ slug: "a", data: { title: "A1" } });
    expect(await shop.morph(pinnedToA).collections.get("cases", "c")).toBeNull();
    const pinned = await shop.raw("?collection=cases", pinnedToA);
    const fresh = await shop.raw("?collection=cases");
    expect(pinned.cache).toBe("private, no-store");
    expect(pinned.etag).toBe('"rel_a:collection:cases"');
    expect(fresh.etag).toBe('"rel_b:collection:cases"');
    expect(JSON.parse(fresh.text).entries).toHaveLength(3);

    // A context that does not verify is refused, not read as the active one.
    const forged = await shop.raw("?collection=cases", {
      [STOREFRONT_RENDER_CONTEXT_HEADER]: "forged",
    });
    expect(forged.status).toBe(409);
  });

  it("refuses a collection the release does not declare, never an empty list", async () => {
    const shop = site();
    const refused = await shop.raw("?collection=posts");
    expect(refused.status).toBe(404);
    expect(refused.text).toContain("COLLECTION_NOT_DECLARED");
    expect(refused.cache).toBe("no-store");
    expect(await codeOf(() => shop.morph().collections.list("posts"))).toBe(
      "content_not_found/404",
    );
    // A pin naming a publication the release does not hold.
    const mismatched = await shop.raw("?collection=cases", {
      [STOREFRONT_RENDER_CONTEXT_HEADER]: await pin("rel_a", "pub_rel_b"),
    });
    expect(mismatched.status).toBe(404);
    expect(mismatched.text).toContain("COLLECTIONS_NOT_AVAILABLE");
    // A service without the port holds no collection data at all.
    const bare = await site({ collections: false }).raw("?collection=cases");
    expect(bare.status).toBe(404);
    expect(bare.text).toContain("COLLECTIONS_NOT_AVAILABLE");
  });

  it("refuses a read that is not one collection read, and never answers it as a page", async () => {
    const shop = site();
    for (const query of [
      "?collection=cases&path=/",
      "?collection=cases&scope=page",
      "?collection=1bad",
      "?collection=cases&collection=posts",
      "?entry=a",
      "?collection=cases&entry=",
    ]) {
      const answer = await shop.raw(query);
      expect(answer.status, query).toBe(400);
      expect(answer.text, query).not.toContain("Home");
    }
    // A page read is what it was.
    expect(JSON.parse((await shop.raw("?path=/")).text).slots).toEqual({
      hero: { heading: "Home" },
    });
    expect((await shop.raw("?collection=cases&entry=a")).etag).toBe(
      '"rel_a:collection:cases:a"',
    );
  });

  it("asks for a visitor's media by the release's own source, so entry media follows that release's declaration", async () => {
    const asked: unknown[][] = [];
    const service = new StorefrontProductionService({
      runtime: { kind: "local-direct", handle: vi.fn() } as never,
      resolverDeps: servingHostDeps(resolverDeps(() => "rel_a")),
      contentPorts,
      r2Bucket: {
        get: vi.fn(async () => ({
          body: "png",
          httpMetadata: { contentType: "image/png" },
        })),
      } as never,
      mediaPorts: {
        listPublishedAssetKeys: async (...args) => {
          asked.push(args);
          return new Map([
            ["11111111-1111-4111-8111-111111111111", new Set(["assets/a.png"])],
          ]);
        },
      },
    });
    const response = await service.handleRequest(
      new Request(
        `${BASE}/_storefront-media/11111111-1111-4111-8111-111111111111`,
      ),
    );
    expect(response.status).toBe(200);
    expect(asked).toEqual([
      [
        "pub_rel_a",
        { storefrontId: "sf_1", themeId: "th_1", sourceRevisionId: "rev_1" },
      ],
    ]);
  });
});
