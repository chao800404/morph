import { describe, expect, it, vi } from "vitest";
import {
  lookupPublishedMedia,
  parsePublishedMediaPath,
  parsePublishedMediaUrl,
  publishedMediaPath,
  type PublishedMediaPorts,
} from "./storefront-media-delivery";
import { resolvePublishedThemeMediaUrl } from "../theme-media";

describe("published media paths", () => {
  it("round-trips an asset id", () => {
    const id = "3f1c9a2e-4b5d-4c6e-8f70-1a2b3c4d5e6f";
    expect(parsePublishedMediaPath(publishedMediaPath(id))).toBe(id);
  });

  it("ignores paths that are not ours", () => {
    expect(parsePublishedMediaPath("/products/shoe")).toBeNull();
    expect(parsePublishedMediaPath("/_storefront-media/")).toBeNull();
  });

  // The id is the whole remainder, so nothing can be smuggled after it.
  it("refuses anything with a further segment or a bad id", () => {
    for (const path of [
      "/_storefront-media/abc/../../etc/passwd",
      "/_storefront-media/..%2F..%2Fsecret",
      "/_storefront-media/not-a-uuid",
      "/_storefront-media/assets/a.png",
    ]) {
      expect(parsePublishedMediaPath(path)).toBeNull();
    }
  });
});

describe("resolvePublishedThemeMediaUrl", () => {
  // The stored URL is the session-gated CMS path, which is a 404 or a 401 for
  // an anonymous visitor on the merchant hostname.
  it("sends a library asset to the storefront's own published path", () => {
    expect(
      resolvePublishedThemeMediaUrl({
        source: "asset",
        mediaType: "image",
        assetId: "3f1c9a2e-4b5d-4c6e-8f70-1a2b3c4d5e6f",
        url: "/assets/abc.png",
      }),
    ).toBe(
      "/_storefront-media/3f1c9a2e-4b5d-4c6e-8f70-1a2b3c4d5e6f?version=assets%2Fabc.png",
    );
  });

  // The size goes in the address: a Theme's image field is an address, and
  // an address with an unknown parameter still names the same picture.
  it("says how large the picture is, where that is known", () => {
    const url = resolvePublishedThemeMediaUrl({
      source: "asset",
      mediaType: "image",
      assetId: "3f1c9a2e-4b5d-4c6e-8f70-1a2b3c4d5e6f",
      url: "/assets/abc.png",
      width: 1600,
      height: 900,
    });
    expect(url).toBe(
      "/_storefront-media/3f1c9a2e-4b5d-4c6e-8f70-1a2b3c4d5e6f?version=assets%2Fabc.png&size=1600x900",
    );
    expect(parsePublishedMediaUrl(url)).toEqual({
      assetId: "3f1c9a2e-4b5d-4c6e-8f70-1a2b3c4d5e6f",
      storageKey: "assets/abc.png",
    });
  });

  it("leaves an external URL alone", () => {
    expect(
      resolvePublishedThemeMediaUrl({
        source: "external",
        mediaType: "image",
        url: "https://cdn.example.com/a.png",
      }),
    ).toBe("https://cdn.example.com/a.png");
  });

  it("drops an unsafe external URL", () => {
    expect(
      resolvePublishedThemeMediaUrl({
        source: "external",
        mediaType: "image",
        url: "javascript:alert(1)",
      }),
    ).toBe("");
  });
});

describe("lookupPublishedMedia", () => {
  const published = "3f1c9a2e-4b5d-4c6e-8f70-1a2b3c4d5e6f";
  const ports = (entries: [string, string][]): PublishedMediaPorts => ({
    listPublishedAssetKeys: vi.fn(
      async () => new Map(entries.map(([id, key]) => [id, new Set([key])])),
    ),
  });

  it("keeps distinct versions of one asset and rejects an unpublished key", async () => {
    const p: PublishedMediaPorts = {
      listPublishedAssetKeys: async () =>
        new Map([[published, new Set(["assets/old.png", "assets/new.png"])]]),
    };
    for (const key of ["assets/old.png", "assets/new.png"]) {
      expect(
        await lookupPublishedMedia({
          assetId: published,
          publicationId: "pub",
          storageKey: key,
          ports: p,
        }),
      ).toMatchObject({ status: "found", storageKey: key });
    }
    for (const key of [undefined, "assets/private.png", "../secret"]) {
      expect(
        await lookupPublishedMedia({
          assetId: published,
          publicationId: "pub",
          storageKey: key,
          ports: p,
        }),
      ).toEqual({ status: "not-published" });
    }
  });

  it("serves the key the release published", async () => {
    expect(
      await lookupPublishedMedia({
        assetId: published,
        publicationId: "pub_1",
        ports: ports([[published, "assets/abc.png"]]),
      }),
    ).toEqual({
      status: "found",
      storageKey: "assets/abc.png",
      contentType: null,
    });
  });

  // The published document holds the key the asset had at publish time.
  // Resolving the live asset instead let an edit in the library change what a
  // published storefront served, with no publish and no way to roll back.
  it("ignores what the asset has become since", async () => {
    const result = await lookupPublishedMedia({
      assetId: published,
      publicationId: "pub_1",
      ports: ports([[published, "assets/original.png"]]),
    });

    expect(result).toMatchObject({ storageKey: "assets/original.png" });
  });

  it("refuses an asset the release did not publish", async () => {
    const p = ports([]);
    expect(
      await lookupPublishedMedia({
        assetId: published,
        publicationId: "pub_1",
        ports: p,
      }),
    ).toEqual({ status: "not-published" });
    // Membership and bytes come from one lookup, so an unpublished id cannot
    // be used to find out whether that asset exists.
    expect(p.listPublishedAssetKeys).toHaveBeenCalledOnce();
  });

  it("refuses everything when the storefront has no publication", async () => {
    const p = ports([[published, "assets/abc.png"]]);
    expect(
      await lookupPublishedMedia({
        assetId: published,
        publicationId: null,
        ports: p,
      }),
    ).toEqual({ status: "not-published" });
    expect(p.listPublishedAssetKeys).not.toHaveBeenCalled();
  });
});

describe("parsePublishedMediaUrl", () => {
  const id = "3f1c9a2e-4b5d-4c6e-8f70-1a2b3c4d5e6f";
  const key = `assets/${id}.png`;

  it("reads the asset and version from a path or a full URL", () => {
    expect(parsePublishedMediaUrl(publishedMediaPath(id, key))).toEqual({
      assetId: id,
      storageKey: key,
    });
    expect(
      parsePublishedMediaUrl(
        `https://shop.example.com${publishedMediaPath(id, key)}`,
      ),
    ).toEqual({ assetId: id, storageKey: key });
    expect(parsePublishedMediaUrl(publishedMediaPath(id))).toEqual({
      assetId: id,
      storageKey: null,
    });
  });

  it("ignores anything the media route would not serve", () => {
    for (const value of [
      "",
      "/assets/x.png",
      "https://cdn.example.com/hero.png",
      "/_storefront-media/not-a-uuid",
      `/_storefront-media/${id}/extra`,
      `javascript:/_storefront-media/${id}`,
    ]) {
      expect(parsePublishedMediaUrl(value)).toBeNull();
    }
  });
});
