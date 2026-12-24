import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fns = vi.hoisted(() => ({
  navigate: vi.fn(),
  listStorefrontPages: vi.fn(),
  listCollectionItems: vi.fn(),
  search: {} as Record<string, unknown>,
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => fns.navigate,
  useSearch: () => fns.search,
}));
vi.mock("@/server/storefront/storefront-pages.serverFn", () => ({
  listStorefrontPages: fns.listStorefrontPages,
  getStorefrontPage: vi.fn(),
  listStorefrontPageRevisions: vi.fn(),
}));
vi.mock("@/server/storefront/storefront-collections.serverFn", async () => ({
  listCollectionItems: fns.listCollectionItems,
}));
vi.mock("./theme-page-content", () => ({
  ThemePageContent: (props: { path: string; title: string }) => (
    <p>{`form of ${props.title} at ${props.path}`}</p>
  ),
}));
vi.mock("@/routes/_backend/dashboard/-components/data-table-card", async () => {
  const card = await vi.importActual<
    typeof import("@/routes/_backend/dashboard/-components/data-table-card/data-table-card")
  >("@/routes/_backend/dashboard/-components/data-table-card/data-table-card");
  return {
    DataTableCard: card.DataTableCard,
    editActionIcon: null,
    CollectionCreateButton: () => null,
    useCollectionDetailPreload: () => vi.fn(),
    useCollectionEditAction: () => () => [],
  };
});

import StorefrontPages from "./index";

const theme = {
  kind: "theme",
  storefrontId: "00000000-0000-4000-8000-000000000002",
  themeId: "00000000-0000-4000-8000-000000000003",
  updatedAt: "2026-12-24T00:00:00.000Z",
};

let pages: Record<string, unknown>[] = [];

beforeEach(() => {
  pages = [
    {
      ...theme,
      id: "theme:a",
      title: "About us",
      path: "/about-us",
      dynamic: false,
      status: "published",
    },
    {
      ...theme,
      id: "theme:b",
      title: "Works / [slug]",
      path: "/works/[slug]",
      dynamic: true,
      status: "draft",
    },
    {
      kind: "cms",
      id: "cms-1",
      title: "Care guide",
      handle: "care",
      status: "draft",
      updatedAt: theme.updatedAt,
    },
  ];
  vi.clearAllMocks();
  fns.search = {};
  fns.listStorefrontPages.mockResolvedValue({
    success: true,
    message: "",
    data: {
      pages,
      pagination: { page: 1, limit: 20, total: 3, totalPages: 1 },
    },
  });
});

const mount = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <StorefrontPages />
    </QueryClientProvider>,
  );

const editorAt = (routePath: string) => ({
  to: "/store/$storefrontId/themes/$themeId/editor",
  params: { storefrontId: theme.storefrontId, themeId: theme.themeId },
  search: { template: "index", viewport: "desktop", routePath },
});
/** Picks an entry of a row's menu. */
async function choose(row: string, label: string) {
  const menu = within(screen.getByText(row).closest("tr")!).getAllByRole(
    "button",
  );
  fireEvent.pointerDown(menu.at(-1)!, { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByRole("menuitem", { name: label }));
}

describe("the Pages list", () => {
  it("shows the Theme's own pages beside the CMS Pages", async () => {
    mount();
    expect(await screen.findByText("/about-us")).toBeTruthy();
    expect(screen.getByText("/works/[slug]")).toBeTruthy();
    expect(screen.getByText("/care")).toBeTruthy();
    expect(screen.getAllByText("Theme")).toHaveLength(2);
  });

  it("opens a Theme page's content form, and the editor from its menu", async () => {
    mount();
    fireEvent.click(await screen.findByText("About us"));
    expect(fns.navigate).toHaveBeenCalledWith({
      to: "/dashboard/$slug",
      params: { slug: "pages" },
      search: { themePage: "/about-us" },
    });
    await choose("About us", "Open in editor");
    expect(fns.navigate).toHaveBeenLastCalledWith(editorAt("/about-us"));
  });

  it("shows the form of the page the address names", async () => {
    fns.search = { themePage: "/about-us" };
    mount();
    expect(
      await screen.findByText("form of About us at /about-us"),
    ).toBeTruthy();
  });

  it("opens a dynamic page to the items of its collection, and makes new ones", async () => {
    pages[1] = {
      ...pages[1]!,
      children: { source: "collection", collection: "works", label: "Works" },
    };
    fns.listCollectionItems.mockResolvedValue({
      success: true,
      message: "",
      data: {
        collection: {
          key: "works",
          declaration: {
            path: "/works/[slug]",
            fields: { title: { type: "text" } },
          },
        },
        items: [
          {
            id: "item-1",
            slug: "oak",
            data: { title: "Oak house" },
            siteState: "live",
            updatedAt: theme.updatedAt,
          },
        ],
        pagination: { page: 1, limit: 50, total: 60, totalPages: 2 },
      },
    });
    mount();
    fireEvent.click(await screen.findByText("Works / [slug]"));
    expect(fns.navigate).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByText("Oak house"));
    expect(screen.getByText("/works/oak")).toBeTruthy();
    expect(fns.navigate).toHaveBeenLastCalledWith({
      to: "/dashboard/$slug/$id/edit",
      params: { slug: "content-collections", id: "item-1" },
      search: { collection: "works" },
    });
    fireEvent.click(screen.getByText("View all 60"));
    expect(fns.navigate).toHaveBeenLastCalledWith({
      to: "/dashboard/$slug",
      params: { slug: "content-collections" },
      search: { collection: "works" },
    });
    await choose("Works / [slug]", "New page");
    expect(fns.navigate).toHaveBeenLastCalledWith({
      to: "/dashboard/$slug/create",
      params: { slug: "content-collections" },
      search: { collection: "works" },
    });
  });

  it("opens an entry of the page's JSON file in the editor, at its own address", async () => {
    pages[1] = {
      ...pages[1]!,
      children: {
        source: "file",
        file: "src/data/works.json",
        pages: [{ path: "/works/oak", title: "Oak house" }],
      },
    };
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Expand row" }));
    fireEvent.click(screen.getByText("Oak house"));
    expect(fns.navigate).toHaveBeenLastCalledWith(editorAt("/works/oak"));
    fireEvent.click(screen.getByRole("button", { name: "Collapse row" }));
    expect(screen.queryByText("Oak house")).toBeNull();
  });

  it("opens a CMS Page's own detail page, and a pattern opens nothing", async () => {
    mount();
    fireEvent.click(await screen.findByText("Works / [slug]"));
    expect(fns.navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Care guide"));
    expect(fns.navigate).toHaveBeenCalledWith({
      to: "/dashboard/$slug/$id",
      params: { slug: "pages", id: "cms-1" },
    });
  });
});
