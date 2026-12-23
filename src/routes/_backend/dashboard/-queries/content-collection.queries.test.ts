import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/storefront/storefront-collections.serverFn", () => ({
  getCollectionItem: vi.fn(),
  listCollectionItems: vi.fn(),
  listContentCollections: vi.fn(),
}));

import { dashboardSearchSchema } from "@/lib/validations/dashboard-search";
import {
  contentCollectionQueries,
  contentCollectionSidebarTitle,
  normalizeCollectionItemListParams,
} from "./content-collection.queries";

describe("the content collections route's URL state", () => {
  it("keeps `collection`, `q`, the sort and the page in the validated search", () => {
    expect(
      dashboardSearchSchema.parse({
        collection: "cases",
        q: "a",
        sortBy: "name",
        sortOrder: "asc",
        page: 2,
      }),
    ).toEqual({
      collection: "cases",
      q: "a",
      sortBy: "name",
      sortOrder: "asc",
      page: 2,
    });
  });

  it("names no list without a collection", () => {
    expect(normalizeCollectionItemListParams({})).toBeNull();
    expect(normalizeCollectionItemListParams({ q: "a", page: 3 })).toBeNull();
  });

  it("reads the list's parameters from the URL", () => {
    expect(
      normalizeCollectionItemListParams({
        collection: "cases",
        q: "案例",
        sortBy: "name",
        sortOrder: "asc",
        page: 3,
      }),
    ).toEqual({
      collection: "cases",
      trashed: false,
      query: "案例",
      sortBy: "slug",
      sortOrder: "asc",
      page: 3,
      limit: 20,
    });
    expect(normalizeCollectionItemListParams({ collection: "cases" })).toEqual({
      collection: "cases",
      trashed: false,
      query: undefined,
      sortBy: "updatedAt",
      sortOrder: "desc",
      page: 1,
      limit: 20,
    });
  });

  it("reads the trash from the URL, keyed apart from the list", () => {
    expect(
      dashboardSearchSchema.parse({ collection: "cases", trash: true }),
    ).toEqual({ collection: "cases", trash: true });
    const list = normalizeCollectionItemListParams({ collection: "cases" })!;
    const trash = normalizeCollectionItemListParams({
      collection: "cases",
      trash: true,
    })!;
    expect(trash.trashed).toBe(true);
    expect(contentCollectionQueries.list(trash).queryKey).not.toEqual(
      contentCollectionQueries.list(list).queryKey,
    );
  });

  it("keys each collection's list apart, under one root", () => {
    const params = normalizeCollectionItemListParams({ collection: "cases" })!;
    const other = normalizeCollectionItemListParams({ collection: "news" })!;
    const key = contentCollectionQueries.list(params).queryKey;
    expect(key.slice(0, 2)).toEqual(["content-collections", "list"]);
    expect(key).not.toEqual(contentCollectionQueries.list(other).queryKey);
    expect(contentCollectionQueries.overview().queryKey[0]).toBe(
      contentCollectionQueries.all()[0],
    );
  });
});

describe("contentCollectionSidebarTitle", () => {
  it("is the collection's own label", () => {
    expect(
      contentCollectionSidebarTitle({ label: "案例", state: "ready" }),
    ).toBe("案例");
    expect(
      contentCollectionSidebarTitle({ label: "案例", state: "invalid" }),
    ).toBe("案例");
  });

  it("marks a collection the Theme removed", () => {
    expect(
      contentCollectionSidebarTitle({ label: "案例", state: "removed" }),
    ).toBe("案例 (no longer in the Theme)");
  });
});
