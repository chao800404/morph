import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import { EditorPathNavigator } from "./editor-path-navigator";

/**
 * PR #495 round 4 (agy 5): the page picker's list while the Theme's routes
 * are not read yet (no source routes) is made from the Theme's documents.
 * The shell is no page and is not listed; a route's own document is listed
 * at the path it answers for, and picking it opens that path.
 */
const templates = [
  { id: "layout", type: "layout", name: "Shell" },
  { id: "index-template", type: "index", name: "Home" },
  { id: "product-template", type: "product", name: "Product" },
  { id: "about-doc", type: "page", name: "/about", routePath: "/about" },
];
const context = { templates } as unknown as StorefrontThemeEditorDTO;
const search = {
  template: "index",
  templateId: "index-template",
  viewport: "desktop",
} as StorefrontThemeEditorSearch;

afterEach(cleanup);

function open(onSearchChange = vi.fn()) {
  render(
    <EditorPathNavigator
      context={context}
      search={search}
      onSearchChange={onSearchChange}
      onRefresh={vi.fn()}
    />,
  );
  fireEvent.click(
    screen.getByRole("button", { name: /Click to switch page path/ }),
  );
  return onSearchChange;
}
/** The listed entries, as "name path". */
const listed = () =>
  Array.from(document.querySelectorAll<HTMLButtonElement>("button[title]"))
    .filter((button) => button.querySelector(".font-mono"))
    .map((button) => button.textContent);

describe("the page picker with no source routes read", () => {
  it("lists pages only, a route's document at its own path", () => {
    open();
    expect(listed()).toEqual(["Home/", "Product/product", "/about/about"]);
  });

  it("opens a route's document on its path, with its own id", () => {
    const onSearchChange = open();
    fireEvent.click(screen.getByTitle("/about"));
    expect(onSearchChange).toHaveBeenCalledWith({
      template: "page",
      templateId: "about-doc",
      section: undefined,
      routePath: "/about",
    });
  });

  it("opens a shared template as before, by its kind and id", () => {
    const onSearchChange = open();
    fireEvent.click(screen.getByTitle("/product"));
    expect(onSearchChange).toHaveBeenCalledWith({
      template: "product",
      templateId: "product-template",
      section: undefined,
      routePath: undefined,
    });
  });

  it("opens from the keyboard, and leaves text being composed alone", () => {
    render(
      <EditorPathNavigator
        context={context}
        search={search}
        onSearchChange={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    fireEvent.keyDown(document, { key: "k", ctrlKey: true, isComposing: true });
    expect(screen.queryByPlaceholderText(/Search path/)).toBeNull();
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    expect(screen.getByPlaceholderText(/Search path/)).toBeTruthy();
  });

  it("opens the first match on Enter, not while a word is being composed", () => {
    const onSearchChange = open();
    const input = screen.getByRole("textbox", { name: "Search pages" });
    fireEvent.change(input, { target: { value: "about" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(onSearchChange).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSearchChange).toHaveBeenCalledTimes(1);
  });

  it("allows the route trigger to shrink inside narrow toolbars without shrinking the refresh button", () => {
    render(
      <EditorPathNavigator
        context={context}
        search={search}
        onSearchChange={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    const refresh = screen.getByRole("button", { name: "Refresh preview" });
    expect(refresh.className).toContain("shrink-0");
    expect(refresh.parentElement?.className).toContain("min-w-0");
    expect(refresh.parentElement?.className).toContain("max-w-full");
  });
});
