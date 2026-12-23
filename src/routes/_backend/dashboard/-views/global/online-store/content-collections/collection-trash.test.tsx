import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  COLLECTION_ITEM_CONFLICT,
  COLLECTION_ITEM_RESTORE_SLUG_TAKEN,
} from "@/lib/storefront/collections/collection-write-errors";

const fns = vi.hoisted(() => ({
  restoreCollectionItem: vi.fn(),
  purgeCollectionItem: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock("@/server/storefront/storefront-collections.serverFn", () => ({
  restoreCollectionItem: fns.restoreCollectionItem,
  purgeCollectionItem: fns.purgeCollectionItem,
  getCollectionItem: vi.fn(),
  listCollectionItems: vi.fn(),
  listContentCollections: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: { success: fns.toastSuccess, error: fns.toastError },
}));

import { contentCollectionQueries } from "@queries/content-collection.queries";
import { useCollectionTrash } from "./collection-trash";

const ITEM = {
  id: "44444444-4444-4444-8444-444444444444",
  slug: "a",
  version: 3,
  live: null,
};

function Harness({ item = ITEM }: { item?: typeof ITEM }) {
  const trash = useCollectionTrash("案例");
  return (
    <div>
      <button type="button" onClick={() => trash.restore(item)}>
        restore
      </button>
      <button type="button" onClick={() => trash.purge(item)}>
        purge
      </button>
      {trash.dialogs}
    </div>
  );
}

function mount(item?: typeof ITEM) {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  render(
    <QueryClientProvider client={client}>
      <Harness item={item} />
    </QueryClientProvider>,
  );
  return { invalidate };
}

beforeEach(() => {
  vi.clearAllMocks();
  fns.restoreCollectionItem.mockResolvedValue({ success: true, message: "ok" });
  fns.purgeCollectionItem.mockResolvedValue({ success: true, message: "ok" });
});

describe("the trash of a collection", () => {
  it("restores at once, with the draft version the row was listed at, and lists again", async () => {
    const { invalidate } = mount();
    fireEvent.click(screen.getByText("restore"));
    await waitFor(() =>
      expect(fns.restoreCollectionItem).toHaveBeenCalledWith({
        data: { id: ITEM.id, expectedDraftVersion: 3 },
      }),
    );
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: contentCollectionQueries.all(),
      }),
    );
    expect(screen.queryByTestId("collection-restore-slug-dialog")).toBeNull();
  });

  it("asks for a new slug only when the server says the old one was taken, and sends what was typed", async () => {
    fns.restoreCollectionItem.mockResolvedValueOnce({
      success: false,
      error: COLLECTION_ITEM_RESTORE_SLUG_TAKEN,
      message: "taken",
      errors: { slug: ["Another item uses this slug. Enter a different one."] },
    });
    mount();
    fireEvent.click(screen.getByText("restore"));
    const dialog = await screen.findByTestId("collection-restore-slug-dialog");
    expect(dialog.textContent).toContain("it is never renamed for you");
    expect(
      screen.getByTestId("collection-restore-slug-error").textContent,
    ).toContain("Another item uses this slug");
    const input = screen.getByLabelText("New slug") as HTMLInputElement;
    // The old slug is shown to be edited; it is never sent again as it is.
    expect(input.value).toBe("a");
    const confirm = screen.getByTestId(
      "collection-restore-slug-confirm",
    ) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(fns.restoreCollectionItem).toHaveBeenCalledTimes(1);

    fireEvent.change(input, { target: { value: "a-2" } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(fns.restoreCollectionItem).toHaveBeenLastCalledWith({
        data: { id: ITEM.id, expectedDraftVersion: 3, slug: "a-2" },
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("collection-restore-slug-dialog")).toBeNull(),
    );
  });

  it("keeps asking while the chosen slug is refused, under the input", async () => {
    fns.restoreCollectionItem
      .mockResolvedValueOnce({
        success: false,
        error: COLLECTION_ITEM_RESTORE_SLUG_TAKEN,
        message: "taken",
        errors: { slug: ["taken"] },
      })
      .mockResolvedValueOnce({
        success: false,
        error: "INVALID_SLUG",
        message: "bad",
        errors: { slug: ["不能有空白"] },
      });
    mount();
    fireEvent.click(screen.getByText("restore"));
    await screen.findByTestId("collection-restore-slug-dialog");
    fireEvent.change(screen.getByLabelText("New slug"), {
      target: { value: "a b" },
    });
    fireEvent.click(screen.getByTestId("collection-restore-slug-confirm"));
    await waitFor(() =>
      expect(
        screen.getByTestId("collection-restore-slug-error").textContent,
      ).toBe("不能有空白"),
    );
    expect((screen.getByLabelText("New slug") as HTMLInputElement).value).toBe(
      "a b",
    );
  });

  it("says a conflict and lists again, without asking for a slug", async () => {
    fns.restoreCollectionItem.mockResolvedValue({
      success: false,
      error: COLLECTION_ITEM_CONFLICT,
      message: "changed elsewhere",
    });
    const { invalidate } = mount();
    fireEvent.click(screen.getByText("restore"));
    await waitFor(() =>
      expect(fns.toastError).toHaveBeenCalledWith(
        "changed elsewhere",
        expect.anything(),
      ),
    );
    expect(invalidate).toHaveBeenCalled();
    expect(screen.queryByTestId("collection-restore-slug-dialog")).toBeNull();
  });

  it("deletes for good only after it was confirmed", async () => {
    mount({
      ...ITEM,
      live: { id: "r", version: 2, slug: "a", removed: false },
    } as never);
    fireEvent.click(screen.getByText("purge"));
    const dialog = await screen.findByTestId("collection-purge-dialog");
    expect(fns.purgeCollectionItem).not.toHaveBeenCalled();
    expect(dialog.textContent).toContain("This cannot be undone");
    expect(dialog.textContent).toContain("still live");
    fireEvent.click(screen.getByTestId("collection-purge-confirm"));
    await waitFor(() =>
      expect(fns.purgeCollectionItem).toHaveBeenCalledWith({
        data: { id: ITEM.id, expectedDraftVersion: 3 },
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("collection-purge-dialog")).toBeNull(),
    );
  });
});
