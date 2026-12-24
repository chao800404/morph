import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fns = vi.hoisted(() => ({
  navigate: vi.fn(),
  listStorefrontPages: vi.fn(),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => fns.navigate,
  useSearch: () => ({}),
}));
vi.mock("@/server/storefront/storefront-pages.serverFn", () => ({
  listStorefrontPages: fns.listStorefrontPages,
  getStorefrontPage: vi.fn(),
  listStorefrontPageRevisions: vi.fn(),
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

beforeEach(() => {
  vi.clearAllMocks();
  fns.listStorefrontPages.mockResolvedValue({
    success: true,
    message: "",
    data: {
      pages: [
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
      ],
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

describe("the Pages list", () => {
  it("shows the Theme's own pages beside the CMS Pages", async () => {
    mount();
    expect(await screen.findByText("/about-us")).toBeTruthy();
    expect(screen.getByText("/works/[slug]")).toBeTruthy();
    expect(screen.getByText("/care")).toBeTruthy();
    expect(screen.getAllByText("Theme")).toHaveLength(2);
  });

  it("opens a Theme page in the visual editor, on that page", async () => {
    mount();
    fireEvent.click(await screen.findByText("About us"));
    expect(fns.navigate).toHaveBeenCalledWith({
      to: "/store/$storefrontId/themes/$themeId/editor",
      params: { storefrontId: theme.storefrontId, themeId: theme.themeId },
      search: {
        template: "index",
        viewport: "desktop",
        routePath: "/about-us",
      },
    });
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
