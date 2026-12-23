import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COLLECTION_ITEM_CONFLICT } from "@/lib/storefront/collections/collection-write-errors";
import type { CollectionDesignEntryDTO } from "@/lib/storefront/dto/storefront-collection.dto";

// Collections v1 PR 3 (design §1 B1, §6): on a page that shows one collection
// entry, the right panel says the values are the entry's, edits them with the
// shared field controls and saves through `updateCollectionItemFields`, which
// names the page only. A value from a JSON file is said to be one, with a way
// to Code and no input.
const { read, update, toastSuccess } = vi.hoisted(() => ({
  read: vi.fn(),
  update: vi.fn(),
  toastSuccess: vi.fn(),
}));
vi.mock("@/server/storefront/storefront-collections.serverFn", () => ({
  readCollectionEntryForDesign: read,
  updateCollectionItemFields: update,
}));
vi.mock("sonner", () => ({
  toast: { success: toastSuccess, error: vi.fn(), warning: vi.fn() },
}));

import { EditorCollectionEntryPanel } from "./editor-collection-entry-panel";

const THEME = "11111111-1111-4111-8111-111111111111";

function entryRead(
  overrides: Partial<CollectionDesignEntryDTO> = {},
  item: Partial<
    NonNullable<NonNullable<CollectionDesignEntryDTO["entry"]>["item"]>
  > | null = {},
): CollectionDesignEntryDTO {
  return {
    status: "read",
    sourceGeneration: 7,
    routeFile: "src/pages/works/[slug].astro",
    jsonFiles: [],
    codeOnly: [],
    entryNotice: null,
    entry: {
      collection: "cases",
      label: "案例",
      slug: "a",
      writable: true,
      readOnlyReason: null,
      fields: [
        { key: "title", definition: { type: "text", label: "標題" } },
        { key: "year", definition: { type: "number", label: "年份" } },
      ],
      item:
        item === null
          ? null
          : {
              id: "item-a",
              version: 3,
              status: "active",
              siteState: "draft",
              data: { title: "案例一", year: 2024 },
              ...item,
            },
    },
    ...overrides,
  } as CollectionDesignEntryDTO;
}

const answerOf = (data: CollectionDesignEntryDTO) => ({
  success: true,
  message: "Page sources read",
  data,
});

function mount(
  props: Partial<Parameters<typeof EditorCollectionEntryPanel>[0]> = {},
) {
  const onSaved = vi.fn();
  const onOpenInCode = vi.fn();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <EditorCollectionEntryPanel
        storefrontId="store"
        themeId={THEME}
        routePath="/works/a"
        sourceGeneration={7}
        onOpenInCode={onOpenInCode}
        onSaved={onSaved}
        {...props}
      />
    </QueryClientProvider>,
  );
  return { onSaved, onOpenInCode };
}

beforeEach(() => {
  read.mockReset();
  update.mockReset();
  toastSuccess.mockReset();
});
afterEach(cleanup);

describe("EditorCollectionEntryPanel", () => {
  it("says the values are the entry's and shows its draft in the shared controls", async () => {
    read.mockResolvedValue(answerOf(entryRead()));
    mount();
    const label = await screen.findByText(
      "案例: a (collection item; changes every page that shows it)",
    );
    expect(label.getAttribute("data-collection-entry-label")).toBe("cases");
    expect(
      (screen.getByRole("textbox", { name: "標題" }) as HTMLInputElement).value,
    ).toBe("案例一");
    expect(
      (screen.getByRole("textbox", { name: "年份" }) as HTMLInputElement).value,
    ).toBe("2024");
    expect(read).toHaveBeenCalledWith({
      data: {
        themeId: THEME,
        routePath: "/works/a",
        expectedSourceGeneration: 7,
      },
    });
    // Nothing typed: nothing to save.
    expect(
      (screen.getByRole("button", { name: "Save draft" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("saves only what changed, naming the page, the source generation and the draft it saw", async () => {
    read.mockResolvedValue(answerOf(entryRead()));
    update.mockResolvedValue({
      success: true,
      message: "Draft saved",
      data: { id: "item-a", version: 4 },
    });
    const { onSaved } = mount();
    fireEvent.change(await screen.findByRole("textbox", { name: "標題" }), {
      target: { value: "新標題" },
    });
    read.mockResolvedValue(
      answerOf(
        entryRead({}, { version: 4, data: { title: "新標題", year: 2024 } }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(update).toHaveBeenCalledTimes(1);
    // No collection, slug or item id: the server takes them from the page.
    expect(update).toHaveBeenCalledWith({
      data: {
        themeId: THEME,
        routePath: "/works/a",
        expectedSourceGeneration: 7,
        fields: { title: "新標題" },
        expectedDraftVersion: 3,
      },
    });
    // The form follows the draft the save left.
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: "Save draft",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true),
    );
    expect(
      (screen.getByRole("textbox", { name: "標題" }) as HTMLInputElement).value,
    ).toBe("新標題");
  });

  it("does not save while a number field holds text that is no number, and says so under it", async () => {
    read.mockResolvedValue(answerOf(entryRead()));
    update.mockResolvedValue({ success: true, message: "Draft saved" });
    mount();
    const year = (await screen.findByRole("textbox", {
      name: "年份",
    })) as HTMLInputElement;
    fireEvent.change(year, { target: { value: "abc" } });
    fireEvent.blur(year);
    expect(year.value).toBe("abc");
    expect(
      document.querySelector('[data-content-field-error="year"]')?.textContent,
    ).toBe("Enter a number");
    const save = screen.getByRole("button", {
      name: "Save draft",
    }) as HTMLButtonElement;
    // The control reported the field as cleared; that is not what is saved.
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(update).not.toHaveBeenCalled();

    fireEvent.change(year, { target: { value: "2030" } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]?.[0].data.fields).toEqual({ year: 2030 });
  });

  it("shows a refusal as the server said it, keeps what was typed and syncs nothing", async () => {
    read.mockResolvedValue(answerOf(entryRead()));
    update.mockResolvedValue({
      success: false,
      message: "Someone else saved this item. Reload it.",
      error: COLLECTION_ITEM_CONFLICT,
    });
    const { onSaved } = mount();
    fireEvent.change(await screen.findByRole("textbox", { name: "標題" }), {
      target: { value: "我的標題" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "Someone else saved this item. Reload it.",
    );
    expect(onSaved).not.toHaveBeenCalled();
    expect(
      (screen.getByRole("textbox", { name: "標題" }) as HTMLInputElement).value,
    ).toBe("我的標題");
  });

  it("does not write over a draft that moved under what was typed; the author loads it first", async () => {
    read.mockResolvedValue(answerOf(entryRead()));
    update.mockResolvedValue({
      success: false,
      message: "Someone else saved this item. Reload it.",
      error: COLLECTION_ITEM_CONFLICT,
    });
    mount();
    fireEvent.change(await screen.findByRole("textbox", { name: "標題" }), {
      target: { value: "我的標題" },
    });
    // The refusal reads the entry again: another writer's draft, version 5.
    read.mockResolvedValue(
      answerOf(
        entryRead({}, { version: 5, data: { title: "別人的", year: 2025 } }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    const reload = await screen.findByRole("button", {
      name: "Load the latest content",
    });
    expect(
      (screen.getByRole("button", { name: "Save draft" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(update).toHaveBeenCalledTimes(1);
    fireEvent.click(reload);
    expect(
      (screen.getByRole("textbox", { name: "標題" }) as HTMLInputElement).value,
    ).toBe("別人的");
    expect(
      screen.queryByRole("button", { name: "Load the latest content" }),
    ).toBeNull();
  });

  it("offers no input for a collection that is read-only, an entry with no item, or a repeated field", async () => {
    read.mockResolvedValue(
      answerOf(
        entryRead({
          entry: {
            ...entryRead().entry!,
            writable: false,
            readOnlyReason:
              "The Theme's declaration changed. Publish the site first.",
            fields: [
              { key: "title", definition: { type: "text", label: "標題" } },
              {
                key: "gallery",
                definition: {
                  type: "array",
                  label: "相簿",
                  fields: { src: { type: "text" } },
                },
              },
            ],
          },
        } as Partial<CollectionDesignEntryDTO>),
      ),
    );
    mount();
    const title = (await screen.findByRole("textbox", {
      name: "標題",
    })) as HTMLInputElement;
    expect(title.disabled).toBe(true);
    expect(
      screen.getByText(
        "The Theme's declaration changed. Publish the site first.",
      ),
    ).toBeTruthy();
    expect(
      document.querySelector(
        '[data-collection-entry-field-unavailable="gallery"]',
      ),
    ).not.toBeNull();
    cleanup();

    read.mockResolvedValue(answerOf(entryRead({}, null)));
    mount();
    expect(
      (await screen.findByText(/has no item with the slug "a"/)).textContent,
    ).toContain("案例");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save draft" })).toBeNull();
  });

  it("says a value comes from a JSON file, with a way to Code and no input", async () => {
    read.mockResolvedValue(
      answerOf(
        entryRead({
          entry: null,
          jsonFiles: ["src/data/cases.json"],
          codeOnly: ["The entry is passed to a function Design cannot follow."],
        }),
      ),
    );
    const { onOpenInCode } = mount({ routePath: "/" });
    const hint = await waitFor(() => {
      const node = document.querySelector(
        '[data-collection-json-hint="src/data/cases.json"]',
      );
      expect(node).not.toBeNull();
      return node!;
    });
    expect(hint.textContent).toContain(
      "This content comes from the JSON file src/data/cases.json",
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open in Code" }));
    expect(onOpenInCode).toHaveBeenCalledWith("src/data/cases.json");
    expect(
      screen.getByText(
        /The entry is passed to a function Design cannot follow\./,
      ),
    ).toBeTruthy();
  });

  it("shows nothing on a page with no collection entry and no JSON value, and asks nothing without a saved generation", async () => {
    read.mockResolvedValue(answerOf(entryRead({ entry: null })));
    mount({ routePath: "/about" });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        document.querySelector("[data-collection-entry-panel]"),
      ).toBeNull(),
    );
    cleanup();
    read.mockClear();
    mount({ sourceGeneration: 0 });
    await Promise.resolve();
    expect(read).not.toHaveBeenCalled();
  });

  it("says why the page's entry could not be read, and offers to try again", async () => {
    read.mockResolvedValue({
      success: false,
      message: "This page's source could not be confirmed now. Try again.",
      error: "COLLECTION_ENTRY_UNCONFIRMED",
    });
    mount();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "This page's source could not be confirmed now. Try again.",
    );
    read.mockResolvedValue(answerOf(entryRead()));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("textbox", { name: "標題" })).toBeTruthy();
  });
});
