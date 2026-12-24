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

/** A mounted form whose item can be loaded again, as a refetch does. */
function mountForm(current: StorefrontCollectionItemDTO) {
  const client = new QueryClient();
  const ui = (next: StorefrontCollectionItemDTO) => (
    <QueryClientProvider client={client}>
      <CollectionItemForm
        entry={entry}
        item={next}
        storefrontId="s"
        themeId="t"
      />
    </QueryClientProvider>
  );
  const view = render(ui(current));
  return {
    ...view,
    reload: (next: StorefrontCollectionItemDTO) => view.rerender(ui(next)),
  };
}

const field = (label: string) =>
  screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string, value: string) =>
  fireEvent.change(field(label), { target: { value } });
const saveCalls = () =>
  fns.saveCollectionItem.mock.calls.map((call) => call[0].data);
/** v4 of the item, as another writer left it. */
const theirs = (overrides: Partial<StorefrontCollectionItemDTO> = {}) =>
  item({
    version: 4,
    data: { title: "A", year: 2021, rows: [{ name: "x" }] },
    ...overrides,
  });

/**
 * The form is one author's view of one draft version. Another writer moving
 * the draft must never be answered by sending that newer version together
 * with the values this form loaded before it: that reverts the other
 * writer's fields with no conflict raised.
 */
describe("CollectionItemForm against a draft another writer moved", () => {
  it("does not save a form loaded at v3 onto v4; kept changes go on top of v4 and the other writer's field survives", async () => {
    const view = mountForm(item());
    type("標題", "mine");
    // The query refetched: B saved v4 with another year.
    view.reload(theirs());

    fireEvent.click(screen.getByTestId("collection-item-save"));
    expect(saveCalls()).toEqual([]);
    expect(screen.getByTestId("collection-item-stale")).toBeTruthy();

    fireEvent.click(screen.getByTestId("collection-item-stale-keep"));
    expect(screen.queryByTestId("collection-item-stale")).toBeNull();
    // What will be saved is what is shown: mine where I typed, theirs elsewhere.
    expect(field("標題").value).toBe("mine");
    expect(field("年份").value).toBe("2021");

    fireEvent.click(screen.getByTestId("collection-item-save"));
    await waitFor(() => expect(fns.saveCollectionItem).toHaveBeenCalled());
    expect(saveCalls()).toEqual([
      {
        id: item().id,
        slug: "a",
        data: { title: "mine" },
        publish: false,
        expectedDraftVersion: 4,
        confirmSlugChange: false,
      },
    ]);
  });

  it("does not resend after a conflict once the latest is loaded; the second save keeps the other writer's field", async () => {
    fns.saveCollectionItem.mockResolvedValueOnce({
      success: false,
      message: "Changed elsewhere",
      error: "COLLECTION_ITEM_CONFLICT",
    });
    const view = mountForm(item());
    type("標題", "mine");
    fireEvent.click(screen.getByTestId("collection-item-save"));
    await waitFor(() =>
      expect(
        (screen.getByTestId("collection-item-save") as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    // The refused save named the version the form loaded.
    expect(saveCalls()).toMatchObject([
      { data: { title: "mine" }, expectedDraftVersion: 3 },
    ]);
    // The conflict reloaded the item.
    view.reload(theirs());

    fireEvent.click(screen.getByTestId("collection-item-save"));
    expect(saveCalls()).toHaveLength(1);

    fireEvent.click(screen.getByTestId("collection-item-stale-keep"));
    fireEvent.click(screen.getByTestId("collection-item-save"));
    await waitFor(() => expect(saveCalls()).toHaveLength(2));
    expect(saveCalls()[1]).toEqual({
      id: item().id,
      slug: "a",
      data: { title: "mine" },
      publish: false,
      expectedDraftVersion: 4,
      confirmSlugChange: false,
    });
  });

  it("does not send the slug it loaded over another writer's rename", async () => {
    const view = mountForm(item());
    type("標題", "mine");
    view.reload(theirs({ slug: "b", data: item().data }));

    fireEvent.click(screen.getByTestId("collection-item-save"));
    expect(saveCalls()).toEqual([]);

    fireEvent.click(screen.getByTestId("collection-item-stale-keep"));
    expect(field("Slug").value).toBe("b");
    fireEvent.click(screen.getByTestId("collection-item-save"));
    await waitFor(() => expect(fns.saveCollectionItem).toHaveBeenCalled());
    expect(saveCalls()).toMatchObject([
      { slug: "b", data: { title: "mine" }, expectedDraftVersion: 4 },
    ]);
  });

  it("keeps a slug the author changed, on top of the other writer's fields", async () => {
    const view = mountForm(item());
    type("Slug", "mine");
    view.reload(theirs());

    fireEvent.click(screen.getByTestId("collection-item-save"));
    expect(saveCalls()).toEqual([]);

    fireEvent.click(screen.getByTestId("collection-item-stale-keep"));
    expect(field("Slug").value).toBe("mine");
    expect(field("年份").value).toBe("2021");
    fireEvent.click(screen.getByTestId("collection-item-save"));
    await waitFor(() => expect(fns.saveCollectionItem).toHaveBeenCalled());
    expect(saveCalls()).toMatchObject([
      { slug: "mine", data: {}, expectedDraftVersion: 4 },
    ]);
  });

  it("names a field both changed, and the author's value is the one kept", async () => {
    const view = mountForm(item());
    type("標題", "mine");
    view.reload(
      theirs({ data: { title: "theirs", year: 2020, rows: [{ name: "x" }] } }),
    );
    expect(
      screen.getByTestId("collection-item-stale-overlap").textContent,
    ).toContain("標題");
    fireEvent.click(screen.getByTestId("collection-item-stale-keep"));
    expect(field("標題").value).toBe("mine");
    fireEvent.click(screen.getByTestId("collection-item-save"));
    await waitFor(() => expect(fns.saveCollectionItem).toHaveBeenCalled());
    expect(saveCalls()).toMatchObject([
      { data: { title: "mine" }, expectedDraftVersion: 4 },
    ]);
  });

  it("drops the author's changes for the latest only when asked to", () => {
    const view = mountForm(item());
    type("標題", "mine");
    view.reload(theirs({ slug: "b" }));
    fireEvent.click(screen.getByTestId("collection-item-stale-reload"));
    expect(screen.queryByTestId("collection-item-stale")).toBeNull();
    expect(field("標題").value).toBe("A");
    expect(field("年份").value).toBe("2021");
    expect(field("Slug").value).toBe("b");
  });

  it("follows the latest draft while nothing was typed, and saves on that version", async () => {
    const view = mountForm(item());
    view.reload(theirs({ slug: "b" }));
    expect(screen.queryByTestId("collection-item-stale")).toBeNull();
    expect(field("年份").value).toBe("2021");
    expect(field("Slug").value).toBe("b");
    fireEvent.click(screen.getByTestId("collection-item-save"));
    await waitFor(() => expect(fns.saveCollectionItem).toHaveBeenCalled());
    expect(saveCalls()).toMatchObject([
      { slug: "b", data: {}, expectedDraftVersion: 4 },
    ]);
  });

  it("does not delete or unpublish a draft the author has not seen", () => {
    const published = {
      status: "published" as const,
      published: { id: "r", version: 3, slug: "a", removed: false },
    };
    const view = mountForm(item(published));
    type("標題", "mine");
    view.reload(theirs(published));
    for (const id of ["collection-item-delete", "collection-item-unpublish"]) {
      expect((screen.getByTestId(id) as HTMLButtonElement).disabled).toBe(true);
    }
  });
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
      changedCollectionItemData(entry, loaded, {
        ...loaded,
        title: "",
        year: undefined,
      }),
    ).toEqual({ title: null, year: null });
    expect(changedCollectionItemData(entry, {}, { title: "" })).toEqual({});
  });

  it("sends a repeated field whole, and never a key the Theme does not declare", () => {
    expect(
      changedCollectionItemData(entry, loaded, {
        ...loaded,
        rows: [],
        secret: "x",
      }),
    ).toEqual({ rows: [] });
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
      "Marked to publish, not live yet",
    );
    expect(screen.getByTestId("collection-publish-site").textContent).toBe(
      "Publish site",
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

  it("does not save while a number field holds text that is no number, and says so under it", async () => {
    renderForm(item());
    const year = field("年份");
    expect(year.inputMode).toBe("decimal");
    type("年份", "二〇二六");
    fireEvent.blur(year);
    // The typed text stays, with the reason under the field.
    expect(year.value).toBe("二〇二六");
    expect(
      document.querySelector('[data-content-field-error="year"]')?.textContent,
    ).toBe("Enter a number");
    const save = screen.getByTestId(
      "collection-item-save",
    ) as HTMLButtonElement;
    const publish = screen.getByTestId(
      "collection-item-publish",
    ) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(publish.disabled).toBe(true);
    fireEvent.click(save);
    fireEvent.click(publish);
    expect(fns.saveCollectionItem).not.toHaveBeenCalled();

    type("年份", "2026");
    expect(
      document.querySelector('[data-content-field-error="year"]'),
    ).toBeNull();
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() =>
      expect(saveCalls()).toEqual([
        expect.objectContaining({ data: { year: 2026 } }),
      ]),
    );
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

  it("deletes only after the author confirmed, with the draft version it loaded", async () => {
    renderForm(item());
    fireEvent.click(screen.getByTestId("collection-item-delete"));
    expect(fns.deleteCollectionItem).not.toHaveBeenCalled();
    const dialog = await screen.findByTestId("collection-item-delete-dialog");
    // What it does is said before it is done: to the trash, slug freed.
    expect(dialog.textContent).toContain("moves to the trash");
    expect(dialog.textContent).toContain('The slug "a" is freed at once');
    fireEvent.click(screen.getByTestId("collection-item-delete-confirm"));
    await waitFor(() =>
      expect(fns.deleteCollectionItem).toHaveBeenCalledWith({
        data: { id: item().id, expectedDraftVersion: 3 },
      }),
    );
  });

  it("shows an item in the trash read-only, and closes back to the trash", () => {
    renderForm(item({ status: "archived" }));
    expect(screen.getByText("This item is in the trash")).toBeTruthy();
    expect(screen.queryByTestId("collection-item-save")).toBeNull();
    expect(screen.queryByTestId("collection-item-delete")).toBeNull();
    fireEvent.click(screen.getByText("Close"));
    expect(fns.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ search: { collection: "cases", trash: true } }),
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
