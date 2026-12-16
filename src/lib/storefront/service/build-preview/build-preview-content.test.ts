import { describe, expect, it, vi } from "vitest";
import type { VerifiedBuildPreviewCapability } from "./build-preview-capability";
import { serveBuildPreviewContent } from "./build-preview-content";

const capability: VerifiedBuildPreviewCapability = {
  id: "cap-1",
  storefrontId: "store-a",
  themeId: "theme-a",
  buildId: "build-ok",
  releaseId: null,
  userId: "admin-1",
  expiresAt: "2026-10-07T01:00:00.000Z",
  contentPublicationId: "pub-of-build",
};

function ports() {
  return {
    getPublishedDocument: vi.fn(async () => ({
      sections: [
        { id: "starter-hero", enabled: true, props: { heading: "Frozen" } },
      ],
    })),
  };
}

const serve = (url: string, contentPorts = ports(), method = "GET") =>
  serveBuildPreviewContent({
    request: new Request(url, { method }),
    capability,
    ports: contentPorts as never,
  });

describe("Build Preview content", () => {
  it("answers from the build's own content snapshot", async () => {
    const contentPorts = ports();
    const response = await serve(
      "http://bp.preview.test/_morph/content?path=/",
      contentPorts,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      slots: { "starter-hero": { heading: "Frozen" } },
      hiddenSlots: [],
    });
    expect(contentPorts.getPublishedDocument).toHaveBeenCalledWith({
      publicationId: "pub-of-build",
      templateType: "index",
    });
  });

  it("is private to the capability and never stored", async () => {
    const response = await serve(
      "http://bp.preview.test/_morph/content?path=/",
    );
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("refuses a path that could not be a route", async () => {
    const response = await serve(
      "http://bp.preview.test/_morph/content?path=notapath",
    );
    expect(response.status).toBe(400);
  });

  it("refuses a write", async () => {
    const response = await serve(
      "http://bp.preview.test/_morph/content?path=/",
      ports(),
      "POST",
    );
    expect(response.status).toBe(405);
  });
});

describe("Build Preview collection reads", () => {
  const collections = {
    cases: [{ slug: "a", data: { title: "Sealed" } }],
    empty: [],
  };
  const read = (
    query: string,
    getBuildCollections:
      | ReturnType<typeof vi.fn>
      | undefined = vi.fn(async () => collections),
    contentPorts = ports(),
  ) =>
    serveBuildPreviewContent({
      request: new Request(`http://bp.preview.test/_morph/content?${query}`),
      capability,
      ports: contentPorts as never,
      ...(getBuildCollections
        ? { collectionPorts: { getBuildCollections } as never }
        : {}),
    });

  it("answers a list and one entry from the publication the preview shows, by the build's own source", async () => {
    const getBuildCollections = vi.fn(async () => collections);
    const list = await read("collection=cases", getBuildCollections);
    expect(list.status).toBe(200);
    expect(list.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await list.json()).toEqual({
      collection: "cases",
      entries: collections.cases,
    });
    expect(getBuildCollections).toHaveBeenCalledWith({
      storefrontId: "store-a",
      themeId: "theme-a",
      buildId: "build-ok",
      publicationId: "pub-of-build",
    });
    expect(await (await read("collection=cases&entry=a")).json()).toEqual({
      collection: "cases",
      entry: collections.cases[0],
    });
    expect(await (await read("collection=cases&entry=none")).json()).toEqual({
      collection: "cases",
      entry: null,
    });
    expect(await (await read("collection=empty")).json()).toEqual({
      collection: "empty",
      entries: [],
    });
  });

  it("never answers a collection read as a page read", async () => {
    const contentPorts = ports();
    for (const getBuildCollections of [
      undefined,
      vi.fn(async () => null),
      vi.fn(async () => collections),
    ]) {
      const response = await read(
        "collection=products",
        getBuildCollections,
        contentPorts,
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        refused: expect.stringMatching(
          /^(COLLECTIONS_NOT_AVAILABLE|COLLECTION_NOT_DECLARED)/,
        ),
      });
    }
    expect(contentPorts.getPublishedDocument).not.toHaveBeenCalled();
  });

  it("refuses a collection read that is not one read", async () => {
    for (const query of [
      "collection=cases&path=%2F",
      "collection=cases&collection=empty",
      "entry=a",
    ]) {
      expect((await read(query)).status, query).toBe(400);
    }
  });
});
