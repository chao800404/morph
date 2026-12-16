import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StorefrontCollectionItemDTO } from "@/lib/storefront/dto/storefront-collection.dto";
import type { CollectionAdminEntry } from "@/lib/storefront/service/storefront-collection.service";

const fns = vi.hoisted(() => ({
  createCollectionItem: vi.fn(),
  saveCollectionItem: vi.fn(),
  unpublishCollectionItem: vi.fn(),
  deleteCollectionItem: vi.fn(),
  navigate: vi.fn(),
}));
vi.mock("@/server/storefront/storefront-collections.serverFn", () => ({
  createCollectionItem: fns.createCollectionItem,
  saveCollectionItem: fns.saveCollectionItem,
  unpublishCollectionItem: fns.unpublishCollectionItem,
  deleteCollectionItem: fns.deleteCollectionItem,
  getCollectionItem: vi.fn(),
  listCollectionItems: vi.fn(),
  listContentCollections: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => fns.navigate,
  useSearch: () => ({}),
  Link: ({
    children,
    ...props
  }: {
    children: React.ReactNode;
    "data-testid"?: string;
  }) => <a data-testid={props["data-testid"]}>{children}</a>,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/dialog/route-fullscreen-surface", () => ({
  RouteFullscreenSurface: ({
    children,
    footer,
  }: {
    children: React.ReactNode;
    footer: React.ReactNode;
  }) => (
    <div>
      {children}
      {footer}
    </div>
  ),
}));

import { changedCollectionItemData, CollectionItemForm } from "./item-form";

const entry: CollectionAdminEntry = {
  key: "cases",
  label: "案例",
  state: { kind: "ready" },
  stored: true,
  declaration: {
    key: "cases",
    label: "案例",
    path: "/works/[slug]",
    fields: {
      title: { type: "text", label: "標題" },
      year: { type: "number", label: "年份" },
      rows: { type: "array", fields: { name: { type: "text" } } },
    },
  },
};

const item = (
  overrides: Partial<StorefrontCollectionItemDTO> = {},
): StorefrontCollectionItemDTO => ({
  id: "44444444-4444-4444-8444-444444444444",
  collectionId: "c",
  collectionKey: "cases",
  slug: "a",
  status: "draft",
  version: 3,
  data: { title: "A", year: 2020, rows: [{ name: "x" }] },
  published: null,
  live: null,
  siteState: "draft",
  hasUnpublishedChanges: false,
  createdAt: "2026-12-17T00:00:00.000Z",
  updatedAt: "2026-12-17T00:00:00.000Z",
  ...overrides,
});

function renderForm(
  current: StorefrontCollectionItemDTO | null,
  admin: CollectionAdminEntry = entry,
) {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <CollectionItemForm
        entry={admin}
        item={current}
        storefrontId="s"
        themeId="t"
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const fn of [
    fns.createCollectionItem,
    fns.saveCollectionItem,
    fns.unpublishCollectionItem,
    fns.deleteCollectionItem,
  ]) {
    fn.mockResolvedValue({ success: true, message: "ok" });
  }
});

describe("changedCollectionItemData", () => {
  const loaded = { title: "A", year: 2020, rows: [{ name: "x" }] };

  it("sends nothing for a form left as loaded", () => {
    expect(changedCollectionItemData(entry, loaded, { ...loaded })).toEqual({});
  });

  it("sends only the fields that changed", () => {
    expect(
      changedCollectionItemData(entry, loaded, { ...loaded, title: "B" }),
    ).toEqual({ title: "B" });
  });

  it("sends a cleared field as null, and nothing for one never set", () => {
    expect(
      changedCollectionItemData(entry, loaded, { title: "", year: undefined }),
    ).toEqual({ title: null, year: null });
    expect(changedCollectionItemData(entry, {}, { title: "" })).toEqual({});
  });

  it("never sends a repeated field or a key the Theme does not declare", () => {
    expect(
      changedCollectionItemData(entry, loaded, {
        ...loaded,
        rows: [],
        secret: "x",
      }),
    ).toEqual({});
  });
});

describe("CollectionItemForm", () => {
  it("draws the slug and one control per declared field", () => {
    const { container } = renderForm(null);
    expect(
      [...container.querySelectorAll("[data-collection-field]")].map((node) =>
        node.getAttribute("data-collection-field"),
      ),
    ).toEqual(["title", "year", "rows"]);
    expect(screen.getByLabelText("Slug")).toBeTruthy();
  });

  it("creates a draft with the typed slug and values", async () => {
    renderForm(null);
    fireEvent.change(screen.getByLabelText("Slug"), {
      target: { value: "案例一" },
    });
    fireEvent.change(screen.getByLabelText("標題"), {
      target: { value: "T" },
    });
    fireEvent.click(screen.getByTestId("collection-item-save"));
    await waitFor(() => expect(fns.navigate).toHaveBeenCalled());
    expect(fns.createCollectionItem).toHaveBeenCalledWith({
      data: {
        collection: "cases",
        slug: "案例一",
        data: { title: "T" },
        publish: false,
      },
    });
    // Closes onto this collection's list, not onto the chooser.
    expect(fns.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ search: { collection: "cases" } }),
    );
  });

  it("saves with the draft version it loaded, and publishes on request", async () => {
    renderForm(item());
    fireEvent.change(screen.getByLabelText("標題"), {
      target: { value: "B" },
    });
    fireEvent.click(screen.getByTestId("collection-item-publish"));
    await waitFor(() => expect(fns.saveCollectionItem).toHaveBeenCalled());
    expect(fns.saveCollectionItem).toHaveBeenCalledWith({
      data: {
        id: item().id,
        slug: "a",
        data: { title: "B" },
        publish: true,
        expectedDraftVersion: 3,
        confirmSlugChange: false,
      },
    });
  });

  it("shows both URLs before a published item's slug changes, and writes only once confirmed", async () => {
    fns.saveCollectionItem.mockResolvedValueOnce({
      success: false,
      message: "Confirm",
      error: "COLLECTION_ITEM_SLUG_CHANGE_UNCONFIRMED",
      errors: { oldUrl: ["/works/a"], newUrl: ["/works/b"] },
    });
    renderForm(
      item({
        status: "published",
        siteState: "pending-publish",
        published: { id: "r", version: 3, slug: "a", removed: false },
      }),
    );
    fireEvent.change(screen.getByLabelText("Slug"), {
      target: { value: "b" },
    });
    fireEvent.click(screen.getByTestId("collection-item-save"));
    expect((await screen.findByTestId("collection-slug-old")).textContent).toBe(
      "/works/a",
    );
    expect(screen.getByTestId("collection-slug-new").textContent).toBe(
      "/works/b",
    );
    expect(fns.navigate).not.toHaveBeenCalled();
    expect(fns.saveCollectionItem).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("collection-slug-confirm"));
    await waitFor(() =>
      expect(fns.saveCollectionItem).toHaveBeenCalledTimes(2),
    );
    expect(fns.saveCollectionItem.mock.calls[1]?.[0].data).toMatchObject({
      slug: "b",
      confirmSlugChange: true,
      expectedDraftVersion: 3,
    });
  });

  it("says an item marked as published is not live yet, apart from its versions", () => {
    renderForm(
      item({
        status: "published",
        siteState: "pending-publish",
        published: { id: "r", version: 3, slug: "a", removed: false },
      }),
    );
    expect(screen.getByTestId("collection-item-pending").textContent).toContain(
      "已標記為發布，尚未上線",
    );
    expect(screen.getByTestId("collection-publish-site").textContent).toBe(
      "發布整站",
    );
    expect(screen.getByTestId("collection-item-live-version").textContent).toBe(
      "—",
    );
    expect(
      screen.getByTestId("collection-item-workspace-version").textContent,
    ).toContain("v3");
  });

  it("keeps the form open with what was typed when the draft moved elsewhere", async () => {
    fns.saveCollectionItem.mockResolvedValue({
      success: false,
      message: "Changed elsewhere",
      error: "COLLECTION_ITEM_CONFLICT",
    });
    renderForm(item());
    fireEvent.change(screen.getByLabelText("標題"), {
      target: { value: "typed" },
    });
    fireEvent.click(screen.getByTestId("collection-item-save"));
    await waitFor(() => expect(fns.saveCollectionItem).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        (screen.getByTestId("collection-item-save") as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect((screen.getByLabelText("標題") as HTMLInputElement).value).toBe(
      "typed",
    );
    expect(fns.navigate).not.toHaveBeenCalled();
  });

  it("shows a field's refusal under that field", async () => {
    fns.saveCollectionItem.mockResolvedValue({
      success: false,
      message: "Bad",
      error: "INVALID_FIELD",
      errors: { year: ["Too small"] },
    });
    const { container } = renderForm(item());
    fireEvent.click(screen.getByTestId("collection-item-save"));
    await screen.findByText("Too small");
    expect(
      container.querySelector('[data-collection-field="year"]')?.textContent,
    ).toContain("Too small");
  });

  it("is read-only for a collection that cannot be written", () => {
    renderForm(item(), { ...entry, state: { kind: "removed" } });
    expect(screen.getByTestId("collection-state-notice")).toBeTruthy();
    expect(screen.queryByTestId("collection-item-save")).toBeNull();
    expect(screen.queryByTestId("collection-item-publish")).toBeNull();
    expect(screen.queryByTestId("collection-item-delete")).toBeNull();
    expect((screen.getByLabelText("Slug") as HTMLInputElement).disabled).toBe(
      true,
    );
  });

  it("offers unpublish only for an item marked as published", async () => {
    const view = renderForm(item());
    expect(screen.queryByTestId("collection-item-unpublish")).toBeNull();
    view.unmount();
    renderForm(
      item({
        status: "published",
        siteState: "live",
        published: { id: "r", version: 3, slug: "a", removed: false },
        live: { id: "r", version: 3, slug: "a", removed: false },
      }),
    );
    fireEvent.click(screen.getByTestId("collection-item-unpublish"));
    await waitFor(() =>
      expect(fns.unpublishCollectionItem).toHaveBeenCalledWith({
        data: { id: item().id, expectedDraftVersion: 3 },
      }),
    );
  });
});
