import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  ASTRO_SECTIONS_UNCONFIRMED_MESSAGE,
  ASTRO_SECTION_NOT_ON_PAGE_MESSAGE,
} from "@/lib/storefront/editor/astro-section-visibility";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import type { EditorSelectionDescriptor } from "@/lib/storefront/editor/selection-taxonomy";
import type { ThemeRouteRecord } from "@/lib/storefront/compiler/theme-route-registry";
import type { PreviewEditableNode } from "@/lib/storefront/editor/preview-protocol";
import {
  EditorSectionsPanel,
  type EditorSectionsPanelProps,
  SECTIONS_UNAVAILABLE_FOR_FRAMEWORK_MESSAGE,
} from "./editor-sections-panel";

vi.mock("@dnd-kit/dom", () => ({
  PointerActivationConstraints: { Distance: class {} },
  PointerSensor: { configure: () => ({}) },
}));
vi.mock("@dnd-kit/react", () => ({
  DragDropProvider: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  isSortable: () => false,
  useSortable: () => ({ ref: vi.fn(), handleRef: vi.fn(), isDragging: false }),
}));
vi.mock("@/server/storefront/storefront-themes.serverFn", () => ({
  reorderStorefrontThemeSections: vi.fn(),
}));

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
});

const context = {
  storefront: {
    id: "store-1",
    name: "Store",
    domain: null,
    status: "active",
    activeReleaseId: null,
  },
  theme: {
    id: "theme-1",
    name: "Theme",
    status: "draft",
    releaseGeneration: 1,
    activeRelease: null,
  },
  templates: [
    {
      id: "template-1",
      type: "index",
      name: "Home",
      draftRevisionId: null,
      publishedRevisionId: null,
      draftGeneration: 1,
      document: {
        sections: [
          { id: "section-1", type: "hero", enabled: true, props: {} },
          { id: "section-2", type: "newsletter", enabled: false, props: {} },
        ],
      },
    },
  ],
} as unknown as StorefrontThemeEditorDTO;

const search = {
  template: "index",
  templateId: "template-1",
  section: "section-1",
  viewport: "desktop",
} as StorefrontThemeEditorSearch;

function renderPanel(
  onToggleSectionEnabled = vi.fn(),
  onSearchChange = vi.fn(),
  extraProps: Partial<EditorSectionsPanelProps> = {},
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return {
    onToggleSectionEnabled,
    onSearchChange,
    ...render(
      <QueryClientProvider client={client}>
        <EditorSectionsPanel
          context={context}
          search={search}
          onSearchChange={onSearchChange}
          onSectionOrderChange={vi.fn()}
          onSaveStateChange={vi.fn()}
          onToggleSectionEnabled={onToggleSectionEnabled}
          {...extraProps}
        />
      </QueryClientProvider>,
    ),
  };
}

describe("EditorSectionsPanel pages", () => {
  it("opens handler-only endpoints in Code without page preview or deletion controls", () => {
    const endpoint: ThemeRouteRecord = {
      id: "/robots.txt",
      path: "/robots.txt",
      sourcePath: "src/routes/robots[.]txt.ts",
      kind: "route",
      dynamic: false,
      componentName: null,
      isServerOnly: true,
    };
    const mixed: ThemeRouteRecord = {
      id: "/mixed",
      path: "/mixed",
      sourcePath: "src/routes/mixed.tsx",
      kind: "route",
      dynamic: false,
      componentName: "Page",
      isServerOnly: false,
    };
    const onOpenThemeRoute = vi.fn();
    const onOpenThemeRouteCode = vi.fn();
    renderPanel(vi.fn(), vi.fn(), {
      themeRoutes: [endpoint, mixed],
      onOpenThemeRoute,
      onOpenThemeRouteCode,
      onDeletePage: vi.fn(),
    });
    expect(screen.queryByRole("button", {name:"/robots.txt"})).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:/API endpoints/}));
    expect(
      screen.queryByRole("button", { name: "Delete page /robots.txt" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "/robots.txt" }));
    expect(onOpenThemeRouteCode).toHaveBeenCalledWith(endpoint);
    expect(onOpenThemeRoute).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "/mixed" }));
    expect(onOpenThemeRoute).toHaveBeenCalledWith(mixed);
    expect(
      screen.getByRole("button", { name: "Delete page /mixed" }),
    ).toBeTruthy();
  });

  const routes = [
    {
      id: "/",
      path: "/",
      sourcePath: "src/routes/index.tsx",
      kind: "route",
      dynamic: false,
      componentName: "HomeRoute",
    },
    {
      id: "/about",
      path: "/about",
      sourcePath: "src/routes/about.tsx",
      kind: "route",
      dynamic: false,
      componentName: "AboutRoute",
    },
    {
      id: "/products",
      path: "/products",
      sourcePath: "src/routes/products.index.tsx",
      kind: "route",
      dynamic: false,
      componentName: "ProductsRoute",
    },
  ] as unknown as readonly ThemeRouteRecord[];

  it("keeps the standalone search available when Pages is collapsed", () => {
    renderPanel(vi.fn(), vi.fn(), { themeRoutes: routes });

    expect(screen.getByRole("button", { name: "/about" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Collapse pages" }));

    expect(screen.queryByRole("button", { name: "/about" })).toBeNull();
    expect(screen.getByRole("button", { name: "Search pages" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Expand pages" }));
    expect(screen.getByRole("button", { name: "/about" })).toBeTruthy();
  });

  it("names Pages once when it has the rail panel to itself", () => {
    const view = renderPanel(vi.fn(), vi.fn(), {
      themeRoutes: routes,
      railPanel: "pages",
      onAddPage: vi.fn(),
    });
    const header = view.container.querySelector<HTMLElement>(
      "[data-sidebar=header]",
    )!;

    expect(screen.getAllByText("Pages")).toHaveLength(1);
    expect(within(header).getByRole("heading", { name: "Pages" })).toBeTruthy();
    expect(within(header).getByRole("button", { name: "Add page" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Collapse pages" })).toBeNull();
    expect(screen.getByRole("button", { name: "/about" })).toBeTruthy();
  });

  it("lists what a page without sections draws, open to where it divides", () => {
    const node = (id: string, parentId: string | null, label: string) => ({
      id,
      parentId,
      sectionId: "/about",
      label,
      kind: "container" as const,
      tagName: "div",
      target: {
        sectionId: "/about",
        sourceLocation: `src/about.tsx:${id}:1`,
        isSection: false,
      },
    });
    const onSelectEditableNode = vi.fn();
    renderPanel(vi.fn(), vi.fn(), {
      themeRoutes: routes,
      railPanel: "sections",
      activeRoute: routes.find((route) => route.path === "/about"),
      onSelectEditableNode,
      editableNodes: [
        node("1", null, "Main"),
        node("2", "1", "About Page"),
        node("3", "2", "Page Header"),
        node("4", "2", "Section"),
      ],
    });

    expect(screen.queryByText(/has no sections yet/)).toBeNull();
    expect(screen.getByRole("button", { name: /^\/about/ })).toBeTruthy();
    fireEvent.click(screen.getByText("Page Header"));
    expect(onSelectEditableNode).toHaveBeenCalledWith(
      expect.objectContaining({ sectionId: "/about" }),
      "field-row",
    );
  });

  it("opens a standalone command dialog and filters pages by route or source path", async () => {
    const onOpenThemeRoute = vi.fn();
    renderPanel(vi.fn(), vi.fn(), { themeRoutes: routes, onOpenThemeRoute });

    expect(
      screen.queryByPlaceholderText("Search pages by route or source file…"),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Search pages" }));

    const input = await screen.findByPlaceholderText(
      "Search pages by route or source file…",
    );

    fireEvent.change(input, { target: { value: "products" } });

    expect(screen.queryByText("src/routes/about.tsx")).toBeNull();
    expect(screen.getByText("src/routes/products.index.tsx")).toBeTruthy();

    fireEvent.click(screen.getByRole("option", { name: /\/products/ }));
    await waitFor(() =>
      expect(onOpenThemeRoute).toHaveBeenCalledWith(routes[2]),
    );
  });

  it("offers page deletion without offering to remove the home page", () => {
    const onDeletePage = vi.fn().mockResolvedValue({ ok: true });
    renderPanel(vi.fn(), vi.fn(), {
      themeRoutes: routes,
      onDeletePage,
    });

    expect(screen.queryByRole("button", { name: "Delete page /" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Delete page /about" }));
    expect(screen.getByText("Delete page “/about”?")).toBeTruthy();
    expect(
      screen.getByText(/restored from the file history in Code mode/i),
    ).toBeTruthy();
  });

  it("renders optimistic Adding… and Deleting… rows without duplicating committed routes", () => {
    renderPanel(vi.fn(), vi.fn(), {
      themeRoutes: routes,
      onDeletePage: vi.fn(),
      pendingPageMutations: [
        {
          routePath: "/faq",
          sourcePath: "src/routes/faq.tsx",
          kind: "adding",
        },
        {
          // Already present in `routes` — must not duplicate `/about`.
          routePath: "/about",
          sourcePath: "src/routes/about.tsx",
          kind: "adding",
        },
        {
          routePath: "/products",
          sourcePath: "src/routes/products.index.tsx",
          kind: "deleting",
        },
      ],
    });

    const faqRow = screen.getByText("/faq").closest("button");
    expect(faqRow?.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Adding…")).toBeTruthy();

    expect(screen.getAllByText("/about")).toHaveLength(1);

    const productsRow = screen.getByText("/products").closest("button");
    expect(productsRow?.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Deleting…")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Delete page /products" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(
      screen.getByRole("button", { name: "Open src/routes/products.index.tsx" }).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("badges a committed page with its preview status and keeps it openable", () => {
    const onOpenThemeRoute = vi.fn();
    renderPanel(vi.fn(), vi.fn(), {
      themeRoutes: routes,
      onOpenThemeRoute,
      pagePreviewStatuses: new Map([
        ["/about", "preparing"],
        ["/products", "failed"],
      ]),
    });
    const about = screen.getByText("/about").closest("button")!;
    expect(within(about).getByText("Preparing preview")).toBeTruthy();
    expect(about.getAttribute("title")).toBe("Page added · Preparing preview");
    expect(about.hasAttribute("disabled")).toBe(false);
    fireEvent.click(about);
    expect(onOpenThemeRoute).toHaveBeenCalledWith(routes[1]);
    const products = screen.getByText("/products").closest("button")!;
    expect(within(products).getByText("Preview failed")).toBeTruthy();
    expect(products.getAttribute("title")).toBe("Page added · Preview failed");
  });

  it("pauses the structure, not the pages, while the page's preview is being prepared", () => {
    const onOpenThemeRoute = vi.fn();
    renderPanel(vi.fn(), vi.fn(), {
      themeRoutes: routes,
      onOpenThemeRoute,
      designPausedReason: "Preparing preview…",
    });
    expect(
      document.querySelector("[aria-label=\"Theme structure\"]")?.hasAttribute("inert"),
    ).toBe(true);
    expect(screen.getAllByText("Preparing preview…").length).toBeGreaterThan(0);
    const about = screen.getByRole("button", { name: "/about" });
    expect(about.closest("[inert]")).toBeNull();
    fireEvent.click(about);
    expect(onOpenThemeRoute).toHaveBeenCalledWith(routes[1]);
  });

  it("closes the delete confirmation dialog immediately while onDeletePage is still pending", () => {
    const onDeletePage = vi.fn(() => new Promise<{ ok: boolean }>(() => {}));
    renderPanel(vi.fn(), vi.fn(), {
      themeRoutes: routes,
      onDeletePage,
    });

    fireEvent.click(screen.getByRole("button", { name: "Delete page /about" }));
    expect(screen.getByText("Delete page “/about”?")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Delete page" }));
    expect(onDeletePage).toHaveBeenCalledWith(routes[1]);
    expect(screen.queryByText("Delete page “/about”?")).toBeNull();
  });
});

describe("EditorSectionsPanel visibility controls", () => {
  it("enables Add section and forwards the selected route component", async () => {
    const onAddSection = vi.fn().mockResolvedValue({ success: true });
    const option = {
      componentRef: "promo.default",
      sectionType: "promo",
      componentName: "Promo",
      componentSourcePath: "src/components/Promo.tsx",
    };
    renderPanel(vi.fn(), vi.fn(), {
      sectionOptions: [option],
      onAddSection,
    });

    const addButton = screen.getByRole("button", { name: "Add section" });
    expect(addButton.hasAttribute("disabled")).toBe(false);
    fireEvent.pointerDown(addButton, { button: 0, ctrlKey: false });
    // The choice is where the copy stops following the library, so it says so.
    expect(
      await screen.findByText(
        /Later changes to the section library don.t update it/,
      ),
    ).toBeTruthy();
    fireEvent.click(await screen.findByRole("menuitem", { name: "promo" }));

    await waitFor(() => expect(onAddSection).toHaveBeenCalledWith(option));
  });

  it("shows source-authored Theme pages and opens their route module", () => {
    const onOpenThemeRoute = vi.fn();
    const onPrefetchThemeRoute = vi.fn();
    const route = {
      id: "/about",
      path: "/about",
      sourcePath: "src/routes/about.tsx",
      kind: "route" as const,
      dynamic: false,
      componentName: "AboutRoute",
    };
    renderPanel(vi.fn(), vi.fn(), {
      themeRoutes: [route],
      onPrefetchThemeRoute,
      onOpenThemeRoute,
    });

    const pageButton = screen.getByRole("button", { name: "/about" });
    fireEvent.mouseEnter(pageButton);
    fireEvent.focus(pageButton);
    fireEvent.click(pageButton);
    expect(onPrefetchThemeRoute).toHaveBeenCalledWith(route);
    expect(onOpenThemeRoute).toHaveBeenCalledWith(route);
  });

  it("does not call a page empty before the preview has said what is on it", () => {
    const empty = {
      context: {
        ...context,
        templates: context.templates.map((template) => ({
          ...template,
          document: { ...template.document, sections: [] },
        })),
      } as unknown as StorefrontThemeEditorDTO,
    };
    renderPanel(vi.fn(), vi.fn(), empty);
    expect(screen.queryByText(/has no sections yet/)).toBeNull();
    expect(screen.getByText(/once the preview has loaded/)).toBeTruthy();
    cleanup();
    renderPanel(vi.fn(), vi.fn(), { ...empty, editableNodes: [] });
    expect(screen.getByText(/has no sections yet/)).toBeTruthy();
  });

  it("does not paint the previous template tree while the selected route loads", () => {
    renderPanel(vi.fn(), vi.fn(), { routeStructurePending: true });

    expect(screen.queryByRole("button", { name: "hero" })).toBeNull();
    expect(screen.getByText("Loading route structure…")).toBeTruthy();
  });

  it("shows accessible hide/show labels and sends the exact section id and next state", () => {
    const { onToggleSectionEnabled } = renderPanel();

    expect(
      screen.getByRole("button", { name: "Hide section hero" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Show section newsletter" }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Hide section hero" }));
    expect(onToggleSectionEnabled).toHaveBeenCalledWith("section-1", false);
    fireEvent.click(
      screen.getByRole("button", { name: "Show section newsletter" }),
    );
    expect(
      screen.getByRole("button", { name: "Hide section hero" }).className,
    ).toContain("opacity-0");
    expect(
      screen.getByRole("button", { name: "Hide section hero" }).className,
    ).toContain("group-hover/menu-item:opacity-100");
    expect(
      screen.getByRole("button", { name: "Hide section hero" }).className,
    ).toContain("group-focus-within/menu-item:opacity-100");
    expect(
      screen.getByRole("button", { name: "Show section newsletter" }).className,
    ).toContain("opacity-100");
    expect(onToggleSectionEnabled).toHaveBeenCalledWith("section-2", true);
  });

  it("shows the interim notice only on hidden sections and keeps Show working", () => {
    const notice =
      "Marked as hidden. This section may still appear in the preview and on the public site with its component defaults.";
    const { onToggleSectionEnabled } = renderPanel();

    // Exactly one notice: section-2 (newsletter) is hidden, section-1 is not.
    const notices = screen.getAllByText(notice);
    expect(notices).toHaveLength(1);
    const hiddenItem = screen
      .getByRole("button", { name: "Show section newsletter" })
      .closest("li");
    const visibleItem = screen
      .getByRole("button", { name: "Hide section hero" })
      .closest("li");
    expect(hiddenItem?.contains(notices[0] as Node)).toBe(true);
    expect(visibleItem?.textContent).not.toContain(notice);

    fireEvent.click(
      screen.getByRole("button", { name: "Show section newsletter" }),
    );
    expect(onToggleSectionEnabled).toHaveBeenCalledWith("section-2", true);
  });

  it("stops visibility-button clicks from selecting rows", () => {
    const onSearchChange = vi.fn();
    const { onToggleSectionEnabled } = renderPanel(vi.fn(), onSearchChange);
    const button = screen.getByRole("button", { name: "Hide section hero" });

    fireEvent.pointerDown(button);
    fireEvent.click(button);

    expect(onSearchChange).not.toHaveBeenCalled();
    expect(onToggleSectionEnabled).toHaveBeenCalledWith("section-1", false);
  });
});

const editableNodes: readonly PreviewEditableNode[] = [
  {
    id: "section-1:node:content",
    parentId: null,
    sectionId: "section-1",
    label: "Content",
    // Only an authored id produces a label that is not the tag name. Without
    // it this fixture described a node the DOM could never report.
    htmlId: "Content",
    kind: "container",
    tagName: "div",
    target: {
      sectionId: "section-1",
      nodeId: "content",
      isSection: false,
    },
  },
  {
    id: "section-1:node:heading",
    parentId: "section-1:node:content",
    sectionId: "section-1",
    label: "Heading",
    kind: "heading",
    tagName: "h1",
    target: {
      sectionId: "section-1",
      nodeId: "heading",
      fieldPath: "heading",
      fieldKey: "heading",
      isSection: false,
    },
  },
  {
    id: "section-1:node:subheading",
    parentId: "section-1:node:content",
    sectionId: "section-1",
    label: "Subheading",
    kind: "heading",
    tagName: "h2",
    target: {
      sectionId: "section-1",
      nodeId: "subheading",
      isSection: false,
    },
  },
  {
    id: "section-1:node:image",
    parentId: "section-1:node:content",
    sectionId: "section-1",
    label: "Image",
    kind: "image",
    tagName: "img",
    target: {
      sectionId: "section-1",
      nodeId: "image",
      isSection: false,
    },
  },
  {
    id: "section-1:node:description",
    parentId: "section-1:node:content",
    sectionId: "section-1",
    label: "Description",
    kind: "text",
    tagName: "p",
    target: {
      sectionId: "section-1",
      nodeId: "description",
      isSection: false,
    },
  },
  {
    id: "section-2:node:title",
    parentId: null,
    sectionId: "section-2",
    label: "Newsletter title",
    kind: "heading",
    tagName: "h2",
    target: {
      sectionId: "section-2",
      nodeId: "newsletter-title",
      isSection: false,
    },
  },
];

describe("EditorSectionsPanel editable node tree", () => {
  it("uses the real root once and shows what it is beside the section name", () => {
    const onSearchChange = vi.fn();
    const onSelectEditableNode = vi.fn();
    const rootNode: PreviewEditableNode = {
      id: "section-1:node:root",
      parentId: null,
      sectionId: "section-1",
      label: "hero-shell",
      htmlId: "hero-shell",
      kind: "component",
      tagName: "section",
      target: {
        sectionId: "section-1",
        nodeId: "root",
        isSection: false,
      },
    };
    const childNode: PreviewEditableNode = {
      id: "section-1:node:heading",
      parentId: rootNode.id,
      sectionId: "section-1",
      label: "H1",
      kind: "heading",
      tagName: "h1",
      target: {
        sectionId: "section-1",
        nodeId: "heading",
        isSection: false,
      },
    };
    const { container } = renderPanel(vi.fn(), onSearchChange, {
      editableNodes: [rootNode, childNode],
      onSelectEditableNode,
    });

    // The section keeps its own name; `section#hero-shell` goes beside it.
    fireEvent.click(screen.getByRole("button", { name: "hero" }));
    expect(screen.getByText("section#hero-shell")).toBeTruthy();
    expect(onSelectEditableNode).toHaveBeenCalledWith(
      rootNode.target,
      "section-root",
    );
    expect(onSearchChange).not.toHaveBeenCalled();
    // Once, and on the section row itself: hoisting the root means the section
    // row stands for it, so that row has to answer which node it is. Rendering
    // it again below as a child would be the duplicate this guards against.
    const rootRows = container.querySelectorAll(
      '[data-editor-tree-node-id="section-1:node:root"]',
    );
    expect(rootRows).toHaveLength(1);
    expect(rootRows[0]?.getAttribute("data-editor-tree-sortable")).toBe("true");
    expect(screen.getByRole("button", { name: "H1" })).toBeTruthy();
  });

  it("lights a hovered row's name and icon, and the line its list hangs on", () => {
    renderPanel(vi.fn(), vi.fn(), { editableNodes });

    const button = screen.getByRole("button", { name: "Heading" });
    const row = button.closest("[data-editor-tree-row]")!;
    expect(row.className).toContain("group/tree-row");
    expect(button.className).toContain(
      "group-hover/tree-row:text-sidebar-accent-foreground",
    );
    // Pressed, it covers neither the row's highlight nor part of it.
    expect(button.className).toContain("active:bg-transparent");
    expect(button.className).not.toContain("active:bg-sidebar-accent");
    // The icon takes the name's colour.
    expect(button.className).toContain("[&>svg]:text-current");
    // The line's own rule reaches exactly this row, not one in a deeper list.
    const list = button.closest('[data-sidebar="menu-sub"]')!;
    expect(list.className).toContain(
      "has-[>li>div>div>[data-editor-tree-row]:hover]:border-",
    );
    expect(
      [
        ...list.querySelectorAll(":scope > li > div > div > [data-editor-tree-row]"),
      ].includes(row),
    ).toBe(true);
  });

  it("uses the shared shadcn sidebar menu and submenu presentation", () => {
    const { container } = renderPanel(vi.fn(), vi.fn(), { editableNodes });

    expect(container.querySelector('[data-slot="sidebar"]')).toBeTruthy();
    expect(container.querySelector('[data-sidebar="menu"]')).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "hero" }).getAttribute("data-sidebar"),
    ).toBe("menu-button");
    expect(container.querySelector('[data-sidebar="menu-sub"]')).toBeTruthy();
    expect(
      container.querySelector('[data-sidebar="menu-sub"]')?.className,
    ).toContain("ml-3");
    expect(
      container.querySelector('[data-sidebar="menu-sub"]')?.className,
    ).toContain("border-l");
    expect(
      container.querySelector('[data-sidebar="menu-sub"]')?.className,
    ).toContain("border-sidebar-border/60");
    expect(
      screen
        .getByRole("button", { name: "Heading" })
        .getAttribute("data-sidebar"),
    ).toBe("menu-sub-button");
    expect(
      screen
        .getByRole("button", { name: "Heading" })
        .closest('[data-sidebar="menu-sub-item"]')?.className,
    ).toContain("[&>div:first-child]:hidden");
    expect(
      screen
        .getByRole("button", { name: "Heading" })
        .closest('[data-sidebar="menu-sub-item"]')?.className,
    ).toContain("data-[active=false]:hover:bg-transparent!");
    expect(screen.getByRole("button", { name: "Heading" }).className).toContain(
      "cursor-pointer",
    );
    expect(
      screen.getByRole("button", { name: "Heading" }).parentElement?.className,
    ).toContain("w-full");
  });

  it("uses the section item itself as the drag surface without numbering or a grip icon", () => {
    renderPanel(vi.fn(), vi.fn(), { editableNodes });

    const sectionButton = screen.getByRole("button", { name: "hero" });
    expect(sectionButton.getAttribute("title")).toContain("drag to reorder");
    expect(sectionButton.className.split(" ")).toContain("cursor-pointer");
    expect(sectionButton.className.split(" ")).not.toContain("cursor-grab");
    expect(sectionButton.className.split(" ")).not.toContain("cursor-grabbing");
    expect(
      screen.queryByRole("button", { name: "Reorder section hero" }),
    ).toBeNull();
    expect(screen.queryByText("1")).toBeNull();
    expect(
      sectionButton.parentElement
        ?.querySelector("button")
        ?.getAttribute("aria-label"),
    ).toBe("Collapse section hero");
  });

  it("shows semantic icons before section and editable node labels", () => {
    const { container } = renderPanel(vi.fn(), vi.fn(), { editableNodes });

    const sectionButton = screen.getByRole("button", { name: "hero" });
    expect(
      sectionButton.querySelector('[data-editor-tree-icon="section"]'),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "Heading" })
        .querySelector('[data-editor-tree-icon="h1"]'),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "Subheading" })
        .querySelector('[data-editor-tree-icon="h2"]'),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "Image" })
        .querySelector('[data-editor-tree-icon="image"]'),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "Description" })
        .querySelector('[data-editor-tree-icon="paragraph"]'),
    ).toBeTruthy();
    expect(
      container.querySelectorAll('[data-editor-tree-icon][aria-hidden="true"]'),
    ).toHaveLength(6);
  });

  it("brings the row of what is picked on the canvas into view", () => {
    const shown: Element[] = [];
    Element.prototype.scrollIntoView = function () {
      shown.push(this);
    };
    try {
      renderPanel(vi.fn(), vi.fn(), {
        editableNodes,
        activeSelection: editableNodes[1]
          .target as EditorSectionsPanelProps["activeSelection"],
      });
      const row = screen
        .getByRole("button", { name: "Heading" })
        .closest("[data-editor-tree-row]");
      expect(shown).toEqual([row]);
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it("renders the real section root once and keeps its descendants selectable", () => {
    const onSearchChange = vi.fn();
    const onSelectEditableNode = vi.fn();
    const rendered = renderPanel(vi.fn(), onSearchChange, {
      editableNodes,
      onSelectEditableNode,
    });

    expect(screen.getByRole("button", { name: "hero" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Expand Content" })).toBeNull();
    expect(screen.getByRole("button", { name: "Heading" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Heading" }));

    expect(
      screen
        .getByRole("button", { name: "Heading" })
        .getAttribute("aria-current"),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "hero" }).getAttribute("data-active"),
    ).toBe("true");
    expect(onSelectEditableNode).toHaveBeenCalledWith(
      editableNodes[1].target,
      "field-row",
    );
    expect(onSearchChange).not.toHaveBeenCalled();

    // Selection is controlled by the shell. Re-rendering with a cleared
    // selection must clear the row rather than leaving a panel-local timeout.
    const rerenderClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    rendered.rerender(
      <QueryClientProvider client={rerenderClient}>
        <EditorSectionsPanel
          context={context}
          search={search}
          onSearchChange={onSearchChange}
          onSectionOrderChange={vi.fn()}
          onSaveStateChange={vi.fn()}
          onToggleSectionEnabled={vi.fn()}
          editableNodes={editableNodes}
          activeSelection={null}
          onSelectEditableNode={onSelectEditableNode}
        />
      </QueryClientProvider>,
    );
    expect(
      screen
        .getByRole("button", { name: "Heading" })
        .getAttribute("aria-current"),
    ).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Collapse section hero" }),
    );
    expect(onSearchChange).not.toHaveBeenCalled();
  });

  it("follows the shell-controlled selection when the preview clears stale selection", () => {
    const activeSelection = {
      sectionId: "section-2",
      isSection: false,
      nodeId: "newsletter-title",
      fieldPath: null,
      fieldKey: null,
      elementKey: null,
    } as EditorSelectionDescriptor;
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    let currentSelection: EditorSelectionDescriptor | null = activeSelection;
    const onSelectEditableNode = vi.fn(() => {
      currentSelection = null;
    });

    const rendered = render(
      <QueryClientProvider client={client}>
        <EditorSectionsPanel
          context={context}
          search={search}
          onSearchChange={vi.fn()}
          onSectionOrderChange={vi.fn()}
          onSaveStateChange={vi.fn()}
          onToggleSectionEnabled={vi.fn()}
          editableNodes={editableNodes}
          activeSelection={currentSelection}
          onSelectEditableNode={onSelectEditableNode}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Heading" }));
    expect(onSelectEditableNode).toHaveBeenCalledWith(
      editableNodes[1].target,
      "field-row",
    );

    rendered.rerender(
      <QueryClientProvider client={client}>
        <EditorSectionsPanel
          context={context}
          search={search}
          onSearchChange={vi.fn()}
          onSectionOrderChange={vi.fn()}
          onSaveStateChange={vi.fn()}
          onToggleSectionEnabled={vi.fn()}
          editableNodes={editableNodes}
          activeSelection={currentSelection}
          onSelectEditableNode={onSelectEditableNode}
        />
      </QueryClientProvider>,
    );

    expect(
      screen
        .getByRole("button", { name: "Heading" })
        .getAttribute("aria-current"),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "hero" }).getAttribute("data-active"),
    ).toBe("true");
  });

  it("reveals the selected canvas node and highlights only that tree row", () => {
    const activeSelection = {
      sectionId: "section-1",
      isSection: false,
      nodeId: "heading",
      fieldPath: "heading",
      fieldKey: "heading",
      elementKey: "heading",
    } as EditorSelectionDescriptor;
    renderPanel(vi.fn(), vi.fn(), { editableNodes, activeSelection });

    const headingButton = screen.getByRole("button", { name: "Heading" });
    expect(headingButton.getAttribute("aria-current")).toBe("true");
    expect(
      screen.getByRole("button", { name: "hero" }).getAttribute("aria-current"),
    ).toBeNull();
  });

  it("highlights a node the canvas identified only by its source position", () => {
    // A plain <div> carries no field, no marker and no element key, so a match
    // that only ever compares those leaves the tree with nothing selected.
    const activeSelection = {
      sectionId: "section-1",
      isSection: false,
      nodeId: null,
      fieldPath: null,
      fieldKey: null,
      elementKey: null,
      sourceLocation: "src/components/Hero.tsx:22:7",
    } as EditorSelectionDescriptor;

    renderPanel(vi.fn(), vi.fn(), {
      editableNodes: [
        // Authored with no markers at all: the compiler's source position is
        // its only identity, the ordinary case for a plain layout <div>.
        {
          id: "section-1:loc:src/components/Hero.tsx:22:7",
          parentId: null,
          sectionId: "section-1",
          label: "Div",
          kind: "container",
          tagName: "div",
          target: {
            sectionId: "section-1",
            sourceLocation: "src/components/Hero.tsx:22:7",
            isSection: false,
          },
        },
        ...editableNodes,
      ],
      activeSelection,
    });

    expect(
      screen.getByRole("button", { name: "Div" }).getAttribute("aria-current"),
    ).toBe("true");
    expect(
      screen.getByRole("button", { name: "hero" }).getAttribute("aria-current"),
    ).toBeNull();
  });

  it("keeps a cross-section canvas selection active while the URL section catches up", () => {
    const activeSelection = {
      sectionId: "section-2",
      isSection: false,
      nodeId: "newsletter-title",
      fieldPath: null,
      fieldKey: null,
      elementKey: null,
    } as EditorSelectionDescriptor;

    renderPanel(vi.fn(), vi.fn(), { editableNodes, activeSelection });

    const selectedSectionRoot = screen.getByRole("button", {
      name: "newsletter",
    });
    expect(selectedSectionRoot.getAttribute("data-active")).toBe("true");
    expect(
      screen.getByRole("button", { name: "hero" }).getAttribute("data-active"),
    ).not.toBe("true");
  });

  it("renders a section selection supplied by the shell without a round trip", () => {
    const activeSelection = {
      sectionId: "section-2",
      isSection: false,
      nodeId: "newsletter-title",
      fieldPath: null,
      fieldKey: null,
      elementKey: null,
    } as EditorSelectionDescriptor;

    const rendered = renderPanel(vi.fn(), vi.fn(), {
      editableNodes,
      activeSelection,
    });

    const heroRow = screen.getByRole("button", { name: "hero" });
    expect(heroRow.getAttribute("data-active")).not.toBe("true");

    fireEvent.click(heroRow);

    rendered.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <EditorSectionsPanel
          context={context}
          search={search}
          onSearchChange={vi.fn()}
          onSectionOrderChange={vi.fn()}
          onSaveStateChange={vi.fn()}
          onToggleSectionEnabled={vi.fn()}
          editableNodes={editableNodes}
          activeSelection={
            {
              sectionId: "section-1",
              isSection: true,
            } as EditorSelectionDescriptor
          }
        />
      </QueryClientProvider>,
    );
    expect(
      screen.getByRole("button", { name: "hero" }).getAttribute("data-active"),
    ).toBe("true");
  });

  // On its own row, where a DOM node is the only thing that row stands for.
  // The section row offers one Delete rather than two: it stands for the
  // section and for the element that rendered it, and removing either removes
  // both, so naming them separately asked the author to tell one destructive
  // action from an identical one.
  it("offers a VS Code-style delete action for DOM nodes and confirms it in a dialog", async () => {
    const onDeleteEditableNode = vi.fn().mockResolvedValue({ success: true });
    renderPanel(vi.fn(), vi.fn(), {
      editableNodes,
      onDeleteEditableNode,
    });

    const headingButton = screen.getByRole("button", { name: "Heading" });
    fireEvent.contextMenu(headingButton.parentElement!);

    const deleteMenuItem = await screen.findByRole("menuitem", {
      name: /^Delete/,
    });
    fireEvent.click(deleteMenuItem);

    expect(
      await screen.findByRole("heading", {
        name: "Delete “Heading”?",
      }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(onDeleteEditableNode).toHaveBeenCalledWith(
        editableNodes.find((node) => node.id === "section-1:node:heading"),
      ),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Delete “Heading”?" }),
      ).toBeNull(),
    );
  });

  it("disables child deletion when its source belongs to a shared component", async () => {
    const sharedNode: PreviewEditableNode = {
      ...editableNodes[1],
      target: {
        ...editableNodes[1].target,
        sectionId: "unrelated-section",
        sourceLocation: "src/components/Header.tsx:10:3",
      },
    };
    const onDeleteEditableNode = vi.fn().mockResolvedValue({ success: true });
    const onDetachSection = vi.fn().mockResolvedValue({ success: true });
    const { container } = renderPanel(vi.fn(), vi.fn(), {
      editableNodes: [editableNodes[0], sharedNode],
      sharedLayoutPaths: new Set(["src/components/Header.tsx"]),
      detachableSectionIds: new Set(["unrelated-section"]),
      onDetachSection,
      onDeleteEditableNode,
    });

    const sharedNodeRow = container.querySelector(
      '[data-editor-tree-node-id="section-1:node:heading"]',
    );
    expect(sharedNodeRow).not.toBeNull();
    const sharedNodeTrigger = sharedNodeRow!.querySelector(
      '[data-slot="context-menu-trigger"]',
    );
    expect(sharedNodeTrigger).not.toBeNull();
    fireEvent.contextMenu(sharedNodeTrigger!);

    const deleteMenuItem = await screen.findByRole("menuitem", {
      name: /^Delete/,
    });
    expect(deleteMenuItem.getAttribute("aria-disabled")).toBe("true");
    expect(deleteMenuItem.textContent).toContain("Shared");
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Create page copy" }),
    );
    expect(
      await screen.findByRole("heading", {
        // The section is what gets copied, not the node the menu opened on.
        name: "Create a page-specific copy of “unrelated-section”?",
      }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create copy" }));
    await waitFor(() =>
      expect(onDetachSection).toHaveBeenCalledWith("unrelated-section"),
    );
    expect(onDeleteEditableNode).not.toHaveBeenCalled();
  });

  it("offers exactly one delete on a section row", async () => {
    renderPanel(vi.fn(), vi.fn(), {
      editableNodes,
      onDeleteSection: vi.fn().mockResolvedValue({ success: true }),
      onDeleteEditableNode: vi.fn().mockResolvedValue({ success: true }),
    });

    fireEvent.contextMenu(
      screen.getByRole("button", { name: "hero" }).parentElement!,
    );
    const items = await screen.findAllByRole("menuitem");
    expect(
      items.filter((item) => /^Delete/.test(item.textContent ?? "")),
    ).toHaveLength(1);
  });

  it("offers a separate delete action for top-level sections", async () => {
    const onDeleteSection = vi.fn().mockResolvedValue({ success: true });
    renderPanel(vi.fn(), vi.fn(), {
      onDeleteSection,
    });

    const heroButton = screen.getByRole("button", { name: "hero" });
    fireEvent.contextMenu(heroButton.parentElement!);

    const deleteMenuItem = await screen.findByRole("menuitem", {
      name: /^Delete/,
    });
    fireEvent.click(deleteMenuItem);

    expect(
      await screen.findByRole("heading", {
        name: "Delete “hero”?",
      }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(onDeleteSection).toHaveBeenCalledWith("section-1"),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Delete “hero”?" }),
      ).toBeNull(),
    );
  });
});

describe("EditorSectionsPanel page structure", () => {
  const activeRoute = {
    kind: "route",
    path: "/",
    sourcePath: "src/routes/index.tsx",
  } as unknown as ThemeRouteRecord;

  /** Header before the template's sections, Footer after, as the page renders. */
  const layoutNodes: readonly PreviewEditableNode[] = [
    {
      id: "header:node:root",
      parentId: null,
      sectionId: "src/components/Header.tsx",
      label: "Header",
      kind: "component",
      tagName: "header",
      target: {
        sectionId: "src/components/Header.tsx",
        nodeId: "header-root",
        isSection: false,
      },
    },
    {
      id: "header:node:store-name",
      parentId: "header:node:root",
      sectionId: "src/components/Header.tsx",
      label: "Store Name",
      kind: "text",
      tagName: "span",
      target: {
        sectionId: "src/components/Header.tsx",
        nodeId: "store-name",
        isSection: false,
      },
    },
    ...editableNodes,
    {
      id: "footer:node:root",
      parentId: null,
      sectionId: "src/components/Footer.tsx",
      label: "Footer",
      kind: "component",
      tagName: "footer",
      target: {
        sectionId: "src/components/Footer.tsx",
        nodeId: "footer-root",
        isSection: false,
      },
    },
    {
      id: "footer:node:copyright",
      parentId: "footer:node:root",
      sectionId: "src/components/Footer.tsx",
      label: "Copyright Text",
      kind: "text",
      tagName: "p",
      target: {
        sectionId: "src/components/Footer.tsx",
        nodeId: "copyright",
        isSection: false,
      },
    },
  ] as unknown as readonly PreviewEditableNode[];

  /**
   * Row labels in the order they are painted.
   *
   * Section rows and layout rows use different wrappers, so this reads every
   * button and filters to the roots under test rather than assuming a shape.
   */
  const rootOrder = (container: HTMLElement, roots: readonly string[]) =>
    [...container.querySelectorAll("button")]
      // A shared root carries a "Global" badge inside the same button, so
      // the row is matched by the name it leads with.
      .map((button) => {
        const text = button.textContent?.trim() ?? "";
        return roots.find((root) => text.startsWith(root)) ?? "";
      })
      .filter(Boolean);

  // The tree used to show the route's own structure only when the template had
  // no sections, so Home listed five sections and gave no way to reach the
  // header and footer that were plainly on the canvas.
  /**
   * The author's own name for one placement, stored beside `props` rather than
   * inside it: `props` is the component's content, is spread into the component
   * and travels to every visitor, and a component may declare a content field
   * of its own called `name`.
   */
  it("shows the stored name in place of the derived one", () => {
    const named = {
      ...context,
      templates: context.templates.map((template) => ({
        ...template,
        document: {
          ...template.document,
          sections: template.document.sections.map((section) =>
            section.id === "section-1"
              ? { ...section, name: "Brand story" }
              : section,
          ),
        },
      })),
    } as unknown as StorefrontThemeEditorDTO;

    renderPanel(vi.fn(), vi.fn(), { editableNodes, context: named });

    expect(screen.getByRole("button", { name: "Brand story" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "hero" })).toBeNull();
    // The other placement is untouched: a name belongs to one of them.
    expect(screen.getByRole("button", { name: "newsletter" })).toBeTruthy();
  });

  it("shows the layout around the template's sections, in page order", () => {
    const { container } = renderPanel(vi.fn(), vi.fn(), {
      editableNodes: layoutNodes,
      activeRoute,
    });

    expect(
      rootOrder(container, ["Header", "hero", "newsletter", "Footer"]),
    ).toEqual(["Header", "hero", "newsletter", "Footer"]);
  });

  it("shows source-known layout roots before the iframe reports its DOM", () => {
    const onSearchChange = vi.fn();
    const { container } = renderPanel(vi.fn(), onSearchChange, {
      activeRoute,
      sourceLayoutRoots: {
        before: ["starter-header"],
        after: ["starter-footer"],
      },
    });

    expect(
      rootOrder(container, ["Header", "hero", "newsletter", "Footer"]),
    ).toEqual(["Header", "hero", "newsletter", "Footer"]);
    expect(screen.getAllByText("Global")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: /HeaderGlobal/ }));
    expect(onSearchChange).toHaveBeenCalledWith({ section: "starter-header" });
  });

  /**
   * The row is named after the file it comes from. Its DOM root is only known
   * once the preview has reported its structure, so a row that deferred to the
   * root's tag renamed itself a moment after appearing, on every load. The
   * Starter hides that by coincidence — `Header.tsx` is rooted in a `<header>`,
   * so both names read "Header" — and a component rooted in a `<div>` does not.
   */
  it("keeps a shared layout row named after its file, not its root's tag", () => {
    const rootedInADiv = layoutNodes.map((node) =>
      node.id === "header:node:root"
        ? { ...node, label: "Div", tagName: "div" }
        : node,
    ) as unknown as readonly PreviewEditableNode[];
    const { container } = renderPanel(vi.fn(), vi.fn(), {
      editableNodes: rootedInADiv,
      activeRoute,
    });

    expect(rootOrder(container, ["Header", "Div"])).toEqual(["Header"]);
  });

  it("hides the reserved starter prefix from global layout names", () => {
    const starterLayoutNodes = layoutNodes.map((node) => {
      const isHeader = node.sectionId === "src/components/Header.tsx";
      const isFooter = node.sectionId === "src/components/Footer.tsx";
      if (!isHeader && !isFooter) return node;
      const sectionId = isHeader ? "starter-header" : "starter-footer";
      return {
        ...node,
        sectionId,
        target: { ...node.target, sectionId },
      };
    }) as unknown as readonly PreviewEditableNode[];
    const { container } = renderPanel(vi.fn(), vi.fn(), {
      editableNodes: starterLayoutNodes,
      activeRoute,
      sourceLayoutRoots: {
        before: ["starter-header"],
        after: ["starter-footer"],
      },
    });

    expect(
      rootOrder(container, ["Header", "hero", "newsletter", "Footer"]),
    ).toEqual(["Header", "hero", "newsletter", "Footer"]);
    expect(screen.queryByText("Starter Header")).toBeNull();
    expect(screen.queryByText("Starter Footer")).toBeNull();
    expect(screen.getAllByText("Global")).toHaveLength(2);
  });

  it("does not repeat the header or footer tag after the semantic shell name", () => {
    const { container } = renderPanel(vi.fn(), vi.fn(), {
      editableNodes: layoutNodes,
      activeRoute,
    });

    const header = screen.getByRole("button", { name: /HeaderGlobal/ });
    const footer = screen.getByRole("button", { name: /FooterGlobal/ });
    expect(header.textContent).not.toContain("header");
    expect(footer.textContent).not.toContain("footer");
    expect(rootOrder(container, ["Header", "Footer"])).toEqual([
      "Header",
      "Footer",
    ]);
  });

  // A layout is its file, not its root element — so an authored id is shown
  // beside the name rather than in place of it. Header/Footer omit the
  // redundant tag while retaining the id.
  it("shows the root's id beside the layout name, not instead of it", () => {
    const named = layoutNodes.map((node) =>
      node.id === "header:node:root"
        ? { ...node, htmlId: "site-header" }
        : node,
    ) as unknown as readonly PreviewEditableNode[];
    const { container } = renderPanel(vi.fn(), vi.fn(), {
      editableNodes: named,
      activeRoute,
    });

    expect(rootOrder(container, ["Header"])).toEqual(["Header"]);
    expect(screen.getByText("#site-header")).toBeTruthy();
    expect(screen.queryByText("header#site-header")).toBeNull();
  });

  // Header and hero looked identical in the tree, so nothing said that editing
  // one reaches every page on the store and the other only this one.
  it("marks the layout roots as shared, and the route's own root as not", () => {
    renderPanel(vi.fn(), vi.fn(), {
      editableNodes: [
        ...layoutNodes,
        {
          id: "route:node:body",
          parentId: null,
          sectionId: "src/routes/index.tsx",
          label: "Body",
          kind: "text",
          tagName: "p",
          target: {
            sectionId: "src/routes/index.tsx",
            nodeId: "body",
            isSection: false,
          },
        },
      ] as unknown as readonly PreviewEditableNode[],
      activeRoute,
    });

    const headerToggle = screen.getByRole("button", {
      name: /Expand shared layout Header/,
    });
    expect(headerToggle.getAttribute("aria-label")).toContain(
      "Shared by every page",
    );
    const header = screen.getByRole("button", { name: /HeaderGlobal/ });
    expect(header.textContent).toContain("Global");

    // The route's own module is this page's alone.
    const route = screen.getByRole("button", { name: "Home" });
    expect(route.textContent).not.toContain("Global");
  });

  it("uses the same separate select and expand controls for layout roots and sections", () => {
    const onSearchChange = vi.fn();
    const onSelectEditableNode = vi.fn();
    renderPanel(vi.fn(), onSearchChange, {
      editableNodes: layoutNodes,
      activeRoute,
      onSelectEditableNode,
    });

    const headerRow = screen.getByRole("button", { name: /HeaderGlobal/ });
    const headerToggle = screen.getByRole("button", {
      name: /Expand shared layout Header/,
    });

    fireEvent.click(headerRow);
    expect(onSelectEditableNode).toHaveBeenCalledWith(
      layoutNodes[0].target,
      "section-root",
    );
    expect(onSearchChange).not.toHaveBeenCalled();
    expect(headerToggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(headerToggle);
    expect(headerToggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("still lists a route with no template sections", () => {
    const emptyTemplateSearch = {
      ...search,
      template: "product",
      templateId: "template-missing",
      routePath: "/products",
    } as StorefrontThemeEditorSearch;
    const { container } = renderPanel(vi.fn(), vi.fn(), {
      search: emptyTemplateSearch,
      editableNodes: layoutNodes,
      activeRoute: {
        kind: "route",
        path: "/products",
        sourcePath: "src/routes/products.index.tsx",
      } as unknown as ThemeRouteRecord,
    });

    // No template applies, so every root is a layout root and the template's
    // section ids fall back to their source-derived labels.
    expect(rootOrder(container, ["Header", "Footer"])).toEqual([
      "Header",
      "Footer",
    ]);
  });
});

describe("EditorSectionsPanel on a Theme of another framework", () => {
  const pageRoutes = [
    { id: "/", path: "/", sourcePath: "src/routes/index.tsx", kind: "route" },
    {
      id: "/about",
      path: "/about",
      sourcePath: "src/routes/about.tsx",
      kind: "route",
    },
  ] as unknown as readonly ThemeRouteRecord[];
  const candidate = {
    componentRef: "promo.default",
    sectionType: "promo",
    componentName: "Promo",
    componentSourcePath: "src/components/Promo.tsx",
    routeSourcePath: "src/routes/index.tsx",
    sourceLocation: "src/routes/index.tsx:4:7",
    sourceStart: 0,
    sourceEnd: 10,
    canBind: true,
    owner: "page",
  } as const;
  /** Every page and section structure control, as the shell passes them. */
  const structureProps = (
    sectionsUnavailableForFramework: boolean,
  ): Partial<EditorSectionsPanelProps> => ({
    sectionsUnavailableForFramework,
    themeRoutes: pageRoutes,
    onAddPage: vi.fn(),
    onDeletePage: vi.fn(),
    sectionOptions: [
      {
        componentRef: "promo.default",
        sectionType: "promo",
        componentName: "Promo",
        componentSourcePath: "src/components/Promo.tsx",
      },
    ],
    onAddSection: vi.fn(),
    unboundSectionCandidates: [candidate],
    onBindSection: vi.fn(),
  });

  it("shows the unavailable state instead of the stored sections, and no structure control", () => {
    renderPanel(vi.fn(), vi.fn(), structureProps(true));

    expect(
      screen.getByText(SECTIONS_UNAVAILABLE_FOR_FRAMEWORK_MESSAGE),
    ).toBeTruthy();
    // The Document's sections are not offered as editable.
    expect(screen.queryByText("hero")).toBeNull();
    expect(screen.queryByText("newsletter")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add page" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Delete page /about" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Add section" })).toBeNull();
    expect(screen.queryByText("Sections needing binding")).toBeNull();
    expect(screen.queryByRole("button", { name: "Bind Promo" })).toBeNull();
  });

  it("on TanStack Start, the same props offer all of them", () => {
    renderPanel(vi.fn(), vi.fn(), structureProps(false));

    expect(
      screen.queryByText(SECTIONS_UNAVAILABLE_FOR_FRAMEWORK_MESSAGE),
    ).toBeNull();
    expect(screen.getByText("hero")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add page" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Delete page /about" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add section" })).toBeTruthy();
    expect(screen.getByText("Sections needing binding")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Bind Promo" })).toBeTruthy();
  });

  // Q2 (handoff/2026-11-24/astro-basis-hints.md): the Astro Design status of
  // the selected section is a badge on that section's row, beside the
  // unavailable state; never a structure control.
  const unconfirmed = {
    sectionId: "hero",
    tone: "unconfirmed" as const,
    message:
      "The preview is not showing the latest saved content yet. Reload the preview to edit this section.",
    badge: "Reload preview",
    action: "reload-preview" as const,
  };

  it("badges the selected Astro section with its status", () => {
    renderPanel(vi.fn(), vi.fn(), {
      ...structureProps(true),
      astroSectionNotice: unconfirmed,
    });

    const row = document.querySelector("[data-astro-section-status]");
    expect(row?.getAttribute("data-astro-section-status")).toBe("unconfirmed");
    expect(row?.textContent).toContain("hero");
    expect(row?.textContent).toContain("Reload preview");
    expect(row?.getAttribute("title")).toBe(unconfirmed.message);
    expect(
      screen.getByText(SECTIONS_UNAVAILABLE_FOR_FRAMEWORK_MESSAGE),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add section" })).toBeNull();
  });

  // Hints review finding 9: the row's full message was only in `title`,
  // which assistive tech and touch do not reliably expose. It is in the
  // row's own text too (visually hidden), beside the short badge.
  it("says the selected Astro section's full status in the row's text, not only in its title", () => {
    renderPanel(vi.fn(), vi.fn(), {
      ...structureProps(true),
      astroSectionNotice: unconfirmed,
    });

    const row = document.querySelector<HTMLElement>(
      "[data-astro-section-status]",
    )!;
    expect(row.textContent).toContain(unconfirmed.message);
  });

  it("shows no row for a notice with no section (a cleared selection)", () => {
    renderPanel(vi.fn(), vi.fn(), {
      ...structureProps(true),
      astroSectionNotice: { ...unconfirmed, sectionId: null },
    });

    expect(document.querySelector("[data-astro-section-status]")).toBeNull();
  });

  it("never shows the Astro row on TanStack Start", () => {
    renderPanel(vi.fn(), vi.fn(), {
      ...structureProps(false),
      astroSectionNotice: unconfirmed,
    });

    expect(document.querySelector("[data-astro-section-status]")).toBeNull();
  });

  // D3 Hide (Codex review finding 9): an Astro page lists its stored
  // sections with the eye only; an eye Core's plan refuses says why and
  // stays off, and the panel stays whole.
  const astroSections = [
    { id: "intro", label: "Intro", enabled: true, toggleUnavailable: null },
    {
      id: "team",
      label: "Team",
      enabled: true,
      toggleUnavailable:
        "This section can't be hidden on this page: its content is read before the page renders. Nothing was changed.",
    },
    { id: "faq", label: "FAQ", enabled: false, toggleUnavailable: null },
  ] as const;

  it("lists an Astro page's stored sections with only the eye", () => {
    const toggle = vi.fn();
    renderPanel(toggle, vi.fn(), {
      ...structureProps(true),
      astroSections,
    });

    const list = screen.getByRole("list", { name: "Page sections" });
    expect(
      within(list)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Hide section Intro", "Hide section Team", "Show section FAQ"]);
    fireEvent.click(screen.getByRole("button", { name: "Hide section Intro" }));
    expect(toggle).toHaveBeenCalledWith("intro", false);
    fireEvent.click(screen.getByRole("button", { name: "Show section FAQ" }));
    expect(toggle).toHaveBeenCalledWith("faq", true);
    expect(
      document
        .querySelector('[data-astro-section-row="faq"]')
        ?.getAttribute("data-astro-section-enabled"),
    ).toBe("false");
    // Still no structure control.
    expect(screen.queryByRole("button", { name: "Add section" })).toBeNull();
    expect(
      screen.getByText(SECTIONS_UNAVAILABLE_FOR_FRAMEWORK_MESSAGE),
    ).toBeTruthy();
  });

  it("keeps a refused eye off and says why, on the row itself", () => {
    const toggle = vi.fn();
    renderPanel(toggle, vi.fn(), {
      ...structureProps(true),
      astroSections,
    });

    const eye = screen.getByRole("button", { name: "Hide section Team" });
    expect((eye as HTMLButtonElement).disabled).toBe(true);
    const reason = astroSections[1].toggleUnavailable;
    expect(eye.getAttribute("title")).toBe(reason);
    const describedBy = eye.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toBe(reason);
    fireEvent.click(eye);
    expect(toggle).not.toHaveBeenCalled();
    // The other rows are unaffected.
    expect(
      (
        screen.getByRole("button", {
          name: "Hide section Intro",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
  });

  it("says once which stored sections the page does not use", () => {
    renderPanel(vi.fn(), vi.fn(), {
      ...structureProps(true),
      astroSections: [
        astroSections[0],
        ...["hero", "newsletter"].map((id) => ({
          id,
          label: id,
          enabled: true,
          toggleUnavailable: ASTRO_SECTION_NOT_ON_PAGE_MESSAGE,
        })),
      ],
    });

    const list = screen.getByRole("list", { name: "Page sections" });
    // One working eye, and none that can never be pressed.
    expect(within(list).getAllByRole("button")).toHaveLength(1);
    const unused = list.querySelector("[data-astro-sections-not-on-page]");
    expect(unused?.textContent).toContain("Not on this page: hero, newsletter");
    expect(list.textContent).not.toContain(ASTRO_SECTION_NOT_ON_PAGE_MESSAGE);
  });

  it("says nothing of an imported site's leftover template sections", () => {
    renderPanel(vi.fn(), vi.fn(), {
      ...structureProps(true),
      astroSections: ["hero", "newsletter"].map((id) => ({
        id,
        label: id,
        enabled: true,
        toggleUnavailable: ASTRO_SECTION_NOT_ON_PAGE_MESSAGE,
      })),
    });

    expect(document.body.textContent).not.toContain("Not on this page");
    expect(screen.queryByRole("list", { name: "Page sections" })).toBeNull();
    expect(
      screen.getAllByText(SECTIONS_UNAVAILABLE_FOR_FRAMEWORK_MESSAGE),
    ).toHaveLength(1);
  });

  it("lists nothing as the page's while the page cannot be confirmed", () => {
    renderPanel(vi.fn(), vi.fn(), {
      ...structureProps(true),
      astroSections: ["hero", "newsletter"].map((id) => ({
        id,
        label: id,
        enabled: true,
        toggleUnavailable: ASTRO_SECTIONS_UNCONFIRMED_MESSAGE,
      })),
    });

    expect(screen.queryByRole("list", { name: "Page sections" })).toBeNull();
    expect(screen.queryByText("newsletter")).toBeNull();
    expect(
      screen.getAllByText(SECTIONS_UNAVAILABLE_FOR_FRAMEWORK_MESSAGE),
    ).toHaveLength(1);
    expect(screen.queryByText(ASTRO_SECTIONS_UNCONFIRMED_MESSAGE)).toBeNull();
  });

  it("never lists the Astro rows on TanStack Start", () => {
    renderPanel(vi.fn(), vi.fn(), {
      ...structureProps(false),
      astroSections,
    });

    expect(screen.queryByRole("list", { name: "Page sections" })).toBeNull();
  });
});

describe("EditorSectionsPanel preview sync status slot", () => {
  const route: ThemeRouteRecord = {
    id: "/",
    path: "/",
    sourcePath: "src/routes/index.tsx",
    kind: "route",
    dynamic: false,
    componentName: "Page",
    isServerOnly: false,
  };
  const DEFAULT_TEXT = "Preview syncing. Content writes are paused.";
  const SHIELD_TEXT =
    "This page's preview is still being prepared. Editing it is paused until the preview shows it.";

  function flowBelowHeader(header: HTMLElement) {
    const siblings: Element[] = [];
    for (
      let el = header.nextElementSibling;
      el;
      el = el.nextElementSibling
    ) {
      siblings.push(el);
    }
    return siblings.map((el) => el.tagName + ":" + (el.getAttribute("class") ?? ""));
  }

  it("shows the sync status inside a fixed header slot instead of adding flow below it", () => {
    const view = renderPanel(vi.fn(), vi.fn(), {
      themeRoutes: [route],
      documentPresentationReady: true,
    });
    const header = view.container.querySelector<HTMLElement>(
      "[data-sidebar=header]",
    )!;
    const slot = view.container.querySelector<HTMLElement>(
      "[data-preview-sync-status-slot]",
    );
    // The slot exists even when there is nothing to say.
    expect(slot).not.toBeNull();
    expect(header.contains(slot)).toBe(true);
    expect(within(slot!).queryByRole("status")).toBeNull();
    const readyFlow = flowBelowHeader(header);
    const slotClass = slot!.getAttribute("class");

    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <EditorSectionsPanel
          context={context}
          search={search}
          onSearchChange={vi.fn()}
          onSectionOrderChange={vi.fn()}
          onSaveStateChange={vi.fn()}
          onToggleSectionEnabled={vi.fn()}
          themeRoutes={[route]}
          documentPresentationReady={false}
          designPausedReason={SHIELD_TEXT}
        />
      </QueryClientProvider>,
    );
    const pausedSlot = view.container.querySelector<HTMLElement>(
      "[data-preview-sync-status-slot]",
    )!;
    expect(pausedSlot).toBe(slot);
    expect(pausedSlot.getAttribute("class")).toBe(slotClass);
    const statuses = within(pausedSlot).getAllByRole("status");
    expect(statuses.map((s) => s.textContent)).toEqual([
      DEFAULT_TEXT,
      SHIELD_TEXT,
    ]);
    // Nothing between the header and the Search button gained or lost a node.
    expect(flowBelowHeader(header)).toEqual(readyFlow);
    // One visible line: truncated, full text on hover.
    expect(statuses[0]!.getAttribute("title")).toBe(DEFAULT_TEXT);
    expect(statuses[0]!.className).toContain("truncate");
  });
});

it("draws the row a selection leaves and the one it goes to, not the tree", () => {
  const drawn: string[] = [];
  const nodes = Array.from({ length: 30 }, (_, index) => {
    const node = {
      id: `n${index}`,
      sectionId: "section-1",
      parentId: null,
      kind: "text",
      tagName: "p",
      target: {
        sectionId: "section-1",
        sourceLocation: `src/a.tsx:${index + 1}:1`,
      },
    };
    Object.defineProperty(node, "label", {
      get: () => {
        drawn.push(node.id);
        return `Row ${index}`;
      },
    });
    return node as unknown as PreviewEditableNode;
  });
  const client = new QueryClient();
  const panel = (index: number) => (
    <QueryClientProvider client={client}>
      <EditorSectionsPanel
        context={context}
        search={search}
        onSearchChange={vi.fn()}
        onSectionOrderChange={vi.fn()}
        onSaveStateChange={vi.fn()}
        onToggleSectionEnabled={vi.fn()}
        editableNodes={nodes}
        activeSelection={
          nodes[index]!.target as unknown as EditorSelectionDescriptor
        }
      />
    </QueryClientProvider>
  );
  const { rerender, container } = render(panel(3));
  const selected = () =>
    container
      .querySelector("[data-editor-tree-node-selected]")
      ?.getAttribute("data-editor-tree-node-id");
  expect(selected()).toBe("n3");
  drawn.length = 0;
  rerender(panel(20));
  expect(selected()).toBe("n20");
  expect(new Set(drawn)).toEqual(new Set(["n3", "n20"]));
});
